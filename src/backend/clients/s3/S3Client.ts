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
    CreateMultipartUploadCommand,
    HeadBucketCommand,
    PutObjectCommand,
    S3Client as AwsS3Client,
    type S3ClientConfig,
    UploadPartCommand,
} from '@aws-sdk/client-s3';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import type { FauxqsServer } from 'fauxqs';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { Agent as HttpAgent, IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, type AgentOptions } from 'node:https';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IConfig } from '../../types';
import { nativeImport } from '../../util/nativeImport.js';
import { PuterClient } from '../types';
import { HttpError } from '../../core/http';

const DEFAULT_MULTIPART_PART_SIZE_BYTES = 5 * 1024 * 1024;
const FAUXQS_SAFE_PUT_OBJECT_LIMIT_BYTES = 10 * 1024 * 1024;
const LEGACY_STORAGE_BUCKET = 'puter-local';

// A presigned URL stops working when the credentials that signed it expire.
// Presigns last up to an hour, but the SDK only refreshes temporary
// credentials five minutes before expiry.
const PRESIGN_MAX_LIFETIME_MS = 60 * 60 * 1000;
const SDK_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/**
 * How long a pooled connection may sit unused before it is closed. S3 hangs up
 * on a connection idle for about 6 s without announcing it, and a request sent
 * as that happens fails with `socket hang up`, so ours must close first.
 */
export const S3_IDLE_SOCKET_TIMEOUT_MS = 4000;

const AGENT_OPTIONS: AgentOptions = {
    maxSockets: 500,
    keepAlive: true,
    keepAliveMsecs: 1000,
    // Only limits idle pooled sockets: a request in flight runs on the
    // handler's own socket timeout.
    timeout: S3_IDLE_SOCKET_TIMEOUT_MS,
};

/**
 * How long a response body may go without data once it is streaming. A download
 * stalls whenever its reader pauses, so this is far longer than the handler's
 * socket timeout, which still covers connect and first byte.
 */
export const S3_BODY_IDLE_TIMEOUT_MS = 2 * 60 * 1000;

/** Connect, and the wait for a response once a request has been sent. */
const S3_SOCKET_TIMEOUT_MS = 5000;

/**
 * How long a streamed request body may go without data. The caller feeds it, so
 * a slow one must not be read as the store failing. S3 gives up on a request
 * idle for about 20 s, so this ends first.
 */
export const S3_UPLOAD_BODY_IDLE_TIMEOUT_MS = 15 * 1000;

/** Name of the error a streamed upload fails with when its source went idle. */
export const UPLOAD_BODY_STALLED = 'UploadBodyStalled';

const namedError = (name: string, message: string, cause?: unknown): Error =>
    Object.assign(new Error(message, { cause }), { name });

type HandleArgs = Parameters<NodeHttpHandler['handle']>;
type HandleResult = Awaited<ReturnType<NodeHttpHandler['handle']>>;

class ObjectStoreHttpHandler extends NodeHttpHandler {
    #streamedUploads: NodeHttpHandler;

