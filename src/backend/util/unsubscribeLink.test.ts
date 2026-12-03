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
import { unsubscribeTokenValid, unsubscribeUrl } from './unsubscribeLink.js';

const SECRET = 'test-secret';
const UUID = '7d3f1c2e-0a4b-4c5d-8e9f-0123456789ab';

const tokenOf = (url: string) => new URL(url).searchParams.get('token')!;

describe('unsubscribeUrl', () => {
    it('links to /unsubscribe with the uuid and a token', () => {
        const url = unsubscribeUrl('https://puter.test/', UUID, SECRET);
        expect(url).toMatch(
            new RegExp(
                `^https://puter\\.test/unsubscribe\\?user_uuid=${UUID}&token=[A-Za-z0-9_-]{22}$`,
            ),
        );
    });

    it('refuses to sign without a secret', () => {
        expect(() => unsubscribeUrl('https://puter.test', UUID, '')).toThrow();
    });
});

describe('unsubscribeTokenValid', () => {
    const token = tokenOf(unsubscribeUrl('https://puter.test', UUID, SECRET));

    it('accepts the token minted for that uuid', () => {
        expect(unsubscribeTokenValid(UUID, token, SECRET)).toBe(true);
    });

    it('refuses it for another uuid or secret', () => {
        expect(
            unsubscribeTokenValid(
                '00000000-0000-0000-0000-000000000000',
                token,
                SECRET,
            ),
        ).toBe(false);
        expect(unsubscribeTokenValid(UUID, token, 'other-secret')).toBe(false);
    });

    it('refuses a changed, truncated or empty token', () => {
        const flipped = (token[0] === 'A' ? 'B' : 'A') + token.slice(1);
        expect(unsubscribeTokenValid(UUID, flipped, SECRET)).toBe(false);
        expect(unsubscribeTokenValid(UUID, token.slice(0, -1), SECRET)).toBe(
            false,
        );
        expect(unsubscribeTokenValid(UUID, '', SECRET)).toBe(false);
    });

    it('refuses everything without a secret', () => {
        expect(unsubscribeTokenValid(UUID, token, '')).toBe(false);
    });
});
