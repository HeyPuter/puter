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
 * Whether this page load opens something the visitor came for, which the
 * shell's anonymous markup (such as the marketing homepage) must not cover:
 * an action, an error from the page that sent them here, or the account
 * picker a signed-out browser with saved accounts gets.
 *
 * @param {Object} boot
 * @param {string | undefined} boot.action
 * @param {URLSearchParams} boot.params
 * @param {boolean} boot.signedIn
 * @param {number} boot.savedAccounts
 * @returns {boolean}
 */
export function bootShowsDesktopUi ({ action, params, signedIn, savedAccounts }) {
    if ( action ) return true;
    if ( params.has('error') || params.has('auth_error') ) return true;
    return !signedIn && savedAccounts > 0;
}

/** Removes the shell's anonymous markup for the rest of this page. */
export function removeAnonymousMarkup (root = document) {
    root.querySelectorAll('.hide-if-logged-in').forEach((el) => el.remove());
}
