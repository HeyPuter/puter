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

import { BUILTIN_PREFIX } from '../../helpers/appLaunchUrl.js';

/**
 * The address a My Apps tile's "Copy link" copies: a website shortcut's own
 * site, or the app's index_url. A built-in app has no address of its own, and
 * neither does a folder, so they get an empty string and no "Copy link".
 *
 * @param {{ targetLink?: string, indexUrl?: string }} tile - the tile's dataset
 * @returns {string}
 */
export function appCopyLink ({ targetLink, indexUrl } = {}) {
    if ( targetLink ) return targetLink;
    if ( indexUrl && ! indexUrl.startsWith(BUILTIN_PREFIX) ) return indexUrl;
    return '';
}
