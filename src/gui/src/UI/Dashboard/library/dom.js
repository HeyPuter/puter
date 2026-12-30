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

/**
 * Translated plain text, for textContent and attributes.
 *
 * @param {string} key
 * @param {Record<string, unknown>} [vars]
 * @returns {string}
 */
export const t = (key, vars) => i18n(key, vars ?? [], false);

/**
 * Builds an element. Text and attributes are set as they are, never parsed as
 * HTML, so file names and values are safe here.
 *
 * @param {string} tag
 * @param {Object} [props] - `text`, `icon` (one of our own SVG strings), `on`
 *   (event handlers); `true`/`false` set or leave out an attribute; anything
 *   else is an attribute
 * @param {Array<Node|string|null|false|undefined>} [children]
 * @returns {HTMLElement}
 */
export const el = (tag, { text, icon, on, ...attributes } = {}, children = []) => {
    const node = document.createElement(tag);
    for ( const [name, value] of Object.entries(attributes) ) {
        if ( value === undefined || value === null || value === false ) continue;
        node.setAttribute(name, value === true ? '' : String(value));
    }
    if ( icon ) node.innerHTML = icon;
    if ( text !== undefined && text !== null ) node.append(String(text));
    for ( const [event, handler] of Object.entries(on ?? {}) ) node.addEventListener(event, handler);
    node.append(...children.filter(child => child !== null && child !== undefined && child !== false));
    return node;
};

/**
 * The file or folder a row in the listing stands for.
 *
 * @param {HTMLElement} row
 * @returns {{ uid: string, path: string, name: string, isDir: boolean, values?: Object }} `values`: its details, where it was listed with them
 */
export const itemOfRow = (row) => ({
    uid: row.getAttribute('data-uid'),
    path: row.getAttribute('data-path'),
    name: row.getAttribute('data-name'),
    isDir: row.getAttribute('data-is_dir') === '1',
    values: $(row).data('fsentry')?.customMetadata,
});

/** Turns parts of a form off, whatever controls they get meanwhile, or on again. */
export const setInert = (nodes, inert) => {
    for ( const node of nodes ) node.toggleAttribute('inert', inert);
};

let ids = 0;

/** An id no other element has, to tie a label or description to a control. */
export const uniqueId = (prefix) => `${prefix}-${++ids}`;

/** Dates fire `change` for every digit typed, each a whole date (year 0002). */
const DATE_PAUSE_MS = 800;

/**
 * Calls `commit` when a control has its new value: at once for most, and for a
 * date after a pause or on leaving it.
 *
 * @param {HTMLInputElement|HTMLSelectElement|HTMLTextAreaElement} control
 * @param {() => void} commit
 */
export const onSettled = (control, commit) => {
    let timer = null;
    const settle = () => {
        clearTimeout(timer);
        timer = null;
        commit();
    };
    control.addEventListener('change', () => {
        if ( control.type !== 'date' ) {
            commit();
            return;
        }
        clearTimeout(timer);
        timer = setTimeout(settle, DATE_PAUSE_MS);
    });
    control.addEventListener('blur', () => {
        if ( timer !== null ) settle();
    });
};

/**
 * @param {string} text - Plain text
 * @param {'primary'|'quiet'|'danger'} type
 * @param {() => void} onClick
 * @returns {HTMLButtonElement}
 */
export const dialogButton = (text, type, onClick) =>
    el('button', { type: 'button', class: `dashboard-dialog-btn dashboard-dialog-btn-${type}`, text, on: { click: onClick } });
