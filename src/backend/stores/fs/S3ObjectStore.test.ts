/**
 * Copyright (C) 2024-present Puter Technologies Inc.
 *
 * This file is part of Puter.
 *
 * Puter is free software: you can redistribute it and/or modify it under the
 * terms of the GNU Affero General Public License as published by the Free
 * Software Foundation, either version 3 of the License, or (at your option) any
 * later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
 * FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License for more
 * details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see
 * [https://www.gnu.org/licenses/](https://www.gnu.org/licenses/).
 */

import { Readable } from 'node:stream';
import type { Request } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runWithContext } from '../../core/context.js';
import { configContainer } from '../../exports.js';
import { PuterServer } from '../../server.js';
import { setupTestServer } from '../../testUtil.js';
import type { IConfig } from '../../types.js';
import {
    clampSignedUploadExpirySeconds,
    isIncompleteBodyError,
    SIGNED_UPLOAD_CONCURRENCY,
    isMissingObjectError,
    isMissingVersionError,
    isRejectedPartsError,
    S3ObjectStore,
    singleByteRange,
    UploadBodyStalledError,
} from './S3ObjectStore.js';

// ── Harness ─────────────────────────────────────────────────────────
//
// Two seams are used deliberately:
//
//  * the real in-process S3 server booted by `setupTestServer()` — proves
//    the commands this store builds are actually accepted, and that bytes
//    round-trip;
//  * a `send`-recording fake standing in for the regional S3 client (a real
//    external boundary) — the only way to reach upstream-failure, chunking
//    and multipart-lifecycle branches deterministically.

let server: PuterServer;
const region = 'us-west-2';
const bucket = 'puter-local';

beforeAll(async () => {
    server = await setupTestServer();
});

afterAll(async () => {
    await server?.shutdown();
});

const store = (): S3ObjectStore => server.stores.s3Object as S3ObjectStore;

const readAll = async (stream: Readable): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
};

const putObject = async (key: string, body: string | Buffer) => {
    await store().uploadFromServer(
        {
            bucket,
            objectKey: key,
            contentType: 'text/plain',
            body,
        },
        region,
    );
};

type SentCommand = { name: string; input: Record<string, unknown> };

/**
 * Build a store wired to a fake regional client. `respond` maps a command name
 * to the SDK response the store should see; anything unmapped resolves to
 * `{}`.
 */
const makeFakeStore = (options: {
    respond?: (command: SentCommand) => unknown;
    maxSingleUploadSize?: number;
    partSize?: number;
    config?: IConfig;
    /**
     * Presigning is local crypto against a real client's endpoint resolver, so
     * tests that need a signed URL borrow the live client for that half while
     * keeping the recording fake for `send`.
     */
    realPresign?: boolean;
}) => {
    const sent: SentCommand[] = [];
    const send = vi.fn(async (command: unknown) => {
        const entry: SentCommand = {
            name: (command as { constructor: { name: string } }).constructor
                .name,
            input: (command as { input: Record<string, unknown> }).input,
        };
        sent.push(entry);
        return (options.respond?.(entry) as object) ?? {};
    });
    const client = { send };
    const clients = {
        s3: {
            get: vi.fn(() => client),
            getForPresign: vi.fn(() =>
                options.realPresign ? server.clients.s3.get(region) : client,
            ),
            maxSingleUploadSize: options.maxSingleUploadSize ?? 10,
            partSize: options.partSize ?? 5,
        },
    };
    const fakeStore = new S3ObjectStore(
        options.config ?? ({ port: 0, extensions: [] } as IConfig),
        clients as unknown as ConstructorParameters<typeof S3ObjectStore>[1],
        {} as ConstructorParameters<typeof S3ObjectStore>[2],
    );
    return { store: fakeStore, sent, send, clients };
};

const names = (sent: SentCommand[]) => sent.map((command) => command.name);

describe('clampSignedUploadExpirySeconds', () => {
    it('clamps into the one-minute to one-hour window', () => {
        expect(clampSignedUploadExpirySeconds(1)).toBe(60);
        expect(clampSignedUploadExpirySeconds(60 * 60 * 24)).toBe(3600);
        expect(clampSignedUploadExpirySeconds(900)).toBe(900);
    });

    it('gives non-finite input the max rather than erroring', () => {
        expect(clampSignedUploadExpirySeconds(Number.NaN)).toBe(3600);
        expect(clampSignedUploadExpirySeconds(Number.POSITIVE_INFINITY)).toBe(
            3600,
        );
        expect(clampSignedUploadExpirySeconds(undefined)).toBe(3600);
        expect(clampSignedUploadExpirySeconds('nope')).toBe(3600);
    });

    it('gives a value that is not a number or a string the max', () => {
        expect(
            clampSignedUploadExpirySeconds({ valueOf: 1, toString: 1 }),
        ).toBe(3600);
        expect(clampSignedUploadExpirySeconds([900])).toBe(3600);
    });
});

describe('isRejectedPartsError', () => {
    it.each(['InvalidPart', 'InvalidPartOrder', 'EntityTooSmall'])(
        'reads %s off name or Code',
        (code) => {
            expect(isRejectedPartsError({ name: code })).toBe(true);
            expect(isRejectedPartsError({ Code: code })).toBe(true);
        },
    );

    it('is false for any other failure', () => {
        expect(isRejectedPartsError({ name: 'NoSuchUpload' })).toBe(false);
        expect(isRejectedPartsError({ name: 'InternalError' })).toBe(false);
        expect(isRejectedPartsError(new Error('InvalidPart'))).toBe(false);
        expect(isRejectedPartsError(null)).toBe(false);
    });
});

describe('isMissingObjectError', () => {
    it('rejects a HEAD of a never-uploaded key with a bare NotFound', async () => {
        const error = await store()
            .headObjectSize(bucket, uuidv4(), region)
            .then(
                () => null,
                (e: unknown) => e,
            );
        expect((error as { name?: string })?.name).toBe('NotFound');
        expect(isMissingObjectError(error)).toBe(true);
    });

    it('reads a missing key off name or Code', () => {
        expect(isMissingObjectError({ name: 'NotFound' })).toBe(true);
        expect(isMissingObjectError({ name: 'NoSuchKey' })).toBe(true);
        expect(isMissingObjectError({ Code: 'NoSuchKey' })).toBe(true);
    });

    it('never reads throttling, network, access or server errors as missing', () => {
        expect(
            isMissingObjectError({
                name: 'Unknown',
                $metadata: { httpStatusCode: 403 },
            }),
        ).toBe(false);
        expect(
            isMissingObjectError({
                name: 'Unknown',
                $metadata: { httpStatusCode: 503 },
            }),
        ).toBe(false);
        expect(isMissingObjectError({ name: 'SlowDown' })).toBe(false);
        expect(isMissingObjectError({ name: 'TimeoutError' })).toBe(false);
        expect(isMissingObjectError(new Error('socket hang up'))).toBe(false);
        // A missing bucket is not a missing object — must not read as "gone".
        expect(isMissingObjectError({ name: 'NoSuchBucket' })).toBe(false);
        expect(isMissingObjectError(null)).toBe(false);
        expect(isMissingObjectError('NotFound')).toBe(false);
    });
});

describe('isMissingVersionError', () => {
    const failed = (name: string, status: number, Code?: string) => ({
        name,
        Code,
        $metadata: { httpStatusCode: status },
    });

    it.each([
        [
            'a version that is gone',
            failed('NoSuchVersion', 404, 'NoSuchVersion'),
        ],
        ['a malformed id', failed('InvalidArgument', 400, 'InvalidArgument')],
        [
            'a delete marker',
            failed('MethodNotAllowed', 405, 'MethodNotAllowed'),
        ],
        ['a HEAD of one that is gone', failed('NotFound', 404)],
        ['a HEAD with a malformed id', failed('Unknown', 400)],
    ])('is true for %s', (_what, error) => {
        expect(isMissingVersionError(error)).toBe(true);
    });

    it('is false when the store refused or failed', () => {
        for (const error of [
            failed('AccessDenied', 403, 'AccessDenied'),
            failed('InvalidObjectState', 403, 'InvalidObjectState'),
            failed('InvalidRequest', 400, 'InvalidRequest'),
            failed('SlowDown', 503, 'SlowDown'),
            new Error('socket hang up'),
            null,
        ]) {
            expect(isMissingVersionError(error)).toBe(false);
        }
    });
});

describe('isIncompleteBodyError', () => {
    it('reads a short upload body off name or Code', () => {
        expect(isIncompleteBodyError({ name: 'IncompleteBody' })).toBe(true);
        expect(isIncompleteBodyError({ Code: 'IncompleteBody' })).toBe(true);
    });

    it('never reads other upload failures as a short body', () => {
        expect(isIncompleteBodyError({ name: 'SlowDown' })).toBe(false);
        expect(isIncompleteBodyError({ name: 'BadDigest' })).toBe(false);
        expect(isIncompleteBodyError(new Error('socket hang up'))).toBe(false);
        expect(isIncompleteBodyError(null)).toBe(false);
        expect(isIncompleteBodyError('IncompleteBody')).toBe(false);
    });
});

