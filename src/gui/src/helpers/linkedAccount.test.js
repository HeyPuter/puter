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
import { linkedAccountToOpen } from './linkedAccount.js';

const ALICE = '0b1c9a52-3f0e-4c7a-9a65-2f6d1e8b7c40';
const BOB = '7d3e2f10-8a4b-4c6d-9e1f-0a2b3c4d5e6f';

const tokenFor = (uuid) => `h.${btoa(JSON.stringify({ t: 'gui', uu: uuid }))}.s`;
const alice = { uuid: ALICE, username: 'alice', auth_token: tokenFor(ALICE) };
const bob = { uuid: BOB, username: 'bob', auth_token: tokenFor(BOB) };

const open = ({ user = BOB, ...overrides } = {}) => linkedAccountToOpen({
    params: new URLSearchParams(user === null ? '' : { user_uuid: user }),
    action: undefined,
    embedded: false,
    token: alice.auth_token,
    savedUsers: [alice, bob],
    ...overrides,
});

describe('linkedAccountToOpen', () => {
    it('opens the saved account the link names', () => {
        expect(open()).toBe(bob);
        expect(open({ user: BOB.toUpperCase() })).toBe(bob);
    });

    it('opens it when no account is active', () => {
        expect(open({ token: null })).toBe(bob);
    });

    it('keeps the active account when the link names it or no one', () => {
        expect(open({ user: ALICE })).toBeNull();
        expect(open({ user: null })).toBeNull();
        expect(open({ user: '' })).toBeNull();
    });

    it('keeps the active account when the named one has no saved session here', () => {
        expect(open({ savedUsers: [alice] })).toBeNull();
        expect(open({ savedUsers: [alice, { ...bob, auth_token: '' }] })).toBeNull();
        expect(open({ savedUsers: null })).toBeNull();
    });

    // They act for whoever opened them; a link must not choose their account.
    it('leaves embeds and actions alone', () => {
        expect(open({ embedded: true })).toBeNull();
        expect(open({ action: 'authme' })).toBeNull();
    });
});
