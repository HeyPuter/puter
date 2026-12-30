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

import type {
    MetadataFieldType,
    MetadataValue,
} from '../../stores/fileMetadata/types.js';

/** What any field may be called. */
export const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;

/** Fields that hold one type of value on every file; any other holds any. */
export const STANDARD_FIELDS: Readonly<Record<string, MetadataFieldType>> = {
    title: 'text',
    description: 'text',
    tags: 'tags',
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

export const isCalendarDate = (value: string): boolean => {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return (
        !Number.isNaN(date.getTime()) &&
        date.toISOString().slice(0, 10) === value
    );
};

/** A value found in a file as a field of `type`, or null if it isn't one. */
export const coerceEmbedded = (
    value: MetadataValue,
    type: MetadataFieldType,
): MetadataValue | null => {
    if (type === 'tags') {
        const list = (Array.isArray(value) ? value : [String(value)])
            .map((item) => item.trim())
            .filter(Boolean);
        return list.length > 0 ? [...new Set(list)] : null;
    }
    const text = (
        Array.isArray(value) ? value.join(', ') : String(value)
    ).trim();
    if (text === '') return null;
    switch (type) {
        case 'number': {
            const number = Number(text);
            return Number.isFinite(number) ? number : null;
        }
        case 'date': {
            const date = text.slice(0, 10).replaceAll(':', '-');
            return isCalendarDate(date) ? date : null;
        }
        default:
            return text;
    }
};
