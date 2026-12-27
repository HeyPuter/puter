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

import { is_owned_by_me } from '../../../helpers/pathOwner.js';
import { shared_mode_for } from '../../../helpers/sharedAccess.js';

/**
 * Whether you may change the contents and details of the item at `path`.
 *
 * @param {string} path
 * @returns {Promise<boolean>}
 */
export const canWrite = async (path) => {
    if ( typeof path !== 'string' || path === '' ) return false;
    if ( path === window.trash_path || path.startsWith(`${window.trash_path}/`) ) return false;
    if ( is_owned_by_me(path) ) return true;
    return ['write', 'manage'].includes(await shared_mode_for(path));
};
