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

import { SHARE_RECIPIENT_PARAM } from './parseSharedPath.js';
import { findSavedAccount } from './savedAccounts.js';
import { isTokenForAnotherUser } from './tokenUser.js';

/**
 * The query parameter naming the account a link is for. puter.js puts it on
 * the GUI pages it opens, and share emails on their links.
 */
export const LINKED_ACCOUNT_PARAM = SHARE_RECIPIENT_PARAM;

/**
 * The saved account a link names, when the page isn't already running as it.
 *
 * Popups, embeds (`embedded`) and `action` flows act for whoever opened them,
 * so a link must not change their account.
 *
 * @param {Object} opts
 * @param {URLSearchParams} opts.params
 * @param {string | undefined} opts.action
 * @param {boolean} opts.embedded
 * @param {string | null} opts.token - the active session's; null when signed out
 * @param {Array<Record<string, unknown>>} opts.savedUsers - `logged_in_users`
 * @returns {Record<string, unknown> | null}
 */
export const linkedAccountToOpen = ({ params, action, embedded, token, savedUsers }) => {
    if ( action || embedded ) return null;
    const saved = findSavedAccount(savedUsers, params.get(LINKED_ACCOUNT_PARAM)?.toLowerCase());
    if ( ! saved ) return null;
    // The stored user can be older than the token, which the session cookie decides.
    return !token || isTokenForAnotherUser(token, saved) ? saved : null;
};
