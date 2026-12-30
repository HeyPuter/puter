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

import { el, t, uniqueId } from './dom.js';
import { createFieldControl, createTagInput, suggestIn } from './fieldControls.js';
import { fieldForLabel } from './fieldNames.js';

/**
 * A name and a value to give a field. The name can be one the library has
 * already, suggested while typing, whose kind of value it then takes.
 *
 * @param {Object} opts
 * @param {ReturnType<import('./fieldSuggestions.js').createFieldSuggestions>} opts.suggestions
 * @param {(name: string) => string|null} opts.refuse - Why a field can't be named here, as plain text
 * @param {HTMLElement} [opts.action] - What to do with the value, shown before it
 */
export const createFieldDraft = ({ suggestions, refuse, action }) => {
    let field = { name: '', type: 'text' };
    let editor = null;
    let valueShown = true;

    const part = (label) => {
        const id = uniqueId('library-draft');
        const error = el('p', { class: 'library-field-error', role: 'alert', id: `${id}-error` });
        const slot = el('div', { class: 'library-draft-control' });
        const node = el('div', { class: 'dashboard-form-field' }, [
            el('label', { class: 'dashboard-form-label', for: id, text: t(label) }),
            slot,
            error,
        ]);
        return { id, node, slot, error };
    };
    const namePart = part('library_name');
    const valuePart = part('library_value');

    const nameBox = el('input', { id: namePart.id, type: 'text', class: 'library-input', autocomplete: 'off', maxlength: 100, 'aria-describedby': namePart.error.id });
    namePart.slot.append(nameBox, suggestIn(nameBox, async (typed, isWanted) => {
        await suggestions.findNames(typed, isWanted);
        update();
        return suggestions.known()
            .filter(({ name }) => refuse(name) === null)
            .map(({ label }) => label)
            .sort((a, b) => a.localeCompare(b));
    }));

    const showProblem = ({ error }, control, text) => {
        error.textContent = text;
        control.setAttribute('aria-invalid', String(text !== ''));
        if ( text ) control.focus();
    };

    /** Gives the value the control its field takes, with what was typed so far. */
    const useField = (next) => {
        const same = editor !== null && next.type === field.type && (next.name === 'description') === (field.name === 'description');
        field = next;
        if ( same ) return;
        const before = editor;
        const opts = { id: valuePart.id, suggest: async (typed, isWanted) => (field.name ? await suggestions.values(field.name, typed, isWanted) : []) };
        const sayWhy = (text) => {
            valuePart.error.textContent = text;
        };
        editor = field.type === 'list' ? createTagInput({ ...opts, onProblem: sayWhy }) : createFieldControl(field, opts);
        editor.control.setAttribute('aria-describedby', valuePart.error.id);
        editor.node.hidden = ! valueShown;
        if ( ! before ) {
            valuePart.slot.append(...[action, editor.node].filter(Boolean));
            return;
        }
        const focused = before.control === document.activeElement;
        editor.control.value = before.control.value;
        before.node.replaceWith(editor.node);
        if ( focused ) editor.control.focus();
    };
    const named = () => fieldForLabel(nameBox.value, suggestions.known());
    const update = () => useField(named().field ?? { name: '', type: 'text' });

    nameBox.addEventListener('input', () => {
        showProblem(namePart, nameBox, '');
        update();
    });
    update();

    return {
        nodes: [namePart.node, valuePart.node],
        focus: () => nameBox.focus(),
        /** Shows or hides the control for the value. */
        toggleValue: (shown) => {
            valueShown = shown;
            editor.node.hidden = ! shown;
        },
        /** Whether the name is for a field that isn't known, so far. `waitForName` finds out. */
        isNew () {
            const { field: meant } = named();
            return meant !== undefined && ! suggestions.known().some(({ name }) => name === meant.name);
        },
        waitForName: () => suggestions.waitForName(nameBox.value),
        /**
         * What was filled in, or null with the reason on screen.
         *
         * @param {{ needsValue?: boolean }} [options]
         * @returns {{ field: import('./fields.js').Field, value?: unknown }|null}
         */
        read ({ needsValue = true } = {}) {
            showProblem(valuePart, editor.control, '');
            update();
            const { problem } = named();
            const why = problem ? t(problem, { name: nameBox.value.trim() }) : refuse(field.name);
            showProblem(namePart, nameBox, why ?? '');
            if ( why ) return null;
            if ( ! needsValue ) return { field };
            const value = editor.value();
            if ( valuePart.error.textContent ) {
                editor.control.focus();
                return null;
            }
            const missing = value === undefined || value === null || value.length === 0;
            showProblem(valuePart, editor.control, missing ? t('library_value_missing') : '');
            return missing ? null : { field, value };
        },
    };
};
