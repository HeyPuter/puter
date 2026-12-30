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
import type { IConfig } from '../../types.js';
import {
    MAX_LINK_LIFETIME_MS,
    parseNoAccountRequest,
    requiresAccount,
} from './noAccountLink.js';

const on = { fileLibrary: { publicLinks: true } } as IConfig;
const now = Date.UTC(2030, 0, 1);
const link = { anyone: true, requireAccount: false };
const ask = (input: Record<string, unknown>, config = on) =>
    parseNoAccountRequest(
        config,
        1,
        { recipient: link, mode: 'read', ...input },
        now,
    );

describe('parseNoAccountRequest', () => {
    it('leaves every other share alone', () => {
        for (const recipient of [
            { username: 'someone' },
            { anyone: true },
            { anyone: true, requireAccount: true },
        ]) {
            expect(ask({ recipient, mode: 'write' })).toBeNull();
            // Not even the switch is asked about.
            expect(ask({ recipient }, {} as IConfig)).toBeNull();
        }
    });

    it('reads an expiry as a date, a time or epoch milliseconds', () => {
        const at = Date.UTC(2030, 5, 1);
        for (const expiresAt of [
            '2030-06-01',
            '2030-06-01T00:00:00Z',
            '2030-05-31T20:00:00-04:00',
            at,
        ]) {
            expect(ask({ expiresAt })).toEqual({
                expiresAt: at,
                rotate: false,
            });
        }
        expect(ask({ expiresAt: null })?.expiresAt).toBeNull();
        expect(ask({})?.expiresAt).toBeUndefined();
        expect(ask({ rotate: true })?.rotate).toBe(true);
    });

    it.each([
        ['expiresAt', '2029-12-31'],
        ['expiresAt', now],
        ['expiresAt', now + MAX_LINK_LIFETIME_MS + 1],
        ['expiresAt', 'tomorrow'],
        ['expiresAt', '2030-13-45'],
        ['expiresAt', String(now + 1000)],
        ['expiresAt', NaN],
        ['expiresAt', {}],
        ['rotate', 'yes'],
    ])('refuses %s = %j', (name, value) => {
        expect(() => ask({ [name]: value })).toThrow(
            expect.objectContaining({
                statusCode: 400,
                legacyCode: 'bad_request',
            }),
        );
    });

    it.each([{ expiresAt: now + 1000 }, { rotate: true }])(
        'refuses %j on a link that needs an account',
        (extra) => {
            expect(() =>
                ask({ recipient: { anyone: true }, ...extra }),
            ).toThrow(expect.objectContaining({ statusCode: 400 }));
        },
    );

    it('gives read access only, and only where the deployment allows it', () => {
        for (const mode of ['write', 'manage', 'see', undefined]) {
            expect(() => ask({ mode })).toThrow(
                expect.objectContaining({
                    statusCode: 400,
                    legacyCode: 'invalid_mode',
                }),
            );
        }
        expect(() => ask({}, {} as IConfig)).toThrow(
            expect.objectContaining({
                statusCode: 404,
                legacyCode: 'not_enabled',
            }),
        );
    });

    it('does not guess at `requireAccount`', () => {
        expect(() =>
            requiresAccount({ anyone: true, requireAccount: 'false' }),
        ).toThrow(expect.objectContaining({ statusCode: 400 }));
        expect(() => requiresAccount({ requireAccount: false })).toThrow(
            expect.objectContaining({ statusCode: 400 }),
        );
    });
});
