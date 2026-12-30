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

import type { Readable } from 'node:stream';

export interface SignedUploadInput {
    bucket: string;
    objectKey: string;
    size: number;
    contentType: string;
    uploadMode: 'single' | 'multipart';
    expiresInSeconds: number;
    multipartPartSize?: number;
    /** That size as it is, where otherwise only a larger one than usual counts. */
    exactPartSize?: boolean;
}

export interface SignedUploadPart {
    partNumber: number;
    url: string;
}

export interface SignedUploadResult {
    uploadMode: 'single' | 'multipart';
    expiresAt: number;
    url?: string;
    multipartUploadId?: string;
    multipartPartSize?: number;
    multipartPartCount?: number;
    multipartPartUrls?: SignedUploadPart[];
}

export interface MultipartCompletePart {
    partNumber: number;
    etag: string;
}

export interface MultipartCompleteInput {
    bucket: string;
    objectKey: string;
    multipartUploadId: string;
    parts: MultipartCompletePart[];
}

export interface SignedMultipartPartUrlsInput {
    bucket: string;
    objectKey: string;
    multipartUploadId: string;
    partNumbers: number[];
    expiresInSeconds: number;
    // When both are known, each part URL is signed with the exact
    // `Content-Length` that part must carry. Omit to leave parts unbound.
    declaredTotalSize?: number;
    multipartPartSize?: number;
}

export interface ServerUploadInput {
    bucket: string;
    objectKey: string;
    contentType: string;
    body: Buffer | Uint8Array | string | Readable;
    contentLength?: number;
    sizeHint?: number;
    /** Bytes a streamed `body` has produced so far. */
    streamedSize?: () => number;
}

export interface GetObjectInput {
    bucket: string;
    objectKey: string;
    range?: string;
    /** An earlier version; the current one when left out. */
    versionId?: string;
}

export interface ObjectHead {
    size: number | null;
    contentType: string | null;
    etag: string | null;
    /** What it was stored with, names in lower case. */
    metadata: Record<string, string>;
    /** Left out where the bucket keeps no versions. */
    versionId?: string;
    /** In an archive tier, so it can't be read until it is retrieved. */
    archived: boolean;
}

export interface ObjectVersion {
    versionId: string;
    size: number;
    modified: Date | null;
    isCurrent: boolean;
    archived: boolean;
}

/**
 * `suspended`: the versions it has are kept, but an overwrite adds none.
 * `unknown`: the store won't say. Any versions there may be readable, but an
 * overwrite can't count on adding one.
 */
export type BucketVersioning = 'enabled' | 'suspended' | 'none' | 'unknown';

export interface ListObjectVersionsInput {
    bucket: string;
    objectKey: string;
    /** Resume after this version. */
    after?: string;
    /** At most this many; the store's page size otherwise. */
    limit?: number;
}

export interface SignedReadInput {
    bucket: string;
    objectKey: string;
    expiresInSeconds: number;
    /** Served as the response `Content-Type` in place of the stored one. */
    contentType?: string;
}

export interface GetObjectResult {
    body: Readable;
    contentLength: number | null;
    contentType: string | null;
    contentRange: string | null;
    etag: string | null;
    lastModified: Date | null;
}

export interface CopyObjectInput {
    sourceBucket: string;
    sourceKey: string;
    /** Copy this version of the source rather than its current one. */
    sourceVersionId?: string;
    destinationBucket: string;
    destinationKey: string;
    contentType?: string;
    metadataDirective?: 'COPY' | 'REPLACE';
    /** Stored with the copy. Takes `REPLACE`. */
    metadata?: Record<string, string>;
}

export interface DeleteObjectsInput {
    bucket: string;
    objectKeys: string[];
}
