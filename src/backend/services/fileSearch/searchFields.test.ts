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
import type { SearchFieldUse } from '../../stores/fileSearch/FileSearchQueryStore.js';
import { termValue } from './normalise.js';
import { fieldsToOffer, fieldType, useOfValues } from './searchFields.js';

type Value = string | number | boolean;

/** How files holding these values use `field`. */
const use = (field: string, files: Array<Value | Value[]>): SearchFieldUse => {
    const terms = files.flat().map(termValue).sort();
    return {
        field,
        files: files.length,
        values: terms.length,
        different: new Set(terms).size,
        first: terms[0]!,
        last: terms.at(-1)!,
    };
};
const many = <T>(count: number, make: (i: number) => T): T[] =>
    Array.from({ length: count }, (_, i) => make(i));

describe('fieldType', () => {
    it.each([
        ['number', [3, -5, 1.5]],
        ['number', ['2018', 7]],
        ['date', ['2018-06-01', '2019-01-31']],
        ['boolean', [true, false]],
        ['boolean', [true]],
        ['list', [['a', 'b'], ['a']]],
        ['text', ['a', 'b']],
        ['text', ['2018 winter', 5]],
        ['text', [5, '2018-06-01']],
        ['text', [false, 'maybe', true]],
    ])('is %s for %j', (type, files) => {
        expect(fieldType('field', use('field', files))).toBe(type);
    });

    it('goes by the type of a standard field', () => {
        expect(fieldType('tags', use('tags', ['5']))).toBe('list');
        expect(fieldType('title', use('title', ['5']))).toBe('text');
        expect(fieldType('dateTaken')).toBe('date');
        expect(fieldType('unheard')).toBe('text');
        expect(fieldType('constructor')).toBe('text');
    });

    it('reads it from counted values too', () => {
        const values = [7, 5].map((value) => ({
            term: termValue(value),
            label: String(value),
            count: 1,
        }));
        expect(fieldType('year', useOfValues('year', values))).toBe('number');
        expect(useOfValues('year', [])).toBeUndefined();
    });
});

describe('fieldsToOffer', () => {
    it('leaves out fields where nearly every file has its own value', () => {
        const uses = [
            use(
                'assetId',
                many(100, (i) => 1000 + i),
            ),
            use(
                'caption',
                many(100, (i) => (i < 8 ? 'untitled' : `photo ${i}`)),
            ),
            use(
                'dept',
                many(100, (i) => ['law', 'arts'][i % 2]!),
            ),
            use(
                'taken',
                many(28, (i) => `2018-02-${String(i + 1).padStart(2, '0')}`),
            ),
        ];
        expect(fieldsToOffer(uses, uses)).toEqual(['dept', 'taken']);
    });

    it('judges that over everything searched when few files match', () => {
        const everywhere = [
            use(
                'dept',
                many(100, (i) => `dept ${i % 12}`),
            ),
            use(
                'caption',
                many(100, (i) => `photo ${i}`),
            ),
        ];
        const matches = [
            use(
                'caption',
                many(12, (i) => `photo ${i}`),
            ),
            use(
                'dept',
                many(12, (i) => `dept ${i}`),
            ),
        ];
        expect(fieldsToOffer(matches, everywhere)).toEqual(['dept']);
        expect(fieldsToOffer(matches, matches)).toEqual([]);
    });

    it('puts tags and fields people made before the standard ones', () => {
        const uses = [
            use('camera', ['X', 'X', 'Y', 'Y']),
            use('kind', ['image', 'image', 'pdf', 'pdf']),
            use('width', [1, 1, 2, 2]),
            use('licence', ['web', 'web', 'print']),
            use('tags', [['a', 'b'], ['a']]),
        ];
        expect(fieldsToOffer(uses, uses)).toEqual([
            'kind',
            'licence',
            'tags',
            'camera',
            'width',
        ]);
    });

    it('offers any field of a handful of files', () => {
        const uses = [use('caption', ['one', 'two', 'three'])];
        expect(fieldsToOffer(uses, uses)).toEqual(['caption']);
    });
});
