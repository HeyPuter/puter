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
    CompleteMultipartUploadCommand,
    PutObjectCommand,
} from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import { request as httpRequest, type ClientRequest } from 'node:http';
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
    type MockInstance,
} from 'vitest';
import { UPLOAD_BODY_STALLED } from '../../clients/s3/S3Client.js';
import { describeInFlightRequests } from '../../core/http/inFlightRequests.js';
import { BATCH_OBJECT_REQUEST_CONCURRENCY } from '../../services/fs/FSService.js';
import { isMissingObjectError } from '../../stores/fs/S3ObjectStore.js';
import {
    setupPuterTestEnv,
    TEST_USER_CREDENTIALS,
    type PuterTestEnv,
} from '../../testUtil.js';

/**
 * A request body streamed to object storage is fed by the caller, so one that
 * stops arriving is the caller's failure, on every route that streams.
 */
describe('an upload whose body stops arriving', () => {
    let env: PuterTestEnv;
    let alarms: MockInstance;
    let send: MockInstance | undefined;
    /** Keys of the objects storage accepted while `send` was replaced. */
    let storedKeys: string[] = [];

    beforeAll(async () => {
        env = await setupPuterTestEnv();
    }, 120_000);

    afterAll(async () => {
        await env?.shutdown();
    });

    beforeEach(() => {
        storedKeys = [];
        alarms = vi.spyOn(env.server.clients.alarm, 'create');
    });

    afterEach(() => {
        send?.mockRestore();
        send = undefined;
        alarms.mockRestore();
    });

    const objectClient = () => {
        const s3 = env.server.stores.s3Object;
        return env.server.clients.s3.get(s3.resolveRegion(null));
    };

    /**
     * Fails every request `fails` picks the way the client does: the request is
     * torn down with the body left unread.
     */
    const failSends = (error: Error, fails: (command: unknown) => boolean) => {
        const client = objectClient();
        const original = client.send.bind(client);
        send = vi.spyOn(client, 'send').mockImplementation((async (
            command: unknown,
        ) => {
            if (!fails(command)) {
                const result = await original(command as never);
                if (command instanceof PutObjectCommand) {
                    storedKeys.push(command.input.Key!);
                }
                return result;
            }
            throw error;
        }) as never);
    };

    const failPuts = (
        error: Error,
        fails: (command: PutObjectCommand) => boolean = () => true,
    ) =>
        failSends(
            error,
            (command) => command instanceof PutObjectCommand && fails(command),
        );

    const holdPuts = (hold: (put: number) => Promise<void>) => {
        const client = objectClient();
        const original = client.send.bind(client);
        const puts = { started: 0, inFlight: 0, mostInFlight: 0 };
        send = vi.spyOn(client, 'send').mockImplementation((async (
            command: unknown,
        ) => {
            if (!(command instanceof PutObjectCommand)) {
                return original(command as never);
            }
            const put = ++puts.started;
            puts.inFlight++;
            puts.mostInFlight = Math.max(puts.mostInFlight, puts.inFlight);
            try {
                await hold(put);
                return await original(command as never);
            } finally {
                puts.inFlight--;
            }
        }) as never);
        return puts;
    };

    const stalled = () =>
        Object.assign(new Error('Upload body sent no data for 15000 ms'), {
            name: UPLOAD_BODY_STALLED,
        });

    const stallFirstPut = () => {
        const stall = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const puts = holdPuts(async (put) => {
            if (put === 1) {
                await stall.promise;
                throw stalled();
            }
            await release.promise;
        });
        return { puts, stall: stall.resolve, release: release.resolve };
    };

    const isStored = async (objectKey: string) => {
        const s3 = env.server.stores.s3Object;
        try {
            await s3.headObjectSize(
                s3.resolveBucket(null),
                objectKey,
                s3.resolveRegion(null),
            );
            return true;
        } catch (error) {
            if (isMissingObjectError(error)) return false;
            throw error;
        }
    };

    const entryAt = (path: string) =>
        env.server.stores.fsEntry.getEntryByPath(path, { skipCache: true });

    const batchWrite = async (
        files: Array<{ path: string; content: string }>,
    ) => {
        const form = new FormData();
        form.append(
            'manifest',
            JSON.stringify({
                items: files.map((file, index) => ({
                    index,
                    fileMetadata: {
                        path: file.path,
                        size: Buffer.byteLength(file.content),
                    },
                })),
            }),
        );
        files.forEach((file, index) => {
            form.append(`file-${index}`, new Blob([file.content]), 'f.bin');
        });
        const res = await fetch(new URL('/fs/batchWrite', env.apiOrigin), {
            method: 'POST',
            headers: { authorization: `Bearer ${env.users.user.token}` },
            body: form,
        });
        return { status: res.status, body: await res.json() };
    };

    const BOUNDARY = 'stalled-upload-boundary';
    /** A file part; `unfinished` leaves out the boundary that would end it. */
    const filePart = (index: number, content: string, unfinished = false) =>
        `Content-Disposition: form-data; name="file-${index}"; filename="f.bin"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n${content}` +
        (unfinished ? '' : `\r\n--${BOUNDARY}\r\n`);

    /**
     * Opens a batch write and sends its manifest. The caller writes the file
     * parts; nothing ends the body.
     */
    const openBatchWrite = (files: Array<{ path: string; size: number }>) => {
        const request = httpRequest(new URL('/fs/batchWrite', env.apiOrigin), {
            method: 'POST',
            headers: {
                authorization: `Bearer ${env.users.user.token}`,
                'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
            },
        });
        const manifest = JSON.stringify({
            items: files.map((file, index) => ({
                index,
                fileMetadata: file,
            })),
        });
        request.write(
            `--${BOUNDARY}\r\nContent-Disposition: form-data; name="manifest"\r\n\r\n${manifest}\r\n--${BOUNDARY}\r\n`,
        );
        return request;
    };

    const responseTo = (request: ClientRequest) =>
        new Promise<{
            status: number;
            body: unknown;
            connection: string | undefined;
        }>((resolve, reject) => {
            request.once('error', reject);
            request.once('response', (response) => {
                let text = '';
                response.setEncoding('utf8');
                response.on('data', (chunk) => (text += chunk));
                response.once('end', () =>
                    resolve({
                        status: response.statusCode ?? 0,
                        body: JSON.parse(text),
                        connection: response.headers.connection,
                    }),
                );
            });
        });

    const davPut = (path: string, init: RequestInit) => {
        const port = new URL(env.apiOrigin).port;
        const auth = Buffer.from(
            `${TEST_USER_CREDENTIALS.username}:${TEST_USER_CREDENTIALS.password}`,
        ).toString('base64');
        return fetch(`http://dav.puter.localhost:${port}${encodeURI(path)}`, {
            ...init,
            method: 'PUT',
            headers: { Authorization: `Basic ${auth}` },
        });
    };

    const documents = () => `/${env.users.user.username}/Documents`;
    // Larger than the stream buffers between the request and the upload, so a
    // source left attached to a dead upload would never finish its request.
    const largeContent = 'x'.repeat(512 * 1024);

    it('answers a streamed batch write with 408 and keeps nothing', async () => {
        const id = randomUUID().slice(0, 8);
        const kept = `${documents()}/stall-${id}-a.bin`;
        const stalledPath = `${documents()}/stall-${id}-b.bin`;
        let puts = 0;
        let inFlight = '';
        failPuts(stalled(), () => {
            inFlight = describeInFlightRequests();
            return ++puts === 2;
        });

        const response = await batchWrite([
            { path: kept, content: 'arrived in full' },
            { path: stalledPath, content: largeContent },
        ]);

        expect(response.status).toBe(408);
        expect(response.body).toMatchObject({ code: 'client_upload_stalled' });
        expect(alarms).not.toHaveBeenCalled();
        expect(await entryAt(kept)).toBeNull();
        expect(await entryAt(stalledPath)).toBeNull();
        expect(storedKeys).toHaveLength(1);
        expect(inFlight).toMatch(
            /^1 in flight: POST \/fs\/batchWrite \(user:[0-9a-f-]+\)$/,
        );
        expect(await isStored(storedKeys[0]!)).toBe(false);
    }, 60_000);

    it('answers a WebDAV PUT with 408 and keeps nothing', async () => {
        const path = `${documents()}/stall-${randomUUID().slice(0, 8)}.bin`;
        failPuts(stalled());

        const response = await davPut(path, { body: largeContent });

        expect(response.status).toBe(408);
        expect(alarms).not.toHaveBeenCalled();
        expect(await entryAt(path)).toBeNull();
    }, 60_000);

    it('answers 408 and keeps nothing when the client stops before the closing boundary', async () => {
        const id = randomUUID().slice(0, 8);
        const kept = `${documents()}/stall-${id}-a.bin`;
        const stalledPath = `${documents()}/stall-${id}-b.bin`;
        let puts = 0;
        failPuts(stalled(), () => ++puts === 2);
        const request = openBatchWrite([
            { path: kept, size: 15 },
            { path: stalledPath, size: 1024 },
        ]);

        try {
            request.write(filePart(0, 'arrived in full'));
            // The second file starts and the client then says nothing more.
            request.write(filePart(1, 'x'.repeat(100), true));
            const response = await responseTo(request);

            expect(response.status).toBe(408);
            expect(response.body).toMatchObject({
                code: 'client_upload_stalled',
            });
            expect(alarms).not.toHaveBeenCalled();
            expect(await entryAt(kept)).toBeNull();
            expect(storedKeys).toHaveLength(1);
            expect(await isStored(storedKeys[0]!)).toBe(false);
        } finally {
            request.destroy();
        }
    }, 60_000);

    it('closes the connection of a body it stopped reading, and keeps one it read in full', async () => {
        const id = randomUUID().slice(0, 8);
        const files = [{ path: `${documents()}/stall-${id}.bin`, size: 1024 }];
        failPuts(stalled());
        const unfinished = openBatchWrite(files);
        const closed = Promise.withResolvers<void>();
        unfinished.once('socket', (socket) =>
            socket.once('close', () => closed.resolve()),
        );

        try {
            unfinished.write(filePart(0, 'x'.repeat(100), true));
            const response = await responseTo(unfinished);
            expect(response.status).toBe(408);
            expect(response.connection).toBe('close');
            // The server closes it: the client has not ended its request.
            await closed.promise;
        } finally {
            unfinished.destroy();
        }

        const finished = openBatchWrite(files);
        try {
            finished.end(`${filePart(0, 'x'.repeat(1024)).slice(0, -2)}--\r\n`);
            const response = await responseTo(finished);
            expect(response.status).toBe(408);
            expect(response.connection).not.toBe('close');
        } finally {
            finished.destroy();
        }
    }, 60_000);

    it('answers a repeated file part left unfinished with its 409', async () => {
        const id = randomUUID().slice(0, 8);
        const path = `${documents()}/stall-${id}.bin`;
        const request = openBatchWrite([{ path, size: 15 }]);

        try {
            request.write(filePart(0, 'arrived in full'));
            request.write(filePart(0, 'x'.repeat(100), true));
            const response = await responseTo(request);

            expect(response.status).toBe(409);
            expect(response.body).toMatchObject({ code: 'conflict' });
            expect(await entryAt(path)).toBeNull();
        } finally {
            request.destroy();
        }
    }, 60_000);

    it('keeps nothing when the client disconnects part way through a batch', async () => {
        const id = randomUUID().slice(0, 8);
        const kept = `${documents()}/stall-${id}-a.bin`;
        const fs = env.server.services.fs;
        const cleanUp = fs.cleanupPreparedBatchUploads.bind(fs);
        const cleaned = Promise.withResolvers<void>();
        const cleanup = vi
            .spyOn(fs, 'cleanupPreparedBatchUploads')
            .mockImplementation(async (...args) => {
                try {
                    await cleanUp(...args);
                } finally {
                    cleaned.resolve();
                }
            });
        failSends(new Error('unused'), () => false);
        const request = openBatchWrite([
            { path: kept, size: 15 },
            { path: `${documents()}/stall-${id}-b.bin`, size: 1024 },
        ]);
        request.on('error', () => undefined);

        try {
            request.write(filePart(0, 'arrived in full'));
            request.write(filePart(1, 'x'.repeat(100), true));
            await vi.waitFor(() => expect(storedKeys).toHaveLength(1));
            request.destroy();
            await cleaned.promise;

            expect(await entryAt(kept)).toBeNull();
            expect(storedKeys).toHaveLength(1);
            expect(await isStored(storedKeys[0]!)).toBe(false);
        } finally {
            request.destroy();
            cleanup.mockRestore();
        }
    }, 60_000);

    it('answers 408 without uploading a part it stopped reading while the part waited to upload', async () => {
        const id = randomUUID().slice(0, 8);
        const small = Array.from(
            { length: BATCH_OBJECT_REQUEST_CONCURRENCY + 8 },
            (_, index) => ({
                path: `${documents()}/stall-${id}-${index}.bin`,
                size: 15,
            }),
        );
        const large = {
            path: `${documents()}/stall-${id}-large.bin`,
            size: largeContent.length,
        };
        const { puts, stall, release } = stallFirstPut();
        const request = openBatchWrite([...small, large]);

        try {
            small.forEach((_, index) =>
                request.write(filePart(index, 'arrived in full')),
            );
            request.end(
                `${filePart(small.length, largeContent).slice(0, -2)}--\r\n`,
            );
            await vi.waitFor(() =>
                expect(puts.inFlight).toBe(BATCH_OBJECT_REQUEST_CONCURRENCY),
            );
            stall();
            release();
            const response = await responseTo(request);

            expect(response.status).toBe(408);
            expect(response.body).toMatchObject({
                code: 'client_upload_stalled',
            });
            expect(alarms).not.toHaveBeenCalled();
            expect(puts.started).toBe(BATCH_OBJECT_REQUEST_CONCURRENCY);
            expect(await entryAt(large.path)).toBeNull();
            expect(await entryAt(small[1]!.path)).toBeNull();
        } finally {
            release();
            request.destroy();
        }
    }, 60_000);

    it('starts none of the uploads still waiting once a batch write has failed', async () => {
        const id = randomUUID().slice(0, 8);
        const files = Array.from(
            { length: BATCH_OBJECT_REQUEST_CONCURRENCY + 8 },
            (_, index) => ({
                path: `${documents()}/stall-${id}-${index}.txt`,
                content: 'arrived in full',
            }),
        );
        const { puts, stall, release } = stallFirstPut();

        try {
            const response = batchWrite(files);
            await vi.waitFor(() =>
                expect(puts.inFlight).toBe(BATCH_OBJECT_REQUEST_CONCURRENCY),
            );
            stall();
            release();
            const { status, body } = await response;

            expect(status).toBe(408);
            expect(body).toMatchObject({ code: 'client_upload_stalled' });
            expect(alarms).not.toHaveBeenCalled();
            expect(puts.started).toBe(BATCH_OBJECT_REQUEST_CONCURRENCY);
            const entries = await Promise.all(
                files.map((file) => entryAt(file.path)),
            );
            expect(entries.filter((entry) => entry !== null)).toEqual([]);
        } finally {
            release();
        }
    }, 60_000);

    it.each([3, BATCH_OBJECT_REQUEST_CONCURRENCY + 8])(
        'stores a batch write of %i files with no more uploads in flight than the batch limit',
        async (count) => {
            const id = randomUUID().slice(0, 8);
            const files = Array.from({ length: count }, (_, index) => ({
                path: `${documents()}/batch-${id}-${index}.txt`,
                content: `file ${index}`,
            }));
            const release = Promise.withResolvers<void>();
            const puts = holdPuts(() => release.promise);

            const pending = batchWrite(files);
            await vi.waitFor(() =>
                expect(puts.inFlight).toBeGreaterThanOrEqual(
                    Math.min(count, BATCH_OBJECT_REQUEST_CONCURRENCY),
                ),
            );
            release.resolve();
            const response = await pending;

            expect(response.status).toBe(200);
            expect(
                response.body.map(
                    (item: { fsEntry: { path: string } }) => item.fsEntry.path,
                ),
            ).toEqual(files.map((file) => file.path));
            const entries = await Promise.all(
                files.map((file) => entryAt(file.path)),
            );
            expect(entries.map((entry) => entry?.size)).toEqual(
                files.map((file) => Buffer.byteLength(file.content)),
            );
            expect(puts.mostInFlight).toBe(
                Math.min(count, BATCH_OBJECT_REQUEST_CONCURRENCY),
            );
        },
        60_000,
    );

    it('leaves a timeout the store answers a streamed upload it buffered with as a 500 that alarms', async () => {
        const path = `${documents()}/stall-${randomUUID().slice(0, 8)}.bin`;
        const s3 = env.server.clients.s3;
        const singleUploadLimit = s3.maxSingleUploadSize;
        // Small enough that the body is uploaded in parts the server holds.
        s3.maxSingleUploadSize = 1024;
        failSends(
            Object.assign(new Error('Your socket connection was idle'), {
                name: 'RequestTimeout',
                Code: 'RequestTimeout',
            }),
            (command) => command instanceof CompleteMultipartUploadCommand,
        );

        try {
            const response = await batchWrite([
                { path, content: largeContent },
            ]);

            expect(response.status).toBe(500);
            expect(alarms.mock.calls.map(([alarmId]) => alarmId)).toEqual([
                'http_500:POST:/fs/batchWrite:Your socket connection was idle',
            ]);
            expect(await entryAt(path)).toBeNull();
        } finally {
            s3.maxSingleUploadSize = singleUploadLimit;
        }
    }, 60_000);

    it('leaves a timeout on a body the server already held as a 500 that alarms', async () => {
        const path = `${documents()}/stall-${randomUUID().slice(0, 8)}.bin`;
        failPuts(
            Object.assign(new Error('Connection timed out after 5000 ms'), {
                name: 'TimeoutError',
            }),
        );

        const res = await fetch(new URL('/fs/write', env.apiOrigin), {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${env.users.user.token}`,
            },
            body: JSON.stringify({
                fileMetadata: { path, size: 5 },
                fileContent: 'hello',
            }),
        });

        expect(res.status).toBe(500);
        expect(alarms.mock.calls.map(([alarmId]) => alarmId)).toEqual([
            'http_500:POST:/fs/write:Connection timed out after 5000 ms',
        ]);
        expect(await entryAt(path)).toBeNull();
    }, 60_000);
});
