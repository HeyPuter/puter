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
import { nameKey, termValue } from './normalise.js';
import {
    isFileSearchRequest,
    parseFileSearchCountsRequest,
    parseFileSearchRequest,
} from './searchRequest.js';

const parse = parseFileSearchRequest;
const conditionsOf = (where: Record<string, unknown>) =>
    parse({ where }).filters.flatMap((filter) => filter.conditions);
const refused = (body: Record<string, unknown>, read = parse as Function) => {
    try {
        read(body);
    } catch (err) {
        return err as { statusCode: number; legacyCode: string };
    }
    throw new Error(`accepted ${JSON.stringify(body)}`);
};

describe('isFileSearchRequest', () => {
    it('leaves a plain name search alone', () => {
        for (const body of [
            {},
            { query: 'a' },
            { text: 'a', limit: 5 },
            { query: 'a', offset: 3 },
        ])
            expect(isFileSearchRequest(body)).toBe(false);
    });

    it('takes any new parameter, a null cursor included', () => {
        for (const body of [
            { query: 'a', cursor: null },
            { query: 'a', path: '/u' },
            { where: {} },
            { query: 'a', sortBy: 'name' },
            { query: 'a', sortOrder: 'asc' },
            { query: 'a', includeTotal: false },
            { query: 'a', customMetadata: true },
        ])
            expect(isFileSearchRequest(body)).toBe(true);
    });
});

