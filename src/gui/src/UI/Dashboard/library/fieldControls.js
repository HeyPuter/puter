/*
 * Copyright (C) 2024-present Puter Technologies Inc.
 *
 * This file is part of Puter.
 *
 * Puter is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import { ICONS } from '../UIDashboardDialog.js';
import { el, onSettled, t, uniqueId } from './dom.js';
import { MAX_TAG_LENGTH, MAX_TEXT_LENGTH } from './fields.js';
import { MAX_PREFIX_LENGTH } from './libraryClient.js';

/** Text longer than this is edited in a box of several lines. */
const LONG_TEXT = 60;
/** How long typing pauses before values that start with it are asked for. */
const SUGGEST_PAUSE_MS = 150;

/** Text that is a number exactly as typed: `12`, but not `012`. */
const isPlainNumber = (text) => text !== '' && Number.isFinite(Number(text)) && String(Number(text)) === text;

/** Tags as typed: several can go in at once, separated by commas. */
const splitTags = (text) => [...new Set(text.split(',').map(tag => tag.trim()).filter(Boolean))];

/**
 * Offers values to pick from in a text box, asked for as it gets the focus and
 * at each pause in typing.
 *
 * @param {HTMLInputElement} input
 * @param {(typed: string, isWanted: () => boolean) => Promise<string[]>} suggest - `isWanted` is false once others were asked for
 * @returns {HTMLDataListElement} Goes into the page with the box
 */
export const suggestIn = (input, suggest) => {
    const list = el('datalist', { id: uniqueId('library-suggestions') });
    input.setAttribute('list', list.id);
    let asked = 0;
    let timer;
    const ask = async () => {
        clearTimeout(timer);
        const run = ++asked;
        const typed = input.value.trim();
        const values = typed.length > MAX_PREFIX_LENGTH ? [] : await suggest(typed, () => run === asked);
        if ( run === asked ) list.replaceChildren(...values.map(value => el('option', { value })));
    };
    input.addEventListener('focus', ask);
    input.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(ask, SUGGEST_PAUSE_MS);
    });
    return list;
};

/**
 * Whether what is in a box was picked from its list rather than typed.
 *
 * @param {InputEvent} e - The box's `input` event
 * @param {HTMLDataListElement} list
 */
export const wasPicked = (e, list) => (e.inputType === undefined || e.inputType === 'insertReplacementText')
    && [...list.children].some(option => option.value === e.target.value);

/**
 * Tags as chips, with a box to add more: Enter, a comma or leaving the box
 * adds what was typed.
 *
 * @param {Object} opts
 * @param {string} opts.id - For the box, which the field's label names
 * @param {string[]} [opts.tags]
 * @param {(typed: string) => Promise<string[]>} [opts.suggest] - Tags to pick from
 * @param {string} [opts.placeholder]
 * @param {(change: { add: string[] } | { remove: string[] }) => void} [opts.onChange]
 * @param {(text: string) => void} [opts.onProblem] - Why what was typed can't be added; empty once that is over
 */
export const createTagInput = ({ id, tags = [], suggest = async () => [], placeholder = '', onChange, onProblem }) => {
    let current = [...tags];
    const chips = el('span', { class: 'library-tag-list' });
    const input = el('input', {
        id,
        type: 'text',
        class: 'library-tag-box',
        autocomplete: 'off',
        placeholder,
    });
    const suggested = suggestIn(input, suggest);
    const node = el('div', { class: 'library-tags' }, [chips, input, suggested]);

    const render = () => chips.replaceChildren(...current.map(tag => el('span', { class: 'library-tag' }, [
        el('span', { class: 'library-tag-text', text: tag, title: tag }),
        el('button', {
            type: 'button',
            class: 'library-tag-remove',
            'aria-label': t('library_remove_tag', { tag }),
            icon: ICONS.close,
            on: { click: () => {
                current = current.filter(other => other !== tag);
                render();
                input.focus();
                onChange?.({ remove: [tag] });
            } },
        }),
    ])));

    let problem = '';
    const say = (text) => {
        if ( text === '' && problem === '' ) return;
        problem = text;
        input.setAttribute('aria-invalid', String(text !== ''));
        onProblem?.(text);
    };

    /** Adds what was typed, or leaves it to be fixed. */
    const add = (typed = splitTags(input.value)) => {
        const isLong = typed.some(tag => tag.length > MAX_TAG_LENGTH);
        say(isLong ? t('library_tag_long', { max: MAX_TAG_LENGTH }) : '');
        if ( isLong ) return;
        const added = typed.filter(tag => ! current.includes(tag));
        input.value = '';
        if ( added.length === 0 ) return;
        current = [...current, ...added];
        render();
        onChange?.({ add: added });
    };
    input.addEventListener('keydown', (e) => {
        if ( e.isComposing || e.keyCode === 229 ) return;
        if ( e.key === 'Escape' && input.value !== '' ) {
            // Takes back what was typed instead of closing the dialog.
            e.stopPropagation();
            input.value = '';
            say('');
        }
        if ( e.key !== 'Enter' && e.key !== ',' ) return;
        e.preventDefault();
        add();
    });
    input.addEventListener('input', (e) => {
        say('');
        // One that is picked can have a comma in it.
        if ( wasPicked(e, suggested) ) add([input.value]);
        else if ( input.value.includes(',') ) add();
    });
    input.addEventListener('blur', () => add());
    render();

    return {
        node,
        control: input,
        /** Undefined while what is typed can't be added. */
        value: () => {
            add();
            return problem ? undefined : current;
        },
        /** Shows the tags stored, once every change to them was answered. */
        settle (stored = []) {
            if ( stored.length === current.length && stored.every((tag, i) => tag === current[i]) ) return;
            current = [...stored];
            render();
        },
    };
};

