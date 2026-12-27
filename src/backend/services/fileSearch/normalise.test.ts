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
import {
    fieldKeyStart,
    nameKey,
    nameWords,
    splitWords,
    termLabel,
    termStart,
    termType,
    termValue,
} from './normalise.js';

describe('splitWords', () => {
    it('reads composed and decomposed text the same', () => {
        for (const word of ['Montréal', 'SENĆOŦEN', 'lək̓ʷəŋən', 'Québec']) {
            const composed = splitWords(word.normalize('NFC'));
            expect(composed).toHaveLength(1);
            expect(splitWords(word.normalize('NFD'))).toEqual(composed);
        }
        expect(splitWords('Montréal')).toEqual(['montreal']);
    });

    it('keeps letters that are not accented forms of others', () => {
        expect(splitWords('SENĆOŦEN')).toEqual(['sencoŧen']);
        expect(splitWords('lək̓ʷəŋən')).toEqual(['ləkwəŋən']);
        expect(splitWords('Łódź')).toEqual(['łodz']);
    });

    it('keeps the marks that spell a word', () => {
        expect(splitWords('हिन्दी')).toHaveLength(1);
        expect(splitWords('हिन्दी')).not.toEqual(splitWords('हनद'));
    });

    it('splits on everything else', () => {
        expect(splitWords("it's 2026-12-27, ok_go")).toEqual([
            'it',
            's',
            '2026',
            '12',
            '27',
            'ok',
            'go',
        ]);
        expect(splitWords(' -- ')).toEqual([]);
    });

    it('keeps all of a long run without spaces', () => {
        const run = '\u{20000}'.repeat(500);
        expect(splitWords(run)).toEqual([run]);
    });
});

describe('nameWords', () => {
    it('adds the parts of a joined name', () => {
        expect(nameWords('WhiteboardPhoto2.JPG')).toEqual([
            'whiteboardphoto2',
            'whiteboard',
            'photo',
            '2',
            'jpg',
        ]);
        expect(nameWords('PDFReport')).toEqual(['pdfreport', 'pdf', 'report']);
    });

    it('leaves plain words alone', () => {
        expect(nameWords('annual report.txt')).toEqual([
            'annual',
            'report',
            'txt',
        ]);
    });
});

describe('termValue', () => {
    it('sorts numbers as numbers', () => {
        const numbers = [-1e9, -2.5, -1, 0, 0.1, 2, 10, 1e21];
        const terms = numbers.map(termValue);
        expect([...terms].sort()).toEqual(terms);
        expect(termValue(-0)).toBe(termValue(0));
    });

    it('reads a printed number as the number', () => {
        expect(termValue('5')).toBe(termValue(5));
        expect(termValue('-2.5')).toBe(termValue(-2.5));
        expect(termValue('0042')).toBe('0042');
        expect(termValue('1e999')).toBe('1e999');
    });

    it('keeps numbers, dates and text apart in the order', () => {
        const numbers = [-1e300, -1, 0, 7, 2018, 1e300].map(termValue);
        const dates = ['0001-01-01', '2018-06-01', '9999-12-31'].map(termValue);
        const texts = [
            '',
            '0',
            '7up',
            'c014',
            'd',
            'n',
            'Zebra',
            '2018-06',
            true,
        ]
            .map(termValue)
            .filter((term) => !numbers.includes(term));
        for (const [mine, others] of [
            [numbers, [...dates, ...texts]],
            [dates, [...numbers, ...texts]],
        ] as const) {
            const [low, high] = [
                [...mine].sort()[0]!,
                [...mine].sort().at(-1)!,
            ];
            expect(
                others.filter((term) => term >= low && term <= high),
            ).toEqual([]);
        }
    });

    it('keeps long text apart in the width it has', () => {
        const alike = 'é'.repeat(300);
        const [first, same, other] = ['a', 'A', 'b'].map((end) =>
            termValue(`${alike}${end}`),
        );
        expect(first).toHaveLength(128);
        expect(first!.startsWith('e'.repeat(100))).toBe(true);
        expect(same).toBe(first);
        expect(other).not.toBe(first);
        // One that fits stays as it is.
        expect(termValue('x'.repeat(128))).toBe('x'.repeat(128));
        // Never cut through a character, nor left with spaces to fold again.
        for (const text of ['\u{20000}', 'a ', ' b'])
            for (const from of ['', 'a']) {
                const term = termValue(from + text.repeat(150));
                expect(term.isWellFormed()).toBe(true);
                expect(term.length).toBeLessThanOrEqual(128);
                expect(termValue(term)).toBe(term);
            }
    });

    it('takes only days that exist for dates', () => {
        expect(termType(termValue('2024-02-29'))).toBe('date');
        for (const text of ['2026-02-30', '2026-13-01', '2026-00-10'])
            expect(termType(termValue(text))).toBe('text');
    });

    it('gives a term back for its own label', () => {
        for (const value of [
            'Montréal',
            7,
            1e21,
            true,
            '2026-12-27',
            '2026-02-30',
            'a  b',
            '\u0000 5',
            '\uff15',
            // Folds to text that fits, which none of it cut short would.
            'e\u0301'.repeat(120),
            // Folds to more than the text itself.
            '\ufdfa'.repeat(100),
            'É b '.repeat(500),
            'É'.repeat(3000),
        ]) {
            const label = termLabel(value) ?? termValue(value);
            expect(termValue(label)).toBe(termValue(value));
        }
        expect(termLabel('plain')).toBeNull();
        expect(termLabel('Plain')).toBe('Plain');
        expect(termLabel('É'.repeat(2000))).toBe('É'.repeat(2000));
    });
});

describe('termStart', () => {
    const starts = (text: string, value: string | number) => {
        const { from, to, byLabel } = termStart(text);
        const term = termValue(value);
        if (term >= from && term <= to) return true;
        return (
            byLabel !== undefined &&
            term >= byLabel.from &&
            term <= byLabel.to &&
            termLabel(value)!.startsWith(byLabel.label)
        );
    };

    it('takes text that starts the same, case and accents aside', () => {
        expect(starts('CAFÉ', 'Cafe Uno')).toBe(true);
        expect(starts('cafe  u', 'Café Uno')).toBe(true);
        expect(starts('cafe', 'Café')).toBe(true);
        expect(starts('uno', 'Café Uno')).toBe(false);
        expect(starts('d', '2017-01-01')).toBe(false);
        expect(starts('n', 5)).toBe(false);
    });

    it('takes numbers and dates by how they print', () => {
        for (const value of [20, 2017, 20.5, '2017', '2019-04-01', '20th'])
            expect(starts('20', value), String(value)).toBe(true);
        expect(starts('-2', -20)).toBe(true);
        for (const value of [120, -20, '1920-01-01', '3 of 20'])
            expect(starts('20', value), String(value)).toBe(false);
    });
});

it('fieldKeyStart reads a name as people write it', () => {
    for (const text of ['Asset I', 'asset_i', 'ÁSSET-I', ' assetI '])
        expect(fieldKeyStart(text)).toBe('asseti');
    expect(fieldKeyStart(' _%')).toBe('');
});

it('nameKey sorts without case and accents', () => {
    expect(nameKey('Émile.TXT')).toBe('emile.txt');
    const [one, other] = ['a', 'b'].map((end) =>
        nameKey(`${'x'.repeat(300)}${end}`),
    );
    expect(one).toHaveLength(191);
    expect(other).not.toBe(one);
});
