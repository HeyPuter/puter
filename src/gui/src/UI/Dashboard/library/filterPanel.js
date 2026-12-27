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

import { el, onSettled, t, uniqueId } from './dom.js';
import { suggestIn, wasPicked } from './fieldControls.js';
import { formatValue, isStandard, MAX_TEXT_LENGTH, STANDARD_FIELDS } from './fields.js';
import { filterLabel, kindLabel, KINDS, setRangeEnd, toggleValue } from './searchQuery.js';

/** Values a group lists before "Show more". */
const SHORT_LIST = 8;
/** As many values as are counted: with this many there can be others. */
const MOST_VALUES = 50;
/** Offered whether or not they are among the most used. */
const ALWAYS_ASKED = ['kind', 'tags'];

const isRange = (type) => type === 'number' || type === 'date';
/** Text and lists have the same control. */
const controlOf = (type) => (type === 'list' ? 'text' : type);

/** The same for values the search takes for one: `Arts`, `arts` and `Árts`. */
const keyOf = (value) => String(value).normalize('NFKD').replace(/\p{M}/gu, '').trim().toLowerCase();

/**
 * The filters: the date modified, then the fields that were counted with how
 * many files each value has. As filters change, whatever is on screen keeps its
 * place: rows change their numbers, and new values and fields go after.
 *
 * @param {Object} opts
 * @param {(filters: Object) => void} opts.onChange
 * @param {() => void} opts.onRetry - After counting failed
 * @param {(key: string, typed: string, isWanted: () => boolean) => Promise<string[]>} opts.suggest - Values of a field that
 *   start with what was typed, among the files searched
 */