describe('singleByteRange', () => {
    it.each([
        ['bytes=0-0', 'bytes=0-0'],
        ['bytes=5-', 'bytes=5-'],
        ['bytes=-5', 'bytes=-5'],
        [' Bytes=2-4 ', 'bytes=2-4'],
    ])('keeps %j', (header, range) => {
        expect(singleByteRange(header)).toBe(range);
    });

    it.each([
        undefined,
        '',
        'x',
        'bytes=',
        'bytes=-',
        'bytes=5-1',
        'bytes=0-1,3-4',
        'items=0-1',
    ])('ignores %j', (header) => {
        expect(singleByteRange(header)).toBeUndefined();
    });
});

describe('S3ObjectStore region and bucket fallbacks', () => {
    it('falls back to configured region then to the built-in default', () => {
        expect(store().resolveRegion('eu-central-1')).toBe('eu-central-1');

        const { store: configured } = makeFakeStore({
            config: { port: 0, extensions: [], s3_region: 'eu-west-1' },
        });
        expect(configured.resolveRegion(null)).toBe('eu-west-1');

        const { store: regionOnly } = makeFakeStore({
            config: { port: 0, extensions: [], region: 'ap-south-1' },
        });
        expect(regionOnly.resolveRegion(undefined)).toBe('ap-south-1');

        const { store: bare } = makeFakeStore({});
        expect(bare.resolveRegion(null)).toBe('us-west-2');
    });

    it('falls back to the configured bucket then to the built-in default', () => {
        const { store: configured } = makeFakeStore({
            config: { port: 0, extensions: [], s3_bucket: 'configured' },
        });
        expect(configured.resolveBucket('explicit')).toBe('explicit');
        expect(configured.resolveBucket(null)).toBe('configured');

        const { store: bare } = makeFakeStore({});
        expect(bare.resolveBucket(undefined)).toBe('puter-local');
    });
});

describe('S3ObjectStore object round trips', () => {
    it('uploads, reads back, and reports the stored size', async () => {
        const key = uuidv4();
        await putObject(key, 'hello world');

        const result = await store().getObjectStream(
            { bucket, objectKey: key },
            region,
        );
        expect(result.contentLength).toBe(11);
        expect(result.contentType).toBe('text/plain');
        expect(result.contentRange).toBeNull();
        expect((await readAll(result.body)).toString()).toBe('hello world');

        await expect(store().headObjectSize(bucket, key, region)).resolves.toBe(
            11,
        );
    });

    it('serves a byte range and reports the content range', async () => {
        const key = uuidv4();
        await putObject(key, 'abcdefghij');

        const result = await store().getObjectStream(
            { bucket, objectKey: key, range: 'bytes=2-5' },
            region,
        );
        expect((await readAll(result.body)).toString()).toBe('cdef');
        expect(result.contentRange).toBe('bytes 2-5/10');
        expect(result.contentLength).toBe(4);
    });

    it('surfaces NoSuchKey for a missing object', async () => {
        const error = await store()
            .getObjectStream({ bucket, objectKey: uuidv4() }, region)
            .then(
                () => null,
                (e: unknown) => e,
            );
        expect((error as { name?: string })?.name).toBe('NoSuchKey');
    });

    it('deletes a single object', async () => {
        const key = uuidv4();
        await putObject(key, 'bye');
        await store().deleteObject(bucket, key, region);

        await expect(
            store().getObjectStream({ bucket, objectKey: key }, region),
        ).rejects.toMatchObject({ name: 'NoSuchKey' });
    });

    it('deletes a batch of objects and no-ops on an empty batch', async () => {
        const keys = [uuidv4(), uuidv4()];
        for (const key of keys) await putObject(key, 'x');

        await store().deleteObjects({ bucket, objectKeys: [] }, region);
        await store().deleteObjects({ bucket, objectKeys: keys }, region);

        for (const key of keys) {
            await expect(
                store().getObjectStream({ bucket, objectKey: key }, region),
            ).rejects.toMatchObject({ name: 'NoSuchKey' });
        }
    });

    it('server-side copies bytes to a new key without touching the source', async () => {
        const sourceKey = uuidv4();
        const destinationKey = uuidv4();
        await putObject(sourceKey, 'copy me');

        await store().copyObject(
            {
                sourceBucket: bucket,
                sourceKey,
                destinationBucket: bucket,
                destinationKey,
                contentType: 'text/plain',
                metadataDirective: 'REPLACE',
            },
            region,
        );

        const copied = await store().getObjectStream(
            { bucket, objectKey: destinationKey },
            region,
        );
        expect((await readAll(copied.body)).toString()).toBe('copy me');
        await expect(
            store().headObjectSize(bucket, sourceKey, region),
        ).resolves.toBe(7);
    });

    it('mints a presigned single-upload URL bound to the object key', async () => {
        const key = uuidv4();
        const before = Date.now();
        const result = await store().createSignedUploadUrl(
            {
                bucket,
                objectKey: key,
                size: 10,
                contentType: 'text/plain',
                uploadMode: 'single',
                expiresInSeconds: 900,
            },
            region,
        );

        expect(result.uploadMode).toBe('single');
        expect(result.url).toContain(key);
        expect(result.url).toContain('X-Amz-Signature');
        expect(result.expiresAt).toBeGreaterThanOrEqual(before + 900 * 1000);
        expect(result.multipartUploadId).toBeUndefined();
    });

    it('binds the presigned single-upload URL to the declared size', async () => {
        const key = uuidv4();
        const result = await store().createSignedUploadUrl(
            {
                bucket,
                objectKey: key,
                size: 1234,
                contentType: 'text/plain',
                uploadMode: 'single',
                expiresInSeconds: 900,
            },
            region,
        );

        // `content-length` in the signed headers is what makes the declared
        // size binding: S3 rejects a body of any other length. Declaring 0 and
        // then PUTting gigabytes was the storage-quota bypass this closes.
        const signedHeaders = new URL(result.url as string).searchParams.get(
            'X-Amz-SignedHeaders',
        );
        expect(signedHeaders).toContain('content-length');
    });

    it("binds each multipart part URL to that part's declared length", async () => {
        const key = uuidv4();
        const partSize = store().getMultipartPartSize();
        // Two full parts plus a 500-byte remainder.
        const declaredTotalSize = partSize * 2 + 500;
        const opened = await store().createSignedUploadUrl(
            {
                bucket,
                objectKey: key,
                size: declaredTotalSize,
                contentType: 'application/octet-stream',
                uploadMode: 'multipart',
                expiresInSeconds: 900,
            },
            region,
        );

        for (const part of opened.multipartPartUrls ?? []) {
            const signedHeaders = new URL(part.url).searchParams.get(
                'X-Amz-SignedHeaders',
            );
            expect(signedHeaders).toContain('content-length');
        }
        // Part count follows the store's resolved part size, not the raw
        // one — the point here is that every part it hands out is bound.
        expect((opened.multipartPartUrls ?? []).length).toBeGreaterThanOrEqual(
            2,
        );

        await store().abortMutipartUpload(
            opened.multipartUploadId as string,
            region,
            bucket,
            key,
        );
    });

    it('binds a part URL to zero bytes when the declared total size is zero', async () => {
        const key = uuidv4();
        const opened = await store().createSignedUploadUrl(
            {
                bucket,
                objectKey: key,
                size: store().getMultipartPartSize() * 2,
                contentType: 'application/octet-stream',
                uploadMode: 'multipart',
                expiresInSeconds: 900,
            },
            region,
        );

        // A zero declared size leaves no bytes for the part, which has to bind
        // as zero rather than fall through to an unbound URL.
        const partUrls = await store().createSignedMultipartPartUrls(
            {
                bucket,
                objectKey: key,
                multipartUploadId: opened.multipartUploadId as string,
                partNumbers: [1],
                expiresInSeconds: 900,
                declaredTotalSize: 0,
                multipartPartSize: store().getMultipartPartSize(),
            },
            region,
        );

        const signedHeaders = new URL(
            partUrls[0]?.url as string,
        ).searchParams.get('X-Amz-SignedHeaders');
        expect(signedHeaders).toContain('content-length');

        await store().abortMutipartUpload(
            opened.multipartUploadId as string,
            region,
            bucket,
            key,
        );
    });

    it.each([Infinity, NaN, 'abc'])(
        'binds part URLs when the requested part size is %s',
        async (requestedPartSize) => {
            const key = uuidv4();
            const defaultPartSize = Math.max(
                store().getMaxSingleUploadSize(),
                store().getMultipartPartSize(),
            );
            const result = await store().createSignedUploadUrl(
                {
                    bucket,
                    objectKey: key,
                    size: defaultPartSize * 2 + 1,
                    contentType: 'application/octet-stream',
                    uploadMode: 'multipart',
                    expiresInSeconds: 900,
                    multipartPartSize: requestedPartSize as number,
                },
                region,
            );

            expect(result.multipartPartSize).toBe(defaultPartSize);
            expect(result.multipartPartCount).toBe(3);
            expect(result.multipartPartUrls).toHaveLength(3);
            expect(
                new URL(
                    result.multipartPartUrls?.[0]?.url as string,
                ).searchParams.get('X-Amz-SignedHeaders'),
            ).toContain('content-length');

            await store().abortMutipartUpload(
                result.multipartUploadId as string,
                region,
                bucket,
                key,
            );
        },
    );

    it('leaves part URLs unbound when the declared sizes are not supplied', async () => {
        const key = uuidv4();
        const opened = await store().createSignedUploadUrl(
            {
                bucket,
                objectKey: key,
                size: store().getMultipartPartSize() * 2,
                contentType: 'application/octet-stream',
                uploadMode: 'multipart',
                expiresInSeconds: 900,
            },
            region,
        );

        const partUrls = await store().createSignedMultipartPartUrls(
            {
                bucket,
                objectKey: key,
                multipartUploadId: opened.multipartUploadId as string,
                partNumbers: [1],
                expiresInSeconds: 900,
            },
            region,
        );

        const signedHeaders = new URL(
            partUrls[0]?.url as string,
        ).searchParams.get('X-Amz-SignedHeaders');
        expect(signedHeaders).not.toContain('content-length');

        await store().abortMutipartUpload(
            opened.multipartUploadId as string,
            region,
            bucket,
            key,
        );
    });

    it('opens a real multipart upload when the declared size exceeds the single-upload limit', async () => {
        const key = uuidv4();
        // The effective part size is never below the single-upload limit.
        const partSize = store().getMaxSingleUploadSize();
        const result = await store().createSignedUploadUrl(
            {
                bucket,
                objectKey: key,
                size: partSize * 2 + 1,
                contentType: 'application/octet-stream',
                uploadMode: 'single',
                expiresInSeconds: 900,
            },
            region,
        );

        expect(result.uploadMode).toBe('multipart');
        expect(result.multipartUploadId).toBeTruthy();
        expect(result.multipartPartSize).toBe(partSize);
        expect(result.multipartPartCount).toBe(3);
        expect(result.multipartPartUrls).toHaveLength(3);
        expect(result.multipartPartUrls?.[0]?.partNumber).toBe(1);
        expect(result.multipartPartUrls?.[0]?.url).toContain('partNumber=1');
        expect(result.url).toBeUndefined();

        await store().abortMutipartUpload(
            result.multipartUploadId as string,
            region,
            bucket,
            key,
        );
    });

    it('clamps the presign expiry into the one-minute to one-hour window', async () => {
        const key = uuidv4();
        const tooShort = await store().createSignedUploadUrl(
            {
                bucket,
                objectKey: key,
                size: 1,
                contentType: 'text/plain',
                uploadMode: 'single',
                expiresInSeconds: 1,
            },
            region,
        );
        expect(tooShort.url).toContain('X-Amz-Expires=60');

        const tooLong = await store().createSignedUploadUrl(
            {
                bucket,
                objectKey: key,
                size: 1,
                contentType: 'text/plain',
                uploadMode: 'single',
                expiresInSeconds: 60 * 60 * 24,
            },
            region,
        );
        expect(tooLong.url).toContain('X-Amz-Expires=3600');

        // A non-finite request (bad client input, not a real duration) gets
        // the max rather than propagating a NaN into the presign call.
        const nonFinite = await store().createSignedUploadUrl(
            {
                bucket,
                objectKey: key,
                size: 1,
                contentType: 'text/plain',
                uploadMode: 'single',
                expiresInSeconds: Number.NaN,
            },
            region,
        );
        expect(nonFinite.url).toContain('X-Amz-Expires=3600');
    });

    it('mints a presigned read URL that serves the bytes and signs the content type', async () => {
        const key = uuidv4();
        await putObject(key, 'video bytes');
        const url = await store().createSignedReadUrl(
            {
                bucket,
                objectKey: key,
                expiresInSeconds: 900,
                contentType: 'video/mp4',
            },
            region,
        );

        expect(url).toContain('X-Amz-Expires=900');
        // The local S3 ignores the override, so only the signed query is checked.
        expect(new URL(url).searchParams.get('response-content-type')).toBe(
            'video/mp4',
        );
        const response = await fetch(url);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe('video bytes');

        const clamped = await store().createSignedReadUrl(
            { bucket, objectKey: key, expiresInSeconds: 60 * 60 * 24 },
            region,
        );
        expect(clamped).toContain('X-Amz-Expires=3600');
    });

    it('signs the requested part numbers of an existing multipart upload', async () => {
        const key = uuidv4();
        const opened = await store().createSignedUploadUrl(
            {
                bucket,
                objectKey: key,
                size: store().getMultipartPartSize() * 3,
                contentType: 'application/octet-stream',
                uploadMode: 'multipart',
                expiresInSeconds: 900,
            },
            region,
        );

        const partUrls = await store().createSignedMultipartPartUrls(
            {
                bucket,
                objectKey: key,
                multipartUploadId: opened.multipartUploadId as string,
                partNumbers: [2, 3],
                expiresInSeconds: 900,
            },
            region,
        );

        expect(partUrls.map((part) => part.partNumber)).toEqual([2, 3]);
        expect(partUrls[0]?.url).toContain('partNumber=2');

        await store().abortMutipartUpload(
            opened.multipartUploadId as string,
            region,
            bucket,
            key,
        );
    });

    it('stores an empty object when a multipart-sized stream yields no bytes', async () => {
        // Reuse the live S3 endpoint but shrink the thresholds so the
        // multipart branch is reachable without moving megabytes.
        const smallLimitStore = new S3ObjectStore(
            configContainer,
            {
                s3: {
                    get: () => server.clients.s3.get(region),
                    getForPresign: () => server.clients.s3.get(region),
                    maxSingleUploadSize: 8,
                    partSize: 8,
                },
            } as unknown as ConstructorParameters<typeof S3ObjectStore>[1],
            {} as ConstructorParameters<typeof S3ObjectStore>[2],
        );

        const key = uuidv4();
        await smallLimitStore.uploadFromServer(
            {
                bucket,
                objectKey: key,
                contentType: 'text/plain',
                // Unknown length on a Readable always takes the multipart path.
                body: Readable.from([]),
            },
            region,
        );

        await expect(store().headObjectSize(bucket, key, region)).resolves.toBe(
            0,
        );
    });
});

