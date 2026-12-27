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

import { describe, expect, it } from 'vitest';
import type {
    CustomMetadata,
    EmbeddedMetadata,
} from '../../stores/fileMetadata/types.js';
import {
    applyMetadataChanges,
    boundEmbedded,
    parseMetadataChanges,
    withoutIdleNulls,
} from './metadataRules.js';

const codeOf = (fn: () => unknown): string | undefined => {
    try {
        fn();
    } catch (err) {
        return (err as { legacyCode?: string }).legacyCode;
    }
    return undefined;
};

describe('parseMetadataChanges', () => {
    it.each([
        ['nothing', {}],
        ['a list', []],
        ['a bad name', { '1st': 'x' }],
        ['a name search uses for the file', { size: 1 }],
        ['an inherited name', JSON.parse('{"__proto__": "x"}')],
        ['a long string', { a: 'x'.repeat(2001) }],
        ['an infinite number', { a: Infinity }],
        ['a mixed list', { a: ['x', 1] }],
        ['a long list', { a: Array.from({ length: 201 }, (_, i) => `${i}`) }],
        ['a long item', { a: ['x'.repeat(129)] }],
        ['an unknown edit', { a: { push: ['x'] } }],
        ['an empty edit', { a: {} }],
    ])('refuses %s', (_name, changes) => {
        expect(codeOf(() => parseMetadataChanges(changes))).toBe(
            'invalid_metadata',
        );
    });

    it('reads an empty value as clearing the field', () => {
        const changes = parseMetadataChanges({ a: '', b: [' '], c: null });
        expect([...changes.values()]).toEqual([
            { value: null },
            { value: null },
            { value: null },
        ]);
    });
});

describe('applyMetadataChanges', () => {
    const apply = (
        changes: unknown,
        custom: CustomMetadata = {},
        fields: EmbeddedMetadata['fields'] = {},
        isUnread = false,
    ) =>
        withoutIdleNulls(
            applyMetadataChanges(parseMetadataChanges(changes), {
                custom,
                embedded: { fields },
            }),
            { fields },
            { isUnread },
        );

    it('holds standard fields to their type', () => {
        for (const bad of [
            { title: 5 },
            { title: { add: ['x'] } },
            { dateTaken: '2026-02-30' },
            { width: '5' },
            { tags: 'one' },
        ]) {
            expect(codeOf(() => apply(bad))).toBe('invalid_metadata');
        }
        const good = { title: '5', dateTaken: '2026-02-28', width: 5 };
        expect(apply(good)).toEqual(good);
    });

    it('takes any type in every other field, and keeps it', () => {
        const values = {
            department: 'Biology',
            rating: 5,
            cleared: false,
            expires: '2027-01-31',
            sites: ['North', 'South'],
        };
        expect(apply(values)).toEqual(values);
        expect(apply({ rating: 'five' }, values).rating).toBe('five');
    });

    it('edits the list the field reads as, wherever it comes from', () => {
        expect(
            apply({ tags: { add: ['b'], remove: ['a'] } }, {}, { tags: ['a'] }),
        ).toEqual({ tags: ['b'] });
        expect(apply({ tags: { remove: ['a'] } }, {}, { tags: ['a'] })).toEqual(
            { tags: null },
        );
        expect(apply({ tags: { add: ['a'] } }, {}, { tags: ['a'] })).toEqual(
            {},
        );
    });

    it('leaves a null only where it hides what the file says', () => {
        expect(
            apply(
                { mine: null, both: null, theirs: null, neither: null },
                { mine: 'x', both: 'x', stale: null, kept: 1 },
                { both: 'y', theirs: 'y' },
            ),
        ).toEqual({ both: null, theirs: null, kept: 1 });
    });

    it('keeps the latest hundred nulls of a file still to be read', () => {
        const nulls = (from: number, to: number) =>
            Object.fromEntries(
                Array.from({ length: to - from }, (_, i) => [
                    `f${from + i}`,
                    null,
                ]),
            );
        const once = apply({ mine: null }, { mine: 'x' }, {}, true);
        expect(once).toEqual({ mine: null });
        const all = apply(nulls(0, 99), { ...once, kept: 1 }, {}, true);
        expect(all).toEqual({ ...once, ...nulls(0, 99), kept: 1 });
        // `f0` is cleared again, so `mine` and `f1` are the oldest.
        expect(
            apply({ f0: null, ...nulls(99, 101) }, all, { mine: 'y' }, true),
        ).toEqual({ mine: null, f0: null, ...nulls(2, 101), kept: 1 });
    });

    it('counts only the fields that are set', () => {
        const fields = (prefix: string, count: number, value: unknown) =>
            Object.fromEntries(
                Array.from({ length: count }, (_, i) => [
                    `${prefix}${i}`,
                    value,
                ]),
            );
        const full = apply(fields('f', 100, 'x'));
        expect(codeOf(() => apply({ g: 'x' }, full))).toBe(
            'metadata_too_large',
        );
        const cleared = apply(fields('f', 100, null), full);
        expect(apply({ g: 'x' }, cleared)).toEqual({ g: 'x' });

        const embedded = fields('e', 30, 'x') as EmbeddedMetadata['fields'];
        const hidden = apply(fields('e', 30, null), {}, embedded);
        const both = apply(fields('f', 100, 'x'), hidden, embedded);
        expect(Object.keys(both)).toHaveLength(130);
    });

    it('caps what one item holds', () => {
        const many = Object.fromEntries(
            Array.from({ length: 60 }, (_, i) => [`f${i}`, 'x']),
        );
        const more = Object.fromEntries(
            Array.from({ length: 60 }, (_, i) => [`g${i}`, 'x']),
        );
        expect(codeOf(() => apply(more, many))).toBe('metadata_too_large');
        const long = Object.fromEntries(
            Array.from({ length: 20 }, (_, i) => [`f${i}`, 'x'.repeat(2000)]),
        );
        expect(codeOf(() => apply(long))).toBe('metadata_too_large');
    });

    it('refuses what a search could not find in full', () => {
        const list = (field: number, items: number) =>
            Array.from({ length: items }, (_, i) => `${field}x${i}`);
        const lists = (fields: number) =>
            Object.fromEntries(
                Array.from({ length: fields }, (_, i) => [
                    `f${i}`,
                    list(i, 200),
                ]),
            );
        expect(codeOf(() => apply(lists(5)))).toBeUndefined();
        expect(codeOf(() => apply(lists(6)))).toBe('metadata_too_large');
        const texts = (fields: number) =>
            Object.fromEntries(
                Array.from({ length: fields }, (_, i) => [
                    `f${i}`,
                    list(i, 250).join(' '),
                ]),
            );
        expect(codeOf(() => apply(texts(10)))).toBeUndefined();
        expect(codeOf(() => apply(texts(11)))).toBe('metadata_too_large');
    });
});

