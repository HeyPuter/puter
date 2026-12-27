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
import { buildSearchDoc, fitsSearchDoc } from './searchDoc.js';

const list = (prefix: string, items: number) =>
    Array.from({ length: items }, (_, i) => `${prefix}${i}`);

describe('buildSearchDoc', () => {
    it('drops only what the file itself says when there is too much', () => {
        const set = Object.fromEntries(
            Array.from({ length: 5 }, (_, i) => [
                `zone${i}`,
                list(`s${i}x`, 200),
            ]),
        );
        expect(fitsSearchDoc(set)).toBe(true);
        const found = Object.fromEntries(
            Array.from({ length: 30 }, (_, i) => [
                `a${i}`,
                list(`e${i}x`, 200),
            ]),
        );
        const doc = buildSearchDoc(
            {
                id: 1,
                uuid: 'u',
                parentUid: 'p',
                userId: 1,
                name: 'A long name, with words of its own.jpg',
                isDir: false,
                modified: 1,
                size: 1,
            },
            2,
            1,
            { values: { ...found, ...set }, embedded: Object.keys(found) },
        );
        const values = new Set(
            doc.terms.map((term) => `${term.field}:${term.value}`),
        );
        const words = new Set(doc.words.split(' '));
        for (const [field, items] of Object.entries(set)) {
            for (const item of items) {
                expect(values).toContain(`${field}:${item}`);
                expect(words).toContain(item);
            }
        }
        expect(words).toContain('own');
        expect(values.size).toBeLessThanOrEqual(1200);
        expect(doc.words.length).toBeLessThanOrEqual(18_000);
    });
});
