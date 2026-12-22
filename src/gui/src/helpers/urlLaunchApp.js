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
 * The app an `/app/<name>` address asks the desktop to launch, or null. A
 * desktop inside a frame launches nothing from its address, since the framing
 * page picked it.
 *
 * @param {Object} page
 * @param {string[]} page.urlPaths - route segments (`window.url_paths`)
 * @param {boolean} page.inIframe
 * @returns {string | null}
 */
export function urlLaunchApp ({ urlPaths, inIframe }) {
    if ( inIframe ) return null;
    if ( urlPaths[0]?.toLocaleLowerCase() !== 'app' ) return null;
    return urlPaths[1] || null;
}
