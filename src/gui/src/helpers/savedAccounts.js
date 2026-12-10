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

import { isSessionAuthError } from '../util/sessionAuth.js';

/**
 * The account with this uuid among the browser's saved ones, if its token is
 * saved too.
 *
 * @param {Array<Record<string, unknown>> | null | undefined} savedUsers - `logged_in_users`
 * @param {string | null | undefined} uuid - in lower case
 * @returns {Record<string, unknown> | null}
 */
export const findSavedAccount = (savedUsers, uuid) => {
    if ( !uuid || !Array.isArray(savedUsers) ) return null;
    return savedUsers.find(user =>
        typeof user?.uuid === 'string' && user.uuid.toLowerCase() === uuid &&
        typeof user.auth_token === 'string' && user.auth_token) ?? null;
};

/**
 * Whether `/whoami` refused the session itself: it ended, or its account was
 * deleted or suspended. A rate limit or an outage says nothing about it.
 *
 * @param {Response} response
 * @returns {Promise<boolean>}
 */
const refusesSession = async (response) => {
    if ( response.status !== 401 && response.status !== 403 ) return false;
    const body = await response.json();
    // The only `forbidden` a user's own session gets here is a suspension.
    return isSessionAuthError(response, body) || (response.status === 403 && body?.code === 'forbidden');
};

/**
 * Reads a saved account with its own token, leaving the active session alone.
 * Never rejects.
 *
 * @param {Object} opts
 * @param {Record<string, unknown>} opts.saved - from {@link findSavedAccount}
 * @param {string} opts.apiOrigin
 * @param {typeof fetch} [opts.fetchImpl]
 * @returns {Promise<{ user: Record<string, unknown> | null, ended: boolean }>}
 *   `user` is its `/whoami`, null when it couldn't be read; `ended` is whether
 *   that's because the saved session can't sign in to it anymore
 */
export const readSavedAccount = async ({ saved, apiOrigin, fetchImpl = fetch }) => {
    if ( ! saved.auth_token ) return { user: null, ended: true };
    try {
        const response = await fetchImpl(new URL('/whoami', apiOrigin), {
            headers: { Authorization: `Bearer ${saved.auth_token}` },
        });
        if ( ! response.ok ) return { user: null, ended: await refusesSession(response) };
        const user = await response.json();
        const matches = typeof user?.uuid === 'string' && user.uuid.toLowerCase() === saved.uuid.toLowerCase();
        return { user: matches ? user : null, ended: false };
    } catch {
        return { user: null, ended: false };
    }
};

/**
 * Takes an account whose session ended off this browser's saved ones. If it
 * was also the active account, the browser is left signed out.
 *
 * @param {Record<string, unknown>} saved - its `logged_in_users` entry
 */
export const forgetSavedAccount = (saved) => {
    const { uuid, auth_token: token } = saved;
    window.logged_in_users = window.logged_in_users.filter(user => user.uuid !== uuid);

    // Another tab may have signed in to it again since this one loaded.
    let stored;
    try {
        stored = JSON.parse(localStorage.getItem('logged_in_users'));
    } catch {
        stored = null;
    }
    if ( Array.isArray(stored) ) {
        localStorage.setItem('logged_in_users', JSON.stringify(
            stored.filter(user => user?.uuid !== uuid || user.auth_token !== token),
        ));
    }

    if ( window.user?.uuid !== uuid || (window.auth_token && window.auth_token !== token) ) return;
    // The next load would put a stored user back in an empty list.
    window.user = null;
    window.auth_token = null;
    localStorage.removeItem('user');
    if ( localStorage.getItem(window.AUTH_TOKEN_KEY_V2) === token ) {
        localStorage.removeItem(window.AUTH_TOKEN_KEY_V2);
    }
};

/**
 * Checks a saved account before switching to it, and forgets it if its session
 * ended.
 *
 * @param {Record<string, unknown>} saved - its `logged_in_users` entry
 * @returns {Promise<boolean>} whether it was forgotten
 */
export const forgetIfSessionEnded = async (saved) => {
    const { ended } = await readSavedAccount({ saved, apiOrigin: window.api_origin });
    if ( ended ) forgetSavedAccount(saved);
    return ended;
};
