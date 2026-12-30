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

// Shortcut files (.app, .weblink) are JSON that carries its own icon. The file
// may be someone else's, so its size and its icon are checked before use.

// Room for the largest icon "Change Icon" stores: a 512 KB SVG, as base64.
const MAX_BYTES = 1024 * 1024;

const MAX_ENTRIES = 500;

/** @type {Map<string, { version: string, icon: Promise<string | null> }>} */
const cache = new Map();

/**
 * The icon `iconFrom` finds in a shortcut file's text, or null when there is
 * none to show. One version of a file is read once; a failed read is retried.
 *
 * @param {{ path?: string, uid?: string, size?: number, modified?: number | string }} fsentry
 * @param {(text: string) => string | null | Promise<string | null>} iconFrom
 * @returns {Promise<string | null>}
 */
export const readShortcutIcon = async ({ path, uid, size, modified }, iconFrom) => {
    if ( !path || size > MAX_BYTES ) return null;

    const version = `${uid}|${modified}|${size}`;
    const hit = cache.get(path);
    // Re-insert so eviction drops the least recently used first.
    cache.delete(path);
    if ( hit?.version === version ) {
        cache.set(path, hit);
        return hit.icon;
    }

    const read = (async () => {
        // The entry may have come without a size, so the read is limited too.
        const content = await puter.fs.read({ path, byte_count: MAX_BYTES });
        return typeof content === 'string' ? content : await content.text();
    })();
    const icon = read.then(iconFrom).catch(() => null);

    // Without a modified time, a changed file would look the same.
    if ( modified ) {
        const entry = { version, icon };
        cache.set(path, entry);
        while ( cache.size > MAX_ENTRIES ) cache.delete(cache.keys().next().value);
        read.catch(() => {
            if ( cache.get(path) === entry ) cache.delete(path);
        });
    }
    return icon;
};

/**
 * Makes the next redraw read a shortcut file again.
 *
 * @param {string} path
 */
export const forgetShortcutIcon = path => cache.delete(path);

const originOf = (url) => {
    try {
        return new URL(url).origin;
    } catch {
        return null;
    }
};

/**
 * An app icon as an address the browser can load without leaving Puter: an
 * inline image, the API's /app-icon endpoint, or a file on the icons site.
 * Null for anything else.
 *
 * @param {unknown} icon
 * @returns {string | null}
 */
export const trustedAppIcon = (icon) => {
    if ( typeof icon !== 'string' ) return null;
    if ( /^data:image\//i.test(icon) ) return /["'<>`\s]/.test(icon) ? null : icon;

    let url;
    try {
        url = new URL(icon, window.gui_origin);
    } catch {
        return null;
    }
    if ( url.protocol !== 'https:' && url.protocol !== 'http:' ) return null;

    const trusted = [window.api_origin, window.gui_origin].map(originOf).includes(url.origin)
        ? /^\/app-icon\/[\w-]+(?:\/\d+)?\/?$/.test(url.pathname)
        : url.hostname === `puter-app-icons.${window.hosting_domain}` && /^\/app-[\w-]+\.png$/.test(url.pathname);
    return trusted ? url.href : null;
};
