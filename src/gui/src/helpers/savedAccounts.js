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
 * Reads a saved account with its own token, leaving the active session alone.
 * Null when the API no longer accepts the token. Never rejects.
 *
 * @param {Object} opts
 * @param {Record<string, unknown>} opts.saved - from {@link findSavedAccount}
 * @param {string} opts.apiOrigin
 * @param {typeof fetch} [opts.fetchImpl]
 * @returns {Promise<Record<string, unknown> | null>} its `/whoami`
 */
export const readSavedAccount = async ({ saved, apiOrigin, fetchImpl = fetch }) => {
    try {
        const response = await fetchImpl(new URL('/whoami', apiOrigin), {
            headers: { Authorization: `Bearer ${saved.auth_token}` },
        });
        if ( ! response.ok ) return null;
        const user = await response.json();
        return typeof user?.uuid === 'string' && user.uuid.toLowerCase() === saved.uuid.toLowerCase() ? user : null;
    } catch {
        return null;
    }
};
