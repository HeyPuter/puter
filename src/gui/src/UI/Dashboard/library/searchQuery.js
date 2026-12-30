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

import { isHiddenName } from '../hiddenFiles.js';
import { fieldLabel, formatDay, formatValue } from './fields.js';
import { t } from './dom.js';

/**
 * What is filtered on: any of `values`, or between `from` and `to` (both
 * included). Keyed by field name, or `kind` or `modified` for the file itself.
 *
 * @typedef {{ values?: (string|number|boolean)[], from?: string, to?: string }} Filter
 * @typedef {Record<string, Filter>} Filters
 */

/** The kinds a file can be, in the order the filter lists them. */
export const KINDS = ['folder', 'image', 'video', 'audio', 'pdf', 'document', 'spreadsheet', 'presentation', 'text', 'code', 'archive', 'other'];

/** @returns {string} Plain text */
export const kindLabel = (kind) => (KINDS.includes(kind) ? t(`library_kind_${kind}`) : String(kind));

/** @returns {string} What a filter is called, as plain text */
export const filterLabel = (key) => (key === 'kind' ? t('type') : key === 'modified' ? t('modified') : fieldLabel(key));

const isSet = (filter) => !! (filter?.values?.length || filter?.from || filter?.to);

/** @param {Filters} filters */
export const hasFilters = (filters) => Object.values(filters).some(isSet);

/** `filters` without the ones that filter nothing. */
const pruned = (filters) => Object.fromEntries(Object.entries(filters).filter(([, filter]) => isSet(filter)));

/** Adds a value to a filter, or takes it out. */
export const toggleValue = (filters, key, value) => {
    const values = filters[key]?.values ?? [];
    return pruned({
        ...filters,
        [key]: { values: values.includes(value) ? values.filter(other => other !== value) : [...values, value] },
    });
};

/** Sets one end of a range, in place of any values; an empty string leaves it open. */
export const setRangeEnd = (filters, key, end, value) => {
    const { from, to } = filters[key] ?? {};
    return pruned({ ...filters, [key]: { from, to, [end]: value } });
};

export const removeFilter = (filters, key) => pruned({ ...filters, [key]: {} });

/** The first or last moment of a `YYYY-MM-DD` day, here. */
const momentOf = (day, end) => {
    const date = new Date(`${day}T${end === 'to' ? '23:59:59.999' : '00:00:00'}`);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

/**
 * Filters as the search takes them.
 *
 * @param {Filters} filters
 * @param {(name: string) => string} [typeOf] - A field's type
 * @returns {Object}
 */
export const toWhere = (filters, typeOf = () => 'text') => {
    const where = {};
    for ( const [key, filter] of Object.entries(filters) ) {
        if ( ! isSet(filter) ) continue;
        if ( filter.values?.length ) {
            where[key] = filter.values;
            continue;
        }
        const range = {};
        for ( const end of ['from', 'to'] ) {
            if ( ! filter[end] ) continue;
            const value = key === 'modified' ? momentOf(filter[end], end)
                : typeOf(key) === 'number' ? Number(filter[end])
                    : filter[end];
            if ( value !== undefined && ! Number.isNaN(value) ) range[end] = value;
        }
        if ( Object.keys(range).length > 0 ) where[key] = range;
    }
    return where;
};

/** What the search can sort by; the listing has other columns. */
const SORT_COLUMNS = ['name', 'modified', 'size'];

/**
 * What to ask the search for, or null when there is nothing to look for.
 *
 * @param {{ query: string, folder: string|null, filters: Filters, typeOf?: (name: string) => string, sortBy?: string, sortOrder?: string }} state -
 *   `folder` null searches everything
 * @returns {Object|null}
 */
export const buildSearch = ({ query, folder, filters, typeOf, sortBy, sortOrder }) => {
    const text = query.trim();
    const where = toWhere(filters, typeOf);
    const filtered = Object.keys(where).length > 0;
    if ( ! text && ! filtered ) return null;
    return {
        query: text,
        ...(folder ? { path: folder } : {}),
        ...(filtered ? { where } : {}),
        ...(sortBy ? { sortBy: SORT_COLUMNS.includes(sortBy) ? sortBy : 'name', sortOrder } : {}),
    };
};

/** As buildSearch, for counting: with nothing to look for it counts every file. */
export const buildCount = ({ query, folder, filters, typeOf }) =>
    buildSearch({ query, folder, filters, typeOf })
        ?? { query: '', ...(folder ? { path: folder } : { where: { isDir: false } }) };

/**
 * The active filters, one per chip.
 *
 * @param {Filters} filters
 * @param {(name: string) => string} [typeOf] - A field's type
 * @returns {{ key: string, value?: string|number|boolean, text: string }[]}
 */
export const filterChips = (filters, typeOf = () => 'text') => {
    const chips = [];
    for ( const [key, filter] of Object.entries(filters) ) {
        if ( ! isSet(filter) ) continue;
        const label = filterLabel(key);
        for ( const value of filter.values ?? [] ) {
            chips.push({
                key,
                value,
                text: `${label}: ${key === 'kind' ? kindLabel(value) : formatValue(value, typeOf(key))}`,
            });
        }
        if ( ! filter.from && ! filter.to ) continue;
        const show = (end) => (key === 'modified' || typeOf(key) === 'date' ? formatDay(end) : end);
        const range = filter.from && filter.to ? 'library_range_between' : filter.from ? 'library_range_from' : 'library_range_until';
        chips.push({ key, text: t(range, { label, from: show(filter.from ?? ''), to: show(filter.to ?? '') }) });
    }
    return chips;
};

/**
 * Where a result is, relative to the folder searched, for its Location.
 *
 * @param {string} filePath
 * @param {{ folder?: string|null, home?: string, homeLabel?: string }} [from]
 * @returns {string}
 */
export const locationOf = (filePath, { folder, home, homeLabel = '' } = {}) => {
    const parent = filePath.slice(0, filePath.lastIndexOf('/'));
    const below = (base) => (parent === base ? '' : parent.startsWith(`${base}/`) ? parent.slice(base.length + 1) : null);
    if ( folder ) {
        const inFolder = below(folder);
        if ( inFolder !== null ) return inFolder || folder.slice(folder.lastIndexOf('/') + 1);
    }
    const inHome = home ? below(home) : null;
    if ( inHome !== null ) return inHome || homeLabel;
    // A shared item's path is /<owner>/<uuid>/…; the uuid tells no one anything.
    return parent.split('/').filter(part => part && ! /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(part)).join('/');
};

/** Whether a result, or a folder it is in, is hidden. */
export const isHiddenResult = (filePath) => filePath.split('/').some(isHiddenName);
