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

import { HttpError } from '../../core/http/HttpError.js';
import { isRecord } from '../../core/http/requestBody.js';
import type {
    CustomMetadata,
    EmbeddedMetadata,
    FileMetadataRow,
    MetadataValue,
    MetadataWrite,
} from '../../stores/fileMetadata/types.js';
import {
    fitsSearchDoc,
    MAX_SET_VALUES,
    MAX_SET_WORDS_LENGTH,
} from '../fileSearch/searchDoc.js';
import { effectiveMetadata } from './effectiveMetadata.js';
import {
    coerceEmbedded,
    FIELD_NAME,
    isCalendarDate,
    STANDARD_FIELDS,
} from './standardFields.js';

const BYTES_PER_UNIT = 1024;
const MAX_FIELDS = 100;
const MAX_CUSTOM_BYTES = 32 * 1024;
/**
 * What the items of one call may hold after it, all together: their index rows
 * are written anew, however little of an item changes.
 */
const MAX_CALL_VALUES = 25_000;
const MAX_CALL_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_LENGTH = 2000;
const MAX_LIST_ITEMS = 200;
const MAX_LIST_ITEM_LENGTH = 128;
/** Cleared fields kept in case the file turns out to have them. */
const MAX_EARLY_NULLS = 100;
/** What is kept of the fields a file has besides the standard ones. */
const MAX_EMBEDDED_OTHERS = 30;
const MAX_EMBEDDED_OTHERS_BYTES = 32 * 1024;

/** Search filters use these for the file itself. */
const RESERVED_NAMES = new Set(['name', 'kind', 'modified', 'size', 'isDir']);

/** One field's change: a new value, null to clear, or an edit of its list. */
export type MetadataChange =
    | { value: MetadataValue | null }
    | { add: string[]; remove: string[] };

const invalid = (field: string, why: string): HttpError =>
    new HttpError(400, `\`${field}\` ${why}`, {
        legacyCode: 'invalid_metadata',
        fields: { field },
    });

const tooLarge = (limits: string): HttpError =>
    new HttpError(400, `An item holds at most ${limits}`, {
        legacyCode: 'metadata_too_large',
    });

const bytesOf = (value: unknown): number =>
    Buffer.byteLength(JSON.stringify(value));

/** What storing an entry's metadata is charged as: one per started KB. */
export const metadataWriteUnits = ({
    custom,
    embedded,
}: Pick<MetadataWrite, 'custom' | 'embedded'>): number =>
    Math.ceil(
        (bytesOf(custom) + (embedded ? bytesOf(embedded) : 0)) / BYTES_PER_UNIT,
    );

const isUsableName = (name: string): boolean =>
    FIELD_NAME.test(name) && !RESERVED_NAMES.has(name);

const parseList = (field: string, raw: unknown): string[] => {
    if (!Array.isArray(raw)) throw invalid(field, 'must be a list of strings');
    const items = new Set<string>();
    for (const item of raw) {
        if (typeof item !== 'string') {
            throw invalid(field, 'must be a list of strings');
        }
        const text = item.trim();
        if (text.length > MAX_LIST_ITEM_LENGTH) {
            throw invalid(
                field,
                `has an item over ${MAX_LIST_ITEM_LENGTH} characters`,
            );
        }
        if (text) items.add(text);
    }
    if (items.size > MAX_LIST_ITEMS) {
        throw invalid(field, `has over ${MAX_LIST_ITEMS} items`);
    }
    return [...items];
};

const parseValue = (field: string, raw: unknown): MetadataValue | null => {
    if (raw === null) return null;
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'number') {
        if (Number.isFinite(raw)) return raw;
        throw invalid(field, 'must be a finite number');
    }
    if (typeof raw === 'string') {
        if (raw.length > MAX_TEXT_LENGTH) {
            throw invalid(field, `is over ${MAX_TEXT_LENGTH} characters`);
        }
        return raw.trim() === '' ? null : raw;
    }
    if (Array.isArray(raw)) {
        const list = parseList(field, raw);
        return list.length > 0 ? list : null;
    }
    throw invalid(field, 'has an unsupported value');
};

