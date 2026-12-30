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
import { shared_mode_for, shared_root_for } from '../../../helpers/sharedAccess.js';

/** The answer for a path that no share decides about, else null. */
const withoutShares = (path) => {
    if ( typeof path !== 'string' || path === '' ) return false;
    if ( path === window.trash_path || path.startsWith(`${window.trash_path}/`) ) return false;
    return is_owned_by_me(path) || null;
};
const allowsWriting = mode => ['write', 'manage'].includes(mode);

/**
 * Whether you may change the contents and details of the item at `path`.
 *
 * @param {string} path
 * @returns {Promise<boolean>}
 */
export const canWrite = async (path) => withoutShares(path) ?? allowsWriting(await shared_mode_for(path));

/**
 * As `canWrite`, by the shares loaded so far, for a menu that can't wait.
 *
 * @param {string} path
 * @returns {boolean}
 */
export const canWriteNow = (path) => withoutShares(path) ?? allowsWriting(shared_root_for(path)?.mode);
