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
 * Background task that reads embedded metadata out of the images already under
 * a folder. Queued by `FileMetadataService.queueScan`; registered by whatever
 * can parse them.
 */
export const FILE_METADATA_SCAN_TASK = 'fileMetadata.scan';

export interface FileMetadataScanPayload {
    /** The folder to walk, or a single file. */
    rootUid: string;
    /** Events handler runs that led to the scan; see `Actor.handlerDepth`. */
    handlerDepth?: number;
}

export const scanPayload = (
    rootUid: string,
    handlerDepth = 0,
): FileMetadataScanPayload => ({
    rootUid,
    ...(handlerDepth > 0 ? { handlerDepth } : {}),
});

/**
 * Names of the files a scan reads; it passes over others, unless they hold what
 * was read from them under such a name.
 */
export const SCANNED_FILE_NAME = /\.(jpe?g|jpe|jfif|png|webp|tiff?)$/i;