describe('parseFileSearchRequest', () => {
    it('has defaults', () => {
        expect(parse({ query: 'Fall Photos', cursor: null })).toEqual({
            words: ['fall', 'photos'],
            filters: [],
            matchesNothing: false,
            sortBy: 'modified',
            sortOrder: 'desc',
            limit: 50,
            includeTotal: false,
            customMetadata: false,
        });
        expect(parse({ query: 'a', sortBy: 'name' }).sortOrder).toBe('asc');
        expect(parse({ query: 'a', limit: 5000 }).limit).toBe(200);
    });

    it('needs a query, a path or a filter', () => {
        expect(refused({ cursor: null })).toMatchObject({
            statusCode: 400,
            legacyCode: 'bad_request',
        });
        refused({ query: '  ', includeTotal: true });
        expect(parse({ path: '/u' }).path).toBe('/u');
        expect(parse({ where: { a: 1 } }).words).toEqual([]);
    });

    it('drops words another word implies', () => {
        const wordsOf = (query: string) => parse({ query }).words;
        expect(wordsOf('con Convocation vocation con 2018')).toEqual([
            'convocation',
            '2018',
        ]);
        // `vocation` finds `convocation`, where no word starts with `vo`.
        expect(wordsOf('vo vocation')).toEqual(['vo', 'vocation']);
        expect(wordsOf('v vo oc')).toEqual(['vo', 'oc']);
    });

    it('takes the first 20 words of a query', () => {
        const words = Array.from({ length: 21 }, (_, i) => `w${i}x`);
        expect(parse({ query: words.join(' ') }).words).toEqual(
            words.slice(0, 20),
        );
    });

    it('knows a query without a word in it', () => {
        expect(parse({ query: '?!' }).matchesNothing).toBe(true);
        expect(parse({ query: '', path: '/u' }).matchesNothing).toBe(false);
    });

    it('takes a limit of at least one', () => {
        for (const limit of [0, 0.5, -1, '5', Number.NaN])
            refused({ query: 'a', path: '/u', includeTotal: true, limit });
    });

    it('reads equals, any of and all of', () => {
        expect(conditionsOf({ dept: 'Fine Arts' })).toEqual([
            { type: 'anyOf', field: 'dept', values: ['fine arts'] },
        ]);
        expect(conditionsOf({ year: [2018, '2018', 2019] })).toEqual([
            {
                type: 'anyOf',
                field: 'year',
                values: [termValue(2018), termValue(2019)],
            },
        ]);
        expect(conditionsOf({ tags: { all: ['A', 'b', 'a'] } })).toEqual([
            { type: 'allOf', field: 'tags', values: ['a', 'b'] },
        ]);
        expect(conditionsOf({ tags: { all: ['A', 'a'] } })).toEqual([
            { type: 'anyOf', field: 'tags', values: ['a'] },
        ]);
    });

    it('needs no more than two of the values no file has at once', () => {
        const sizes = Array.from({ length: 100 }, (_, i) => i);
        expect(conditionsOf({ size: { all: sizes } })).toEqual([
            { type: 'columnIs', column: 'size', value: 0 },
            { type: 'columnIs', column: 'size', value: 1 },
        ]);
        expect(conditionsOf({ name: { all: ['A.txt', 'a.TXT'] } })).toEqual([
            { type: 'columnIs', column: 'name_key', value: 'a.txt' },
        ]);
    });

    it('marks what counts of the same field leave out', () => {
        const picks = parse({
            where: {
                a: 'x',
                b: ['x', 'y'],
                c: { all: ['x'] },
                d: { from: 1 },
            },
        }).filters.map((filter) => filter.pick);
        expect(picks).toEqual([true, true, false, false]);
    });

    it('reads ranges, a date taking in what starts with it', () => {
        expect(conditionsOf({ rating: { from: 2, to: 4 } })).toEqual([
            {
                type: 'range',
                field: 'rating',
                from: termValue(2),
                to: termValue(4),
            },
        ]);
        const within = (range: Record<string, unknown>, value: unknown) => {
            const [condition] = conditionsOf({ taken: range });
            const { from, to } = condition as { from: string; to: string };
            const term = termValue(value as string);
            return from <= term && term <= to;
        };
        const year = { from: '2018', to: '2018' };
        expect(within(year, '2018-01-01')).toBe(true);
        expect(within(year, '2018-12-31')).toBe(true);
        expect(within(year, '2017-12-31')).toBe(false);
        expect(within(year, '2019-01-01')).toBe(false);
        const months = { from: '2018-01', to: '2018-12' };
        expect(within(months, '2018-12-31')).toBe(true);
        expect(within(months, '2019-01-01')).toBe(false);
        expect(within({ to: '2018-06-01' }, '2018-06-01')).toBe(true);
        expect(within({ to: '2018-06-01' }, '2018-06-02')).toBe(false);
    });

    it('keeps an open range to its own kind of value', () => {
        const matches = (range: Record<string, unknown>) => {
            const [condition] = conditionsOf({ a: range });
            const { from, to } = condition as { from?: string; to?: string };
            return [
                -3,
                0,
                5,
                9,
                '2018-06-01',
                'zebra',
                'apple',
                '~',
                true,
            ].filter((value) => {
                const term = termValue(value);
                return (
                    (from === undefined || from <= term) &&
                    (to === undefined || term <= to)
                );
            });
        };
        expect(matches({ from: 5 })).toEqual([5, 9]);
        expect(matches({ to: 5 })).toEqual([-3, 0, 5]);
        expect(matches({ from: '2010' })).toEqual(['2018-06-01']);
        expect(matches({ to: '2030' })).toEqual(['2018-06-01']);
    });

    it('reads the filters on the file itself', () => {
        expect(
            conditionsOf({
                name: 'Été.JPG',
                kind: 'image',
                size: { from: 10 },
                isDir: false,
            }),
        ).toEqual([
            {
                type: 'columnIn',
                column: 'name_key',
                values: [nameKey('ete.jpg')],
            },
            { type: 'anyOf', field: 'kind', values: ['image'] },
            { type: 'columnRange', column: 'size', from: 10 },
            { type: 'columnIs', column: 'is_dir', value: 0 },
        ]);
        expect(
            conditionsOf({
                modified: { from: '2024-02-29', to: '2024-02-29' },
            }),
        ).toEqual([
            {
                type: 'columnRange',
                column: 'modified',
                from: 1709164800,
                to: 1709251199,
            },
        ]);
    });

    it.each([
        ['2024-02-29', 1709164800, 1709251199],
        ['2024-02-29T00:00:05Z', 1709164805, 1709164805],
        [1709164800, 1709164800, 1709164800],
    ])('takes %s on its own for modified', (modified, from, to) => {
        expect(conditionsOf({ modified })).toEqual([
            { type: 'columnRange', column: 'modified', from, to },
        ]);
    });

    it.each([
        { where: [] },
        { where: 'a' },
        { where: { 'a b': 1 } },
        { where: { '*': 'a' } },
        { where: { a: [] } },
        { where: { a: '' } },
        { where: { a: {} } },
        { where: { a: { from: 1, max: 2 } } },
        { where: { a: { from: 1, to: '2018-01-01' } } },
        { where: { a: { from: 'apple' } } },
        { where: { a: { from: '5', to: '9' } } },
        { where: { a: { all: 'x' } } },
        { where: { a: [['x']] } },
        { where: { a: Array.from({ length: 101 }, (_, i) => i) } },
        {
            where: Object.fromEntries(
                ['a', 'b', 'c'].map((field) => [
                    field,
                    { all: Array.from({ length: 67 }, (_, i) => i) },
                ]),
            ),
        },
        { where: { a: 'x'.repeat(2001) } },
        {
            where: Object.fromEntries(
                Array.from({ length: 21 }, (_, i) => [`f${i}`, 1]),
            ),
        },
        { where: { modified: 'yesterday' } },
        { where: { modified: 1.5 } },
        { where: { modified: { from: '2024-13-01' } } },
        { where: { modified: { to: '2026-02-30' } } },
        { where: { modified: { to: '2026-02-30T10:00:00Z' } } },
        { where: { size: '5' } },
        { where: { size: 1e300 } },
        { where: { name: { from: 'a' } } },
        { where: { isDir: 'true' } },
        { query: 5, path: '/u' },
        { query: 'x'.repeat(1001), path: '/u' },
        { query: 'a', path: 5 },
        { query: 'a', path: '' },
        { query: 'a', sortBy: 'type' },
        { query: 'a', sortOrder: 'up' },
        { query: 'a', cursor: 5 },
        { query: 'a', includeTotal: 'yes' },
        { query: 'a', customMetadata: 1 },
    ])('refuses %j', (body) => {
        expect(refused(body)).toMatchObject({
            statusCode: 400,
            legacyCode: 'bad_request',
        });
    });
});

