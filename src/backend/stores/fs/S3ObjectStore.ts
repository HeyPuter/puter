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

import {
    AbortMultipartUploadCommand,
    CompleteMultipartUploadCommand,
    CopyObjectCommand,
    CreateMultipartUploadCommand,
    DeleteObjectCommand,
    DeleteObjectsCommand,
    GetBucketVersioningCommand,
    GetObjectCommand,
    HeadObjectCommand,
    ListObjectVersionsCommand,
    PutObjectCommand,
    type S3Client,
    UploadPartCommand,
    UploadPartCopyCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type {
    BucketVersioning,
    CopyObjectInput,
    DeleteObjectsInput,
    GetObjectInput,
    GetObjectResult,
    ListObjectVersionsInput,
    MultipartCompleteInput,
    ObjectHead,
    ObjectVersion,
    ServerUploadInput,
    SignedMultipartPartUrlsInput,
    SignedReadInput,
    SignedUploadInput,
    SignedUploadPart,
    SignedUploadResult,
} from './s3Types.js';
import { UPLOAD_BODY_STALLED } from '../../clients/s3/S3Client.js';
import { asNumber } from '../../core/http/requestBody.js';
import { recordStorageOps } from '../../core/storageOps.js';
import { BoundedTtlMap } from '../../util/boundedTtlMap.js';
import { runWithConcurrencyLimit } from '../../util/concurrency.js';
import { Span } from '../../util/span.js';
import { PuterStore } from '../types.js';

/** How long what a bucket said of its versioning is gone by. */
const BUCKET_VERSIONING_TTL_MS = 5 * 60_000;

/**
 * Clamp a requested presign lifetime to 1 minute–1 hour; a bad value gets the
 * max.
 */
export function clampSignedUploadExpirySeconds(requested: unknown): number {
    const seconds = asNumber(requested);
    if (!Number.isFinite(seconds)) return 60 * 60;
    return Math.max(60, Math.min(60 * 60, seconds));
}

/**
 * True when an object request failed because the store says the key isn't
 * there. A HEAD has no error body, so a missing key arrives as a bare
 * `NotFound`; throttling, network, access and server errors return false.
 */
export function isMissingObjectError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as { name?: unknown; Code?: unknown };
    return (
        e.name === 'NotFound' ||
        e.name === 'NoSuchKey' ||
        e.Code === 'NoSuchKey'
    );
}

const INCOMPLETE_BODY = 'IncompleteBody';

/**
 * True when a request naming an object version failed because there is no such
 * version: gone, malformed, or a delete marker. A HEAD has no error body, so
 * there only the status tells.
 */
export function isMissingVersionError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as {
        name?: unknown;
        Code?: unknown;
        $metadata?: { httpStatusCode?: number };
    };
    const status = e.$metadata?.httpStatusCode;
    return (
        isMissingObjectError(err) ||
        e.name === 'NoSuchVersion' ||
        e.name === 'InvalidArgument' ||
        status === 404 ||
        status === 405 ||
        (status === 400 && e.Code === undefined)
    );
}

/**
 * Whether a write was stored as a version of its own, which the next write
 * leaves in place. A bucket that keeps none returns no id, or `null` by name.
 */
export const isKeptVersion = (versionId?: string): versionId is string =>
    Boolean(versionId) && versionId !== 'null';

/** True when the store holds the object in an archive tier it can't serve from. */
export function isArchivedObjectError(err: unknown): boolean {
    const name = (err as { name?: unknown } | null)?.name;
    return (
        name === 'InvalidObjectState' || name === 'ObjectNotInActiveTierError'
    );
}

/**
 * The one byte range a Range header asks for. Any other header is ignored, as
 * HTTP has it: stores differ in what they answer to it.
 */
export function singleByteRange(header?: string): string | undefined {
    const [, first, last] =
        /^bytes=(\d*)-(\d*)$/i.exec(header?.trim() ?? '') ?? [];
    if (!first && !last) return undefined;
    if (first && last && Number(last) < Number(first)) return undefined;
    return `bytes=${first}-${last}`;
}

/** True when a read's range starts at or past the end of the object. */
export function isInvalidRangeError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as { name?: unknown; Code?: unknown };
    return e.name === 'InvalidRange' || e.Code === 'InvalidRange';
}

const ARCHIVE_STORAGE_CLASSES = new Set<unknown>(['GLACIER', 'DEEP_ARCHIVE']);

const copySourceOf = (input: CopyObjectInput): string => {
    const source = `${input.sourceBucket}/${encodeURIComponent(input.sourceKey)}`;
    return input.sourceVersionId === undefined
        ? source
        : `${source}?versionId=${encodeURIComponent(input.sourceVersionId)}`;
};

/**
 * True when an upload failed because its body ended before the length it was
 * sent with.
 */
export function isIncompleteBodyError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as { name?: unknown; Code?: unknown };
    return e.name === INCOMPLETE_BODY || e.Code === INCOMPLETE_BODY;
}