/** `changes` from a request, checked for all but a standard field's type. */
export const parseMetadataChanges = (
    raw: unknown,
): Map<string, MetadataChange> => {
    if (!isRecord(raw) || Object.keys(raw).length === 0) {
        throw new HttpError(400, '`changes` must name at least one field', {
            legacyCode: 'invalid_metadata',
        });
    }
    const changes = new Map<string, MetadataChange>();
    for (const [field, value] of Object.entries(raw)) {
        if (!isUsableName(field)) {
            throw invalid(field.slice(0, 64), 'is not a usable field name');
        }
        if (value === undefined) continue;
        if (!isRecord(value)) {
            changes.set(field, { value: parseValue(field, value) });
            continue;
        }
        const { add = [], remove = [], ...rest } = value;
        if (Object.keys(rest).length > 0 || Object.keys(value).length === 0) {
            throw invalid(field, 'takes only `add` and `remove`');
        }
        changes.set(field, {
            add: parseList(field, add),
            remove: parseList(field, remove),
        });
    }
    if (changes.size > MAX_FIELDS) {
        throw new HttpError(400, `Over ${MAX_FIELDS} fields in one change`, {
            legacyCode: 'invalid_metadata',
        });
    }
    return changes;
};

/**
 * Refuses a call after which its items hold too much in all, `held` being what
 * each has then, or what every one of `items` has.
 */
export const assertCallFits = (
    held: Iterable<Record<string, MetadataValue | null>>,
    items = 1,
): void => {
    let count = 0;
    let bytes = 0;
    for (const values of held) {
        for (const value of Object.values(values)) {
            count += Array.isArray(value) ? value.length : 1;
        }
        bytes += bytesOf(values);
        if (count * items > MAX_CALL_VALUES || bytes * items > MAX_CALL_BYTES) {
            throw new HttpError(
                400,
                `The items of one call can hold at most ${MAX_CALL_VALUES} values and ${MAX_CALL_BYTES / 1024 / 1024} MB together; name fewer items`,
                { legacyCode: 'metadata_too_large' },
            );
        }
    }
};

/** The same before any item is read: each will hold at least what is set. */
export const assertChangesFitCall = (
    changes: ReadonlyMap<string, MetadataChange>,
    items: number,
): void => {
    const added = [...changes]
        .map(([field, change]) => [
            field,
            'value' in change ? change.value : change.add,
        ])
        .filter(([, value]) => value !== null);
    assertCallFits([Object.fromEntries(added)], items);
};

/** Holds a standard field to its type. */
const assertFits = (field: string, value: MetadataValue): void => {
    if (!Object.hasOwn(STANDARD_FIELDS, field)) return;
    switch (STANDARD_FIELDS[field]) {
        case 'number':
            if (typeof value === 'number') return;
            throw invalid(field, 'must be a number');
        case 'tags':
            if (Array.isArray(value)) return;
            throw invalid(field, 'must be a list of strings');
        case 'date':
            if (typeof value === 'string' && isCalendarDate(value)) return;
            throw invalid(field, 'must be a date as YYYY-MM-DD');
        case 'text':
            if (typeof value === 'string') return;
            throw invalid(field, 'must be text');
    }
};

/**
 * `custom` with a null only where `embedded` has a value for it to hide. If the
 * file is still to be read, the latest others stay for what it may turn up.
 */
export const withoutIdleNulls = (
    custom: CustomMetadata,
    embedded: EmbeddedMetadata | null,
    { isUnread = false }: { isUnread?: boolean } = {},
): CustomMetadata => {
    const idle = Object.keys(custom).filter(
        (field) =>
            custom[field] === null &&
            !Object.hasOwn(embedded?.fields ?? {}, field),
    );
    const dropped = new Set(isUnread ? idle.slice(0, -MAX_EARLY_NULLS) : idle);
    return Object.fromEntries(
        Object.entries(custom).filter(([field]) => !dropped.has(field)),
    );
};