describe('parseFileSearchCountsRequest', () => {
    const read = parseFileSearchCountsRequest;

    it('asks what a search asks', () => {
        const {
            sortBy,
            sortOrder,
            limit,
            includeTotal,
            customMetadata,
            ...rest
        } = parse({ query: 'Fall ?', path: '/u', where: { dept: ['a', 'b'] } });
        expect(
            read({ query: 'Fall ?', path: '/u', where: { dept: ['a', 'b'] } }),
        ).toEqual(rest);
        expect(refused({ fields: ['dept'] }, read)).toMatchObject({
            statusCode: 400,
            legacyCode: 'bad_request',
        });
    });

    it('knows no fields named from none wanted', () => {
        expect(read({ query: 'a' }).fields).toBeUndefined();
        expect(read({ query: 'a', fields: null }).fields).toBeUndefined();
        expect(read({ query: 'a', fields: [] }).fields).toEqual([]);
        expect(read({ query: 'a', fields: ['b', 'kind', 'b'] }).fields).toEqual(
            ['b', 'kind'],
        );
    });

    it('takes the start of names or of values, without a query', () => {
        expect(read({ fieldPrefix: 'Asset I' })).toEqual({
            words: [],
            filters: [],
            matchesNothing: false,
            fieldPrefix: 'Asset I',
        });
        expect(read({ fieldPrefix: '' }).fieldPrefix).toBe('');
        expect(
            read({ path: '/u', fields: ['tags'], valuePrefix: 'b' }),
        ).toMatchObject({ path: '/u', fields: ['tags'], valuePrefix: 'b' });
        expect(read({ query: 'a', fieldPrefix: null })).toEqual(
            read({ query: 'a' }),
        );
    });

    it.each([
        { fieldPrefix: 1 },
        { fieldPrefix: 'a'.repeat(101) },
        { fieldPrefix: 'a', fields: ['tags'] },
        { fieldPrefix: 'a', fields: ['tags'], valuePrefix: 'b' },
        { valuePrefix: 'b' },
        { valuePrefix: 'b', fields: [] },
        { valuePrefix: ['b'], fields: ['tags'] },
        { fields: 'kind' },
        { fields: ['size'] },
        { fields: ['isDir'] },
        { fields: ['no such'] },
        { fields: [1] },
        { fields: Array.from({ length: 11 }, (_, i) => `f${i}`) },
    ])('refuses %j', (body) => {
        expect(refused({ query: 'a', ...body }, read)).toMatchObject({
            statusCode: 400,
            legacyCode: 'bad_request',
        });
    });
});
