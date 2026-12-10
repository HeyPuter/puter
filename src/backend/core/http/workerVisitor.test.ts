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
    WORKER_VISITOR_HEADER,
    signWorkerVisitor,
    workerVisitorOf,
} from './workerVisitor.js';

const SECRET = 'visitor-secret';
const later = () => Math.floor(Date.now() / 1000) + 600;
const req = (value: unknown) => ({
    headers: { [WORKER_VISITOR_HEADER]: value } as Record<string, string>,
});

describe('workerVisitorOf', () => {
    it('returns the visitor from a header signed with the secret', () => {
        const header = signWorkerVisitor(SECRET, 'visitor-0001', later());
        expect(workerVisitorOf(req(header), SECRET)).toBe('visitor-0001');
    });

    it('returns null without a request or a header', () => {
        expect(workerVisitorOf(undefined, SECRET)).toBeNull();
        expect(workerVisitorOf({ headers: {} }, SECRET)).toBeNull();
        expect(workerVisitorOf({}, SECRET)).toBeNull();
    });

    it('rejects a header signed with another secret', () => {
        const header = signWorkerVisitor('other', 'visitor-0001', later());
        expect(workerVisitorOf(req(header), SECRET)).toBeNull();
    });

    it('rejects a header whose visitor or expiry was changed', () => {
        const expiresAt = later();
        const [, , signature] = signWorkerVisitor(
            SECRET,
            'visitor-0001',
            expiresAt,
        ).split('.');
        expect(
            workerVisitorOf(
                req(`visitor-0002.${expiresAt}.${signature}`),
                SECRET,
            ),
        ).toBeNull();
        expect(
            workerVisitorOf(
                req(`visitor-0001.${expiresAt + 60}.${signature}`),
                SECRET,
            ),
        ).toBeNull();
    });

    it('rejects an expired header', () => {
        const past = Math.floor(Date.now() / 1000) - 1;
        const header = signWorkerVisitor(SECRET, 'visitor-0001', past);
        expect(workerVisitorOf(req(header), SECRET)).toBeNull();
    });

    it.each([
        ['no signature', 'visitor-0001.123'],
        ['extra parts', 'visitor-0001.123.sig.more'],
        ['a visitor with other characters', 'visitor:0001.123.sig'],
        ['a visitor that is too short', 'short.123.sig'],
        ['a repeated header', ['a', 'b']],
        ['a signature of the wrong length', `visitor-0001.${later()}.sig`],
        [
            'more characters than a signed header has',
            `visitor-0001.${later()}.${'a'.repeat(4096)}`,
        ],
    ])('rejects a header with %s', (_name, value) => {
        expect(workerVisitorOf(req(value), SECRET)).toBeNull();
    });
});