/**
 * A body streamed straight into one PutObject stopped arriving. Thrown for no
 * other request: every other upload request carries bytes the server holds.
 */
export class UploadBodyStalledError extends Error {
    constructor(cause: unknown) {
        super('Upload body stopped arriving', { cause });
        this.name = 'UploadBodyStalledError';
    }
}

/** Uploads one batch signs or opens at a time; a batch holds up to 500. */
export const SIGNED_UPLOAD_CONCURRENCY = 32;

/**
 * Runs `task` over `items` a wave at a time and lets the event loop turn
 * between waves, so work that never waits on I/O cannot run a whole batch in
 * one turn.
 */
const settleInWaves = async <T, R>(
    items: T[],
    waveSize: number,
    task: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> => {
    const settled: PromiseSettledResult<R>[] = [];
    for (let start = 0; start < items.length; start += waveSize) {
        if (start > 0) await nextTurn();
        const wave = items.slice(start, start + waveSize);
        settled.push(...(await Promise.allSettled(wave.map(task))));
    }
    return settled;
};

const isMissingBucket = (err: unknown): boolean =>
    (err as { name?: string } | null)?.name === 'NoSuchBucket';

const REJECTED_PARTS_CODES = new Set<unknown>([
    'InvalidPart',
    'InvalidPartOrder',
    'EntityTooSmall',
]);

/**
 * True when the store refused to complete a multipart upload over the parts it
 * was given: an unknown part or ETag, a repeated part, or a part too small.
 */
export function isRejectedPartsError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as { name?: unknown; Code?: unknown };
    return REJECTED_PARTS_CODES.has(e.name) || REJECTED_PARTS_CODES.has(e.Code);
}

/** True when the store has no such multipart upload, or no longer. */
export function isUnknownUploadError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as { name?: unknown; Code?: unknown };
    return e.name === 'NoSuchUpload' || e.Code === 'NoSuchUpload';
}

/**
 * Store that owns S3 object I/O for fsentries: signed-URL minting, multipart
 * lifecycle, server-driven uploads, and object reads/copies/deletes. Wraps the
 * regional `S3Client` pool exposed by `clients.s3`.
 */
