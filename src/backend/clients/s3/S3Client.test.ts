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

import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import {
    createServer as createTcpServer,
    type AddressInfo,
    type Server as TcpServer,
} from 'node:net';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IConfig } from '../../types';
import {
    S3_BODY_IDLE_TIMEOUT_MS,
    S3_UPLOAD_BODY_IDLE_TIMEOUT_MS,
    UPLOAD_BODY_STALLED,
    S3_IDLE_SOCKET_TIMEOUT_MS,
    S3Client,
    withPresignHeadroom,
} from './S3Client';

const LOCAL_BUCKET = 'puter-local';

/**
 * The multipart helper takes its command sender as a parameter, so the failure
 * paths can be driven without a live endpoint.
 */
type S3Internals = {
    awsConfig: { endpoint?: string };
    migrateLegacyStorage(opts?: {
        bucket?: string;
        legacyPath?: string;
    }): Promise<{ migratedFileCount: number; scannedEntryCount: number }>;
    uploadMultipart(args: {
        bucket: string;
        client: { send: (command: unknown) => Promise<unknown> };
        filePath: string;
        fileSize: number;
        key: string;
    }): Promise<void>;
};

const internals = (client: S3Client) => client as unknown as S3Internals;

const localConfig = (): IConfig =>
    ({
        port: 0,
        extensions: [],
        s3: { localConfig: { inMemory: true } },
    }) as unknown as IConfig;

const startLocal = async (): Promise<S3Client> => {
    const client = new S3Client(localConfig());
    await client.onServerStart();
    return client;
};

const objectBody = async (
    client: S3Client,
    key: string,
): Promise<string | undefined> => {
    const result = await client
        .get()
        .send(new GetObjectCommand({ Bucket: LOCAL_BUCKET, Key: key }));
    return result.Body?.transformToString();
};

describe('S3Client — local development endpoint', () => {
    let client: S3Client;

    beforeEach(async () => {
        client = await startLocal();
    });

    afterEach(async () => {
        await client.onServerShutdown();
    });

    it('points clients at the in-process object store', async () => {
        await client
            .get()
            .send(
                new GetObjectCommand({
                    Bucket: LOCAL_BUCKET,
                    Key: 'definitely-absent',
                }),
            )
            .then(
                () => {
                    throw new Error('expected a missing-key failure');
                },
                (error: { name?: string }) => {
                    expect(error.name).toBe('NoSuchKey');
                },
            );
    });

    it('reuses one client per region and mints a new one per region', () => {
        const first = client.get('us-west-2');
        expect(client.get('us-west-2')).toBe(first);
        expect(client.get('eu-central-1')).not.toBe(first);
    });

    it('serves presigning from the same client when no public endpoint is set', () => {
        expect(client.getForPresign('us-west-2')).toBe(client.get('us-west-2'));
    });

    it('keeps modest upload thresholds so the local store is not overwhelmed', () => {
        expect(client.maxSingleUploadSize).toBe(10 * 1024 * 1024);
        expect(client.partSize).toBe(5 * 1024 * 1024);
    });
});

describe('S3Client — remote endpoint configuration', () => {
    let local: S3Client;
    let remote: S3Client | null = null;

    beforeEach(async () => {
        local = await startLocal();
    });

    afterEach(async () => {
        if (remote) await remote.onServerShutdown();
        remote = null;
        await local.onServerShutdown();
    });

    const remoteConfig = (extra: Record<string, unknown>): IConfig =>
        ({
            port: 0,
            extensions: [],
            s3: {
                s3Config: {
                    endpoint: internals(local).awsConfig.endpoint,
                    accessKeyId: 'fakeAccessKeyId',
                    secretAccessKey: 'fakeSecretAccessKey',
                    region: 'us-west-2',
                    forcePathStyle: true,
                    ...extra,
                },
            },
        }) as unknown as IConfig;

    it('talks to a configured S3-compatible endpoint', async () => {
        remote = new S3Client(remoteConfig({}));
        await remote.onServerStart();

        await remote
            .get()
            .send(new GetObjectCommand({ Bucket: LOCAL_BUCKET, Key: 'nope' }))
            .then(
                () => {
                    throw new Error('expected a missing-key failure');
                },
                (error: { name?: string }) => {
                    expect(error.name).toBe('NoSuchKey');
                },
            );
    });

    it('signs browser-facing URLs against the public endpoint', async () => {
        remote = new S3Client(
            remoteConfig({ publicEndpoint: 'https://cdn.example.test' }),
        );
        await remote.onServerStart();

        const presign = remote.getForPresign('us-west-2');
        expect(presign).not.toBe(remote.get('us-west-2'));
        // Cached per region like the regular client map.
        expect(remote.getForPresign('us-west-2')).toBe(presign);
        expect(remote.getForPresign('eu-central-1')).not.toBe(presign);
    });

    it('shares one client when the public endpoint matches the private one', async () => {
        const endpoint = internals(local).awsConfig.endpoint;
        remote = new S3Client(remoteConfig({ publicEndpoint: endpoint }));
        await remote.onServerStart();

        expect(remote.getForPresign('us-west-2')).toBe(remote.get('us-west-2'));
    });

    it('raises the upload thresholds when using the ambient credential chain', async () => {
        remote = new S3Client({
            port: 0,
            extensions: [],
            s3: { s3Config: { useCredentialChain: true } },
        } as unknown as IConfig);
        await remote.onServerStart();

        expect(remote.partSize).toBe(64 * 1024 * 1024);
        expect(remote.maxSingleUploadSize).toBe(128 * 1024 * 1024);
    });
});