describe('S3ObjectStore upload sizing', () => {
    it('sends ContentLength derived from sizeHint for a stream of known length', async () => {
        const { store: fake, sent } = makeFakeStore({
            maxSingleUploadSize: 100,
        });

        await fake.uploadFromServer(
            {
                bucket,
                objectKey: 'k',
                contentType: 'text/plain',
                body: Readable.from(['abc']),
                sizeHint: 3,
            },
            region,
        );

        expect(names(sent)).toEqual(['PutObjectCommand']);
        expect(sent[0]?.input.ContentLength).toBe(3);
    });

    it('prefers an explicit contentLength over sizeHint and over the buffer length', async () => {
        const { store: fake, sent } = makeFakeStore({
            maxSingleUploadSize: 100,
        });

        await fake.uploadFromServer(
            {
                bucket,
                objectKey: 'k',
                contentType: 'text/plain',
                body: Buffer.from('abcdef'),
                contentLength: 6,
                sizeHint: 99,
            },
            region,
        );
        await fake.uploadFromServer(
            {
                bucket,
                objectKey: 'k2',
                contentType: 'text/plain',
                body: 'abcdefgh',
            },
            region,
        );

        expect(sent[0]?.input.ContentLength).toBe(6);
        expect(sent[1]?.input.ContentLength).toBe(8);
    });

    it('omits ContentLength when a stream has no declared length, and goes multipart', async () => {
        const { store: fake, sent } = makeFakeStore({
            maxSingleUploadSize: 100,
            partSize: 100,
            respond: (command) =>
                command.name === 'CreateMultipartUploadCommand'
                    ? { UploadId: 'upload-1' }
                    : { ETag: 'etag-1' },
        });

        await fake.uploadFromServer(
            {
                bucket,
                objectKey: 'k',
                contentType: 'text/plain',
                body: Readable.from(['abc']),
            },
            region,
        );

        expect(names(sent)).toEqual([
            'CreateMultipartUploadCommand',
            'UploadPartCommand',
            'CompleteMultipartUploadCommand',
        ]);
    });

    it('treats a sizeHint of 0 on a stream as unknown and uploads every byte', async () => {
        const { store: fake, sent } = makeFakeStore({
            maxSingleUploadSize: 100,
            partSize: 100,
            respond: (command) =>
                command.name === 'CreateMultipartUploadCommand'
                    ? { UploadId: 'upload-1' }
                    : { ETag: 'etag-1' },
        });

        await fake.uploadFromServer(
            {
                bucket,
                objectKey: 'k',
                contentType: 'text/plain',
                body: Readable.from([Buffer.from('hello world')]),
                sizeHint: 0,
            },
            region,
        );

        expect(names(sent)).toEqual([
            'CreateMultipartUploadCommand',
            'UploadPartCommand',
            'CompleteMultipartUploadCommand',
        ]);
        expect(sent[1]?.input.ContentLength).toBe(11);
    });

    it('stores an empty object for an empty stream with a sizeHint of 0', async () => {
        const { store: fake, sent } = makeFakeStore({
            maxSingleUploadSize: 100,
            partSize: 100,
            respond: (command) =>
                command.name === 'CreateMultipartUploadCommand'
                    ? { UploadId: 'upload-1' }
                    : {},
        });

        await fake.uploadFromServer(
            {
                bucket,
                objectKey: 'k',
                contentType: 'text/plain',
                body: Readable.from([]),
                sizeHint: 0,
            },
            region,
        );

        expect(names(sent)).toEqual([
            'CreateMultipartUploadCommand',
            'AbortMultipartUploadCommand',
            'PutObjectCommand',
        ]);
        expect(sent[2]?.input.ContentLength).toBe(0);
    });

    it('splits a buffer body into parts of the resolved part size', async () => {
        const { store: fake, sent } = makeFakeStore({
            maxSingleUploadSize: 4,
            partSize: 4,
            respond: (command) =>
                command.name === 'CreateMultipartUploadCommand'
                    ? { UploadId: 'upload-1' }
                    : { ETag: 'etag' },
        });

        await fake.uploadFromServer(
            {
                bucket,
                objectKey: 'k',
                contentType: 'text/plain',
                body: Buffer.from('0123456789'),
            },
            region,
        );

        const parts = sent.filter(
            (command) => command.name === 'UploadPartCommand',
        );
        expect(parts.map((part) => part.input.PartNumber)).toEqual([1, 2, 3]);
        expect(parts.map((part) => part.input.ContentLength)).toEqual([
            4, 4, 2,
        ]);
        const complete = sent.at(-1);
        expect(complete?.name).toBe('CompleteMultipartUploadCommand');
        expect(
            (complete?.input.MultipartUpload as { Parts: unknown[] }).Parts,
        ).toHaveLength(3);
    });

    it('splits a string body the same way as a buffer', async () => {
        const { store: fake, sent } = makeFakeStore({
            maxSingleUploadSize: 4,
            partSize: 4,
            respond: (command) =>
                command.name === 'CreateMultipartUploadCommand'
                    ? { UploadId: 'upload-1' }
                    : { ETag: 'etag' },
        });

        await fake.uploadFromServer(
            {
                bucket,
                objectKey: 'k',
                contentType: 'text/plain',
                body: '0123456789',
                contentLength: 10,
            },
            region,
        );

        expect(
            sent
                .filter((command) => command.name === 'UploadPartCommand')
                .map((part) => part.input.ContentLength),
        ).toEqual([4, 4, 2]);
    });

    it('never uses a part size below the single-upload limit', async () => {
        const { store: fake, sent } = makeFakeStore({
            maxSingleUploadSize: 8,
            partSize: 2,
            respond: (command) =>
                command.name === 'CreateMultipartUploadCommand'
                    ? { UploadId: 'upload-1' }
                    : { ETag: 'etag' },
        });

        await fake.uploadFromServer(
            {
                bucket,
                objectKey: 'k',
                contentType: 'text/plain',
                body: Buffer.from('0123456789abcdef'),
            },
            region,
        );

        expect(
            sent
                .filter((command) => command.name === 'UploadPartCommand')
                .map((part) => part.input.ContentLength),
        ).toEqual([8, 8]);
    });
});

