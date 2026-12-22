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

import { parse_url_paths } from './urlPaths.js';

const APP_LANDING = /^\/app\/[^/]+\/?$/i;

// Any path the desktop launches an app from (see UIDesktop).
const isAppLaunchPath = (pathname) => {
    const [first, second] = parse_url_paths(pathname);
    return first?.toLowerCase() === 'app' && !!second;
};

/**
 * Whether a page load boots the dashboard instead of the desktop. The root
 * path and any `/app/<name>` path boot the dashboard unless the page is an iframe embed
 * or a popup, which the desktop still handles; `/dashboard` always does.
 *
 * @param {Object} location
 * @param {string} location.pathname
 * @param {boolean} location.inIframe
 * @param {boolean} location.embeddedInPopup
 * @returns {boolean}
 */
export function bootsDashboard ({ pathname, inIframe, embeddedInPopup }) {
    if ( pathname === '/dashboard' || pathname === '/dashboard/' ) return true;
    if ( pathname !== '/' && !isAppLaunchPath(pathname) ) return false;
    return !embeddedInPopup && !inIframe;
}

/**
 * The file an `/app/<name>?file=` link names (what `puter.fs.getShareLink()`
 * builds), as a uid or path, or null for any other page.
 *
 * @param {string} pathname
 * @param {URLSearchParams} searchParams
 * @returns {string | null}
 */
export function appLinkFile (pathname, searchParams) {
    if ( ! APP_LANDING.test(pathname) ) return null;
    return searchParams.get('file') || null;
}
