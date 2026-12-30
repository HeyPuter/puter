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

export interface FSEntry {
    id: number;
    uuid: string;
    uid: string;
    userId: number;
    parentId: number | null;
    parentUid: string | null;
    path: string;
    name: string;
    isDir: boolean;
    bucket: string | null;
    bucketRegion: string | null;
    publicToken: string | null;
    fileRequestToken: string | null;
    isShortcut: boolean;
    shortcutTo: number | null;
    associatedAppId: number | null;
    layout: string | null;
    sortBy: 'name' | 'modified' | 'type' | 'size' | null;
    sortOrder: 'asc' | 'desc' | null;
    isPublic: boolean | null;
    thumbnail: string | null;
    immutable: boolean;
    metadata: string | null;
    modified: number;
    created: number | null;
    accessed: number | null;
    size: number | null;
    symlinkPath: string | null;
    isSymlink: boolean;
    subdomains: FSEntrySubdomain[];
    workers: FSEntrySubdomain[];
    hasWebsite?: boolean;
    suggestedApps: unknown[]; // TODO DS: type with app row
}

/**
 * True when an entry has no backing S3 object. Empty files (size 0) created via
 * `touch`/`createNonFileEntry` never upload to S3 and leave `bucket` null; real
 * files always store a non-null bucket on write, so a null bucket on a size-0
 * entry reliably means there is nothing in S3 to read or copy. A real file
 * whose object went missing keeps its bucket, so this stays false and the usual
 * missing-object handling still applies.
 */
export const hasNoBackingS3Object = (entry: FSEntry): boolean =>
    (entry.size ?? 0) === 0 && entry.bucket === null;

/** A node and the directories above it that exist, deepest first. */
export type AncestorChain = Array<{ uid: string; path: string }>;

export interface FSEntrySubdomain {
    uuid: string;
    address: string; // `${config.protocol}://${subdomain}.${'puter.site'|'puter.work'}` depending on wether dir or file
    subdomain: string;
}

export interface FSEntryWriteInput {
    path: string;
    size: number;
    contentType?: string;
    checksumSha256?: string;
    metadata?: string | Record<string, unknown> | null;
    thumbnail?: string | null;
    associatedAppId?: number | null;
    overwrite?: boolean;
    /**
     * Only overwrite the file with this uid: refused if another one, or none,
     * is at `path`, or if what it holds would not be kept as a version.
     */
    expectedUid?: string;
    dedupeName?: boolean;
    createMissingParents?: boolean;
    immutable?: boolean;
    isPublic?: boolean | null;
    multipartPartSize?: number;
}

export interface FSEntryCreateInput extends FSEntryWriteInput {
    userId: number;
    uuid: string;
    bucket: string;
    bucketRegion: string;
    /**
     * Only update the row at `path` holding `uuid`, never insert: anything else
     * there, or nothing, is a 409.
     */
    replaceOnly?: boolean;
    /** The entry this is a copy of, whose stored file metadata it is given. */
    copyOf?: number;
}

export interface PendingUploadSession {
    id: number;
    sessionId: string;
    userId: number;
    appId: number | null;
    parentUid: string;
    parentPath: string;
    targetName: string;
    targetPath: string;
    overwriteTargetUid: string | null;
    contentType: string;
    size: number;
    checksumSha256: string | null;
    uploadMode: 'single' | 'multipart';
    multipartUploadId: string | null;
    multipartPartSize: number | null;
    multipartPartCount: number | null;
    storageProvider: string;
    bucket: string | null;
    bucketRegion: string | null;
    objectKey: string;
    status: string;
    failureReason: string | null;
    metadataJson: string | null;
    createdAt: number;
    updatedAt: number;
    expiresAt: number;
    consumedAt: number | null;
    completedAt: number | null;
    // Whose allowance the storage lease is held against, and how many bytes —
    // null for sessions that predate lease tracking, so nothing is released
    // for them.
    reservationOwnerId?: number | null;
    reservedBytes?: number | null;
    uploadLink?: SessionUploadLink | null;
}

/** The link that a visitor without an account started an upload through. */
export interface SessionUploadLink {
    /** Of the link's share row. */
    uid: string;
    /** What to call the file, if that is still free once it has arrived. */
    name: string;
}

export interface PendingUploadCreateInput {
    sessionId: string;
    userId: number;
    appId: number | null;
    parentUid: string;
    parentPath: string;
    targetName: string;
    targetPath: string;
    overwriteTargetUid: string | null;
    contentType: string;
    size: number;
    checksumSha256: string | null;
    uploadMode: 'single' | 'multipart';
    multipartUploadId: string | null;
    multipartPartSize: number | null;
    multipartPartCount: number | null;
    storageProvider: string;
    bucket: string;
    bucketRegion: string;
    objectKey: string;
    metadataJson: string;
    expiresAt: number;
    reservationOwnerId?: number | null;
    reservedBytes?: number | null;
    uploadLink?: SessionUploadLink | null;
}
