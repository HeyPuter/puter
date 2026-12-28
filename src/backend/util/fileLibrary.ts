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

import { HttpError } from '../core/http/HttpError.js';
import type { IConfig } from '../types.js';

export type FileLibraryPart =
    | 'metadata'
    | 'versions'
    | 'publicLinks'
    | 'uploadLinks';
export type FileLibrarySwitches = Record<FileLibraryPart, boolean>;

/**
 * Which file library parts this deployment has on for anyone at all. For where
 * no account is known yet; anywhere else ask `fileLibraryFor`.
 */
export const fileLibrarySwitches = (config: IConfig): FileLibrarySwitches => ({
    metadata: config.fileLibrary?.metadata === true,
    versions: config.fileLibrary?.versions === true,
    publicLinks: config.fileLibrary?.publicLinks === true,
    uploadLinks: config.fileLibrary?.uploadLinks === true,
});

/**
 * Which parts are on for one account. What is kept or done for a file goes by
 * its owner; a route also asks about whoever makes the request.
 */
export const fileLibraryFor = (
    config: IConfig,
    userId: number | null | undefined,
): FileLibrarySwitches => {
    const userIds = config.fileLibrary?.userIds;
    if (!userIds || (userId != null && userIds.includes(userId))) {
        return fileLibrarySwitches(config);
    }
    return {
        metadata: false,
        versions: false,
        publicLinks: false,
        uploadLinks: false,
    };
};

/** Refuses as if the route did not exist while `part` is off for `userId`. */
export const assertFileLibraryEnabled = (
    config: IConfig,
    part: FileLibraryPart,
    userId: number | null | undefined,
): void => {
    if (fileLibraryFor(config, userId)[part]) return;
    throw new HttpError(404, 'Not found', { legacyCode: 'not_enabled' });
};