describe('S3ObjectStore telling a stalled upload body from a store failure', () => {
    const named = (name: string) =>
        Object.assign(new Error(name), { name, Code: name });
    const failing = (commandName: string, error: Error, limits = 100) =>
        makeFakeStore({
            maxSingleUploadSize: limits,
            partSize: 4,
            respond: (command) => {
                if (command.name === commandName) throw error;
                if (command.name === 'CreateMultipartUploadCommand') {
                    return { UploadId: 'upload-1' };
                }
                return { ETag: 'etag' };
            },
        }).store;
    const upload = (fake: S3ObjectStore, body: Readable | Buffer) =>
        fake.uploadFromServer(
            {
                bucket,
                objectKey: 'k',
                contentType: 'text/plain',
                body,
                ...(body instanceof Readable ? { sizeHint: 10 } : {}),
            },
            region,
        );
    const streamed = () => Readable.from([Buffer.from('0123456789')]);

    it('reports the stall of a body streamed into a single upload', async () => {
        const stall = named('UploadBodyStalled');
        const failure = upload(failing('PutObjectCommand', stall), streamed());

        await expect(failure).rejects.toBeInstanceOf(UploadBodyStalledError);
        await expect(failure).rejects.toMatchObject({ cause: stall });
    });

    it('leaves a timeout the store answers a streamed single upload with', async () => {
        const timeout = named('RequestTimeout');

        await expect(
            upload(failing('PutObjectCommand', timeout), streamed()),
        ).rejects.toBe(timeout);
    });

    it('leaves the same failure on a body the server holds', async () => {
        const stall = named('UploadBodyStalled');

        await expect(
            upload(failing('PutObjectCommand', stall), Buffer.from('0123')),
        ).rejects.toBe(stall);
    });

    it.each([
        'CreateMultipartUploadCommand',
        'UploadPartCommand',
        'CompleteMultipartUploadCommand',
    ])('leaves a timeout from %s on a streamed payload', async (command) => {
        for (const name of ['RequestTimeout', 'UploadBodyStalled']) {
            const error = named(name);

            await expect(
                upload(failing(command, error, 4), streamed()),
            ).rejects.toBe(error);
        }
    });
});

describe('S3ObjectStore with a body that ends short of its length', () => {
    /** A store that reads the whole body, then never answers. */
    const silentUpload = (size: number, body: Readable) => {
        const { store, send } = makeFakeStore({ maxSingleUploadSize: 100 });
        send.mockImplementation((async (
            command: { input: { Body: Readable } },
            { abortSignal }: { abortSignal: AbortSignal },
        ) => {
            for await (const _chunk of command.input.Body) {
                // drain
            }
            if (!abortSignal.aborted) {
                await new Promise((_, reject) => {
                    abortSignal.addEventListener('abort', () =>
                        reject(abortSignal.reason),
                    );
                });
            }
            throw abortSignal.reason;
        }) as never);
        return store.uploadFromServer(
            {
                bucket,
                objectKey: 'k',
                contentType: 'text/plain',
                body,
                sizeHint: size,
                streamedSize: () => 3,
            },
            region,
        );
    };

    it('fails without waiting for the store', async () => {
        const failure = silentUpload(5, Readable.from([Buffer.from('abc')]));
        await expect(failure).rejects.toSatisfy(isIncompleteBodyError);
    });

    it('keeps the error of a source that failed part way', async () => {
        const lost = new Error('source went away');
        const body = Readable.from(
            (async function* () {
                yield Buffer.from('abc');
                throw lost;
            })(),
        );
        await expect(silentUpload(5, body)).rejects.toBe(lost);
    });
});