export const createFilterPanel = ({ onChange, onRetry, suggest }) => {
    let filters = {};
    /** The search the lists are of, and the one being counted. */
    let searched = null;
    let expected = null;
    /** By filter, in the order they came. */
    let groups = new Map();
    /** Kept when a group goes: its filter can stay. */
    const types = new Map([['modified', 'date']]);
    const typeOf = (name) => types.get(name) ?? (isStandard(name) ? STANDARD_FIELDS[name] : 'text');

    const list = el('div', { class: 'library-filter-groups' });
    const skeleton = el('div', { class: 'library-filter-skeleton', 'aria-hidden': 'true', hidden: true }, Array.from({ length: 6 }, () => el('i')));
    const status = el('p', { class: 'library-filter-status', role: 'status' });
    const root = el('div', { class: 'library-filter-body', tabindex: '-1' }, [list, skeleton, status]);

    const change = (next) => {
        filters = next;
        for ( const group of groups.values() ) group.render();
        onChange(next);
    };

    const valueGroup = (key) => {
        const type = typeOf(key);
        const label = filterLabel(key);
        let rows = [];
        /** Rows on screen, of `rows`. */
        let slots = 0;
        /** Whether there are values to keep in place, and not only chosen ones. */
        let filled = false;
        let uncounted = false;
        let typing = false;
        let suggested = [];

        const options = el('div', { class: 'library-filter-options' });
        const box = el('input', { type: 'text', class: 'library-input', autocomplete: 'off', maxlength: MAX_TEXT_LENGTH, placeholder: t('library_type_value'), 'aria-label': t('library_type_value_for', { field: label }) });
        const suggestions = suggestIn(box, async (typed, isWanted) => {
            // The most common are listed above.
            suggested = typed ? await suggest(key, typed, isWanted) : [];
            return suggested;
        });
        const more = el('button', { type: 'button', class: 'library-link-btn', on: { click: () => {
            slots = slots < rows.length ? rows.length : SHORT_LIST;
            render();
        } } });
        const other = el('button', { type: 'button', class: 'library-link-btn', text: t('library_type_value'), on: { click: () => {
            typing = true;
            render();
            box.focus();
        } } });
        // Always there, so that neither button moves what is below.
        const foot = el('div', { class: 'library-filter-foot' }, [more, other]);
        const node = el('fieldset', { class: 'library-filter-group', 'data-filter': key }, [el('legend', { text: label }), options, box, suggestions, foot]);

        const addTyped = () => {
            const typed = box.value.trim();
            box.value = '';
            if ( ! typed ) return;
            const value = [...rows.map(row => row.value), ...suggested].find(one => keyOf(one) === keyOf(typed)) ?? typed;
            if ( ! (filters[key]?.values ?? []).includes(value) ) change(toggleValue(filters, key, value));
        };
        box.addEventListener('change', addTyped);
        box.addEventListener('input', (e) => {
            if ( wasPicked(e, suggestions) ) addTyped();
        });
        box.addEventListener('keydown', (e) => {
            if ( e.isComposing || e.keyCode === 229 ) return;
            if ( e.key === 'Escape' && box.value !== '' ) {
                // Takes back what was typed. Closing the filters would add it.
                e.stopPropagation();
                box.value = '';
            }
            if ( e.key !== 'Enter' ) return;
            e.preventDefault();
            addTyped();
        });

        const textOf = (value) => (key === 'kind' ? kindLabel(value) : formatValue(value, type));
        const optionOf = ({ value, count }, chosen) => {
            const input = el('input', { type: 'checkbox', 'data-value': String(value), on: { change: () => change(toggleValue(filters, key, value)) } });
            input.checked = chosen.includes(value);
            return el('label', { class: `library-filter-option${count === 0 ? ' is-none' : ''}` }, [
                input,
                el('span', { class: 'library-filter-value', text: textOf(value), title: textOf(value) }),
                el('span', { class: 'library-filter-count', text: count === null ? '' : count.toLocaleString() }),
            ]);
        };

        const render = () => {
            const chosen = filters[key]?.values ?? [];
            slots = Math.min(slots, rows.length);
            // One that is chosen is on screen, and stays there once it isn't.
            for ( const value of chosen ) {
                const at = rows.findIndex(row => row.value === value);
                if ( at >= 0 && at < slots ) continue;
                const [row] = at < 0 ? [{ value, count: null }] : rows.splice(at, 1);
                rows.splice(slots++, 0, row);
            }
            // Rebuilding drops the focus; put it back on the same value.
            const focused = options.contains(document.activeElement) ? document.activeElement.getAttribute('data-value') : null;
            options.replaceChildren(...rows.slice(0, slots).map(row => optionOf(row, chosen)));
            if ( focused !== null ) {
                [...options.querySelectorAll('input')].find(input => input.getAttribute('data-value') === focused)?.focus({ preventScroll: true });
            }
            const left = rows.length - slots;
            more.hidden = left === 0 && slots <= SHORT_LIST;
            more.textContent = left > 0 ? t('usage_show_more', { count: left }) : t('show_less');
            more.setAttribute('aria-expanded', String(left === 0));
            box.hidden = ! typing;
            other.hidden = typing || type === 'boolean' || key === 'kind' || (! uncounted && rows.length < MOST_VALUES);
        };

        return {
            node,
            render,
            isRange: false,
            isEmpty: () => rows.every(({ count }) => count === 0) && ! filters[key],
            setLoading (loading) {
                node.classList.toggle('is-loading', loading);
                node.setAttribute('aria-busy', String(loading));
            },
            /** @param {{ value: string, count: number }[]} values - The most common first */
            land (values) {
                const chosen = filters[key]?.values ?? [];
                // One that is missing from a full answer can still have files.
                const missing = values.length < MOST_VALUES ? 0 : null;
                // As it was chosen, which can be in another case. Counts say "true"
                // for a yes/no field; the filter takes the boolean.
                const valueOf = value => chosen.find(one => keyOf(one) === keyOf(value)) ?? (type === 'boolean' ? value === 'true' : value);
                const next = new Map(values.map(({ value, count }) => [keyOf(value), { value: valueOf(value), count }]));
                const onScreen = filled ? rows.slice(0, slots) : [];
                const fresh = [...next].filter(([id]) => ! onScreen.some(row => keyOf(row.value) === id)).map(([, row]) => row);
                rows = onScreen.map(({ value }) => {
                    const found = next.get(keyOf(value));
                    if ( found ) return { value, count: found.count };
                    // Its place goes to a value there is, unless it is chosen.
                    return (chosen.includes(value) ? null : fresh.shift()) ?? { value, count: missing };
                });
                rows.push(...fresh);
                for ( const value of chosen ) {
                    if ( ! rows.some(row => row.value === value) ) rows.unshift({ value, count: missing });
                }
                if ( ! filled ) slots = SHORT_LIST;
                filled = true;
                uncounted = false;
                render();
            },
            /** The values stay to choose from, and others can be typed. */
            dropCounts () {
                if ( ! filled ) {
                    const known = key === 'kind' ? KINDS : type === 'boolean' ? [true, false] : [];
                    if ( known.length ) rows = known.map(value => ({ value }));
                    slots = SHORT_LIST;
                    typing = known.length === 0;
                    filled = true;
                }
                rows = rows.map(({ value }) => ({ value, count: null }));
                uncounted = true;
                render();
            },
            /** Forgets what nothing matched. */
            tidy () {
                rows = rows.filter(({ value, count }) => count !== 0 || filters[key]?.values?.includes(value));
                slots = SHORT_LIST;
                typing = false;
                render();
            },
        };
    };

    const rangeGroup = (key) => {
        const type = typeOf(key);
        const inputs = {};
        const input = (end) => {
            const id = uniqueId('library-filter');
            inputs[end] = el('input', {
                id,
                type,
                step: type === 'number' ? 'any' : undefined,
                class: 'library-input',
            });
            onSettled(inputs[end], () => change(setRangeEnd(filters, key, end, inputs[end].value)));
            return el('div', { class: 'library-filter-range-end' }, [
                el('label', { for: id, text: t(end === 'from' ? 'library_from' : 'library_to') }),
                inputs[end],
            ]);
        };
        const node = el('fieldset', { class: 'library-filter-group', 'data-filter': key }, [
            el('legend', { text: filterLabel(key) }),
            el('div', { class: 'library-filter-range' }, [input('from'), input('to')]),
        ]);
        const render = () => {
            for ( const end of ['from', 'to'] ) {
                const value = filters[key]?.[end] ?? '';
                // Counts can arrive while a date is still being typed.
                if ( inputs[end].value !== value && inputs[end] !== document.activeElement ) inputs[end].value = value;
            }
        };
        return { node, render, isRange: true };
    };

    const addGroup = (key) => {
        const group = isRange(typeOf(key)) ? rangeGroup(key) : valueGroup(key);
        const before = groups.get(key);
        const focused = before?.node.contains(document.activeElement);
        if ( before ) before.node.replaceWith(group.node);
        else list.append(group.node);
        if ( focused ) root.focus({ preventScroll: true });
        groups.set(key, group);
        group.render();
        return group;
    };

    const valueGroups = () => [...groups.values()].filter(group => ! group.isRange);

    const settle = () => {
        skeleton.hidden = true;
        status.classList.remove('is-loading', 'is-failed');
        status.replaceChildren();
    };

    const reset = () => {
        groups = new Map();
        list.replaceChildren();
        settle();
        addGroup('modified');
    };
    reset();

    /** Another search has other fields and values worth filtering by, so its lists replace the old ones. */
    const startOver = () => {
        if ( expected === searched ) return;
        searched = expected;
        const focused = list.contains(document.activeElement);
        reset();
        // Ranges aren't asked for, so the counts may leave them out.
        for ( const key of Object.keys(filters) ) {
            if ( isRange(typeOf(key)) && ! groups.has(key) ) addGroup(key);
        }
        if ( focused ) root.focus({ preventScroll: true });
    };

    return {
        root,
        typeOf,
        /** @param {string} search - Says what is counted next, apart from the filters */
        expect (search) {
            expected = search;
        },
        setFilters (next) {
            filters = next;
            for ( const group of groups.values() ) group.render();
        },
        /** Starts over, for another folder. */
        reset,
        /** As it opens: leaves out what the last counts found nothing of. */
        tidy () {
            for ( const [key, group] of groups ) {
                if ( group.isRange ) continue;
                if ( group.isEmpty() ) {
                    group.node.remove();
                    groups.delete(key);
                } else {
                    group.tidy();
                }
            }
        },
        /** The filters whose values have to be counted, whatever else is. */
        needed () {
            const shown = expected === searched ? [...groups.keys()] : Object.keys(filters);
            return [...new Set([...ALWAYS_ASKED, ...shown.filter(key => ! isRange(typeOf(key)))])];
        },
        /** The numbers on screen are of another search until new ones come. */
        setLoading () {
            const known = valueGroups();
            for ( const group of known ) group.setLoading(true);
            settle();
            if ( known.length > 0 ) return;
            skeleton.hidden = false;
            status.classList.add('is-loading');
            status.textContent = t('library_filters_loading');
        },
        /** @param {{ name: string, type: string, values?: { value: string, count: number }[] }[]} fields */
        land (fields) {
            startOver();
            // The type of file comes before what is in its details.
            const ordered = [...fields].sort((a, b) => (b.name === 'kind') - (a.name === 'kind'));
            for ( const { name, type, values } of ordered ) {
                let group = groups.get(name);
                // Without a value among the matches its type isn't known.
                const isKnown = isRange(type) || values?.length > 0;
                if ( ! group && ! isKnown ) continue;
                const isOther = isKnown && controlOf(type) !== controlOf(typeOf(name));
                // What is chosen fits any list of values, but a range only its own control.
                const canChange = ! filters[name] || ! (isRange(typeOf(name)) || isRange(type));
                if ( ! group || (isOther && canChange) ) {
                    if ( canChange ) types.set(name, type);
                    group = addGroup(name);
                }
                if ( group.isRange ) continue;
                // Picked from while it held other values.
                if ( isRange(type) ) group.dropCounts();
                else group.land(values ?? []);
                group.setLoading(false);
            }
            if ( valueGroups().length > 0 ) settle();
        },
        /**
         * @param {string[]} names - What couldn't be counted
         * @param {boolean} failed - There was no answer at all
         */
        setUncounted (names, failed) {
            startOver();
            settle();
            for ( const name of names ) {
                const group = groups.get(name) ?? addGroup(name);
                group.dropCounts();
                group.setLoading(false);
            }
            if ( ! failed ) return;
            status.classList.add('is-failed');
            status.append(
                el('span', { text: t('library_counts_failed') }),
                el('button', { type: 'button', class: 'library-link-btn', text: t('retry'), on: { click: () => {
                    root.focus({ preventScroll: true });
                    onRetry();
                } } }),
            );
        },
    };
};