/**
 * The control a field's value is edited in.
 *
 * @param {import('./fields.js').Field} field - Any type but `list`
 * @param {Object} opts
 * @param {string} opts.id
 * @param {string|number|boolean|null} [opts.value]
 * @param {(typed: string) => Promise<string[]>} [opts.suggest] - Values to pick from
 * @param {(value: string|number|boolean|null) => void} [opts.onCommit]
 * @returns {{ node: HTMLElement, control: HTMLElement, value: () => (string|number|boolean|null|undefined), settle: (stored: unknown, hasFailed?: boolean) => void }} -
 *   `value()` is null for an empty control and undefined for one that isn't a value yet
 */
export const createFieldControl = (field, { id, value = null, suggest = async () => [], onCommit }) => {
    const shared = { id, class: 'library-input library-field-control' };
    let control;
    let suggested = null;
    if ( field.type === 'boolean' ) {
        control = el('select', shared, [['', ''], ['true', t('yes')], ['false', t('no')]].map(([option, text]) => el('option', { value: option, text })));
    } else if ( field.type === 'date' ) {
        control = el('input', { ...shared, type: 'date', max: '9999-12-31' });
    } else if ( field.name === 'description' || String(value ?? '').length > LONG_TEXT ) {
        control = el('textarea', { ...shared, rows: 3, maxlength: MAX_TEXT_LENGTH });
    } else {
        control = el('input', { ...shared, type: 'text', maxlength: MAX_TEXT_LENGTH, autocomplete: 'off' });
        suggested = suggestIn(control, suggest);
    }

    const read = () => {
        const raw = control.value;
        const text = raw.trim();
        if ( control.validity?.badInput ) return undefined;
        if ( text === '' ) return null;
        if ( field.type === 'boolean' ) return text === 'true';
        // Text is fine in a field that has held numbers so far.
        if ( field.type === 'number' && isPlainNumber(text) ) return Number(text);
        return control.tagName === 'TEXTAREA' ? raw : text;
    };

    /** What was last sent, which is what is stored once that was answered. */
    let sent = null;
    /** It may or may not be stored, so the next one goes out whatever it is. */
    let failed = false;
    const show = (next) => {
        control.value = next === null || next === undefined ? '' : String(next);
        sent = read();
    };
    show(value);

    if ( onCommit ) {
        const commit = () => {
            const next = read();
            control.setAttribute('aria-invalid', String(next === undefined));
            if ( next === undefined || (next === sent && ! failed) ) return;
            failed = false;
            sent = next;
            onCommit(next);
        };
        onSettled(control, commit);
        control.addEventListener('keydown', (e) => {
            if ( e.isComposing || e.keyCode === 229 ) return;
            if ( e.key === 'Enter' && control.tagName === 'INPUT' ) {
                e.preventDefault();
                commit();
            } else if ( e.key === 'Escape' && read() !== sent ) {
                // Takes back what was typed instead of closing the dialog.
                e.stopPropagation();
                show(sent);
            }
        });
    }
    return {
        node: el('div', { class: 'library-field-box' }, [control, suggested]),
        control,
        value: read,
        /**
         * Goes by the value stored, once every change to it was answered. What was typed since then, or
         * wasn't saved, stays to be sent or fixed.
         */
        settle (stored = null, hasFailed = false) {
            failed = hasFailed;
            if ( failed || read() !== sent ) sent = stored;
            else if ( stored !== sent ) show(stored);
        },
    };
};
