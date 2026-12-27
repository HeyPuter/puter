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

import { createHash } from 'node:crypto';
import type {
    LineageNode,
    MetadataValue,
} from '../../stores/fileMetadata/types.js';
import type { SearchDoc, SearchTerm } from '../../stores/fileSearch/types.js';
import { fileKind } from './fileKind.js';
import {
    nameKey,
    nameWords,
    splitWords,
    termLabel,
    termValue,
} from './normalise.js';

/** Raise it when the same entry should index differently: checks redo the rest. */
const DOC_VERSION = 4;
/** Fits the `words` column at the most bytes a character takes, 3. */
const MAX_WORDS_LENGTH = 18_000;
const MAX_VALUE_TERMS = 1200;

/**
 * What the values people set may take up of the above. The rest is kept for the
 * name; what the file itself says comes last, and is dropped past the caps.
 */
export const MAX_SET_WORDS_LENGTH = 15_000;
export const MAX_SET_VALUES = 1000;

const addTerm = (
    field: string,
    raw: string | number | boolean,
    terms: Map<string, SearchTerm>,
): void => {
    const value = termValue(raw);
    const key = `${field}\0${value}`;
    if (value === '' || terms.has(key)) return;
    terms.set(key, { field, value, label: termLabel(raw) });
};

/** Adds what the `fields` of `values` are found by to `words` and `terms`. */
const addValues = (
    values: Record<string, MetadataValue | null>,
    fields: string[],
    words: Set<string>,
    terms: Map<string, SearchTerm>,
): void => {
    for (const field of fields.toSorted()) {
        const value = values[field] ?? [];
        for (const item of Array.isArray(value) ? value : [value]) {
            addTerm(field, item, terms);
            if (typeof item !== 'string') continue;
            for (const word of splitWords(item)) words.add(word);
        }
    }
};

/** As many of `words`, in order, as fit in `length` with spaces around each. */
const wordsWithin = (words: Iterable<string>, length: number): string[] => {
    const kept: string[] = [];
    let used = 1;
    for (const word of words) {
        used += word.length + 1;
        if (used > length) break;
        kept.push(word);
    }
    return kept;
};

/** Whether an entry with these values set can be found by all of them. */
export const fitsSearchDoc = (
    values: Record<string, MetadataValue | null>,
): boolean => {
    const words = new Set<string>();
    const terms = new Map<string, SearchTerm>();
    addValues(values, Object.keys(values), words, terms);
    return (
        terms.size <= MAX_SET_VALUES &&
        wordsWithin(words, MAX_SET_WORDS_LENGTH).length === words.size
    );
};

/**
 * The indexed form of `entry`, whose fields read as `values`; `embedded` names
 * those that come from the file itself.
 */
export const buildSearchDoc = (
    entry: LineageNode,
    parentId: number,
    revision: number,
    {
        values,
        embedded,
    }: { values: Record<string, MetadataValue>; embedded: string[] },
): SearchDoc => {
    const kind = fileKind(entry);
    const words = new Set(nameWords(entry.name));
    const terms = new Map<string, SearchTerm>();
    addTerm('kind', kind, terms);
    const fromFile = new Set(embedded);
    const set = Object.keys(values).filter((field) => !fromFile.has(field));
    addValues(values, set, words, terms);
    addValues(values, [...fromFile], words, terms);
    const doc = {
        entryId: entry.id,
        userId: entry.userId,
        parentId,
        isDir: entry.isDir,
        kind,
        size: entry.isDir ? 0 : entry.size,
        nameKey: nameKey(entry.name),
        words: ` ${wordsWithin(words, MAX_WORDS_LENGTH).join(' ')} `,
        revision,
        terms: [...terms.values()].slice(0, MAX_VALUE_TERMS),
    };
    const hash = createHash('sha1')
        .update(JSON.stringify(doc))
        .digest('base64url');
    return {
        ...doc,
        modified: entry.modified,
        digest: `${DOC_VERSION}.${hash}`,
    };
};

/** Whether a stored doc was built the way they are now. */
export const isCurrentDigest = (digest: string): boolean =>
    digest.startsWith(`${DOC_VERSION}.`);