describe('S3ObjectStore failure handling', () => {
    it('aborts the multipart upload and rethrows when a part upload fails', async () => {
        const { store: fake, sent } = makeFakeStore({
            maxSingleUploadSize: 4,
            partSize: 4,
            respond: (command) => {
                if (command.name === 'CreateMultipartUploadCommand') {
                    return { UploadId: 'upload-1' };
                }
                if (command.name === 'UploadPartCommand') {
                    throw new Error('part rejected');
                }
                return {};
            },
        });

        await expect(
            fake.uploadFromServer(
                {
                    bucket,
                    objectKey: 'k',
                    contentType: 'text/plain',
                    body: Buffer.from('0123456789'),
                },
                region,
            ),
        ).rejects.toThrow('part rejected');
        expect(names(sent)).toContain('AbortMultipartUploadCommand');
    });

    it('fails when the multipart upload cannot be initialized', async () => {
        const { store: fake } = makeFakeStore({
            maxSingleUploadSize: 4,
            partSize: 4,
            respond: () => ({}),
        });

        await expect(
            fake.uploadFromServer(
                {
                    bucket,
                    objectKey: 'k',
                    contentType: 'text/plain',
                    body: Buffer.from('0123456789'),
                },
                region,
            ),
        ).rejects.toThrow('Failed to initialize multipart upload');
    });

    it('fails when a part upload comes back without an ETag', async () => {
        const { store: fake } = makeFakeStore({
            maxSingleUploadSize: 4,
            partSize: 4,
            respond: (command) =>
                command.name === 'CreateMultipartUploadCommand'
                    ? { UploadId: 'upload-1' }
                    : {},
        });

        await expect(
            fake.uploadFromServer(
                {
                    bucket,
                    objectKey: 'k',
                    contentType: 'text/plain',
                    body: Buffer.from('0123456789'),
                },
                region,
            ),
        ).rejects.toThrow('Multipart upload returned no ETag for part 1');
    });

    it('rejects a body type it cannot chunk', async () => {
        const { store: fake, sent } = makeFakeStore({
            maxSingleUploadSize: 4,
            partSize: 4,
            respond: (command) =>
                command.name === 'CreateMultipartUploadCommand'
                    ? { UploadId: 'upload-1' }
                    : {},
        });

        await expect(
            fake.uploadFromServer(
                {
                    bucket,
                    objectKey: 'k',
                    contentType: 'text/plain',
                    body: { nope: true } as never,
                    contentLength: 10,
                },
                region,
            ),
        ).rejects.toThrow('Unsupported body type for multipart upload');
        expect(names(sent)).toContain('AbortMultipartUploadCommand');
    });

    it('rejects an unchunkable item inside a Readable body', async () => {
        const { store: fake } = makeFakeStore({
            maxSingleUploadSize: 4,
            partSize: 4,
            respond: (command) =>
                command.name === 'CreateMultipartUploadCommand'
                    ? { UploadId: 'upload-1' }
                    : { ETag: 'etag' },
        });

        await expect(
            fake.uploadFromServer(
                {
                    bucket,
                    objectKey: 'k',
                    contentType: 'text/plain',
                    body: Readable.from([{ nope: true }], {
                        objectMode: true,
                    }),
                },
                region,
            ),
        ).rejects.toThrow('Unsupported chunk type for multipart upload');
    });

    it('accepts a Uint8Array chunk from a stream', async () => {
        const { store: fake, sent } = makeFakeStore({
            maxSingleUploadSize: 4,
            partSize: 4,
            respond: (command) =>
                command.name === 'CreateMultipartUploadCommand'
                    ? { UploadId: 'upload-1' }
                    : { ETag: 'etag' },
        });

        await fake.uploadFromServer(
            {
                bucket,
                objectKey: 'k',
                contentType: 'text/plain',
                body: Readable.from([new Uint8Array([1, 2, 3, 4, 5, 6])], {
                    objectMode: true,
                }),
            },
            region,
        );

        expect(
            sent
                .filter((command) => command.name === 'UploadPartCommand')
                .map((part) => part.input.ContentLength),
        ).toEqual([4, 2]);
    });

    it('aborts every multipart upload it opened when one region entry fails', async () => {
        const { store: fake, sent } = makeFakeStore({
            maxSingleUploadSize: 1,
            realPresign: true,
            respond: (command) => {
                if (command.name !== 'CreateMultipartUploadCommand') return {};
                if (command.input.Key === 'bad') throw new Error('s3 refused');
                return { UploadId: `upload-${String(command.input.Key)}` };
            },
        });

        await expect(
            fake.batchCreateSignedUploadUrls(
                [
                    {
                        bucket,
                        objectKey: 'good',
                        size: 100,
                        contentType: 'text/plain',
                        uploadMode: 'multipart',
                        expiresInSeconds: 900,
                    },
                    {
                        bucket,
                        objectKey: 'bad',
                        size: 100,
                        contentType: 'text/plain',
                        uploadMode: 'multipart',
                        expiresInSeconds: 900,
                    },
                ],
                region,
            ),
        ).rejects.toThrow('s3 refused');

        const aborted = sent.filter(
            (command) => command.name === 'AbortMultipartUploadCommand',
        );
        expect(aborted.map((command) => command.input.Key)).toEqual(['good']);
    });

    it('leaves already-signed single uploads alone while aborting the failed multipart sibling', async () => {
        const { store: fake, sent } = makeFakeStore({
            maxSingleUploadSize: 1000,
            realPresign: true,
            respond: (command) => {
                if (command.name !== 'CreateMultipartUploadCommand') return {};
                throw new Error('s3 refused');
            },
        });

        await expect(
            fake.batchCreateSignedUploadUrls(
                [
                    {
                        bucket,
                        objectKey: 'small',
                        size: 10,
                        contentType: 'text/plain',
                        uploadMode: 'single',
                        expiresInSeconds: 900,
                    },
                    {
                        bucket,
                        objectKey: 'big',
                        size: 5000,
                        contentType: 'text/plain',
                        uploadMode: 'single',
                        expiresInSeconds: 900,
                    },
                ],
                region,
            ),
        ).rejects.toThrow('s3 refused');

        expect(names(sent)).toEqual(['CreateMultipartUploadCommand']);
    });

    it('aborts the upload it just opened when part-url signing fails', async () => {
        const { store: fake, sent } = makeFakeStore({
            maxSingleUploadSize: 1,
            // No real presign client: `getSignedUrl` fails after the
            // multipart upload has already been created upstream.
            respond: (command) =>
                command.name === 'CreateMultipartUploadCommand'
                    ? { UploadId: 'upload-1' }
                    : {},
        });

        await expect(
            fake.batchCreateSignedUploadUrls(
                [
                    {
                        bucket,
                        objectKey: 'k',
                        size: 100,
                        contentType: 'text/plain',
                        uploadMode: 'multipart',
                        expiresInSeconds: 900,
                    },
                ],
                region,
            ),
        ).rejects.toThrow();

        expect(
            sent.filter(
                (command) => command.name === 'AbortMultipartUploadCommand',
            ),
        ).toHaveLength(1);
    });

    it('swallows a failing abort during multipart cleanup and still reports the original error', async () => {
        const { store: fake } = makeFakeStore({
            maxSingleUploadSize: 4,
            partSize: 4,
            respond: (command) => {
                if (command.name === 'CreateMultipartUploadCommand') {
                    return { UploadId: 'upload-1' };
                }
                if (command.name === 'UploadPartCommand') {
                    throw new Error('part rejected');
                }
                throw new Error('abort also failed');
            },
        });

        await expect(
            fake.uploadFromServer(
                {
                    bucket,
                    objectKey: 'k',
                    contentType: 'text/plain',
                    body: Buffer.from('0123456789'),
                },
                region,
            ),
        ).rejects.toThrow('part rejected');
    });

    it('coalesces stream chunks across part boundaries and skips empty ones', async () => {
        const { store: fake, sent } = makeFakeStore({
            maxSingleUploadSize: 4,
            partSize: 4,
            respond: (command) =>
                command.name === 'CreateMultipartUploadCommand'
                    ? { UploadId: 'upload-1' }
                    : { ETag: 'etag' },
        });

        await fake.uploadFromServer(
            {
                bucket,
                objectKey: 'k',
                contentType: 'text/plain',
                body: Readable.from(
                    [
                        Buffer.from('ab'),
                        Buffer.alloc(0),
                        Buffer.from('cde'),
                        Buffer.from('fghi'),
                    ],
                    { objectMode: true },
                ),
            },
            region,
        );

        expect(
            sent
                .filter((command) => command.name === 'UploadPartCommand')
                .map((part) => part.input.ContentLength),
        ).toEqual([4, 4, 1]);
    });

    it('reports a generic failure when the rejection carries no Error', async () => {
        const { store: fake } = makeFakeStore({
            maxSingleUploadSize: 1,
            respond: (command) => {
                if (command.name === 'CreateMultipartUploadCommand') {
                    // eslint-disable-next-line @typescript-eslint/only-throw-error
                    throw 'plain string rejection';
                }
                return {};
            },
        });

        await expect(
            fake.batchCreateSignedUploadUrls(
                [
                    {
                        bucket,
                        objectKey: 'k',
                        size: 100,
                        contentType: 'text/plain',
                        uploadMode: 'multipart',
                        expiresInSeconds: 900,
                    },
                ],
                region,
            ),
        ).rejects.toThrow('Failed to create signed upload urls');
    });

    it('fails the batch when the multipart upload id is missing', async () => {
        const { store: fake } = makeFakeStore({
            maxSingleUploadSize: 1,
            respond: () => ({}),
        });

        await expect(
            fake.batchCreateSignedUploadUrls(
                [
                    {
                        bucket,
                        objectKey: 'k',
                        size: 100,
                        contentType: 'text/plain',
                        uploadMode: 'multipart',
                        expiresInSeconds: 900,
                    },
                ],
                region,
            ),
        ).rejects.toThrow('Failed to initialize multipart upload');
    });

    it('rejects a getObject response that carries no body', async () => {
        const { store: fake } = makeFakeStore({ respond: () => ({}) });

        await expect(
            fake.getObjectStream({ bucket, objectKey: 'k' }, region),
        ).rejects.toThrow('S3 getObject returned no body');
    });

    it('adapts a web stream body into a Node readable', async () => {
        const { store: fake } = makeFakeStore({
            respond: () => ({
                Body: new ReadableStream({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode('web'));
                        controller.close();
                    },
                }),
                ContentLength: 3,
            }),
        });

        const result = await fake.getObjectStream(
            { bucket, objectKey: 'k' },
            region,
        );
        expect((await readAll(result.body)).toString()).toBe('web');
        expect(result.contentType).toBeNull();
        expect(result.etag).toBeNull();
        expect(result.lastModified).toBeNull();
    });

    // An 'error' event with no listener is rethrown as an uncaught
    // exception, so these watch the process as well as the reader.
    const collectUncaught = async (run: () => Promise<void>) => {
        const uncaught: unknown[] = [];
        const record = (error: unknown) => uncaught.push(error);
        process.on('uncaughtException', record);
        try {
            await run();
            await new Promise<void>((resolve) => setImmediate(resolve));
        } finally {
            process.off('uncaughtException', record);
        }
        return uncaught;
    };

    it('keeps a body that fails before anyone reads it from crashing the process', async () => {
        const body = new Readable({ read() {} });
        const { store: fake } = makeFakeStore({
            respond: () => ({ Body: body, ContentLength: 10 }),
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        let result: Awaited<ReturnType<S3ObjectStore['getObjectStream']>>;
        const uncaught = await collectUncaught(async () => {
            result = await fake.getObjectStream(
                { bucket, objectKey: 'k' },
                region,
            );
            // The connection drops while the caller is busy elsewhere.
            body.destroy(new Error('aborted'));
        });

        expect(uncaught).toEqual([]);
        expect(warn).toHaveBeenCalledWith(
            '[s3] object stream failed with no reader',
            expect.objectContaining({ message: 'aborted' }),
        );
        // A reader that turns up afterwards still gets the failure.
        await expect(readAll(result!.body)).rejects.toThrow('aborted');
        warn.mockRestore();
    });

    it('fails the reader, and only the reader, when the body breaks mid-read', async () => {
        let reads = 0;
        const body = new Readable({
            read() {
                reads += 1;
                if (reads === 1) this.push('partial');
                else this.destroy(new Error('Checksum mismatch'));
            },
        });
        const { store: fake } = makeFakeStore({
            respond: () => ({ Body: body, ContentLength: 10 }),
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const uncaught = await collectUncaught(async () => {
            const result = await fake.getObjectStream(
                { bucket, objectKey: 'k' },
                region,
            );
            await expect(readAll(result.body)).rejects.toThrow(
                'Checksum mismatch',
            );
        });

        expect(uncaught).toEqual([]);
        // Someone was reading, so the failure is theirs to report.
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
    });

    it('fails the reader when a web stream body errors mid-read', async () => {
        const { store: fake } = makeFakeStore({
            respond: () => ({
                Body: new ReadableStream({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode('part'));
                        controller.error(new Error('connection reset'));
                    },
                }),
            }),
        });

        const uncaught = await collectUncaught(async () => {
            const result = await fake.getObjectStream(
                { bucket, objectKey: 'k' },
                region,
            );
            await expect(readAll(result.body)).rejects.toThrow(
                'connection reset',
            );
        });

        expect(uncaught).toEqual([]);
    });

    it('reports a null size when S3 omits ContentLength on HEAD', async () => {
        const { store: fake } = makeFakeStore({ respond: () => ({}) });
        await expect(
            fake.headObjectSize(bucket, 'k', region),
        ).resolves.toBeNull();
    });
});

