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
import { coerceTtlSeconds } from './ttl.js';

describe('coerceTtlSeconds', () => {
    it('reads a number or a numeric string as seconds', () => {
        expect(coerceTtlSeconds(60)).toBe(60);
        expect(coerceTtlSeconds(-5)).toBe(-5);
        expect(coerceTtlSeconds('60')).toBe(60);
        expect(coerceTtlSeconds(' 1.5 ')).toBe(1.5);
    });

    it('reads null as clearing the ttl', () => {
        expect(coerceTtlSeconds(null)).toBeNull();
    });

    it.each([undefined, '', false])('reads %s as keeping the ttl', (value) => {
        expect(coerceTtlSeconds(value)).toBeUndefined();
    });

    it.each(['soon', ' ', true, Infinity, NaN, [], {}])(
        'rejects %s with ttl_invalid',
        (value) => {
            expect(() => coerceTtlSeconds(value)).toThrow(
                expect.objectContaining({ statusCode: 400, code: 'ttl_invalid' }),
            );
        },
    );
});