/**
 * What people have set on an entry holding `row` once `changes` are applied,
 * with a null for every field they cleared.
 */
export const applyMetadataChanges = (
    changes: ReadonlyMap<string, MetadataChange>,
    row: Pick<FileMetadataRow, 'custom' | 'embedded'> | null,
): CustomMetadata => {
    const { values: effective } = effectiveMetadata(row);
    const next = new Map(Object.entries(row?.custom ?? {}));
    for (const [field, change] of changes) {
        let value: MetadataValue | null;
        if ('value' in change) {
            value = change.value;
        } else {
            const current = Object.hasOwn(effective, field)
                ? effective[field]
                : [];
            const list = typeof current === 'string' ? [current] : current;
            if (!Array.isArray(list)) throw invalid(field, 'is not a list');
            const edited = new Set(list);
            for (const item of change.remove) edited.delete(item);
            for (const item of change.add) edited.add(item);
            // Unchanged: the value goes on coming from wherever it does.
            if (
                edited.size === list.length &&
                list.every((item) => edited.has(item))
            ) {
                continue;
            }
            value = parseValue(field, [...edited]);
        }
        if (value !== null) assertFits(field, value);
        // Last, as `withoutIdleNulls` keeps the latest.
        next.delete(field);
        next.set(field, value);
    }
    const result = Object.fromEntries(next);
    const { values: set } = effectiveMetadata({
        custom: result,
        embedded: null,
    });
    if (
        Object.keys(set).length > MAX_FIELDS ||
        bytesOf(set) > MAX_CUSTOM_BYTES
    ) {
        throw tooLarge(
            `${MAX_FIELDS} fields and ${MAX_CUSTOM_BYTES / 1024} KB of values`,
        );
    }
    if (!fitsSearchDoc(set)) {
        throw tooLarge(
            `${MAX_SET_VALUES} values and about ${MAX_SET_WORDS_LENGTH} characters of different words`,
        );
    }
    return result;
};

/**
 * What was read out of a file, cut to what is stored: standard fields as their
 * type, then the first others with a usable name, as the type they came in.
 */
export const boundEmbedded = ({
    fields: found,
    gps,
}: EmbeddedMetadata): EmbeddedMetadata => {
    const fields: Record<string, MetadataValue> = {};
    for (const [name, type] of Object.entries(STANDARD_FIELDS)) {
        if (!Object.hasOwn(found, name)) continue;
        const value = coerceEmbedded(found[name], type);
        if (value !== null) fields[name] = boundValue(value);
    }
    let left = MAX_EMBEDDED_OTHERS;
    let bytes = MAX_EMBEDDED_OTHERS_BYTES;
    for (const [name, raw] of Object.entries(found)) {
        if (left === 0) break;
        if (Object.hasOwn(STANDARD_FIELDS, name) || !isUsableName(name)) {
            continue;
        }
        const own = ownValue(raw);
        if (own === null) continue;
        const value = boundValue(own);
        const size = bytesOf([name, value]);
        if (size > bytes) continue;
        fields[name] = value;
        bytes -= size;
        left--;
    }
    return {
        fields,
        ...(gps &&
        Number.isFinite(gps.latitude) &&
        Number.isFinite(gps.longitude)
            ? { gps: { latitude: gps.latitude, longitude: gps.longitude } }
            : {}),
    };
};

/** A value of a field that has no set type, or null if it is empty. */
const ownValue = (value: MetadataValue): MetadataValue | null => {
    if (Array.isArray(value)) return coerceEmbedded(value, 'tags');
    if (typeof value === 'string') return coerceEmbedded(value, 'text');
    return typeof value === 'number' && !Number.isFinite(value) ? null : value;
};

const boundValue = (value: MetadataValue): MetadataValue => {
    if (typeof value === 'string') return value.slice(0, MAX_TEXT_LENGTH);
    if (!Array.isArray(value)) return value;
    return value
        .slice(0, MAX_LIST_ITEMS)
        .map((item) => item.slice(0, MAX_LIST_ITEM_LENGTH));
};
