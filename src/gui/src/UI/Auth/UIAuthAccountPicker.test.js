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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reply, resetAuthGlobals, screen } from './authTestSetup.js';

vi.mock('../UIWindowEmailConfirmationRequired.js', () => ({ default: vi.fn() }));
vi.mock('../UIWindowPhoneVerificationRequired.js', () => ({ default: vi.fn() }));
vi.mock('../UIWindowCardVerificationRequired.js', () => ({ default: vi.fn() }));
vi.mock('../Dashboard/UITwoFactorRequired.js', () => ({ default: vi.fn() }));

const { activeAuthFlow } = await import('./authFlow.js');
const { default: UIAuthAccountPicker } = await import('./UIAuthAccountPicker.js');

const alice = { uuid: 'alice-uuid', username: 'alice', auth_token: 'alice-token' };
const bob = { uuid: 'bob-uuid', username: 'bob', auth_token: 'bob-token' };

/** Answers `/whoami` for these tokens' accounts; the others' sessions ended. */
const liveSessions = (...accounts) => {
    globalThis.fetch = vi.fn(async (url, init) => {
        if ( new URL(url).pathname !== '/whoami' ) return reply(200, { providers: [] });
        const account = accounts.find(({ auth_token }) => init.headers.Authorization === `Bearer ${auth_token}`);
        return account ? reply(200, { uuid: account.uuid }) : reply(401, { code: 'token_auth_failed' });
    });
};
const pick = (account) => $(`.auth-account[data-uuid="${account.uuid}"]`).trigger('click');
const shown = () => screen().find('.auth-account').get().map(el => el.dataset.uuid);
const status = () => screen().find('.dashboard-form-status').text();

beforeEach(() => {
    resetAuthGlobals();
    localStorage.clear();
    window.user = null;
    window.logged_in_users = [alice, bob];
    localStorage.setItem('logged_in_users', JSON.stringify([alice, bob]));
});
afterEach(() => activeAuthFlow()?.finish(false));

describe('picking a saved account', () => {
    it('continues as it when its session is live', async () => {
        liveSessions(alice, bob);
        const result = UIAuthAccountPicker({ reload_on_success: false });
        pick(bob);
        expect(await result).toBe(true);
        expect(window.update_auth_data).toHaveBeenCalledWith('bob-token', bob);
    });

    it('removes it when its session ended, and lets another be picked', async () => {
        liveSessions(alice);
        const result = UIAuthAccountPicker({ reload_on_success: false });
        pick(bob);
        await vi.waitFor(() => expect(shown()).toEqual([alice.uuid]));
        expect(status()).toBe('saved_account_session_ended:bob');
        expect(JSON.parse(localStorage.getItem('logged_in_users'))).toEqual([alice]);
        expect(window.update_auth_data).not.toHaveBeenCalled();

        pick(alice);
        expect(await result).toBe(true);
        expect(window.update_auth_data).toHaveBeenCalledWith('alice-token', alice);
    });

    it('asks to log in once no account is left', async () => {
        window.logged_in_users = [bob];
        liveSessions();
        UIAuthAccountPicker({ reload_on_success: false });
        pick(bob);
        await vi.waitFor(() => expect(screen().data('screen')).toBe('login'));
        expect(status()).toBe('saved_account_session_ended:bob');
        expect(window.logged_in_users).toEqual([]);
    });
});