export class S3ObjectStore extends PuterStore {
    readonly #versioning = new BoundedTtlMap<string, BucketVersioning>({
        maxEntries: 100,
        ttlMs: BUCKET_VERSIONING_TTL_MS,
    });

    #getClientForRegion(region: string): S3Client {
        return this.clients.s3.get(region);
    }

    /**
     * Client to use when minting presigned URLs handed back to the browser.
     * Same instance as `#getClientForRegion` unless `s3Config.publicEndpoint`
     * is set — see `clients/s3/S3Client.ts`.
     */
    #getPresignClientForRegion(region: string): S3Client {
        return this.clients.s3.getForPresign(region);
    }

    // Older entries (migrated from v1) can have a null bucketRegion; callers
    // use this to fall back to the configured default instead of erroring.
    resolveRegion(region?: string | null): string {
        return (
            region || this.config.s3_region || this.config.region || 'us-west-2'
        );
    }

    // Same story for `bucket`: older rows may be null. Fall back to the
    // configured default bucket.
    resolveBucket(bucket?: string | null): string {
        return bucket || this.config.s3_bucket || 'puter-local';
    }

    getMaxSingleUploadSize(): number {
        return this.clients.s3.maxSingleUploadSize;
    }

    getMultipartPartSize(): number {
        return this.clients.s3.partSize;
    }

    // The client can ask for a part size. One that isn't a finite number would
    // leave the part URLs without a length to bind, so the default is used.
    #resolveMultipartPartSize(requestedPartSize?: number): number {
        return Math.max(
            this.getMaxSingleUploadSize(),
            Number.isFinite(requestedPartSize)
                ? (requestedPartSize as number)
                : this.getMultipartPartSize(),
        );
    }

    async createSignedUploadUrl(
        fileMetadata: SignedUploadInput,
        region: string,
    ): Promise<SignedUploadResult> {
        const [result] = await this.batchCreateSignedUploadUrls(
            [fileMetadata],
            region,
        );
        if (!result) {
            throw new Error('Failed to create signed upload url');
        }
        return result;
    }

    // Presigning is local crypto — no network call, so no aws-sdk auto
    // span. These s3.* spans are the only visibility into it.
    @Span('s3.batchCreateSignedUploadUrls', (files: unknown[]) => ({
        'db.batch_size': files.length,
    }))
    async batchCreateSignedUploadUrls(
        filesMetadata: SignedUploadInput[],
        region: string,
    ): Promise<SignedUploadResult[]> {
        const client = this.#getClientForRegion(region);
        const presignClient = this.#getPresignClientForRegion(region);
        const settledResults = await settleInWaves(
            filesMetadata,
            SIGNED_UPLOAD_CONCURRENCY,
            async (fileMetadata) => {
                const expiresInSeconds = clampSignedUploadExpirySeconds(
                    fileMetadata.expiresInSeconds,
                );
                // Taken as the URL is signed: a later wave signs later.
                let expiresAt = Date.now() + expiresInSeconds * 1000;
                const maxSingleUploadSize = this.getMaxSingleUploadSize();
                const shouldUseSingleUpload =
                    fileMetadata.uploadMode === 'single' &&
                    fileMetadata.size <= maxSingleUploadSize;

                if (shouldUseSingleUpload) {
                    const command = new PutObjectCommand({
                        Bucket: fileMetadata.bucket,
                        Key: fileMetadata.objectKey,
                        ContentType: fileMetadata.contentType,
                        // Binds the URL to the declared size, which is what
                        // the start-write quota check ran against. Without it
                        // the client can declare 0 and PUT gigabytes: signing
                        // covers `content-length`, so any other body length
                        // fails the signature instead of landing.
                        ContentLength: fileMetadata.size,
                    });
                    const url = await getSignedUrl(presignClient, command, {
                        expiresIn: expiresInSeconds,
                    });
                    // Signing costs nothing; the upload it authorizes is a
                    // request against the object store that we never see,
                    // because the client makes it directly. Counted here
                    // because here is where we know it is going to happen.
                    recordStorageOps('write');
                    return {
                        uploadMode: 'single' as const,
                        expiresAt,
                        url,
                    };
                }

                const multipartPartSize =
                    (fileMetadata.exactPartSize &&
                        fileMetadata.multipartPartSize) ||
                    this.#resolveMultipartPartSize(
                        fileMetadata.multipartPartSize,
                    );
                const multipartPartCount = Math.max(
                    1,
                    Math.ceil(fileMetadata.size / multipartPartSize),
                );
                let multipartUploadId: string | undefined;

                try {
                    recordStorageOps('write');
                    const multipartResult = await client.send(
                        new CreateMultipartUploadCommand({
                            Bucket: fileMetadata.bucket,
                            Key: fileMetadata.objectKey,
                            ContentType: fileMetadata.contentType,
                        }),
                    );

                    if (!multipartResult.UploadId) {
                        throw new Error(
                            'Failed to initialize multipart upload',
                        );
                    }

                    multipartUploadId = multipartResult.UploadId;
                    expiresAt = Date.now() + expiresInSeconds * 1000;
                    const partUrls = await this.createSignedMultipartPartUrls(
                        {
                            bucket: fileMetadata.bucket,
                            objectKey: fileMetadata.objectKey,
                            multipartUploadId,
                            partNumbers: Array.from(
                                { length: multipartPartCount },
                                (_, index) => index + 1,
                            ),
                            expiresInSeconds,
                            declaredTotalSize: fileMetadata.size,
                            multipartPartSize,
                        },
                        region,
                    );

                    return {
                        uploadMode: 'multipart' as const,
                        expiresAt,
                        multipartUploadId,
                        multipartPartSize,
                        multipartPartCount,
                        multipartPartUrls: partUrls,
                    };
                } catch (error) {
                    if (multipartUploadId) {
                        try {
                            await this.abortMutipartUpload(
                                multipartUploadId,
                                region,
                                fileMetadata.bucket,
                                fileMetadata.objectKey,
                            );
                        } catch {
                            // Best effort cleanup for partially initialized multipart uploads.
                        }
                    }
                    throw error;
                }
            },
        );

        const failedResults = settledResults.filter(
            (result) => result.status === 'rejected',
        );
        if (failedResults.length > 0) {
            await Promise.allSettled(
                settledResults.map((result, index) => {
                    if (result.status !== 'fulfilled') {
                        return Promise.resolve();
                    }
                    if (
                        result.value.uploadMode !== 'multipart' ||
                        !result.value.multipartUploadId
                    ) {
                        return Promise.resolve();
                    }
                    const fileMetadata = filesMetadata[index];
                    if (!fileMetadata) {
                        return Promise.resolve();
                    }
                    return this.abortMutipartUpload(
                        result.value.multipartUploadId,
                        region,
                        fileMetadata.bucket,
                        fileMetadata.objectKey,
                    );
                }),
            );

            const firstFailure = failedResults[0]?.reason;
            if (firstFailure instanceof Error) {
                throw firstFailure;
            }
            throw new Error('Failed to create signed upload urls');
        }

        return settledResults.map((result) => {
            if (result.status !== 'fulfilled') {
                throw new Error('Failed to create signed upload urls');
            }
            return result.value;
        });
    }

    /**
     * What a content policy has to list for a page to upload to `bucket`: the
     * host, and the bucket's path on a host that serves others too.
     */
    async getUploadSource(bucket: string, region: string): Promise<string> {
        // Only the client knows how it addresses a bucket, so this signs a key.
        const url = await getSignedUrl(
            this.#getPresignClientForRegion(region),
            new PutObjectCommand({ Bucket: bucket, Key: 'k' }),
        );
        return new URL('.', url).href;
    }

    @Span('s3.createSignedMultipartPartUrls')
    async createSignedMultipartPartUrls(
        input: SignedMultipartPartUrlsInput,
        region: string,
    ): Promise<SignedUploadPart[]> {
        const presignClient = this.#getPresignClientForRegion(region);
        const expiresInSeconds = clampSignedUploadExpirySeconds(
            input.expiresInSeconds,
        );

        // One upload request per part, made by the client against the URLs
        // handed back below.
        recordStorageOps('write', input.partNumbers.length);

        // Same binding as the single-PUT path: every part carries `partSize`
        // bytes except the last, which carries the remainder.
        const { declaredTotalSize, multipartPartSize } = input;
        const partContentLength = (partNumber: number): number | undefined => {
            if (
                declaredTotalSize === undefined ||
                multipartPartSize === undefined ||
                !Number.isFinite(declaredTotalSize) ||
                !Number.isFinite(multipartPartSize) ||
                multipartPartSize <= 0
            ) {
                return undefined;
            }
            const offset = (partNumber - 1) * multipartPartSize;
            const remaining = declaredTotalSize - offset;
            // Zero, not `undefined`: a declared size of 0 leaves nothing for
            // the part to carry, and an omitted binding is an unbounded URL
            // rather than a small one.
            if (remaining <= 0) return 0;
            return Math.min(multipartPartSize, remaining);
        };

        return Promise.all(
            input.partNumbers.map(async (partNumber) => {
                const contentLength = partContentLength(partNumber);
                const command = new UploadPartCommand({
                    Bucket: input.bucket,
                    Key: input.objectKey,
                    UploadId: input.multipartUploadId,
                    PartNumber: partNumber,
                    ...(contentLength !== undefined
                        ? { ContentLength: contentLength }
                        : {}),
                });
                const url = await getSignedUrl(presignClient, command, {
                    expiresIn: expiresInSeconds,
                });
                return {
                    partNumber,
                    url,
                };
            }),
        );
    }

    /**
     * A presigned GET for handing one object to a third party that fetches it
     * itself. The expiry is clamped like the upload URLs.
     */
    @Span('s3.createSignedReadUrl')
    async createSignedReadUrl(
        input: SignedReadInput,
        region: string,
    ): Promise<string> {
        const presignClient = this.#getPresignClientForRegion(region);
        // Counted at signing, like the upload URLs: the fetch never reaches us.
        recordStorageOps('read');
        return getSignedUrl(
            presignClient,
            new GetObjectCommand({
                Bucket: input.bucket,
                Key: input.objectKey,
                ...(input.contentType
                    ? { ResponseContentType: input.contentType }
                    : {}),
            }),
            {
                expiresIn: clampSignedUploadExpirySeconds(
                    input.expiresInSeconds,
                ),
            },
        );
    }

    /** Returns the version stored, as every method that stores an object does. */
    @Span('s3.completeMultipartUpload')
    async completeMultipartUpload(
        input: MultipartCompleteInput,
        region: string,
    ): Promise<string | undefined> {
        const client = this.#getClientForRegion(region);
        recordStorageOps('write');
        const { VersionId } = await client.send(
            new CompleteMultipartUploadCommand({
                Bucket: input.bucket,
                Key: input.objectKey,
                UploadId: input.multipartUploadId,
                MultipartUpload: {
                    Parts: [...input.parts]
                        .sort(
                            (partA, partB) =>
                                partA.partNumber - partB.partNumber,
                        )
                        .map((part) => ({
                            PartNumber: part.partNumber,
                            ETag: part.etag,
                        })),
                },
            }),
        );
        return VersionId;
    }

    @Span('s3.abortMutipartUpload')
    async abortMutipartUpload(
        uploadId: string,
        region: string,
        bucket: string,
        objectKey: string,
    ): Promise<void> {
        const client = this.#getClientForRegion(region);
        recordStorageOps('delete');
        await client.send(
            new AbortMultipartUploadCommand({
                Bucket: bucket,
                Key: objectKey,
                UploadId: uploadId,
            }),
        );
    }

    @Span('s3.uploadFromServer')
    async uploadFromServer(
        input: ServerUploadInput,
        region: string,
    ): Promise<string | undefined> {
        const client = this.#getClientForRegion(region);
        const maxSingleUploadSize = this.getMaxSingleUploadSize();
        const resolvedContentLength = this.#resolveContentLength(input);
        const shouldUseMultipart =
            input.body instanceof Readable
                ? resolvedContentLength === undefined ||
                  resolvedContentLength > maxSingleUploadSize
                : resolvedContentLength !== undefined &&
                  resolvedContentLength > maxSingleUploadSize;

        if (!shouldUseMultipart) {
            recordStorageOps('write');
            // The SDK doesn't watch a streamed body for errors, so a body that
            // fails part way would leave the request waiting for bytes that
            // never come.
            const abort = new AbortController();
            const onBodyError = (error: unknown) => abort.abort(error);
            const streamed = input.body instanceof Readable ? input.body : null;
            streamed?.once('error', onBodyError);
            // A store answers a short body late or not at all, so don't wait.
            let endedShort = false;
            const onBodyEnd = () => {
                const sent = input.streamedSize?.();
                if (sent === undefined || resolvedContentLength === undefined)
                    return;
                if (sent >= resolvedContentLength) return;
                endedShort = true;
                abort.abort();
            };
            streamed?.once('end', onBodyEnd);
            try {
                const { VersionId } = await client.send(
                    new PutObjectCommand({
                        Bucket: input.bucket,
                        Key: input.objectKey,
                        ContentType: input.contentType,
                        Body: input.body,
                        // Use the *resolved* length (input.contentLength →
                        // sizeHint → Buffer.byteLength). Without this, a
                        // Readable body whose length we know only via
                        // `sizeHint` falls into the SDK's chunked-streaming
                        // path and emits `x-amz-decoded-content-length:
                        // undefined`, which the HTTP layer rejects as an
                        // invalid header value.
                        ...(resolvedContentLength !== undefined
                            ? { ContentLength: resolvedContentLength }
                            : {}),
                    }),
                    { abortSignal: abort.signal },
                );
                return VersionId;
            } catch (error) {
                if (endedShort) {
                    throw Object.assign(
                        new Error('Upload body ended before its length', {
                            cause: error,
                        }),
                        { name: INCOMPLETE_BODY },
                    );
                }
                if (
                    streamed &&
                    (error as { name?: unknown } | null)?.name ===
                        UPLOAD_BODY_STALLED
                ) {
                    throw new UploadBodyStalledError(error);
                }
                throw error;
            } finally {
                streamed?.off('error', onBodyError);
                streamed?.off('end', onBodyEnd);
            }
        }

        return this.#uploadFromServerMultipart(
            input,
            region,
            this.#resolveMultipartPartSize(),
        );
    }

    /**
     * Return the actual byte size of a stored object via a HEAD request, or
     * null if S3 doesn't report a content length. Used to reconcile the
     * authoritative size of a direct-to-S3 (signed-URL) upload against the
     * client-declared size, which is otherwise untrusted.
     */
    async headObjectSize(
        bucket: string,
        objectKey: string,
        region: string,
    ): Promise<number | null> {
        return (await this.headObject(bucket, objectKey, region)).size;
    }

    /** What a HEAD says about an object, or about one earlier version of it. */
    @Span('s3.headObject')
    async headObject(
        bucket: string,
        objectKey: string,
        region: string,
        versionId?: string,
    ): Promise<ObjectHead> {
        const client = this.#getClientForRegion(region);
        recordStorageOps('read');
        const response = await client.send(
            new HeadObjectCommand({
                Bucket: bucket,
                Key: objectKey,
                ...(versionId !== undefined ? { VersionId: versionId } : {}),
            }),
        );
        return {
            size:
                typeof response.ContentLength === 'number'
                    ? response.ContentLength
                    : null,
            contentType: response.ContentType ?? null,
            etag: response.ETag ?? null,
            metadata: response.Metadata ?? {},
            versionId: response.VersionId,
            archived:
                response.ArchiveStatus !== undefined ||
                (ARCHIVE_STORAGE_CLASSES.has(response.StorageClass) &&
                    !response.Restore?.includes('ongoing-request="false"')),
        };
    }

    /** Whether the bucket keeps what an overwrite replaces, as of lately. */
    @Span('s3.bucketVersioning')
    async bucketVersioning(
        bucket: string,
        region: string,
    ): Promise<BucketVersioning> {
        const key = `${region}/${bucket}`;
        const known = this.#versioning.get(key);
        if (known) return known;
        recordStorageOps('read');
        let versioning: BucketVersioning = 'unknown';
        try {
            const { Status } = await this.#getClientForRegion(region).send(
                new GetBucketVersioningCommand({ Bucket: bucket }),
            );
            if (!Status) return 'none';
            versioning = Status === 'Enabled' ? 'enabled' : 'suspended';
        } catch (err) {
            const status = (
                err as { $metadata?: { httpStatusCode?: number } } | null
            )?.$metadata?.httpStatusCode;
            if (status === 501) return 'none';
            if (status !== 403) throw err;
            console.warn(
                `[s3] not allowed to read the versioning state of ${bucket}`,
            );
        }
        this.#versioning.set(key, versioning);
        return versioning;
    }

    /**
     * The stored versions of exactly `objectKey`, newest first and without
     * delete markers, up to a thousand. `next` resumes after the last of them
     * when the key may have more.
     */
    @Span('s3.listObjectVersions')
    async listObjectVersions(
        input: ListObjectVersionsInput,
        region: string,
    ): Promise<{ versions: ObjectVersion[]; next?: string }> {
        const { bucket, objectKey, after, limit } = input;
        // Object stores price a listing like a write.
        recordStorageOps('write');
        const response = await this.#getClientForRegion(region).send(
            new ListObjectVersionsCommand({
                Bucket: bucket,
                Prefix: objectKey,
                OptionalObjectAttributes: ['RestoreStatus'],
                ...(limit !== undefined ? { MaxKeys: limit } : {}),
                ...(after !== undefined
                    ? { KeyMarker: objectKey, VersionIdMarker: after }
                    : {}),
            }),
        );
        // The prefix also matches longer keys, which sort after this one.
        const versions = (response.Versions ?? []).flatMap((version) =>
            version.Key === objectKey && version.VersionId
                ? [
                      {
                          versionId: version.VersionId,
                          size: version.Size ?? 0,
                          modified: version.LastModified ?? null,
                          isCurrent: Boolean(version.IsLatest),
                          archived:
                              ARCHIVE_STORAGE_CLASSES.has(
                                  version.StorageClass,
                              ) &&
                              !(
                                  version.RestoreStatus?.RestoreExpiryDate &&
                                  !version.RestoreStatus.IsRestoreInProgress
                              ),
                      },
                  ]
                : [],
        );
        return {
            versions,
            ...(response.IsTruncated &&
            response.NextKeyMarker === objectKey &&
            response.NextVersionIdMarker
                ? { next: response.NextVersionIdMarker }
                : {}),
        };
    }

    /** A stored object's ETag, or null when there is no such object. */
    async headObjectETag(
        bucket: string,
        objectKey: string,
        region: string,
    ): Promise<string | null> {
        try {
            return (await this.headObject(bucket, objectKey, region)).etag;
        } catch (err) {
            if (isMissingObjectError(err)) return null;
            throw err;
        }
    }

    /** With `versionId`, deletes that version for good, leaving no marker. */
    @Span('s3.deleteObject')
    async deleteObject(
        bucket: string,
        objectKey: string,
        region: string,
        versionId?: string,
    ): Promise<void> {
        const client = this.#getClientForRegion(region);
        recordStorageOps('delete');
        try {
            await client.send(
                new DeleteObjectCommand({
                    Bucket: bucket,
                    Key: objectKey,
                    ...(versionId !== undefined
                        ? { VersionId: versionId }
                        : {}),
                }),
            );
        } catch (err) {
            // Nothing is stored in a bucket that no longer exists.
            if (!isMissingBucket(err)) throw err;
        }
    }

    /**
     * Delete objects, 1000 per request. Returns the keys still stored: the ones
     * a request reported an error for, or all of a request that failed. A
     * bucket that no longer exists holds nothing, so its keys count as
     * deleted.
     */
    @Span('s3.deleteObjects')
    async deleteObjects(
        input: DeleteObjectsInput,
        region: string,
    ): Promise<string[]> {
        if (input.objectKeys.length === 0) return [];
        const client = this.#getClientForRegion(region);
        const MAX_BATCH = 1000;
        const undeleted: string[] = [];
        for (
            let offset = 0;
            offset < input.objectKeys.length;
            offset += MAX_BATCH
        ) {
            const chunk = input.objectKeys.slice(offset, offset + MAX_BATCH);
            recordStorageOps('delete');
            try {
                const response = await client.send(
                    new DeleteObjectsCommand({
                        Bucket: input.bucket,
                        Delete: {
                            Objects: chunk.map((key) => ({ Key: key })),
                            Quiet: true,
                        },
                    }),
                );
                for (const failure of response.Errors ?? []) {
                    if (failure.Code === 'NoSuchKey' || !failure.Key) continue;
                    undeleted.push(failure.Key);
                }
            } catch (err) {
                if (isMissingBucket(err)) {
                    console.warn(
                        `[s3] bucket ${input.bucket} is gone; treating ${chunk.length} objects as deleted`,
                    );
                    continue;
                }
                console.warn(
                    `[s3] could not delete ${chunk.length} objects from ${input.bucket}`,
                    err,
                );
                undeleted.push(...chunk);
            }
        }
        return undeleted;
    }

    // Server-side copy. Avoids downloading/re-uploading bytes.
    @Span('s3.copyObject')
    async copyObject(
        input: CopyObjectInput,
        region: string,
    ): Promise<string | undefined> {
        const client = this.#getClientForRegion(region);
        recordStorageOps('write');
        const { VersionId } = await client.send(
            new CopyObjectCommand({
                Bucket: input.destinationBucket,
                Key: input.destinationKey,
                CopySource: copySourceOf(input),
                ...(input.contentType
                    ? { ContentType: input.contentType }
                    : {}),
                ...(input.metadataDirective
                    ? { MetadataDirective: input.metadataDirective }
                    : {}),
                ...(input.metadata ? { Metadata: input.metadata } : {}),
            }),
        );
        return VersionId;
    }

    /** Most S3 implementations refuse a single-request copy beyond this. */
    static readonly MAX_SINGLE_COPY_BYTES = 5 * 1024 * 1024 * 1024;

    /**
     * Server-side copy of any size: one request, or part by part past the cap,
     * `partsAtOnce` of them under way at a time.
     */
    @Span('s3.copyObjectOfAnySize')
    async copyObjectOfAnySize(
        input: CopyObjectInput,
        region: string,
        size: number,
        { partsAtOnce = 1 }: { partsAtOnce?: number } = {},
    ): Promise<string | undefined> {
        if (size <= S3ObjectStore.MAX_SINGLE_COPY_BYTES) {
            return this.copyObject(input, region);
        }

        const client = this.#getClientForRegion(region);
        const partSize = Math.max(
            this.getMultipartPartSize(),
            // Ten thousand parts is the ceiling, so the floor follows the size.
            Math.ceil(size / 10_000),
        );
        const created = await client.send(
            new CreateMultipartUploadCommand({
                Bucket: input.destinationBucket,
                Key: input.destinationKey,
                ...(input.contentType
                    ? { ContentType: input.contentType }
                    : {}),
                ...(input.metadata ? { Metadata: input.metadata } : {}),
            }),
        );
        const uploadId = created.UploadId;
        if (!uploadId) {
            throw new Error('Copy could not start a multipart upload');
        }

        const copyPart = async (offset: number, index: number) => {
            const partNumber = index + 1;
            const end = Math.min(offset + partSize, size) - 1;
            recordStorageOps('write');
            const copied = await client.send(
                new UploadPartCopyCommand({
                    Bucket: input.destinationBucket,
                    Key: input.destinationKey,
                    UploadId: uploadId,
                    PartNumber: partNumber,
                    CopySource: copySourceOf(input),
                    CopySourceRange: `bytes=${offset}-${end}`,
                }),
            );
            const etag = copied.CopyPartResult?.ETag;
            if (!etag) {
                throw new Error(`Copy returned no ETag for part ${partNumber}`);
            }
            return { partNumber, etag };
        };

        try {
            const offsets = Array.from(
                { length: Math.ceil(size / partSize) },
                (_, index) => index * partSize,
            );
            const failures: unknown[] = [];
            // Each is waited for: a part that lands after the abort is kept.
            const copied = await runWithConcurrencyLimit(
                offsets,
                partsAtOnce,
                async (offset, index) => {
                    if (failures.length > 0) return [];
                    try {
                        return [await copyPart(offset, index)];
                    } catch (error) {
                        failures.push(error);
                        return [];
                    }
                },
            );
            if (failures.length > 0) throw failures[0];
            const parts = copied.flat();
            return await this.completeMultipartUpload(
                {
                    bucket: input.destinationBucket,
                    objectKey: input.destinationKey,
                    multipartUploadId: uploadId,
                    parts,
                },
                region,
            );
        } catch (error) {
            await this.abortMutipartUpload(
                uploadId,
                region,
                input.destinationBucket,
                input.destinationKey,
            ).catch(() => {});
            throw error;
        }
    }

    @Span('s3.getObjectStream')
    async getObjectStream(
        input: GetObjectInput,
        region: string,
    ): Promise<GetObjectResult> {
        const client = this.#getClientForRegion(region);
        const range = singleByteRange(input.range);
        recordStorageOps('read');
        const response = await client.send(
            new GetObjectCommand({
                Bucket: input.bucket,
                Key: input.objectKey,
                ...(range ? { Range: range } : {}),
                ...(input.versionId !== undefined
                    ? { VersionId: input.versionId }
                    : {}),
            }),
        );

        const body = response.Body;
        if (!body) {
            throw new Error('S3 getObject returned no body');
        }
        // AWS SDK v3 returns body as Readable in Node.js; other runtimes return a web stream.
        const stream =
            body instanceof Readable
                ? body
                : Readable.fromWeb(
                      body as unknown as import('node:stream/web').ReadableStream,
                  );
        // The body can fail before its consumer attaches (the connection drops
        // while the caller is still awaiting something else), and an 'error'
        // with no listener exits the process. Consumers still get the error
        // through their own listener, pipeline or iterator.
        stream.on('error', (err) => {
            if (stream.listenerCount('error') === 1) {
                console.warn('[s3] object stream failed with no reader', err);
            }
        });

        return {
            body: stream,
            contentLength: response.ContentLength ?? null,
            contentType: response.ContentType ?? null,
            contentRange: response.ContentRange ?? null,
            etag: response.ETag ?? null,
            lastModified: response.LastModified ?? null,
        };
    }

    #resolveContentLength(input: ServerUploadInput): number | undefined {
        if (
            Number.isFinite(input.contentLength) &&
            Number(input.contentLength) >= 0
        ) {
            return Number(input.contentLength);
        }
        // A 0 hint is the "length unknown" placeholder streamed writes pass
        // (legacy signed write, chunked WebDAV PUT); taking it literally
        // declares an empty body.
        if (Number.isFinite(input.sizeHint) && Number(input.sizeHint) > 0) {
            return Number(input.sizeHint);
        }
        if (Buffer.isBuffer(input.body) || input.body instanceof Uint8Array) {
            return input.body.byteLength;
        }
        if (typeof input.body === 'string') {
            return Buffer.byteLength(input.body);
        }
        return undefined;
    }

    #toBuffer(chunk: unknown): Buffer {
        if (Buffer.isBuffer(chunk)) {
            return chunk;
        }
        if (chunk instanceof Uint8Array) {
            return Buffer.from(
                chunk.buffer,
                chunk.byteOffset,
                chunk.byteLength,
            );
        }
        if (typeof chunk === 'string') {
            return Buffer.from(chunk);
        }
        throw new Error('Unsupported chunk type for multipart upload');
    }

    async #uploadFromServerMultipart(
        input: ServerUploadInput,
        region: string,
        partSize: number,
    ): Promise<string | undefined> {
        const client = this.#getClientForRegion(region);
        recordStorageOps('write');
        const createResult = await client.send(
            new CreateMultipartUploadCommand({
                Bucket: input.bucket,
                Key: input.objectKey,
                ContentType: input.contentType,
            }),
        );

        const uploadId = createResult.UploadId;
        if (!uploadId) {
            throw new Error('Failed to initialize multipart upload');
        }

        const completedParts: Array<{ ETag: string; PartNumber: number }> = [];
        let partNumber = 1;

        const uploadPart = async (partBody: Buffer) => {
            recordStorageOps('write');
            const uploadPartResult = await client.send(
                new UploadPartCommand({
                    Bucket: input.bucket,
                    Key: input.objectKey,
                    UploadId: uploadId,
                    PartNumber: partNumber,
                    Body: partBody,
                    ContentLength: partBody.byteLength,
                }),
            );
            if (!uploadPartResult.ETag) {
                throw new Error(
                    `Multipart upload returned no ETag for part ${partNumber}`,
                );
            }
            completedParts.push({
                ETag: uploadPartResult.ETag,
                PartNumber: partNumber,
            });
            partNumber++;
        };

        try {
            if (
                Buffer.isBuffer(input.body) ||
                input.body instanceof Uint8Array
            ) {
                const bufferBody = this.#toBuffer(input.body);
                for (
                    let offset = 0;
                    offset < bufferBody.byteLength;
                    offset += partSize
                ) {
                    const partBody = bufferBody.subarray(
                        offset,
                        offset + partSize,
                    );
                    await uploadPart(partBody);
                }
            } else if (typeof input.body === 'string') {
                const bufferBody = Buffer.from(input.body);
                for (
                    let offset = 0;
                    offset < bufferBody.byteLength;
                    offset += partSize
                ) {
                    const partBody = bufferBody.subarray(
                        offset,
                        offset + partSize,
                    );
                    await uploadPart(partBody);
                }
            } else if (input.body instanceof Readable) {
                let pendingChunk: Buffer = Buffer.alloc(0);
                for await (const chunk of input.body) {
                    const chunkBuffer = this.#toBuffer(chunk);
                    if (chunkBuffer.byteLength === 0) {
                        continue;
                    }
                    pendingChunk =
                        pendingChunk.byteLength === 0
                            ? chunkBuffer
                            : Buffer.concat([pendingChunk, chunkBuffer]);
                    while (pendingChunk.byteLength >= partSize) {
                        const partBody = pendingChunk.subarray(0, partSize);
                        await uploadPart(partBody);
                        pendingChunk = pendingChunk.subarray(partSize);
                    }
                }
                if (pendingChunk.byteLength > 0) {
                    await uploadPart(pendingChunk);
                }
            } else {
                throw new Error('Unsupported body type for multipart upload');
            }

            if (completedParts.length === 0) {
                recordStorageOps('delete');
                await client.send(
                    new AbortMultipartUploadCommand({
                        Bucket: input.bucket,
                        Key: input.objectKey,
                        UploadId: uploadId,
                    }),
                );
                recordStorageOps('write');
                const stored = await client.send(
                    new PutObjectCommand({
                        Bucket: input.bucket,
                        Key: input.objectKey,
                        ContentType: input.contentType,
                        Body: Buffer.alloc(0),
                        ContentLength: 0,
                    }),
                );
                return stored.VersionId;
            }

            recordStorageOps('write');
            const { VersionId } = await client.send(
                new CompleteMultipartUploadCommand({
                    Bucket: input.bucket,
                    Key: input.objectKey,
                    UploadId: uploadId,
                    MultipartUpload: {
                        Parts: completedParts,
                    },
                }),
            );
            return VersionId;
        } catch (error) {
            recordStorageOps('delete');
            await client
                .send(
                    new AbortMultipartUploadCommand({
                        Bucket: input.bucket,
                        Key: input.objectKey,
                        UploadId: uploadId,
                    }),
                )
                .catch(() => undefined);
            throw error;
        }
    }
}