    constructor() {
        // One pool for both handlers; plain-HTTP endpoints get the same limits.
        const agents = {
            httpAgent: new HttpAgent(AGENT_OPTIONS),
            httpsAgent: new HttpsAgent(AGENT_OPTIONS),
        };
        super({ socketTimeout: S3_SOCKET_TIMEOUT_MS, ...agents });
        this.#streamedUploads = new NodeHttpHandler({
            connectionTimeout: S3_SOCKET_TIMEOUT_MS,
            socketTimeout: S3_UPLOAD_BODY_IDLE_TIMEOUT_MS,
            ...agents,
        });
    }

    override async handle(...args: HandleArgs): Promise<HandleResult> {
        const [request, options] = args;
        const result =
            request.body instanceof Readable
                ? await this.#handleStreamedUpload(
                      request,
                      request.body,
                      options,
                  )
                : await super.handle(...args);
        const body: unknown = result.response.body;
        // The pool puts its idle timeout back when the connection is released.
        if (body instanceof IncomingMessage && !body.complete) {
            body.socket?.setTimeout(S3_BODY_IDLE_TIMEOUT_MS);
        }
        return result;
    }

    /**
     * The longer idle allowance covers the body only: once it has ended, the
     * response is due within the usual socket timeout.
     */
    async #handleStreamedUpload(
        request: HandleArgs[0],
        body: Readable,
        options: HandleArgs[1],
    ): Promise<HandleResult> {
        const startedAt = Date.now();
        const responseWait = new AbortController();
        const signals = [responseWait.signal];
        if (options?.abortSignal instanceof AbortSignal) {
            signals.push(options.abortSignal);
        }
        let responseTimer: NodeJS.Timeout | undefined;
        const onBodyEnd = () => {
            responseTimer = setTimeout(
                () => responseWait.abort(),
                S3_SOCKET_TIMEOUT_MS,
            );
        };
        body.once('end', onBodyEnd);
        try {
            return await this.#streamedUploads.handle(request, {
                ...options,
                abortSignal: AbortSignal.any(signals),
            });
        } catch (error) {
            if (responseWait.signal.aborted) {
                throw namedError(
                    'TimeoutError',
                    `No response within ${S3_SOCKET_TIMEOUT_MS} ms of the upload body ending`,
                    error,
                );
            }
            // The handler's own idle timeout carries no `code`, and only it
            // waits this long. Bytes still buffered mean the store stopped
            // reading, which is not the source's doing.
            const failure = error as { name?: unknown; code?: unknown } | null;
            if (
                failure?.name === 'TimeoutError' &&
                failure.code === undefined &&
                Date.now() - startedAt >= S3_UPLOAD_BODY_IDLE_TIMEOUT_MS &&
                !body.readableEnded &&
                body.readableLength === 0
            ) {
                throw namedError(
                    UPLOAD_BODY_STALLED,
                    `Upload body sent no data for ${S3_UPLOAD_BODY_IDLE_TIMEOUT_MS} ms`,
                    error,
                );
            }
            throw error;
        } finally {
            clearTimeout(responseTimer);
            body.off('end', onBodyEnd);
        }
    }

    override destroy(): void {
        this.#streamedUploads.destroy();
        super.destroy();
    }
}

/**
 * The request handler every object-store client uses: its own connection pool
 * of `AGENT_OPTIONS.maxSockets`, with the timeouts above.
 */
export const createObjectStoreRequestHandler = () =>
    new ObjectStoreHttpHandler();

type CredentialChain = ReturnType<typeof fromNodeProviderChain>;

/**
 * Keeps temporary credentials at least an hour from expiry when they sign. The
 * SDK is handed each identity with its expiration moved an hour early, so its
 * own refresh comes back here while an hour remains, and a credential already
 * inside that window is force-refreshed from the chain.
 */
export function withPresignHeadroom(chain: CredentialChain): CredentialChain {
    return async (options) => {
        let identity = await chain(options);
        const remaining = (i: typeof identity) =>
            i.expiration ? i.expiration.getTime() - Date.now() : Infinity;
        if (
            remaining(identity) <
            PRESIGN_MAX_LIFETIME_MS + SDK_REFRESH_MARGIN_MS
        ) {
            identity = await chain({ ...options, forceRefresh: true });
        }
        if (!identity.expiration) return identity;
        // If even fresh credentials are short-lived, report an expiry just past
        // the SDK's margin rather than one in the past, which would make it
        // re-resolve on every request.
        const reported = Math.max(
            identity.expiration.getTime() - PRESIGN_MAX_LIFETIME_MS,
            Date.now() + SDK_REFRESH_MARGIN_MS + 60 * 1000,
        );
        return { ...identity, expiration: new Date(reported) };
    };
}

type S3CommandSender = Pick<AwsS3Client, 'send'>;

export class S3Client extends PuterClient {
    private clientMap = new Map<string, AwsS3Client>();
    private presignClientMap = new Map<string, AwsS3Client>();
    private awsConfig: Partial<S3ClientConfig> = {};
    private presignAwsConfig: Partial<S3ClientConfig> | null = null;
    private fauxqsServer: FauxqsServer | null = null;

    /** Maximum size for a single PutObject call before switching to multipart. */
    maxSingleUploadSize = FAUXQS_SAFE_PUT_OBJECT_LIMIT_BYTES;
    /** Part size used for multipart uploads. */
    partSize = DEFAULT_MULTIPART_PART_SIZE_BYTES;

    constructor(config: IConfig) {
        super(config);
    }

    // ------------------------------------------------------------------
    // Lifecycle
    // ------------------------------------------------------------------

