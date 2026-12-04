// @vitest-environment jsdom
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

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetIfSessionEnded, forgetSavedAccount, readSavedAccount } from './savedAccounts.js';

const API = 'https://api.puter.test';
const alice = { uuid: 'alice-uuid', username: 'alice', auth_token: 'alice-token' };
const bob = { uuid: 'bob-uuid', username: 'bob', auth_token: 'bob-token' };

const reply = (status, body) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
const stored = () => JSON.parse(localStorage.getItem('logged_in_users'));

beforeEach(() => {
    localStorage.clear();
    window.api_origin = API;
    window.AUTH_TOKEN_KEY_V2 = 'auth_token_v2';
    window.logged_in_users = [alice, bob];
    window.user = alice;
    window.auth_token = alice.auth_token;
    localStorage.setItem('logged_in_users', JSON.stringify([alice, bob]));
    localStorage.setItem('user', JSON.stringify(alice));
    localStorage.setItem('auth_token_v2', alice.auth_token);
});

describe('readSavedAccount', () => {
    const read = (fetchImpl, saved = bob) => readSavedAccount({ saved, apiOrigin: API, fetchImpl });

    it('reads the account with its own token', async () => {
        const fetchImpl = vi.fn(async () => reply(200, { uuid: bob.uuid }));
        expect(await read(fetchImpl)).toEqual({ user: { uuid: bob.uuid }, ended: false });
        expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe('Bearer bob-token');
    });

    it.each([
        ['an ended session or deleted account', 401, { code: 'token_auth_failed' }],
        ['a session that has to sign in again', 401, { code: 'reauth_required' }],
        ['a suspended account', 403, { code: 'forbidden' }],
    ])('reports %s as ended', async (_, status, body) => {
        expect(await read(async () => reply(status, body))).toEqual({ user: null, ended: true });
    });

    it.each([
        ['a rate limit', 429, { code: 'too_many_requests' }],
        ['an outage', 503, { code: 'db_unavailable' }],
        ['a proxy\'s own refusal', 403, '<html>Blocked</html>'],
    ])('does not take %s for an ended session', async (_, status, body) => {
        expect(await read(async () => reply(status, body))).toEqual({ user: null, ended: false });
    });

    it('does not take an unreachable API for an ended session', async () => {
        const fetchImpl = async () => {
            throw new TypeError('Failed to fetch');
        };
        expect(await read(fetchImpl)).toEqual({ user: null, ended: false });
    });

    it('reports an account saved without a token as ended, without asking', async () => {
        const fetchImpl = vi.fn();
        expect(await read(fetchImpl, { ...bob, auth_token: null })).toEqual({ user: null, ended: true });
        expect(fetchImpl).not.toHaveBeenCalled();
    });
});

describe('forgetSavedAccount', () => {
    it('removes only that account and keeps the active one signed in', () => {
        forgetSavedAccount(bob);
        expect(window.logged_in_users).toEqual([alice]);
        expect(stored()).toEqual([alice]);
        expect(window.user).toBe(alice);
        expect(localStorage.getItem('auth_token_v2')).toBe(alice.auth_token);
    });

    it('keeps a stored session another tab has since signed in to', () => {
        const renewed = { ...bob, auth_token: 'bob-token-2' };
        localStorage.setItem('logged_in_users', JSON.stringify([alice, renewed]));
        forgetSavedAccount(bob);
        expect(stored()).toEqual([alice, renewed]);
    });

    it('signs the browser out of it when it was the active account', () => {
        forgetSavedAccount(alice);
        expect(stored()).toEqual([bob]);
        expect(window.user).toBeNull();
        expect(window.auth_token).toBeNull();
        expect(localStorage.getItem('user')).toBeNull();
        expect(localStorage.getItem('auth_token_v2')).toBeNull();
    });

    it('keeps the active account when only its saved copy had an old token', () => {
        window.auth_token = 'alice-token-2';
        localStorage.setItem('auth_token_v2', 'alice-token-2');
        forgetSavedAccount(alice);
        expect(window.user).toBe(alice);
        expect(localStorage.getItem('auth_token_v2')).toBe('alice-token-2');
    });
});

describe('forgetIfSessionEnded', () => {
    it('forgets the account only when its session ended', async () => {
        globalThis.fetch = vi.fn(async () => reply(503, {}));
        expect(await forgetIfSessionEnded(bob)).toBe(false);
        expect(stored()).toEqual([alice, bob]);

        globalThis.fetch = vi.fn(async () => reply(401, { code: 'token_auth_failed' }));
        expect(await forgetIfSessionEnded(bob)).toBe(true);
        expect(stored()).toEqual([alice]);
    });
});