describe('S3Client — bucket in another region', () => {
    let server: Server;
    let client: S3Client;
    let signedRegions: string[];

    // Answers like a bucket that lives in us-west-2: a request signed for any
    // other region gets S3's 301 naming the bucket's region.
    beforeEach(async () => {
        signedRegions = [];
        server = createServer((req, res) => {
            const region =
                /Credential=[^/]+\/\d{8}\/([^/]+)\//.exec(
                    req.headers.authorization ?? '',
                )?.[1] ?? '';
            signedRegions.push(region);
            if (region !== 'us-west-2') {
                res.writeHead(301, {
                    'content-type': 'application/xml',
                    'x-amz-bucket-region': 'us-west-2',
                });
                res.end(
                    '<?xml version="1.0" encoding="UTF-8"?><Error><Code>PermanentRedirect</Code><Message>The bucket you are attempting to access must be addressed using the specified endpoint.</Message></Error>',
                );
                return;
            }
            res.writeHead(200, {
                'content-type': 'text/plain',
                'content-length': '5',
            });
            res.end('hello');
        });
        await new Promise<void>((resolve) =>
            server.listen(0, '127.0.0.1', resolve),
        );
        const { port } = server.address() as AddressInfo;
        client = new S3Client({
            port: 0,
            extensions: [],
            s3: {
                s3Config: {
                    endpoint: `http://127.0.0.1:${port}`,
                    accessKeyId: 'fakeAccessKeyId',
                    secretAccessKey: 'fakeSecretAccessKey',
                    forcePathStyle: true,
                },
            },
        } as unknown as IConfig);
        await client.onServerStart();
    });

    afterEach(async () => {
        await client.onServerShutdown();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it("retries a read in the bucket's region when S3 redirects it", async () => {
        const result = await client
            .get('ap-northeast-2')
            .send(
                new GetObjectCommand({
                    Bucket: 'other-bucket',
                    Key: 'index.html',
                }),
            );

        expect(await result.Body?.transformToString()).toBe('hello');
        expect(signedRegions).toEqual(['ap-northeast-2', 'us-west-2']);
    });
});

describe('S3Client — legacy storage migration', () => {
    let client: S3Client;
    let dir: string;

    beforeEach(async () => {
        client = await startLocal();
        dir = mkdtempSync(join(tmpdir(), 'puter-s3-legacy-'));
    });

    afterEach(async () => {
        rmSync(dir, { recursive: true, force: true });
        await client.onServerShutdown();
    });

    it('does nothing when there is no legacy directory', async () => {
        await expect(
            internals(client).migrateLegacyStorage({
                legacyPath: join(dir, 'absent'),
            }),
        ).resolves.toEqual({ migratedFileCount: 0, scannedEntryCount: 0 });
    });

    it('uploads each legacy file, skips directories, then removes the tree', async () => {
        const small = 'small-file-contents';
        writeFileSync(join(dir, 'small.txt'), small);
        writeFileSync(join(dir, 'other.txt'), 'other');
        mkdirSync(join(dir, 'a-subdirectory'));

        await expect(
            internals(client).migrateLegacyStorage({ legacyPath: dir }),
        ).resolves.toEqual({ migratedFileCount: 2, scannedEntryCount: 3 });

        await expect(objectBody(client, 'small.txt')).resolves.toBe(small);
        await expect(objectBody(client, 'other.txt')).resolves.toBe('other');
        expect(existsSync(dir)).toBe(false);
    });

    it('switches to a multipart upload for a file over the single-put limit', async () => {
        // S3 requires every part but the last to be at least 5 MiB, so the
        // fixture has to straddle that for real.
        client.maxSingleUploadSize = 1024 * 1024;
        client.partSize = 5 * 1024 * 1024;
        const body = 'X'.repeat(6 * 1024 * 1024);
        writeFileSync(join(dir, 'large.bin'), body);

        await expect(
            internals(client).migrateLegacyStorage({ legacyPath: dir }),
        ).resolves.toEqual({ migratedFileCount: 1, scannedEntryCount: 1 });
        await expect(objectBody(client, 'large.bin')).resolves.toBe(body);
    });
});

describe('S3Client — multipart failure handling', () => {
    let client: S3Client;
    let dir: string;
    let filePath: string;

    beforeEach(async () => {
        client = await startLocal();
        dir = mkdtempSync(join(tmpdir(), 'puter-s3-multipart-'));
        filePath = join(dir, 'part-source.bin');
        writeFileSync(filePath, 'Y'.repeat(30));
        client.partSize = 10;
    });

    afterEach(async () => {
        rmSync(dir, { recursive: true, force: true });
        await client.onServerShutdown();
    });

    const commandName = (command: unknown) =>
        (command as { constructor: { name: string } }).constructor.name;

    it('fails when the store will not open a multipart upload', async () => {
        const send = vi.fn(async () => ({}));

        await expect(
            internals(client).uploadMultipart({
                bucket: LOCAL_BUCKET,
                client: { send },
                filePath,
                fileSize: 30,
                key: 'no-upload-id',
            }),
        ).rejects.toThrow('Failed to start multipart upload');
    });

    it('aborts the upload when a part comes back without an ETag', async () => {
        const sent: string[] = [];
        const send = vi.fn(async (command: unknown) => {
            const name = commandName(command);
            sent.push(name);
            if (name === 'CreateMultipartUploadCommand') {
                return { UploadId: 'upload-1' };
            }
            if (name === 'UploadPartCommand') return {};
            return {};
        });

        await expect(
            internals(client).uploadMultipart({
                bucket: LOCAL_BUCKET,
                client: { send },
                filePath,
                fileSize: 30,
                key: 'etag-less',
            }),
        ).rejects.toMatchObject({ statusCode: 400, legacyCode: 'bad_request' });

        expect(sent).toEqual([
            'CreateMultipartUploadCommand',
            'UploadPartCommand',
            'AbortMultipartUploadCommand',
        ]);
    });

    it('sends one part per chunk and completes with every ETag', async () => {
        const parts: { PartNumber: number; ContentLength: number }[] = [];
        let completed: { ETag: string; PartNumber: number }[] | undefined;
        const send = vi.fn(async (command: unknown) => {
            const name = commandName(command);
            const input = (command as { input: Record<string, unknown> }).input;
            if (name === 'CreateMultipartUploadCommand') {
                return { UploadId: 'upload-1' };
            }
            if (name === 'UploadPartCommand') {
                parts.push({
                    PartNumber: input.PartNumber as number,
                    ContentLength: input.ContentLength as number,
                });
                return { ETag: `etag-${input.PartNumber}` };
            }
            if (name === 'CompleteMultipartUploadCommand') {
                completed = (
                    input.MultipartUpload as {
                        Parts: { ETag: string; PartNumber: number }[];
                    }
                ).Parts;
            }
            return {};
        });

        client.partSize = 12;
        await internals(client).uploadMultipart({
            bucket: LOCAL_BUCKET,
            client: { send },
            filePath,
            fileSize: 30,
            key: 'chunked',
        });

        expect(parts).toEqual([
            { PartNumber: 1, ContentLength: 12 },
            { PartNumber: 2, ContentLength: 12 },
            { PartNumber: 3, ContentLength: 6 },
        ]);
        expect(completed).toEqual([
            { ETag: 'etag-1', PartNumber: 1 },
            { ETag: 'etag-2', PartNumber: 2 },
            { ETag: 'etag-3', PartNumber: 3 },
        ]);
    });

    it('aborts and rethrows when completing the upload fails', async () => {
        const sent: string[] = [];
        const send = vi.fn(async (command: unknown) => {
            const name = commandName(command);
            sent.push(name);
            if (name === 'CreateMultipartUploadCommand') {
                return { UploadId: 'upload-1' };
            }
            if (name === 'UploadPartCommand') return { ETag: 'etag' };
            if (name === 'CompleteMultipartUploadCommand') {
                throw new Error('complete rejected');
            }
            return {};
        });

        await expect(
            internals(client).uploadMultipart({
                bucket: LOCAL_BUCKET,
                client: { send },
                filePath,
                fileSize: 30,
                key: 'incomplete',
            }),
        ).rejects.toThrow('complete rejected');

        expect(sent.at(-1)).toBe('AbortMultipartUploadCommand');
    });
});

describe('S3Client — disk-backed local store', () => {
    let cwd: string;
    let dir: string;
    let client: S3Client | null = null;

    beforeEach(() => {
        cwd = process.cwd();
        dir = mkdtempSync(join(tmpdir(), 'puter-s3-disk-'));
    });

    afterEach(async () => {
        if (client) await client.onServerShutdown();
        client = null;
        process.chdir(cwd);
        rmSync(dir, { recursive: true, force: true });
    });

    it('persists to the configured directories and drains legacy storage', async () => {
        // The legacy sweep resolves `storage/` against the working
        // directory, so the whole fixture lives in a throwaway cwd.
        process.chdir(dir);
        mkdirSync(join(dir, 'storage'));
        writeFileSync(join(dir, 'storage', 'legacy.txt'), 'from-disk');

        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        client = new S3Client({
            port: 0,
            extensions: [],
            s3: {
                localConfig: {
                    host: '127.0.0.1',
                    port: 0,
                    dataDir: join(dir, 'fauxqs-data'),
                    s3StorageDir: join(dir, 'fauxqs-s3'),
                },
            },
        } as unknown as IConfig);
        await client.onServerStart();

        expect(log).toHaveBeenCalledWith(
            '[s3] migrated 1 file(s) from legacy storage',
        );
        await expect(objectBody(client, 'legacy.txt')).resolves.toBe(
            'from-disk',
        );
        expect(existsSync(join(dir, 'storage'))).toBe(false);
        log.mockRestore();
    });
});

describe('S3Client — short reads during multipart', () => {
    let client: S3Client;
    let dir: string;

    beforeEach(async () => {
        client = await startLocal();
        dir = mkdtempSync(join(tmpdir(), 'puter-s3-short-'));
    });

    afterEach(async () => {
        rmSync(dir, { recursive: true, force: true });
        await client.onServerShutdown();
    });

    it('stops uploading parts once the file runs out early', async () => {
        const filePath = join(dir, 'truncated.bin');
        writeFileSync(filePath, 'Z'.repeat(20));
        client.partSize = 10;

        const parts: number[] = [];
        const send = vi.fn(async (command: unknown) => {
            const name = (command as { constructor: { name: string } })
                .constructor.name;
            const input = (command as { input: Record<string, unknown> }).input;
            if (name === 'CreateMultipartUploadCommand') {
                return { UploadId: 'upload-1' };
            }
            if (name === 'UploadPartCommand') {
                parts.push(input.ContentLength as number);
                return { ETag: `etag-${input.PartNumber}` };
            }
            return {};
        });

        // The caller's size is stale — the file is shorter than advertised.
        await internals(client).uploadMultipart({
            bucket: LOCAL_BUCKET,
            client: { send },
            filePath,
            fileSize: 50,
            key: 'truncated',
        });

        expect(parts).toEqual([10, 10]);
    });
});

describe('withPresignHeadroom', () => {
    const HOUR = 60 * 60 * 1000;
    const creds = (msLeft?: number, id = 'a') => ({
        accessKeyId: id,
        secretAccessKey: 's',
        ...(msLeft === undefined
            ? {}
            : { expiration: new Date(Date.now() + msLeft) }),
    });

    it('reports expiry an hour early so the SDK refreshes while an hour remains', async () => {
        const chain = vi.fn(async () => creds(5 * HOUR));
        const identity = await withPresignHeadroom(chain)();

        expect(chain).toHaveBeenCalledTimes(1);
        const left = identity.expiration!.getTime() - Date.now();
        expect(left).toBeGreaterThan(4 * HOUR - 1000);
        expect(left).toBeLessThanOrEqual(4 * HOUR);
    });

    it('force-refreshes credentials that are inside the presign window', async () => {
        const chain = vi.fn(async (options?: { forceRefresh?: boolean }) =>
            options?.forceRefresh
                ? creds(6 * HOUR, 'fresh')
                : creds(30 * 60 * 1000, 'stale'),
        );
        const identity = await withPresignHeadroom(chain)();

        expect(chain).toHaveBeenLastCalledWith(
            expect.objectContaining({ forceRefresh: true }),
        );
        expect(identity.accessKeyId).toBe('fresh');
    });

    it('leaves long-lived credentials alone', async () => {
        const chain = vi.fn(async () => creds(undefined));
        const identity = await withPresignHeadroom(chain)();

        expect(chain).toHaveBeenCalledTimes(1);
        expect(identity.expiration).toBeUndefined();
    });

    it('never reports an expiry inside the SDK refresh margin', async () => {
        const chain = vi.fn(async () => creds(20 * 60 * 1000));
        const identity = await withPresignHeadroom(chain)();

        const left = identity.expiration!.getTime() - Date.now();
        expect(left).toBeGreaterThan(5 * 60 * 1000);
    });
});

describe('S3Client — pooled connections', () => {
    let endpoint: TcpServer;
    let client: S3Client;
    const seen = { connections: 0, hangUps: 0 };

    // Answers like S3 does: no keep-alive hint, and a request arriving on a
    // connection idle past the limit gets a hang-up instead of a reply.
    beforeEach(async () => {
        const idleLimitMs = S3_IDLE_SOCKET_TIMEOUT_MS + 100;
        seen.connections = 0;
        seen.hangUps = 0;
        endpoint = createTcpServer((socket) => {
            seen.connections++;
            let lastActive = Date.now();
            socket.on('data', (chunk) => {
                if (!chunk.includes('\r\n\r\n')) return;
                if (Date.now() - lastActive >= idleLimitMs) {
                    seen.hangUps++;
                    socket.end();
                    return;
                }
                socket.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
                lastActive = Date.now();
            });
            socket.on('error', () => undefined);
        });
        await new Promise<void>((resolve) =>
            endpoint.listen(0, '127.0.0.1', resolve),
        );
        const { port } = endpoint.address() as AddressInfo;
        client = new S3Client({
            port: 0,
            extensions: [],
            s3: {
                s3Config: {
                    endpoint: `http://127.0.0.1:${port}`,
                    accessKeyId: 'fakeAccessKeyId',
                    secretAccessKey: 'fakeSecretAccessKey',
                    region: 'us-west-2',
                    forcePathStyle: true,
                },
            },
        } as unknown as IConfig);
        await client.onServerStart();
    });

    afterEach(async () => {
        await client.onServerShutdown();
        endpoint.close();
    });

    it('reuses a connection that was used recently', async () => {
        await client.headBucket('bucket');
        await client.headBucket('bucket');

        expect(seen).toEqual({ connections: 1, hangUps: 0 });
    });

    it('opens a new connection rather than reuse one idle long enough for S3 to drop', async () => {
        await client.headBucket('bucket');
        await new Promise((resolve) =>
            setTimeout(resolve, S3_IDLE_SOCKET_TIMEOUT_MS + 300),
        );
        await client.headBucket('bucket');

        expect(seen).toEqual({ connections: 2, hangUps: 0 });
    }, 15_000);
});

describe('S3Client — streaming a response body', () => {
    let server: Server;
    let client: S3Client;
    let requests = 0;
    let respond: (res: import('node:http').ServerResponse) => void;

    beforeEach(async () => {
        requests = 0;
        server = createServer((_req, res) => {
            requests++;
            respond(res);
        });
        await new Promise<void>((resolve) =>
            server.listen(0, '127.0.0.1', resolve),
        );
        const { port } = server.address() as AddressInfo;
        client = new S3Client({
            port: 0,
            extensions: [],
            s3: {
                s3Config: {
                    endpoint: `http://127.0.0.1:${port}`,
                    accessKeyId: 'fakeAccessKeyId',
                    secretAccessKey: 'fakeSecretAccessKey',
                    region: 'us-west-2',
                    forcePathStyle: true,
                },
            },
        } as unknown as IConfig);
        await client.onServerStart();
    });

    afterEach(async () => {
        await client.onServerShutdown();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const read = async () => {
        const result = await client
            .get()
            .send(new GetObjectCommand({ Bucket: 'bucket', Key: 'a.bin' }));
        return result.Body?.transformToString();
    };

    // What a reader that stops reading looks like from the connection: the
    // body goes quiet partway through.
    it('keeps a body that goes quiet mid-stream for longer than the socket timeout', async () => {
        respond = (res) => {
            res.writeHead(200, { 'content-length': '10' });
            res.write('hello');
            setTimeout(() => res.end('world'), 6_000);
        };

        expect(await read()).toBe('helloworld');
        expect(requests).toBe(1);
    }, 15_000);

    it('still gives up on a response whose headers do not arrive in time', async () => {
        respond = (res) => {
            if (requests === 1) return;
            res.writeHead(200, { 'content-length': '2' });
            res.end('ok');
        };
        const started = Date.now();

        expect(await read()).toBe('ok');
        expect(requests).toBe(2);
        expect(Date.now() - started).toBeLessThan(S3_BODY_IDLE_TIMEOUT_MS);
    }, 15_000);
});

describe('S3Client — streaming a request body', () => {
    let server: Server;
    let client: S3Client;
    let received = '';
    let respond: (res: import('node:http').ServerResponse) => void;

    beforeEach(async () => {
        received = '';
        respond = (res) => res.writeHead(200, { ETag: '"etag"' }).end();
        server = createServer((req, res) => {
            req.on('data', (chunk: Buffer) => (received += chunk.toString()));
            req.on('end', () => respond(res));
            req.on('error', () => undefined);
        });
        await new Promise<void>((resolve) =>
            server.listen(0, '127.0.0.1', resolve),
        );
        const { port } = server.address() as AddressInfo;
        client = new S3Client({
            port: 0,
            extensions: [],
            s3: {
                s3Config: {
                    endpoint: `http://127.0.0.1:${port}`,
                    accessKeyId: 'fakeAccessKeyId',
                    secretAccessKey: 'fakeSecretAccessKey',
                    region: 'us-west-2',
                    forcePathStyle: true,
                },
            },
        } as unknown as IConfig);
        await client.onServerStart();
    });

    afterEach(async () => {
        await client.onServerShutdown();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    /** A source that sends half its bytes, then the rest after `pauseMs`. */
    const pausedBody = (pauseMs: number | null) =>
        Readable.from(
            (async function* () {
                yield Buffer.from('hello');
                if (pauseMs === null) await new Promise(() => undefined);
                else await new Promise((r) => setTimeout(r, pauseMs));
                yield Buffer.from('world');
            })(),
        );

    const put = (body: Readable | Buffer) =>
        client.get().send(
            new PutObjectCommand({
                Bucket: 'bucket',
                Key: 'a.bin',
                Body: body,
                ContentLength: 10,
            }),
        );

    it('keeps an upload whose source pauses for longer than the socket timeout', async () => {
        await put(pausedBody(6_000));

        expect(received).toContain('helloworld');
    }, 15_000);

    it('fails an upload whose source stops sending as a stalled body', async () => {
        const started = Date.now();
        const body = pausedBody(null);
        try {
            await expect(put(body)).rejects.toMatchObject({
                name: UPLOAD_BODY_STALLED,
            });
        } finally {
            body.destroy();
        }
        expect(Date.now() - started).toBeGreaterThanOrEqual(
            S3_UPLOAD_BODY_IDLE_TIMEOUT_MS - 500,
        );
    }, 30_000);

    it('still gives up on a response that does not follow a streamed body in time', async () => {
        respond = () => undefined;
        const started = Date.now();

        await expect(put(pausedBody(0))).rejects.toMatchObject({
            name: 'TimeoutError',
        });
        expect(Date.now() - started).toBeLessThan(
            S3_UPLOAD_BODY_IDLE_TIMEOUT_MS,
        );
    }, 30_000);

    it('still gives up on a response to a buffered body within the socket timeout', async () => {
        let requests = 0;
        respond = (res) => {
            requests++;
            if (requests > 1) res.writeHead(200, { ETag: '"etag"' }).end();
        };
        const started = Date.now();

        await put(Buffer.from('helloworld'));
        expect(requests).toBe(2);
        expect(Date.now() - started).toBeLessThan(
            S3_UPLOAD_BODY_IDLE_TIMEOUT_MS,
        );
    }, 30_000);
});