    override async onServerStart(): Promise<void> {
        const s3Conf = this.config.s3;

        if (s3Conf && 's3Config' in s3Conf && s3Conf.s3Config) {
            // Real S3 / S3-compatible endpoint
            const {
                endpoint,
                publicEndpoint,
                accessKeyId,
                secretAccessKey,
                region,
                useCredentialChain,
                forcePathStyle,
            } = s3Conf.s3Config;

            if (useCredentialChain) {
                this.awsConfig = {
                    credentials: withPresignHeadroom(fromNodeProviderChain()),
                };
                this.partSize = 64 * 1024 * 1024;
                this.maxSingleUploadSize = 128 * 1024 * 1024;
            } else {
                this.awsConfig = {
                    endpoint,
                    credentials: { accessKeyId, secretAccessKey },
                    ...(region ? { region } : {}),
                    // Defaults to virtual-hosted style (real-AWS S3 native).
                    // S3-compatible servers (RustFS, MinIO, fauxqs) need
                    // `forcePathStyle: true` — see `IS3RemoteConfig`.
                    ...(forcePathStyle === undefined ? {} : { forcePathStyle }),
                };
                // Separate config for clients that mint browser-facing
                // presigned URLs. Defaults to the same endpoint when
                // unset, so prod (single public S3 endpoint) needs no
                // change. Self-hosters with a docker-internal endpoint
                // override this to a host-reachable URL.
                if (publicEndpoint && publicEndpoint !== endpoint) {
                    this.presignAwsConfig = {
                        ...this.awsConfig,
                        endpoint: publicEndpoint,
                    };
                }
            }

            console.log('[s3] configured with remote endpoint');
        } else {
            // Local dev: spin up fauxqs in-process
            const localConfig =
                s3Conf && 'localConfig' in s3Conf
                    ? s3Conf.localConfig
                    : undefined;
            const forceInMem = localConfig?.inMemory;
            const fauxqsHost = forceInMem ? '127.0.0.1' : localConfig?.host;

            const { startFauxqs } =
                await nativeImport<typeof import('fauxqs')>('fauxqs');
            this.fauxqsServer = await startFauxqs({
                host: fauxqsHost,
                port: forceInMem ? 0 : (localConfig?.port ?? 4566),
                logger: false,
                dataDir: forceInMem
                    ? undefined
                    : (localConfig?.dataDir ?? './fauxqs-data'),
                s3StorageDir: forceInMem
                    ? undefined
                    : (localConfig?.s3StorageDir ?? './fauxqs-s3-data'),
                init: { region: 'us-west-2', buckets: [LEGACY_STORAGE_BUCKET] },
            });

            // WSL Internal IP fix
            let fauxqsAddress = this.fauxqsServer.address;
            if (fauxqsAddress.includes('10.255.255.254')) {
                fauxqsAddress = fauxqsAddress.replace(
                    '10.255.255.254',
                    '127.0.0.1',
                );
            }

            this.awsConfig = {
                endpoint: fauxqsAddress,
                credentials: {
                    accessKeyId: 'fakeAccessKeyId',
                    secretAccessKey: 'fakeSecretAccessKey',
                },
            };

            console.log(`[s3] started local fauxqs at ${fauxqsAddress}`);

            // Migrate files from legacy local storage directory if present
            if (!forceInMem) {
                const result = await this.migrateLegacyStorage();
                if (result.migratedFileCount > 0) {
                    console.log(
                        `[s3] migrated ${result.migratedFileCount} file(s) from legacy storage`,
                    );
                }
            }
        }
    }

    override async onServerShutdown(): Promise<void> {
        if (this.fauxqsServer) {
            await this.fauxqsServer.stop();
            this.fauxqsServer = null;
        }
        for (const client of this.clientMap.values()) {
            client.destroy();
        }
        for (const client of this.presignClientMap.values()) {
            client.destroy();
        }
        this.clientMap.clear();
        this.presignClientMap.clear();
    }

    // ------------------------------------------------------------------
    // Public API
    // ------------------------------------------------------------------

    /**
     * Get (or create) an S3Client for the given region. Clients are cached
     * per-region for connection reuse.
     */
    get(
        region = this.config.s3_region || this.config.region || 'us-west-2',
    ): AwsS3Client {
        const existing = this.clientMap.get(region);
        if (existing) return existing;

        const client = new AwsS3Client({
            region,
            // Rows without a stored region are read with the server's own, so
            // retry where S3's 301 says the bucket actually lives.
            followRegionRedirects: true,
            requestStreamBufferSize: 32 * 1024,
            requestHandler: createObjectStoreRequestHandler(),
            ...this.awsConfig,
        });

        this.clientMap.set(region, client);
        return client;
    }

