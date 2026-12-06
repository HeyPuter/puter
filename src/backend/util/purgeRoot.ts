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
 * A purge root is a top-level directory holding entries their owner already
 * deleted, until a background task removes them. No username can start with a
 * dot, so no home path leads into one.
 */
export const PURGE_ROOT_PREFIX = '.purge-';

/** At or under a purge root: deleted, and only waiting to be removed. */
export const isPurgedPath = (path: string): boolean =>
    path.startsWith(`/${PURGE_ROOT_PREFIX}`);