describe('S3ObjectStore object versions', () => {
    const upload = (target: S3ObjectStore, body: string | Readable) =>
        target.uploadFromServer(
            { bucket, objectKey: 'k', contentType: 'text/plain', body },
            region,
        );

    it('returns the version an upload was stored as, however it was sent', async () => {
        const { store: fake } = makeFakeStore({
            maxSingleUploadSize: 4,
            partSize: 4,
            respond: ({ name }) =>
                ({
                    PutObjectCommand: { VersionId: 'put' },
                    CreateMultipartUploadCommand: { UploadId: 'upload-1' },
                    UploadPartCommand: { ETag: 'etag' },
                    CompleteMultipartUploadCommand: { VersionId: 'completed' },
                })[name],
        });

        expect(await upload(fake, 'abc')).toBe('put');
        expect(await upload(fake, 'abcdefgh')).toBe('completed');
        // Sent as a multipart upload that turns out to have no parts.
        expect(await upload(fake, Readable.from([]))).toBe('put');
    });

    it('reports the size and version of an object', async () => {
        const { store: fake } = makeFakeStore({
            respond: () => ({ ContentLength: 3, VersionId: 'v1' }),
        });

        expect(await fake.headObject(bucket, 'k', region)).toMatchObject({
            size: 3,
            versionId: 'v1',
        });
    });

    it('names no version in a bucket that keeps none', async () => {
        expect(await upload(store(), 'abc')).toBeUndefined();
        expect(await store().headObject(bucket, 'k', region)).toMatchObject({
            size: 3,
            versionId: undefined,
        });
    });

    it('deletes one version when given it, and the object otherwise', async () => {
        const { store: fake, sent } = makeFakeStore({});

        await fake.deleteObject(bucket, 'k', region, 'v1');
        await fake.deleteObject(bucket, 'k', region);

        expect(sent.map(({ input }) => input)).toEqual([
            { Bucket: bucket, Key: 'k', VersionId: 'v1' },
            { Bucket: bucket, Key: 'k' },
        ]);
    });
});

