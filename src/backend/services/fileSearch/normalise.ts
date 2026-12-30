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
import type { SearchValueStart } from '../../stores/fileSearch/FileSearchQueryStore.js';
import { isCalendarDate } from '../fileMetadata/standardFields.js';

/** Width of `fsentry_search_terms.value`. */
const TERM_MAX = 128;
/** Width of `fsentry_search_terms.label`: the longest text a value can be. */
const LABEL_MAX = 2000;
/** Width of `fsentry_search_docs.name_key`. */
const NAME_KEY_MAX = 191;
const HASH_LENGTH = 16;

/**
 * Accents and optional vowel points. Marks that spell a word, such as Indic
 * vowel signs, stay.
 */
const ACCENTS =
    /[\u0300-\u036f\u0591-\u05bd\u05bf\u05c1\u05c2\u05c4\u05c5\u05c7\u064b-\u065f\u0670\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/gu;
/** Apostrophe letters, soft hyphens and zero-width characters. */
const INVISIBLE = /[\u00ad\u02bb\u02bc\u200b-\u200f\u2060\ufeff]/gu;
const SEPARATORS = /[^\p{L}\p{N}\p{M}]+/u;
/**
 * What terms of numbers and of dates start with. Folded text holds no capital
 * letter, so neither ever sorts among text or the other.
 */
const NUMBER = 'N';
const DATE = 'D';
/** Sorts after every character a term can hold. */
const AFTER_ANY = '\u{10FFFF}';

/** Drop what a database text column refuses. */
const storable = (text: string): string =>
    text.replace(/\p{Cs}/gu, '').replace(/\p{Cc}+/gu, ' ');

/** What `shorten` keeps of the start of a longer text. */
const keptStart = (text: string, max: number): string =>
    text
        .slice(0, max - HASH_LENGTH - 1)
        // Never half a character.
        .replace(/[\ud800-\udbff]$/u, '')
        .trimEnd();

/**
 * Folded `text` in at most `max` UTF-16 units. Longer text becomes its start
 * and a hash of the whole, so that only the same text is the same.
 */
const shorten = (text: string, max: number): string => {
    if (text.length <= max) return text;
    const hash = createHash('sha256').update(text).digest('hex');
    return `${keptStart(text, max)} ${hash.slice(0, HASH_LENGTH)}`;
};

const withoutAccents = (text: string): string =>
    storable(text)
        .normalize('NFKD')
        .replace(ACCENTS, '')
        .replace(INVISIBLE, '');

const lower = (text: string): string => text.toLowerCase().replaceAll('ς', 'σ');

/**
 * `text` without case and accents, the same for composed and decomposed input.
 * Letters that are letters of their own (`ə ŋ ł ŧ`) stay.
 */
const fold = (text: string): string => lower(withoutAccents(text));

/** The folded words of `text`, for indexing and for queries alike. */
export const splitWords = (text: string): string[] =>
    fold(text).split(SEPARATORS).filter(Boolean);

/**
 * Whether a query word this long matches anywhere inside a word: `vocation`
 * finds `convocation`. A shorter one matches how words start.
 */
export const matchesInside = (word: string): boolean => [...word].length >= 3;

/**
 * The words of a file name: those of `splitWords`, and where one of them joins
 * several (`WhiteboardPhoto2`) its parts too.
 */
export const nameWords = (name: string): string[] =>
    withoutAccents(name)
        .split(SEPARATORS)
        .filter(Boolean)
        .flatMap((word) => {
            const parts = word
                .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
                .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
                .replace(/(\p{L})(\p{N})/gu, '$1 $2')
                .replace(/(\p{N})(\p{L})/gu, '$1 $2')
                .split(' ');
            return parts.length > 1 ? [word, ...parts] : [word];
        })
        .map(lower);

/** What names sort by. */
export const nameKey = (name: string): string =>
    shorten(fold(name), NAME_KEY_MAX);

/** A double as 16 hex digits that sort as the numbers do. */
const sortableNumber = (value: number): string => {
    const view = new DataView(new ArrayBuffer(8));
    // `+ 0` turns -0 into 0.
    view.setFloat64(0, value + 0);
    const bits = view.getBigUint64(0);
    const negative = bits >> 63n === 1n;
    const ordered = negative
        ? ~bits & 0xffff_ffff_ffff_ffffn
        : bits | (1n << 63n);
    return ordered.toString(16).padStart(16, '0');
};

const numberTerm = (value: number): string => NUMBER + sortableNumber(value);

/** Text that is exactly how its number prints, such as `5` but not `05`. */
const isPlainNumber = (text: string): boolean =>
    /^-?\d/u.test(text) &&
    Number.isFinite(Number(text)) &&
    String(Number(text)) === text;

/**
 * The stored form of a field value: folded text, a sortable number, a
 * `YYYY-MM-DD` date, or `true`/`false`. A term's label gives the term it came
 * from.
 */
export const termValue = (value: string | number | boolean): string => {
    if (typeof value === 'number') return numberTerm(value);
    if (typeof value === 'boolean') return String(value);
    const text = storable(value).trim();
    if (isPlainNumber(text)) return numberTerm(Number(text));
    if (isCalendarDate(text)) return DATE + text;
    // No trailing space: a padding collation reads `a ` as a duplicate of `a`.
    return shorten(fold(text).replace(/\s+/gu, ' ').trim(), TERM_MAX);
};

/** What a term was made from, as far as the term says. */
export const termType = (
    term: string,
): 'number' | 'date' | 'boolean' | 'text' => {
    if (term.startsWith(NUMBER)) return 'number';
    if (term.startsWith(DATE)) return 'date';
    return term === 'true' || term === 'false' ? 'boolean' : 'text';
};

/**
 * The terms from one number to another, or one date to another; an end left out
 * is as far as numbers or dates go. A date can be a year or a month, which as
 * the later end takes in all of it. Null when the ends are neither.
 */
export const termRange = (
    from: unknown,
    to: unknown,
): { from: string; to: string } | null => {
    const ends = [from, to].filter((end) => end !== undefined);
    if (ends.every((end) => typeof end === 'number')) {
        return {
            from: from === undefined ? NUMBER : numberTerm(from as number),
            to:
                to === undefined
                    ? NUMBER + AFTER_ANY
                    : numberTerm(to as number),
        };
    }
    const isDate = (end: unknown) =>
        typeof end === 'string' &&
        /^\d{4}(-\d{2}(-\d{2})?)?$/u.test(end.trim());
    if (!ends.every(isDate)) return null;
    const text = (end: unknown) =>
        end === undefined ? '' : String(end).trim();
    return { from: DATE + text(from), to: DATE + text(to) + AFTER_ANY };
};

/**
 * What the terms of values that start with `text` have, case and accents aside.
 * Numbers and dates sort by what they are, so those go by their labels. Folding
 * can make `text` longer than a term keeps, and then only that much counts.
 */
export const termStart = (text: string): SearchValueStart => {
    const from = keptStart(fold(text).replace(/\s+/gu, ' ').trim(), TERM_MAX);
    return {
        from,
        to: from + AFTER_ANY,
        ...(/^[-\d]/u.test(from)
            ? { byLabel: { from: DATE, to: NUMBER + AFTER_ANY, label: from } }
            : {}),
    };
};

/** The start of a `fieldKey`, from a name as people write it: `Asset I`. */
export const fieldKeyStart = (text: string): string =>
    fold(text).replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * What a term of `value` shows, or null when that is the term itself. Either
 * way it has that same term, so a filter by it finds the same files.
 */
export const termLabel = (value: string | number | boolean): string | null => {
    const label = storable(String(value)).trim();
    return label === termValue(value) || label.length > LABEL_MAX
        ? null
        : label;
};