    /**
     * Client used to generate browser-facing presigned URLs. When
     * `s3Config.publicEndpoint` is set, this returns a client bound to that
     * endpoint — its signatures resolve against the public host the browser
     * will actually hit. When unset, falls back to the regular client (prod
     * behavior: one public endpoint everywhere).
     */
    getForPresign(
        region = this.config.s3_region || this.config.region || 'us-west-2',
    ): AwsS3Client {
        if (!this.presignAwsConfig) return this.get(region);

        const existing = this.presignClientMap.get(region);
        if (existing) return existing;

        const client = new AwsS3Client({
            region,
            requestStreamBufferSize: 32 * 1024,
            requestHandler: createObjectStoreRequestHandler(),
            ...this.presignAwsConfig,
        });

        this.presignClientMap.set(region, client);
        return client;
    }

    /**
     * Cheapest round-trip that proves the object store answers for a bucket: no
     * object data, no listing, just a HEAD. Throws on any failure (missing
     * bucket, bad credentials, unreachable endpoint) so callers can treat it as
     * a liveness probe. Reuses the pooled per-region client.
     */
    async headBucket(
        bucket = this.config.s3_bucket || LEGACY_STORAGE_BUCKET,
        region?: string,
    ): Promise<void> {
        await this.get(region).send(new HeadBucketCommand({ Bucket: bucket }));
    }

    // ------------------------------------------------------------------
    // Legacy storage migration
    // ------------------------------------------------------------------

    private async migrateLegacyStorage(
        opts: {
            bucket?: string;
            legacyPath?: string;
        } = {},
    ): Promise<{ migratedFileCount: number; scannedEntryCount: number }> {
        const bucket = opts.bucket ?? LEGACY_STORAGE_BUCKET;
        const legacyPath =
            opts.legacyPath ?? path.join(process.cwd(), 'storage');

        if (!existsSync(legacyPath)) {
            return { migratedFileCount: 0, scannedEntryCount: 0 };
        }

        const client = this.get();
        const entries = await fs.readdir(legacyPath);
        let migratedFileCount = 0;

        for (const entryName of entries) {
            const filePath = path.join(legacyPath, entryName);
            const stat = await fs.stat(filePath);
            if (!stat.isFile()) continue;

            if (stat.size > this.maxSingleUploadSize) {
                await this.uploadMultipart({
                    bucket,
                    client,
                    filePath,
                    fileSize: stat.size,
                    key: entryName,
                });
            } else {
                const body = await fs.readFile(filePath);
                await client.send(
                    new PutObjectCommand({
                        Bucket: bucket,
                        Key: entryName,
                        Body: body,
                    }),
                );
            }
            migratedFileCount++;
        }

        await fs.rm(legacyPath, { recursive: true });
        return { migratedFileCount, scannedEntryCount: entries.length };
    }

    private async uploadMultipart({
        bucket,
        client,
        filePath,
        fileSize,
        key,
    }: {
        bucket: string;
        client: S3CommandSender;
        filePath: string;
        fileSize: number;
        key: string;
    }): Promise<void> {
        const { UploadId } = await client.send(
            new CreateMultipartUploadCommand({ Bucket: bucket, Key: key }),
        );
        if (!UploadId)
            throw new Error(`Failed to start multipart upload for ${filePath}`);

        const uploadedParts: { ETag: string; PartNumber: number }[] = [];
        const fileHandle = await fs.open(filePath, 'r');

        try {
            let offset = 0;
            let partNumber = 1;

            while (offset < fileSize) {
                const partLength = Math.min(this.partSize, fileSize - offset);
                const partBuffer = Buffer.alloc(partLength);
                const { bytesRead } = await fileHandle.read(
                    partBuffer,
                    0,
                    partLength,
                    offset,
                );
                if (bytesRead <= 0) break;

                const body =
                    bytesRead === partBuffer.length
                        ? partBuffer
                        : partBuffer.subarray(0, bytesRead);
                const { ETag } = await client.send(
                    new UploadPartCommand({
                        Bucket: bucket,
                        ContentLength: bytesRead,
                        Key: key,
                        PartNumber: partNumber,
                        UploadId,
                        Body: body,
                    }),
                );

                if (!ETag)
                    throw new HttpError(
                        400,
                        `No ETag for ${filePath} part ${partNumber}`,
                        { legacyCode: 'bad_request' },
                    );
                uploadedParts.push({ ETag, PartNumber: partNumber });

                offset += bytesRead;
                partNumber++;
            }

            await client.send(
                new CompleteMultipartUploadCommand({
                    Bucket: bucket,
                    Key: key,
                    UploadId,
                    MultipartUpload: { Parts: uploadedParts },
                }),
            );
        } catch (error) {
            await client
                .send(
                    new AbortMultipartUploadCommand({
                        Bucket: bucket,
                        Key: key,
                        UploadId,
                    }),
                )
                .catch(() => {});
            throw error;
        } finally {
            await fileHandle.close();
        }
    }
}
