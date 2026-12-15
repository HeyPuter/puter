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
 * Host of the `index_url` a migration-seeded built-in app carries. The GUI
 * serves those apps itself, at `<gui origin>/builtin/<name>`.
 */
export const BUILTIN_APPS_HOST = 'builtins.namespaces.puter.com';

/**
 * The address a browser can open an app at, or null for a built-in app and for
 * an `index_url` that isn't an http(s) URL.
 */
export function appOwnUrl(
    app: { index_url?: unknown } | null | undefined,
): string | null {
    if (typeof app?.index_url !== 'string') return null;
    let url: URL;
    try {
        url = new URL(app.index_url);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.hostname === BUILTIN_APPS_HOST) return null;
    return url.toString();
}