describe('S3ObjectStore batching and command shapes', () => {
    it('chunks deletes at the 1000-key S3 limit', async () => {
        const { store: fake, sent } = makeFakeStore({});
        const objectKeys = Array.from({ length: 1001 }, (_, i) => `k${i}`);

        await fake.deleteObjects({ bucket, objectKeys }, region);

        expect(names(sent)).toEqual([
            'DeleteObjectsCommand',
            'DeleteObjectsCommand',
        ]);
        const chunkSizes = sent.map(
            (command) =>
                (command.input.Delete as { Objects: unknown[] }).Objects.length,
        );
        expect(chunkSizes).toEqual([1000, 1]);
    });

    it('reports the keys a batch delete could not remove', async () => {
        const { store: fake } = makeFakeStore({
            respond: () => ({
                Errors: [
                    { Key: 'denied', Code: 'AccessDenied' },
                    // Already gone is what was asked for.
                    { Key: 'missing', Code: 'NoSuchKey' },
                ],
            }),
        });

        expect(
            await fake.deleteObjects(
                { bucket, objectKeys: ['ok', 'denied', 'missing'] },
                region,
            ),
        ).toEqual(['denied']);
    });

    it('reports every key of a batch delete request that failed', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        let requests = 0;
        const { store: fake } = makeFakeStore({
            respond: () => {
                requests += 1;
                if (requests === 2) throw new Error('storage unreachable');
                return {};
            },
        });
        const objectKeys = Array.from({ length: 1001 }, (_, i) => `k${i}`);

        const undeleted = await fake.deleteObjects(
            { bucket, objectKeys },
            region,
        );
        warn.mockRestore();

        expect(undeleted).toEqual(['k1000']);
    });

    it('counts objects in a bucket that no longer exists as deleted', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const gone = Object.assign(new Error('no bucket'), {
            name: 'NoSuchBucket',
        });
        const { store: fake } = makeFakeStore({
            respond: () => {
                throw gone;
            },
        });

        expect(
            await fake.deleteObjects({ bucket, objectKeys: ['a'] }, region),
        ).toEqual([]);
        await expect(
            fake.deleteObject(bucket, 'a', region),
        ).resolves.toBeUndefined();
        warn.mockRestore();
    });

    it('url-encodes the source key of a copy', async () => {
        const { store: fake, sent } = makeFakeStore({});

        await fake.copyObject(
            {
                sourceBucket: 'src-bucket',
                sourceKey: 'a b/c+d',
                destinationBucket: 'dst-bucket',
                destinationKey: 'dst',
            },
            region,
        );

        expect(sent[0]?.input.CopySource).toBe('src-bucket/a%20b%2Fc%2Bd');
        expect(sent[0]?.input.ContentType).toBeUndefined();
        expect(sent[0]?.input.MetadataDirective).toBeUndefined();
    });

    it('sorts multipart completion parts by part number', async () => {
        const { store: fake, sent } = makeFakeStore({});

        await fake.completeMultipartUpload(
            {
                bucket,
                objectKey: 'k',
                multipartUploadId: 'upload-1',
                parts: [
                    { partNumber: 3, etag: 'c' },
                    { partNumber: 1, etag: 'a' },
                    { partNumber: 2, etag: 'b' },
                ],
            },
            region,
        );

        expect(
            (sent[0]?.input.MultipartUpload as { Parts: unknown[] }).Parts,
        ).toEqual([
            { PartNumber: 1, ETag: 'a' },
            { PartNumber: 2, ETag: 'b' },
            { PartNumber: 3, ETag: 'c' },
        ]);
    });

    it('copies and looks at the version asked for', async () => {
        const { store: fake, sent } = makeFakeStore({});
        await fake.copyObject(
            {
                sourceBucket: 'b',
                sourceKey: 'k 1',
                sourceVersionId: 'v+/1',
                destinationBucket: 'b',
                destinationKey: 'dst',
            },
            region,
        );
        await fake.headObject('b', 'k', region, 'v1');
        await fake.headObject('b', 'k', region);

        expect(sent.map(({ input }) => input)).toEqual([
            {
                Bucket: 'b',
                Key: 'dst',
                CopySource: 'b/k%201?versionId=v%2B%2F1',
            },
            { Bucket: 'b', Key: 'k', VersionId: 'v1' },
            { Bucket: 'b', Key: 'k' },
        ]);
    });

    it('marks a copy of any size, and reads the mark back', async () => {
        const metadata = { mark: 'm1' };
        const { store: fake, sent } = makeFakeStore({
            respond: ({ name }) => {
                if (name === 'CreateMultipartUploadCommand') {
                    return { UploadId: 'u' };
                }
                if (name === 'HeadObjectCommand') return { Metadata: metadata };
                return { CopyPartResult: { ETag: 'e' } };
            },
        });
        for (const size of [1, S3ObjectStore.MAX_SINGLE_COPY_BYTES + 1]) {
            sent.length = 0;
            await fake.copyObjectOfAnySize(
                {
                    sourceBucket: 'b',
                    sourceKey: 'k',
                    destinationBucket: 'b',
                    destinationKey: 'dst',
                    metadataDirective: 'REPLACE',
                    metadata,
                },
                region,
                size,
            );
            expect(sent[0]?.input.Metadata).toEqual(metadata);
        }
        expect((await fake.headObject('b', 'dst', region)).metadata).toEqual(
            metadata,
        );
    });

    it('returns the version each upload and copy was stored as', async () => {
        let stored = 0;
        const { store: fake } = makeFakeStore({
            respond: ({ name }) => {
                if (name === 'CreateMultipartUploadCommand') {
                    return { UploadId: 'u' };
                }
                if (name === 'UploadPartCommand') return { ETag: 'e' };
                return { VersionId: `v${++stored}` };
            },
        });
        const upload = (from: typeof fake, body: string) =>
            from.uploadFromServer(
                { bucket, objectKey: 'k', contentType: 'text/plain', body },
                region,
            );
        expect(await upload(fake, 'small')).toBe('v1');
        expect(await upload(fake, 'past the single-request size')).toBe('v2');
        expect(
            await fake.completeMultipartUpload(
                {
                    bucket,
                    objectKey: 'k',
                    multipartUploadId: 'u',
                    parts: [{ partNumber: 1, etag: 'e' }],
                },
                region,
            ),
        ).toBe('v3');
        const copy = {
            sourceBucket: bucket,
            sourceKey: 'k',
            destinationBucket: bucket,
            destinationKey: 'dst',
        };
        expect(await fake.copyObjectOfAnySize(copy, region, 1)).toBe('v4');

        const { store: unversioned } = makeFakeStore({});
        expect(await upload(unversioned, 'small')).toBeUndefined();
    });

    it('tells an archived object from one that was retrieved', async () => {
        const archived = async (response: Record<string, unknown>) => {
            const { store: fake } = makeFakeStore({ respond: () => response });
            return (await fake.headObject('b', 'k', region)).archived;
        };
        expect(await archived({})).toBe(false);
        expect(await archived({ StorageClass: 'STANDARD_IA' })).toBe(false);
        expect(await archived({ StorageClass: 'GLACIER_IR' })).toBe(false);
        expect(await archived({ StorageClass: 'DEEP_ARCHIVE' })).toBe(true);
        expect(
            await archived({
                StorageClass: 'GLACIER',
                Restore: 'ongoing-request="true"',
            }),
        ).toBe(true);
        expect(
            await archived({
                StorageClass: 'GLACIER',
                Restore:
                    'ongoing-request="false", expiry-date="Fri, 21 Dec 2029 00:00:00 GMT"',
            }),
        ).toBe(false);
        expect(
            await archived({
                StorageClass: 'INTELLIGENT_TIERING',
                ArchiveStatus: 'ARCHIVE_ACCESS',
            }),
        ).toBe(true);
    });

    it('remembers for a while that a bucket keeps versions', async () => {
        const answers: unknown[] = [
            {},
            { Status: 'Enabled' },
            { Status: 'Suspended' },
        ];
        const { store: fake, sent } = makeFakeStore({
            respond: () => answers.shift(),
        });
        const ask = () => fake.bucketVersioning('b', region);
        vi.useFakeTimers();
        try {
            // Not that it keeps none.
            expect(await ask()).toBe('none');
            expect(await ask()).toBe('enabled');
            expect(await ask()).toBe('enabled');
            expect(sent).toHaveLength(2);
            vi.advanceTimersByTime(60 * 60_000);
            expect(await ask()).toBe('suspended');
        } finally {
            vi.useRealTimers();
        }
    });

    it('asks again within minutes about a bucket it was not allowed to', async () => {
        let allowed = false;
        const { store: fake, sent } = makeFakeStore({
            respond: () => {
                if (allowed) return { Status: 'Enabled' };
                throw Object.assign(new Error('no'), {
                    $metadata: { httpStatusCode: 403 },
                });
            },
        });
        const ask = () => fake.bucketVersioning('b', region);
        const consoleWarn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);
        vi.useFakeTimers();
        try {
            expect(await ask()).toBe('unknown');
            allowed = true;
            expect(await ask()).toBe('unknown');
            expect(sent).toHaveLength(1);
            vi.advanceTimersByTime(5 * 60_000);
            expect(await ask()).toBe('enabled');
        } finally {
            vi.useRealTimers();
            consoleWarn.mockRestore();
        }
    });

    it('deletes one version when given it', async () => {
        const { store: fake, sent } = makeFakeStore({});
        await fake.deleteObject('b', 'k', region, 'v1');
        await fake.deleteObject('b', 'k', region);
        expect(sent.map(({ input }) => input)).toEqual([
            { Bucket: 'b', Key: 'k', VersionId: 'v1' },
            { Bucket: 'b', Key: 'k' },
        ]);
    });

    it('does not know of a bucket it may not ask about', async () => {
        const failing = (status: number) =>
            makeFakeStore({
                respond: () => {
                    throw Object.assign(new Error('no'), {
                        $metadata: { httpStatusCode: status },
                    });
                },
            }).store.bucketVersioning('b', region);
        const consoleWarn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);
        expect(await failing(403)).toBe('unknown');
        expect(await failing(501)).toBe('none');
        await expect(failing(503)).rejects.toThrow('no');
        consoleWarn.mockRestore();
    });

    describe('copy past the single-request cap', () => {
        const GIB = 1024 * 1024 * 1024;
        const overCap = S3ObjectStore.MAX_SINGLE_COPY_BYTES + 1;
        const copyInput = {
            sourceBucket: 'src-bucket',
            sourceKey: 'big file',
            destinationBucket: 'dst-bucket',
            destinationKey: 'dst',
        };
        const partCopies = (sent: SentCommand[]) =>
            sent.filter((command) => command.name === 'UploadPartCopyCommand');

        it('copies in one request up to the cap', async () => {
            const { store: fake, sent } = makeFakeStore({});

            await fake.copyObjectOfAnySize(
                copyInput,
                region,
                S3ObjectStore.MAX_SINGLE_COPY_BYTES,
            );

            expect(names(sent)).toEqual(['CopyObjectCommand']);
        });

        it('names the version on every part', async () => {
            const { store: fake, sent } = makeFakeStore({
                partSize: 4 * GIB,
                respond: ({ name }) => {
                    if (name === 'CreateMultipartUploadCommand') {
                        return { UploadId: 'copy-1' };
                    }
                    if (name === 'UploadPartCopyCommand') {
                        return { CopyPartResult: { ETag: 'e' } };
                    }
                    return { VersionId: 'stored' };
                },
            });
            expect(
                await fake.copyObjectOfAnySize(
                    { ...copyInput, sourceVersionId: 'v1' },
                    region,
                    overCap,
                ),
            ).toBe('stored');
            expect(
                partCopies(sent).map(({ input }) => input.CopySource),
            ).toEqual([
                'src-bucket/big%20file?versionId=v1',
                'src-bucket/big%20file?versionId=v1',
            ]);
        });

        it('copies part by part and completes with every part', async () => {
            const { store: fake, sent } = makeFakeStore({
                partSize: 4 * GIB,
                respond: (command) => {
                    if (command.name === 'CreateMultipartUploadCommand') {
                        return { UploadId: 'copy-1' };
                    }
                    if (command.name === 'UploadPartCopyCommand') {
                        return {
                            CopyPartResult: {
                                ETag: `etag-${String(command.input.PartNumber)}`,
                            },
                        };
                    }
                    return {};
                },
            });

            await fake.copyObjectOfAnySize(
                { ...copyInput, contentType: 'video/mp4' },
                region,
                overCap,
            );

            expect(names(sent)).toEqual([
                'CreateMultipartUploadCommand',
                'UploadPartCopyCommand',
                'UploadPartCopyCommand',
                'CompleteMultipartUploadCommand',
            ]);
            expect(sent[0]?.input).toEqual({
                Bucket: 'dst-bucket',
                Key: 'dst',
                ContentType: 'video/mp4',
            });
            expect(partCopies(sent).map((command) => command.input)).toEqual([
                {
                    Bucket: 'dst-bucket',
                    Key: 'dst',
                    UploadId: 'copy-1',
                    PartNumber: 1,
                    CopySource: 'src-bucket/big%20file',
                    CopySourceRange: `bytes=0-${4 * GIB - 1}`,
                },
                {
                    Bucket: 'dst-bucket',
                    Key: 'dst',
                    UploadId: 'copy-1',
                    PartNumber: 2,
                    CopySource: 'src-bucket/big%20file',
                    CopySourceRange: `bytes=${4 * GIB}-${overCap - 1}`,
                },
            ]);
            expect(sent[3]?.input).toMatchObject({
                Bucket: 'dst-bucket',
                Key: 'dst',
                UploadId: 'copy-1',
                MultipartUpload: {
                    Parts: [
                        { PartNumber: 1, ETag: 'etag-1' },
                        { PartNumber: 2, ETag: 'etag-2' },
                    ],
                },
            });
        });

        it('copies one part after another, as many at a time as asked for', async () => {
            let running = 0;
            let most = 0;
            const { store: fake, sent } = makeFakeStore({
                partSize: GIB / 2,
                respond: async ({ name, input }) => {
                    if (name === 'CreateMultipartUploadCommand') {
                        return { UploadId: 'copy-1' };
                    }
                    if (name !== 'UploadPartCopyCommand') return {};
                    most = Math.max(most, ++running);
                    const part = Number(input.PartNumber);
                    // Later parts are done first.
                    await new Promise((done) => setTimeout(done, 20 - part));
                    running--;
                    return { CopyPartResult: { ETag: `etag-${part}` } };
                },
            });
            await fake.copyObjectOfAnySize(copyInput, region, overCap);
            expect(most).toBe(1);
            sent.length = 0;
            await fake.copyObjectOfAnySize(copyInput, region, overCap, {
                partsAtOnce: 4,
            });
            expect(most).toBe(4);
            const parts = partCopies(sent).length;
            expect(parts).toBe(11);
            expect(sent.at(-1)?.input.MultipartUpload).toEqual({
                Parts: Array.from({ length: parts }, (_, i) => ({
                    PartNumber: i + 1,
                    ETag: `etag-${i + 1}`,
                })),
            });
        });

        it('gives up after a failed part, once those under way are done', async () => {
            let running = 0;
            let atAbort: number | undefined;
            const { store: fake, sent } = makeFakeStore({
                partSize: GIB / 2,
                respond: async ({ name, input }) => {
                    if (name === 'CreateMultipartUploadCommand') {
                        return { UploadId: 'copy-1' };
                    }
                    if (name === 'AbortMultipartUploadCommand') {
                        atAbort = running;
                    }
                    if (name !== 'UploadPartCopyCommand') return {};
                    if (input.PartNumber === 1) throw new Error('slow down');
                    running++;
                    await new Promise((done) => setTimeout(done, 10));
                    running--;
                    return { CopyPartResult: { ETag: 'e' } };
                },
            });
            await expect(
                fake.copyObjectOfAnySize(copyInput, region, overCap),
            ).rejects.toThrow('slow down');
            expect(partCopies(sent)).toHaveLength(1);
            sent.length = 0;
            await expect(
                fake.copyObjectOfAnySize(copyInput, region, overCap, {
                    partsAtOnce: 4,
                }),
            ).rejects.toThrow('slow down');
            expect(partCopies(sent)).toHaveLength(4);
            // A part that lands after that would be kept.
            expect(atAbort).toBe(0);
            expect(names(sent).at(-1)).toBe('AbortMultipartUploadCommand');
        });

        it('grows the part size so the copy fits in ten thousand parts', async () => {
            const { store: fake, sent } = makeFakeStore({
                partSize: 5,
                respond: (command) => {
                    if (command.name === 'CreateMultipartUploadCommand') {
                        return { UploadId: 'copy-2' };
                    }
                    if (command.name === 'UploadPartCopyCommand') {
                        return { CopyPartResult: { ETag: 'e' } };
                    }
                    return {};
                },
            });

            await fake.copyObjectOfAnySize(copyInput, region, overCap);

            const copies = partCopies(sent);
            const partSize = Math.ceil(overCap / 10_000);
            expect(copies).toHaveLength(10_000);
            expect(copies[0]?.input.CopySourceRange).toBe(
                `bytes=0-${partSize - 1}`,
            );
            expect(copies.at(-1)?.input.CopySourceRange).toBe(
                `bytes=${partSize * 9_999}-${overCap - 1}`,
            );
            // No content type given, so the destination keeps the default.
            expect(sent[0]?.input).toEqual({
                Bucket: 'dst-bucket',
                Key: 'dst',
            });
        });

        it('fails before copying anything when the upload cannot be opened', async () => {
            const { store: fake, sent } = makeFakeStore({});

            await expect(
                fake.copyObjectOfAnySize(copyInput, region, overCap),
            ).rejects.toThrow('Copy could not start a multipart upload');
            expect(names(sent)).toEqual(['CreateMultipartUploadCommand']);
        });

        it('aborts the upload when a part comes back without an ETag', async () => {
            const { store: fake, sent } = makeFakeStore({
                partSize: 4 * GIB,
                respond: (command) =>
                    command.name === 'CreateMultipartUploadCommand'
                        ? { UploadId: 'copy-3' }
                        : {},
            });

            await expect(
                fake.copyObjectOfAnySize(copyInput, region, overCap),
            ).rejects.toThrow('Copy returned no ETag for part 1');
            expect(names(sent).at(-1)).toBe('AbortMultipartUploadCommand');
            expect(names(sent)).not.toContain('CompleteMultipartUploadCommand');
            expect(sent.at(-1)?.input).toEqual({
                Bucket: 'dst-bucket',
                Key: 'dst',
                UploadId: 'copy-3',
            });
        });

        it('reports the copy failure even when the abort fails too', async () => {
            const { store: fake, sent } = makeFakeStore({
                partSize: 4 * GIB,
                respond: (command) => {
                    if (command.name === 'CreateMultipartUploadCommand') {
                        return { UploadId: 'copy-4' };
                    }
                    if (command.name === 'UploadPartCopyCommand') {
                        throw new Error('part copy refused');
                    }
                    throw new Error('abort refused');
                },
            });

            await expect(
                fake.copyObjectOfAnySize(copyInput, region, overCap),
            ).rejects.toThrow('part copy refused');
            expect(names(sent).at(-1)).toBe('AbortMultipartUploadCommand');
        });
    });

    it('sends the upload id when aborting', async () => {
        const { store: fake, sent } = makeFakeStore({});

        await fake.abortMutipartUpload('upload-1', region, bucket, 'k');

        expect(sent[0]).toMatchObject({
            name: 'AbortMultipartUploadCommand',
            input: { Bucket: bucket, Key: 'k', UploadId: 'upload-1' },
        });
    });
});

