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

import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import {
    hasRepeatedQueryKey,
    isQueryKeyRepeated,
    parseQueryString,
} from './requestQuery';

describe('parseQueryString', () => {
    it('keeps single values, empty ones included, decoded', () => {
        expect({
            ...parseQueryString('a=1&b=&c=x%20y+z&d'),
        }).toEqual({ a: '1', b: '', c: 'x y z', d: '' });
    });

    it('leaves out a key that appears more than once', () => {
        expect({ ...parseQueryString('q=a&q=b&q=c&keep=1') }).toEqual({
            keep: '1',
        });
        // Spelled differently on the wire, the same key once decoded.
        expect({ ...parseQueryString('app%55id=a&appUid=b') }).toEqual({});
    });

    it.each([null, undefined, ''])('reads %s as no parameters', (raw) => {
        expect({ ...parseQueryString(raw) }).toEqual({});
    });
});

describe('isQueryKeyRepeated', () => {
    const req = (originalUrl: string) => ({ originalUrl }) as Request;

    it('is true only for a key named more than once', () => {
        const repeated = req('/list?appUid=a&appUid=b&limit=5');
        expect(isQueryKeyRepeated(repeated, 'appUid')).toBe(true);
        expect(isQueryKeyRepeated(repeated, 'limit')).toBe(false);
        expect(isQueryKeyRepeated(repeated, 'cursor')).toBe(false);
    });

    it('is false without a query string', () => {
        expect(isQueryKeyRepeated(req('/list'), 'appUid')).toBe(false);
    });
});

describe('hasRepeatedQueryKey', () => {
    const req = (originalUrl: string) => ({ originalUrl }) as Request;

    it('is true when any key is named more than once', () => {
        expect(hasRepeatedQueryKey(req('/list?a=1&b=2&a=3'))).toBe(true);
        expect(hasRepeatedQueryKey(req('/list?a=1&b=2'))).toBe(false);
        expect(hasRepeatedQueryKey(req('/list'))).toBe(false);
    });

    it('sees repeats beyond the default querystring key limit', () => {
        const padding = Array.from({ length: 999 }, (_, i) => `p${i}=1`);
        const raw = ['appUid=a', ...padding, 'appUid=b'].join('&');
        const request = req(`/list?${raw}`);
        expect(parseQueryString(raw).appUid).toBeUndefined();
        expect(isQueryKeyRepeated(request, 'appUid')).toBe(true);
        expect(hasRepeatedQueryKey(request)).toBe(true);
    });
});
