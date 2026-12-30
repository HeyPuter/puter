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

export type MetadataValue = string | number | boolean | string[];

/** What was read out of a file's own bytes. */
export interface EmbeddedMetadata {
    /** Standard fields, and any others the file has, by name. */
    fields: Record<string, MetadataValue>;
    /** Never indexed or listed. */
    gps?: { latitude: number; longitude: number };
}

/** What people set; null hides the value the file itself carries. */
export type CustomMetadata = Record<string, MetadataValue | null>;

/** What a standard field holds. */
export type MetadataFieldType = 'text' | 'number' | 'date' | 'tags';

export interface FileMetadataRow {
    custom: CustomMetadata;
    embedded: EmbeddedMetadata | null;
    /** ETag of the bytes `embedded` was read from. */
    contentKey: string | null;
    revision: number;
}

/** An entry on the way up from another one. */
export interface LineageNode {
    id: number;
    uuid: string;
    parentUid: string | null;
    userId: number;
    name: string;
    isDir: boolean;
    modified: number;
    size: number;
}

/** One conditional write to a file's metadata. */
export interface MetadataWrite {
    entryId: number;
    entryUuid: string;
    /** The revision this was worked out from; null when there was no row. */
    revision: number | null;
    custom: CustomMetadata;
    embedded: EmbeddedMetadata | null;
    contentKey: string | null;
    /** Left as it is when undefined. */
    updatedBy?: number | null;
}