describe('S3ObjectStore request accounting', () => {
    const opsFor = async (fn: () => Promise<unknown>) => {
        const req = {} as Request;
        await runWithContext({ req }, fn);
        return req.storageOps;
    };

    it('counts a server-side upload, read and copy by class', async () => {
        const key = `ops-${uuidv4()}`;
        const ops = await opsFor(async () => {
            await putObject(key, 'hello');
            const read = await store().getObjectStream(
                { bucket, objectKey: key },
                region,
            );
            await readAll(read.body);
            await store().headObjectSize(bucket, key, region);
            await store().copyObject(
                {
                    sourceBucket: bucket,
                    sourceKey: key,
                    destinationBucket: bucket,
                    destinationKey: `${key}-copy`,
                },
                region,
            );
        });

        expect(ops).toEqual({ write: 2, read: 2 });
    });

    it('counts removals separately, one per batch request', async () => {
        const key = `ops-${uuidv4()}`;
        const ops = await opsFor(async () => {
            await putObject(key, 'hello');
            await store().deleteObject(bucket, key, region);
            await store().deleteObjects(
                { bucket, objectKeys: [`${key}-a`, `${key}-b`] },
                region,
            );
            await store().deleteObjects({ bucket, objectKeys: [] }, region);
        });

        expect(ops).toEqual({ write: 1, delete: 2 });
    });

    it('counts the uploads a signed multipart hands off to the client', async () => {
        const { store: fake } = makeFakeStore({
            respond: (command) =>
                command.name === 'CreateMultipartUploadCommand'
                    ? { UploadId: 'upload-1' }
                    : {},
            maxSingleUploadSize: 10,
            partSize: 10,
            realPresign: true,
        });

        const ops = await opsFor(() =>
            fake.batchCreateSignedUploadUrls(
                [
                    {
                        bucket,
                        objectKey: 'k',
                        contentType: 'text/plain',
                        size: 25,
                        uploadMode: 'multipart',
                        expiresInSeconds: 300,
                    },
                ],
                region,
            ),
        );

        // One to open the upload, then one per part the client will send.
        expect(ops).toEqual({ write: 4 });
    });

    it('counts a signed single upload the client makes directly', async () => {
        const ops = await opsFor(() =>
            store().createSignedUploadUrl(
                {
                    bucket,
                    objectKey: 'k',
                    contentType: 'text/plain',
                    size: 1,
                    uploadMode: 'single',
                    expiresInSeconds: 300,
                },
                region,
            ),
        );

        expect(ops).toEqual({ write: 1 });
    });

    it('tallies nothing outside a request', async () => {
        const key = `ops-${uuidv4()}`;
        await expect(putObject(key, 'hello')).resolves.not.toThrow();
    });
});

describe('S3ObjectStore signing a full batch', () => {
    const BATCH = 500;

    it('opens a bounded number of multipart uploads at once, in request order', async () => {
        let inFlight = 0;
        let mostInFlight = 0;
        const { store: fake, send } = makeFakeStore({
            maxSingleUploadSize: 1,
            realPresign: true,
        });
        send.mockImplementation(async (command: unknown) => {
            inFlight++;
            mostInFlight = Math.max(mostInFlight, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 1));
            inFlight--;
            const { Key } = (command as { input: { Key: string } }).input;
            return { UploadId: `upload-${Key}` };
        });

        const results = await fake.batchCreateSignedUploadUrls(
            Array.from({ length: BATCH }, (_, i) => ({
                bucket,
                objectKey: `key-${i}`,
                size: 100,
                contentType: 'text/plain',
                uploadMode: 'multipart' as const,
                expiresInSeconds: 900,
            })),
            region,
        );

        expect(mostInFlight).toBe(SIGNED_UPLOAD_CONCURRENCY);
        expect(results.map((result) => result.multipartUploadId)).toEqual(
            Array.from({ length: BATCH }, (_, i) => `upload-key-${i}`),
        );
    });

    it('signs no more than one wave of single uploads per event loop turn', async () => {
        const { store: fake } = makeFakeStore({
            maxSingleUploadSize: 1000,
            realPresign: true,
        });
        const begun = new Set<number>();
        let begunByFirstTurn = -1;
        setImmediate(() => {
            begunByFirstTurn = begun.size;
        });

        const results = await fake.batchCreateSignedUploadUrls(
            Array.from({ length: BATCH }, (_, i) => ({
                bucket,
                objectKey: `key-${i}`,
                size: 100,
                // Read once per file, as its signing begins.
                get contentType() {
                    begun.add(i);
                    return 'text/plain';
                },
                uploadMode: 'single' as const,
                expiresInSeconds: 900,
            })),
            region,
        );

        expect(begunByFirstTurn).toBeGreaterThan(0);
        expect(begunByFirstTurn).toBeLessThanOrEqual(SIGNED_UPLOAD_CONCURRENCY);
        expect(results.map((result) => new URL(result.url!).pathname)).toEqual(
            Array.from({ length: BATCH }, (_, i) => `/${bucket}/key-${i}`),
        );
    });
});
