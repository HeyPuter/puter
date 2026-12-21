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
 * Builtin app names the platform launches by name, and ones that would read as
 * part of the platform. Compared lowercase.
 */
const RESERVED_APP_NAMES: ReadonlySet<string> = new Set([
    'app-center',
    'dev-center',
    'explorer',
    'scim',
    'trash',
]);

// The app an origin's first sign-in creates is named after its `app-<uuid>` uid.
const APP_UID_NAME_REGEX =
    /^app-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a new or renamed app may not take this name. */
export const isReservedAppName = (name: string): boolean =>
    RESERVED_APP_NAMES.has(name.toLowerCase()) || APP_UID_NAME_REGEX.test(name);