describe('boundEmbedded', () => {
    const fieldsOf = (fields: EmbeddedMetadata['fields']) =>
        boundEmbedded({ fields }).fields;

    it('reads standard fields as their type', () => {
        const bounded = boundEmbedded({
            fields: {
                title: 'x'.repeat(3000),
                dateTaken: '2026:01:02 03:04:05',
                width: 'wide',
                height: '600',
                tags: 'sea',
            },
            gps: { latitude: 1, longitude: NaN },
        });
        expect(bounded).toEqual({
            fields: {
                title: 'x'.repeat(2000),
                dateTaken: '2026-01-02',
                height: 600,
                tags: ['sea'],
            },
        });
    });

    it("keeps the file's other fields as they came, after the standard ones", () => {
        const fields = fieldsOf({
            department: ' Biology ',
            assetId: 4711,
            cleared: false,
            sites: ['North', ' ', 'South'],
            title: 'T',
        });
        expect(Object.entries(fields)).toEqual([
            ['title', 'T'],
            ['department', 'Biology'],
            ['assetId', 4711],
            ['cleared', false],
            ['sites', ['North', 'South']],
        ]);
    });

    it('skips other fields it has no use for', () => {
        const found = JSON.parse(
            '{"1st": "x", "a b": "x", "size": 1, "__proto__": "x", "blank": " ", "none": [], "kept": "x"}',
        );
        expect(fieldsOf(found)).toEqual({ kept: 'x' });
    });

    it('keeps 30 other fields, and those that fit', () => {
        const many = Array.from({ length: 40 }, (_, i) => [`f${i}`, 'x']);
        expect(Object.keys(fieldsOf(Object.fromEntries(many)))).toEqual(
            many.slice(0, 30).map(([name]) => name),
        );
        const list = Array.from({ length: 200 }, (_, i) =>
            `${i}`.padEnd(128, 'x'),
        );
        expect(
            Object.keys(fieldsOf({ first: list, second: list, third: 'x' })),
        ).toEqual(['first', 'third']);
    });
});
