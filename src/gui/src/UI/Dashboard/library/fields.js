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

import { intlLocale } from '../../../i18n/intlLocale.js';
import { t } from './dom.js';
import { labelOfName } from './fieldNames.js';

/**
 * A field and what it holds: `text`, `number`, `date`, `boolean` or `list`.
 *
 * @typedef {{ name: string, type: string }} Field
 */

/** The fields that hold one type of value on every file. Any other holds what it is given. */
export const STANDARD_FIELDS = {
    title: 'text',
    description: 'text',
    tags: 'list',
    creator: 'text',
    credit: 'text',
    copyright: 'text',
    dateTaken: 'date',
    camera: 'text',
    city: 'text',
    region: 'text',
    country: 'text',
    width: 'number',
    height: 'number',
};

/** Facts about the picture, not for people to set. */
export const MEASURED_FIELDS = ['width', 'height'];

/** The standard fields that say something about any file or folder. */
const GENERAL_FIELDS = ['title', 'description', 'tags'];

export const MAX_TAG_LENGTH = 128;
export const MAX_TEXT_LENGTH = 2000;

export const isStandard = (name) => Object.hasOwn(STANDARD_FIELDS, name);

/** What a file has in a field, or undefined. */
export const valueIn = (values, name) => (Object.hasOwn(values, name) ? values[name] : undefined);

/**
 * Whether a field's value has a change to it in it.
 *
 * @param {unknown} value
 * @param {unknown} change - As it is sent: a value, null to clear, or tags to `add` or `remove`
 */
export const hasChange = (value, change) => {
    if ( change === null || typeof change !== 'object' ) return (value ?? null) === change;
    const { add = [], remove = [] } = Array.isArray(change) ? { add: change } : change;
    const items = Array.isArray(value) ? value : [];
    return add.every(item => items.includes(item)) && ! remove.some(item => items.includes(item));
};

/** Whether a change edits a list, where others replace the value there is. */
export const isTagEdit = change => change !== null && typeof change === 'object' && ! Array.isArray(change);

/**
 * Two changes to a field as one.
 *
 * @param {unknown} first - None if undefined
 * @param {unknown} then
 */
export const bothChanges = (first, then) => {
    if ( ! isTagEdit(then) || first === undefined ) return then;
    const { add = [], remove = [] } = then;
    const others = (items = []) => items.filter(item => ! add.includes(item) && ! remove.includes(item));
    if ( isTagEdit(first) ) return { add: [...others(first.add), ...add], remove: [...others(first.remove), ...remove] };
    return [...others(Array.isArray(first) ? first : []), ...add];
};

const isDay = (value) => {
    if ( ! /^\d{4}-\d{2}-\d{2}$/.test(value) ) return false;
    const day = new Date(`${value}T00:00:00Z`);
    return ! Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
};

const typeOfValue = (value) => {
    if ( Array.isArray(value) ) return 'list';
    if ( typeof value === 'number' || typeof value === 'boolean' ) return typeof value;
    return isDay(value) ? 'date' : 'text';
};

/** Whether the control for one type of value can show `value`. */
export const fitsType = (type, value) => {
    if ( value === undefined ) return true;
    const typeNow = typeOfValue(value);
    return typeNow === type || (['text', 'number'].includes(type) && ['text', 'number', 'date'].includes(typeNow));
};

/** The standard fields people can fill in, on a picture or anything else. */
export const fieldsToFill = (isPicture) => (isPicture
    ? Object.keys(STANDARD_FIELDS).filter(name => ! MEASURED_FIELDS.includes(name))
    : GENERAL_FIELDS);

/**
 * The fields to list for a file: standard ones it has or that are `offered`,
 * then its own.
 *
 * @param {Object} values
 * @param {string[]} [offered]
 * @returns {Field[]}
 */
export const fieldsToShow = (values, offered = []) => [
    ...Object.entries(STANDARD_FIELDS)
        .filter(([name]) => offered.includes(name) || Object.hasOwn(values, name))
        .map(([name, type]) => ({ name, type })),
    ...Object.keys(values)
        .filter(name => ! isStandard(name))
        .map(name => ({ name, type: typeOfValue(values[name]) }))
        .sort((a, b) => fieldLabel(a.name).localeCompare(fieldLabel(b.name))),
];

/**
 * @param {string} name
 * @returns {string} Plain text
 */
export const fieldLabel = (name) => (isStandard(name) ? t(`library_field_${name}`) : labelOfName(name));

/** A `YYYY-MM-DD` date in the reader's format; anything else as it is. */
export const formatDay = (value) => {
    const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) ?? [];
    if ( ! year ) return String(value);
    const date = new Date(Number(year), Number(month) - 1, Number(day));
    try {
        return date.toLocaleDateString(intlLocale(window.locale ?? 'en'), { year: 'numeric', month: 'short', day: 'numeric' });
    } catch {
        return date.toLocaleDateString();
    }
};

/**
 * @param {string|number|boolean|string[]|null|undefined} value
 * @param {string} type
 * @returns {string} Plain text, empty for no value
 */
export const formatValue = (value, type) => {
    if ( value === null || value === undefined ) return '';
    if ( Array.isArray(value) ) return value.join(', ');
    if ( typeof value === 'boolean' ) return t(value ? 'yes' : 'no');
    return type === 'date' ? formatDay(value) : String(value);
};
