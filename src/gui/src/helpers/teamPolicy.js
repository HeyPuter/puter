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

/** Apps the desktop needs, which no team blocks: `ALWAYS_ALLOWED_APPS` on the server. */
export const ALWAYS_ALLOWED = new Set(['explorer', 'trash', 'editor', 'code', 'viewer', 'pdf', 'player']);

/**
 * Whether the user's team lets this account open an app. The server decides;
 * this only spares a tile or a launch it would refuse.
 *
 * @param {{ name?: string, uid?: string, uuid?: string }} app
 * @returns {boolean}
 */
export function teamAllowsApp (app) {
    const access = window.user?.teamPolicy?.apps;
    if ( ! access || access.mode === 'all' || ALWAYS_ALLOWED.has(app?.name) ) return true;
    const uid = app?.uid ?? app?.uuid;
    // Without a uid there is nothing to compare; the server still refuses it.
    if ( ! uid ) return true;
    return access.uids.includes(uid) === (access.mode === 'allow');
}
