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

/** The fields' own names, such as `assetId`, and what people read and type for them. */

const MAX_NAME_LENGTH = 64;
/** Names a search takes for the file itself, and those a picture is measured for. */
const TAKEN = ['name', 'kind', 'modified', 'size', 'isdir', 'width', 'height'];
/** Words written in capitals. */
const CAPITALS = ['id', 'url', 'gps', 'iso', 'isbn', 'issn', 'doi', 'dpi', 'pdf', 'sku'];
/** Latin letters that aren't another letter with an accent. */
const LETTERS = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ı: 'i' };

/** The words of a label, or of a name that joins them. */
const wordsOf = (text) => text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);

/**
 * A field's name as words: "Asset ID" for `assetId`.
 *
 * @param {string} name
 * @returns {string}
 */
export const labelOfName = (name) => {
    // A photo's own `IDNumber` is stored as `iDNumber`.
    const words = wordsOf(name.replace(/^[a-z][A-Z]+(?=[A-Z][a-z]|[^A-Za-z]|$)/, start => start.toUpperCase()));
    return words.map((word, i) => {
        const lower = word.toLowerCase();
        if ( CAPITALS.includes(lower) ) return lower.toUpperCase();
        if ( /^[A-Z]+$/.test(word) ) return word;
        return i === 0 ? lower[0].toUpperCase() + lower.slice(1) : lower;
    }).join(' ');
};

/**
 * The name to store what someone typed under: `assetId` for "Asset ID".
 *
 * @param {string} label
 * @returns {{ name: string } | { problem: string }} `problem` is a translation key
 */
export const nameOfLabel = (label) => {
    const plain = label.normalize('NFKD')
        .replace(/[\p{M}'’ʼ]/gu, '')
        .replace(/[ßæœøłđðþı]/giu, letter => LETTERS[letter.toLowerCase()]);
    if ( plain.trim() === '' ) return { problem: 'library_name_missing' };
    const words = wordsOf(plain);
    // Dropping letters it can't store could give two labels one name.
    if ( words.length === 0 || /[^\p{ASCII}]/u.test(plain.replace(/[^\p{L}\p{N}]/gu, '')) ) return { problem: 'library_name_letters' };
    if ( /^\d/.test(words[0]) ) return { problem: 'library_name_start' };
    const name = words.map((word, i) => {
        const lower = word.toLowerCase();
        if ( i === 0 ) return lower;
        // A capital can't mark where a number starts.
        return /^\d/.test(word) ? `_${lower}` : lower[0].toUpperCase() + lower.slice(1);
    }).join('');
    if ( name.length > MAX_NAME_LENGTH ) return { problem: 'library_name_long' };
    if ( TAKEN.includes(name.toLowerCase()) ) return { problem: 'library_name_taken' };
    return { name };
};

/** The same for names people would take for one: `assetId`, `AssetID` and `asset_id`. */
export const keyOfName = (name) => name.replace(/[_-]/g, '').toLowerCase();

/**
 * The field someone means: one of `fields` where the typed name, or what it is
 * shown as, says so, and otherwise a new one.
 *
 * @param {string} label
 * @param {{ name: string, type: string, label: string }[]} fields - Of several that fit, the first is meant
 * @returns {{ field: { name: string, type: string } } | { problem: string }}
 */
export const fieldForLabel = (label, fields) => {
    const typed = label.trim();
    const { name, problem } = nameOfLabel(typed);
    const field = fields.find(other => other.name === typed)
        ?? fields.find(other => other.name === name)
        ?? fields.find(other => other.label.toLowerCase() === typed.toLowerCase())
        ?? (name && fields.find(other => keyOfName(other.name) === keyOfName(name)));
    if ( field && ! TAKEN.includes(field.name) ) return { field };
    return problem ? { problem } : { field: { name, type: 'text' } };
};
