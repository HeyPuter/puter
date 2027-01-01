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
import {
    CreateBucketCommand,
    HeadObjectCommand,
    PutObjectCommand,
} from '@aws-sdk/client-s3';
import { v4 as uuidv4 } from 'uuid';
import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import { makeActor, type Actor } from '../../core/actor.js';
import { runWithContext } from '../../core/context.js';
import { HttpError } from '../../core/http/HttpError.js';
import { appDataPermission } from '../permission/appDataScopes.js';
import { PuterServer } from '../../server.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import { FSEntryStore } from '../../stores/fs/FSEntryStore.js';
import {
    toPendingUploadSessionKey,
    toPendingUploadSessionPartition,
} from '../../stores/fs/pendingUploadSessionHelpers.js';
import { lagReadReplica, setupTestServer } from '../../testUtil.js';
import type { IConfig } from '../../types.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';
import type { FSService } from './FSService.js';
import type { SignedWriteResponse } from './types.js';
import {
    BATCH_OBJECT_REQUEST_CONCURRENCY,
    MAX_COPY_ENTRIES,
    MAX_ENTRY_METADATA_BYTES,
    SIZE_CHECK_DELAY_MS,
    UNLIMITED_STORAGE_ALLOWANCE,
} from './FSService.js';

// ── Harness ─────────────────────────────────────────────────────────
//
// One real PuterServer (in-memory sqlite + in-memory S3 + mock redis).
// Tests drive the live FSService against real stores, so path resolution,
// S3 round trips, quota accounting and cache invalidation are all exercised
// for real. Only the S3 client is stubbed, and only where a specific
// upstream failure has to be forced.

let server: PuterServer;
let fs: FSService;

beforeAll(async () => {
    server = await setupTestServer();
    fs = server.services.fs as unknown as FSService;
});

afterAll(async () => {
    await server?.shutdown();
});

interface TestUser {
    userId: number;
    username: string;
    uuid: string;
    home: string;
    actor: Actor;
}

const makeUser = async (
    over: { free_storage?: number } = {},
): Promise<TestUser> => {
    const username = `fss-${Math.random().toString(36).slice(2, 10)}`;
    const created = await server.stores.user.create({
        username,
        uuid: uuidv4(),
        password: null,
        email: `${username}@test.local`,
        free_storage: over.free_storage ?? 100 * 1024 * 1024,
        requires_email_confirmation: false,
    });
    await generateDefaultFsentries(
        server.clients.db,
        server.stores.user,
        created,
    );
    const refreshed = (await server.stores.user.getById(created.id))!;
    return {
        userId: refreshed.id,
        username: refreshed.username,
        uuid: refreshed.uuid,
        home: `/${refreshed.username}`,
        actor: {
            user: {
                id: refreshed.id,
                uuid: refreshed.uuid,
                username: refreshed.username,
                email: refreshed.email ?? null,
                email_confirmed: true,
            } as Actor['user'],
        },
    };
};

/**
 * MySQL's refusal of a row whose parent is gone. SQLite declares no foreign
 * keys on `fsentries`, so tests force it.
 */
const missingParentError = () =>
    Object.assign(new Error('Cannot add or update a child row'), {
        code: 'ER_NO_REFERENCED_ROW_2',
        errno: 1452,
    });

const writeFile = async (
    user: TestUser,
    path: string,
    content: string,
    extra: Record<string, unknown> = {},
): Promise<FSEntry> => {
    const result = await fs.write(user.userId, {
        fileMetadata: {
            path,
            size: Buffer.byteLength(content),
            contentType: 'text/plain',
            ...extra,
        },
        fileContent: content,
    });
    return result.fsEntry;
};

const readBack = async (entry: FSEntry, range?: string): Promise<string> => {
    const result = await fs.readContent(entry, range ? { range } : {});
    const chunks: Buffer[] = [];
    for await (const chunk of result.body) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString();
};

const caught = async (run: () => Promise<unknown>): Promise<HttpError> => {
    const error = await run().then(
        () => null,
        (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(HttpError);
    return error as HttpError;
};

/**
 * Back-date a live upload session's `expiresAt` while leaving its storage TTL
 * in the future. A session normally shares one value for both, so simply
 * waiting it out would make it unreadable and the service would report a plain
 * "not found" instead of reaching its expiry handling.
 */
const expirePendingSession = async (sessionId: string): Promise<void> => {
    const key = toPendingUploadSessionKey(sessionId);
    const kvOpts = {
        systemPartition: toPendingUploadSessionPartition(sessionId),
    };
    const { res: stored } = await server.stores.kv.get({ key }, kvOpts);
    await server.stores.kv.batchPut(
        {
            items: [
                {
                    key,
                    value: {
                        ...(stored as Record<string, unknown>),
                        expiresAt: Date.now() - 1000,
                    },
                    expireAt: Math.ceil((Date.now() + 60 * 60 * 1000) / 1000),
                },
            ],
        },
        kvOpts,
    );
};

/** The `thumbnail.upload.discarded` items emitted while `fn` runs. */
const collectUploadDiscards = async (
    fn: () => Promise<unknown>,
): Promise<Array<{ uuid: string; sessionKey: string }>> => {
    const items: Array<{ uuid: string; sessionKey: string }> = [];
    const listener = (_key: string, data: unknown) => {
        items.push(...(data as { items: typeof items }).items);
    };
    server.clients.event.on('thumbnail.upload.discarded', listener);
    try {
        await fn();
    } finally {
        server.clients.event.off('thumbnail.upload.discarded', listener);
    }
    return items;
};

const entryAt = (user: TestUser, path: string) =>
    server.stores.fsEntry.getEntryByPath(`${user.home}${path}`, {
        useTryHardRead: true,
        skipCache: true,
    });

const makeFolderPair = async (user: TestUser, name: string) => {
    const base = await fs.mkdir(user.userId, {
        path: `${user.home}/Documents/${name}`,
    });
    const a = await fs.mkdir(user.userId, {
        path: `${user.home}/Documents/${name}/A`,
    });
    const b = await fs.mkdir(user.userId, {
        path: `${user.home}/Documents/${name}/B`,
    });
    await writeFile(user, `${user.home}/Documents/${name}/A/in-a.txt`, 'a');
    return { base, a, b };
};

const plantParentLoop = async (a: FSEntry, b: FSEntry) => {
    for (const [child, parent] of [
        [a, b],
        [b, a],
    ] as const) {
        await server.clients.db.write(
            'UPDATE fsentries SET parent_uid = ?, parent_id = ? WHERE uuid = ?',
            [parent.uuid, parent.id, child.uuid],
        );
    }
};

const primaryEntry = async (uuid: string) =>
    (await server.stores.fsEntry.getEntryByUuidFromPrimary(uuid))!;

const failSubtreeWalkAfter = (calls: number) => {
    const store = server.stores.fsEntry;
    const original = store.listChildrenOfParents.bind(store);
    let made = 0;
    return vi
        .spyOn(store, 'listChildrenOfParents')
        .mockImplementation(async (...args: Parameters<typeof original>) => {
            made += 1;
            if (made > calls) throw new Error('subtree walk did not end');
            return original(...args);
        });
};

/**
 * Every `setupTestServer()` shares one cache mock and sqlite reuses numeric
 * user ids across fresh in-memory databases, so a prior describe block's
 * leftover leases for "user 5" can bleed into a later one's own user 5. Quota
 * tests that mint a fresh owner call this to start it with a clean reservation
 * state.
 */
const clearUploadReservations = async (
    testServer: PuterServer,
    ownerId: number,
): Promise<void> => {
    const redis = testServer.clients.redis as unknown as {
        del: (...keys: string[]) => Promise<number>;
    };
    await redis.del(
        `prodfsv2:upload-reservations:{${ownerId}}`,
        `prodfsv2:upload-reservation-totals:{${ownerId}}`,
    );
};

describe('FSService write input validation', () => {
    let user: TestUser;
    beforeAll(async () => {
        user = await makeUser();
    });

    it.each([
        ['an empty path', '   ', 'Path cannot be empty'],
        ['a bare tilde', '~', 'Home path must be resolved before write'],
        ['a tilde path', '~/a.txt', 'Home path must be resolved before write'],
        ['parent traversal', '/a/../b.txt', 'Invalid path'],
        ['a double slash', '/a//b.txt', 'Invalid path'],
    ])('rejects %s', async (_label, path, message) => {
        const error = await caught(() => writeFile(user, path, 'x'));
        expect(error.statusCode).toBe(400);
        expect(error.legacyCode).toBe('bad_request');
        expect(error.message).toBe(message);
    });

    it('refuses to write to the root path', async () => {
        const error = await caught(() => writeFile(user, '/', 'x'));
        expect(error.statusCode).toBe(400);
        expect(error.legacyCode).toBe('cannot_write_to_root');
    });

    it('rejects a negative, non-finite, or unparseable size', async () => {
        for (const size of [
            -1,
            Number.NaN,
            'abc',
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
        ]) {
            const error = await caught(() =>
                fs.write(user.userId, {
                    fileMetadata: {
                        path: `${user.home}/Documents/sized.txt`,
                        size: size as number,
                    },
                    fileContent: 'x',
                }),
            );
            expect(error.statusCode).toBe(400);
            expect(error.message).toBe('Invalid file size');
        }
    });

    // A declared size of Infinity would otherwise become an unbounded lease
    // (clamped, but still a hole worth closing at the door): reject it before
    // any reservation is ever taken.
    it('rejects a non-finite declared size on a signed upload before reserving anything', async () => {
        const error = await caught(() =>
            fs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/infinite.bin`,
                    size: Number.POSITIVE_INFINITY,
                },
            }),
        );
        expect(error.statusCode).toBe(400);
        expect(error.message).toBe('Invalid file size');
    });

    it('normalizes a trailing slash and a missing leading slash', async () => {
        const trailing = await writeFile(
            user,
            `${user.home}/Documents/trailing/`,
            'a',
        );
        expect(trailing.path).toBe(`${user.home}/Documents/trailing`);

        const relative = await writeFile(
            user,
            `${user.username}/Documents/relative.txt`,
            'b',
        );
        expect(relative.path).toBe(`${user.home}/Documents/relative.txt`);
    });

    it('strips the reserved objectKey key from object and JSON-string metadata', async () => {
        const fromObject = await writeFile(
            user,
            `${user.home}/Documents/meta-object.txt`,
            'a',
            { metadata: { objectKey: 'attacker-key', keep: 1 } },
        );
        expect(JSON.parse(fromObject.metadata!)).toEqual({
            keep: 1,
            contentType: 'text/plain',
        });

        const fromJson = await writeFile(
            user,
            `${user.home}/Documents/meta-json.txt`,
            'a',
            { metadata: JSON.stringify({ objectKey: 'nope', keep: 2 }) },
        );
        expect(JSON.parse(fromJson.metadata!)).toEqual({ keep: 2 });
    });

    it('refuses metadata over the size limit, counted in bytes', async () => {
        const write = (name: string, metadata: string | { note: string }) =>
            writeFile(user, `${user.home}/Documents/${name}`, 'a', {
                metadata,
            });
        const fits = 'x'.repeat(MAX_ENTRY_METADATA_BYTES);
        expect((await write('meta-fits.txt', fits)).metadata).toBe(fits);

        await expect(write('meta-long.txt', `${fits}x`)).rejects.toMatchObject({
            statusCode: 400,
        });
        await expect(
            write('meta-wide.txt', {
                note: 'é'.repeat(MAX_ENTRY_METADATA_BYTES / 2),
            }),
        ).rejects.toMatchObject({ statusCode: 400 });
        await expect(entryAt(user, '/Documents/meta-long.txt')).resolves.toBe(
            null,
        );
    });

    it('passes through metadata shapes that are not key/value objects', async () => {
        const notJson = await writeFile(
            user,
            `${user.home}/Documents/meta-plain.txt`,
            'a',
            { metadata: 'not json at all' },
        );
        expect(notJson.metadata).toBe('not json at all');

        const jsonArray = await writeFile(
            user,
            `${user.home}/Documents/meta-array.txt`,
            'a',
            { metadata: '[1,2,3]' },
        );
        expect(jsonArray.metadata).toBe('[1,2,3]');

        // A null client metadata contributes nothing of its own.
        const nullMeta = await writeFile(
            user,
            `${user.home}/Documents/meta-null.txt`,
            'a',
            { metadata: null },
        );
        expect(JSON.parse(nullMeta.metadata!)).toEqual({
            contentType: 'text/plain',
        });
    });

    it('accepts the legacy snake_case dedupe_name alias', async () => {
        await writeFile(user, `${user.home}/Documents/alias.txt`, 'a');
        const deduped = await writeFile(
            user,
            `${user.home}/Documents/alias.txt`,
            'b',
            { dedupe_name: true },
        );
        expect(deduped.path).toBe(`${user.home}/Documents/alias (1).txt`);
    });
});

describe('FSService write payload handling', () => {
    let user: TestUser;
    beforeAll(async () => {
        user = await makeUser();
    });

    const write = (
        name: string,
        fileContent: unknown,
        encoding?: string,
    ): Promise<FSEntry> =>
        fs
            .write(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/${name}`,
                    size: 0,
                    contentType: 'application/octet-stream',
                },
                fileContent: fileContent as Parameters<
                    FSService['write']
                >[1]['fileContent'],
                ...(encoding
                    ? {
                          encoding: encoding as Parameters<
                              FSService['write']
                          >[1]['encoding'],
                      }
                    : {}),
            })
            .then((result) => result.fsEntry);

    it('runs beforeCommit once the body is stored, and writes nothing when it throws', async () => {
        const path = `${user.home}/Documents/before-commit.bin`;
        let streamed = false;
        async function* body() {
            yield Buffer.from('late');
            streamed = true;
        }
        let sawBody = false;
        await expect(
            fs.write(user.userId, {
                fileMetadata: { path, size: 0 },
                fileContent: Readable.from(body()),
                beforeCommit: async () => {
                    sawBody = streamed;
                    throw new HttpError(403, 'Access denied', {
                        legacyCode: 'forbidden',
                    });
                },
            }),
        ).rejects.toMatchObject({ statusCode: 403 });
        expect(sawBody).toBe(true);
        expect(
            await server.stores.fsEntry.getEntryByPath(path, {
                skipCache: true,
            }),
        ).toBeFalsy();
    });

    it('accepts a Buffer body and records its byte length', async () => {
        const entry = await write('buffer.bin', Buffer.from('buffered'));
        expect(entry.size).toBe(8);
        expect(await readBack(entry)).toBe('buffered');
    });

    it('accepts a base64 payload object', async () => {
        const entry = await write('payload.bin', {
            base64: Buffer.from('payload').toString('base64'),
        });
        expect(entry.size).toBe(7);
        expect(await readBack(entry)).toBe('payload');
    });

    it('decodes a base64 string when the encoding says so', async () => {
        const entry = await write(
            'b64.bin',
            Buffer.from('decoded').toString('base64'),
            'base64',
        );
        expect(await readBack(entry)).toBe('decoded');
    });

    it('honours a non-default string encoding', async () => {
        const entry = await write('hex.bin', '68656c6c6f', 'hex');
        expect(await readBack(entry)).toBe('hello');
    });

    it('accepts a Uint8Array and an ArrayBuffer', async () => {
        const bytes = new TextEncoder().encode('typed');
        expect(await readBack(await write('typed.bin', bytes))).toBe('typed');

        const arrayBuffer = bytes.buffer.slice(
            bytes.byteOffset,
            bytes.byteOffset + bytes.byteLength,
        );
        expect(await readBack(await write('ab.bin', arrayBuffer))).toBe(
            'typed',
        );
    });

    it('streams a Node readable and reports the streamed size and hash', async () => {
        const tracker = {
            total: 0,
            progress: 0,
            setTotal: vi.fn(),
            add: 0,
        } as unknown as {
            total: number;
            progress: number;
            setTotal: (total: number) => void;
            add: (amount: number) => void;
        };
        let added = 0;
        tracker.add = (amount: number) => {
            added += amount;
            tracker.progress = added;
        };

        const result = await fs.write(
            user.userId,
            {
                fileMetadata: {
                    path: `${user.home}/Documents/stream.bin`,
                    size: 0,
                    contentType: 'text/plain',
                },
                fileContent: Readable.from(['abc', 'defg']),
            },
            tracker,
        );

        expect(result.fsEntry.size).toBe(7);
        expect(added).toBe(7);
        // sha256('abcdefg')
        expect(result.contentHashSha256).toBe(
            '7d1a54127b222502f5b79b5fb0803061152a44f92b37e23c6527baf665d4da9a',
        );
        expect(await readBack(result.fsEntry)).toBe('abcdefg');
    });

    it('accepts a web ReadableStream', async () => {
        const stream = new ReadableStream({
            start(controller) {
                controller.enqueue(new TextEncoder().encode('web '));
                controller.enqueue(new TextEncoder().encode('stream'));
                controller.close();
            },
        });
        const entry = await write('web.bin', stream);
        expect(entry.size).toBe(10);
        expect(await readBack(entry)).toBe('web stream');
    });

    it('accepts a Blob', async () => {
        const entry = await write('blob.bin', new Blob(['blobbed']));
        expect(entry.size).toBe(7);
        expect(await readBack(entry)).toBe('blobbed');
    });

    it('rejects a payload shape it cannot upload', async () => {
        const error = await caught(() => write('bad.bin', 12345));
        expect(error.statusCode).toBe(400);
        expect(error.message).toBe('Unsupported file content payload');
    });

    it('fails only the request when the source aborts mid-stream', async () => {
        // A client disconnecting mid-upload destroys the source. The byte
        // counter sitting between it and the upload must not turn that into an
        // unhandled 'error' event, which would end the whole process.
        const uncaught: unknown[] = [];
        const onUncaught = (error: unknown) => uncaught.push(error);
        process.on('uncaughtException', onUncaught);

        const source = new Readable({
            read() {
                this.push('partial');
                this.destroy(
                    Object.assign(new Error('aborted'), {
                        code: 'ECONNRESET',
                    }),
                );
            },
        });

        try {
            const outcome = await write('aborted.bin', source).then(
                () => null,
                (error: unknown) => error,
            );
            expect(outcome).toBeInstanceOf(Error);
            // Drain the microtask and nextTick queues so a stray 'error'
            // event has somewhere to land before the assertion below.
            await new Promise((resolve) => setImmediate(resolve));
        } finally {
            process.off('uncaughtException', onUncaught);
        }

        expect(uncaught).toEqual([]);
        // Generous timeout: the object-store client retries the torn-off body
        // before giving up, which puts the rejection just past the default.
    }, 20_000);

    /**
     * Answer every PutObject the way the real store does when the body ends
     * before the length it was sent with; the in-memory store doesn't check.
     */
    const rejectShortPuts = () => {
        const client = server.clients.s3.get(
            server.stores.s3Object.resolveRegion(null),
        );
        const original = client.send.bind(client);
        return vi.spyOn(client, 'send').mockImplementation((async (
            command: unknown,
        ) => {
            if (!(command instanceof PutObjectCommand)) {
                return original(command as never);
            }
            const body = command.input.Body;
            if (body instanceof Readable) {
                for await (const _chunk of body) {
                    // drain
                }
            }
            throw Object.assign(
                new Error(
                    'You did not provide the number of bytes specified by the Content-Length HTTP header',
                ),
                { name: 'IncompleteBody', Code: 'IncompleteBody' },
            );
        }) as never);
    };

    it('rejects a stream shorter than its declared size as a bad request', async () => {
        const send = rejectShortPuts();
        try {
            const error = await caught(() =>
                fs.write(user.userId, {
                    fileMetadata: {
                        path: `${user.home}/Documents/short.bin`,
                        size: 57,
                        contentType: 'text/plain',
                    },
                    fileContent: Readable.from(['x'.repeat(54)]),
                }),
            );
            expect(error.statusCode).toBe(400);
            expect(error.message).toBe(
                'File content is shorter than its declared size',
            );
        } finally {
            send.mockRestore();
        }
        expect(await entryAt(user, '/Documents/short.bin')).toBeNull();
    });

    it('leaves a short-body rejection of a measured payload as a server error', async () => {
        // A buffer's length is measured here, not declared by the caller, so
        // the store refusing it is not the caller's fault.
        const send = rejectShortPuts();
        try {
            const error = await write('measured.bin', Buffer.from('abc')).then(
                () => null,
                (e: unknown) => e,
            );
            expect(error).not.toBeInstanceOf(HttpError);
            expect((error as { name?: string })?.name).toBe('IncompleteBody');
        } finally {
            send.mockRestore();
        }
    });
});

describe('FSService overwrite and dedupe resolution', () => {
    let user: TestUser;
    beforeAll(async () => {
        user = await makeUser();
    });

    it('refuses an unrequested overwrite with the wire code the GUI keys on', async () => {
        await writeFile(user, `${user.home}/Documents/dup.txt`, 'first');
        const error = await caught(() =>
            writeFile(user, `${user.home}/Documents/dup.txt`, 'second'),
        );
        expect(error.statusCode).toBe(409);
        expect(error.legacyCode).toBe('item_with_same_name_exists');
        expect(error.fields).toEqual({ entry_name: 'dup.txt' });
    });

    it('reuses the same object key and row on an explicit overwrite', async () => {
        const first = await writeFile(
            user,
            `${user.home}/Documents/over.txt`,
            'aaa',
        );
        const second = await writeFile(
            user,
            `${user.home}/Documents/over.txt`,
            'bbbbb',
            { overwrite: true },
        );

        expect(second.uuid).toBe(first.uuid);
        expect(second.size).toBe(5);
        expect(await readBack(second)).toBe('bbbbb');
    });

    it('keeps an overwrite in the bucket the entry already lives in', async () => {
        const first = await writeFile(
            user,
            `${user.home}/Documents/pinned.txt`,
            'first',
        );
        // A row whose content lives in another region's bucket — e.g. the
        // owner uploaded it through a server in that region.
        await server.clients.s3
            .get('eu-central-1')
            .send(new CreateBucketCommand({ Bucket: 'far-bucket' }));
        await server.clients.db.write(
            'UPDATE fsentries SET bucket = ?, bucket_region = ? WHERE uuid = ?',
            ['far-bucket', 'eu-central-1', first.uuid],
        );

        const second = await writeFile(
            user,
            `${user.home}/Documents/pinned.txt`,
            'second',
            { overwrite: true },
        );

        // Uploading to this server's bucket instead would repoint the row
        // and strand the original object in the old bucket.
        expect(second.bucket).toBe('far-bucket');
        expect(second.bucketRegion).toBe('eu-central-1');
        expect(await readBack(second)).toBe('second');
    });

    it('leaves one readable file when two overwrites create the same path at once', async () => {
        const path = `${user.home}/Documents/raced.txt`;
        const written = await Promise.all([
            writeFile(user, path, 'short', { overwrite: true }),
            writeFile(user, path, 'a much longer body', { overwrite: true }),
        ]);

        // Both started before the row existed, so each uploaded under its own
        // key; the row has to end up describing bytes that are really there.
        expect(written[0].uuid).toBe(written[1].uuid);
        const stored = (await entryAt(user, '/Documents/raced.txt'))!;
        const body = await readBack(stored);
        expect(['short', 'a much longer body']).toContain(body);
        expect(stored.size).toBe(Buffer.byteLength(body));
    });

    it('deletes the upload of an overwrite that landed', async () => {
        const path = `${user.home}/Documents/landed.txt`;
        await writeFile(user, path, 'old');
        const store = server.stores.s3Object;
        const upload = vi.spyOn(store, 'uploadFromServer');

        const written = await writeFile(user, path, 'new!', {
            overwrite: true,
        });
        const staged = upload.mock.calls[0]![0];
        upload.mockRestore();

        expect(staged.objectKey).not.toBe(written.uuid);
        expect(await readBack(written)).toBe('new!');
        await expect(
            store.headObjectSize(
                staged.bucket,
                staged.objectKey,
                store.resolveRegion(written.bucketRegion),
            ),
        ).rejects.toThrow();
    });

    it('gives a file the size of the bytes it serves once two overwrites settle', async () => {
        const path = `${user.home}/Documents/settled.txt`;
        const file = await writeFile(user, path, 'old');
        const first = 'a'.repeat(1234);
        const second = 'b'.repeat(2345);
        const schedule = globalThis.setTimeout;
        const held: Array<() => Promise<void>> = [];
        vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
            callback: () => Promise<void>,
            ms?: number,
            ...args: unknown[]
        ) => {
            if (ms !== SIZE_CHECK_DELAY_MS) {
                return schedule(callback, ms, ...args);
            }
            held.push(callback);
            return { unref: () => undefined };
        }) as unknown as typeof setTimeout);
        // The first write's row update waits until the second write is done,
        // so the file serves the second's bytes under the first's size.
        const db = server.clients.db;
        const write = (Object.getPrototypeOf(db) as typeof db).write;
        let reachRow!: () => void;
        const atRow = new Promise<void>((resolve) => (reachRow = resolve));
        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        vi.spyOn(db, 'write').mockImplementation(async (sql, params) => {
            if (/^\s*UPDATE fsentries/i.test(sql) && params?.includes(1234)) {
                reachRow();
                await released;
            }
            return write.call(db, sql, params);
        });

        const firstWrite = writeFile(user, path, first, { overwrite: true });
        await atRow;
        await writeFile(user, path, second, { overwrite: true });
        release();
        await firstWrite;
        expect((await primaryEntry(file.uuid)).size).toBe(1234);

        await Promise.all(held.map((check) => check()));
        vi.restoreAllMocks();

        const settled = await primaryEntry(file.uuid);
        expect(await readBack(settled)).toBe(second);
        expect(settled.size).toBe(2345);
    });

    it('leaves a file that moved mid-upload as it was', async () => {
        const original = await writeFile(
            user,
            `${user.home}/Documents/mover.txt`,
            'original',
        );
        const away = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/away`,
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let started!: () => void;
        const reading = new Promise<void>((resolve) => {
            started = resolve;
        });
        let sent = false;
        const body = new Readable({
            read() {
                started();
                if (sent) return;
                sent = true;
                void gate.then(() => {
                    this.push('replacement');
                    this.push(null);
                });
            },
        });

        const writing = caught(() =>
            fs.write(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/mover.txt`,
                    size: 11,
                    overwrite: true,
                },
                fileContent: body,
            }),
        );
        await reading;
        await fs.move(user.userId, {
            source: original,
            destinationParent: away,
        });
        release();
        const error = await writing;

        expect(error.statusCode).toBe(409);
        const moved = (await entryAt(user, '/Documents/away/mover.txt'))!;
        expect(moved.uuid).toBe(original.uuid);
        expect(moved.size).toBe(8);
        expect(await readBack(moved)).toBe('original');
        expect(await entryAt(user, '/Documents/mover.txt')).toBeNull();
    });

    it('records the size of bytes moved onto a file renamed and replaced during the move', async () => {
        const original = await writeFile(
            user,
            `${user.home}/Documents/swapped.txt`,
            'original',
        );
        const store = server.stores.s3Object;
        const copy = store.copyObjectOfAnySize.bind(store);
        let replacement: FSEntry | undefined;
        vi.spyOn(store, 'copyObjectOfAnySize').mockImplementationOnce(
            async (...args) => {
                await fs.move(user.userId, {
                    source: original,
                    destinationParent: (await entryAt(user, '/Documents'))!,
                    newName: 'swapped-old.txt',
                });
                replacement = await writeFile(
                    user,
                    `${user.home}/Documents/swapped.txt`,
                    'other',
                );
                return copy(...args);
            },
        );

        const error = await caught(() =>
            writeFile(
                user,
                `${user.home}/Documents/swapped.txt`,
                'replaced!!',
                {
                    overwrite: true,
                },
            ),
        );
        vi.restoreAllMocks();

        expect(error.statusCode).toBe(409);
        const renamed = await primaryEntry(original.uuid);
        expect(await readBack(renamed)).toBe('replaced!!');
        expect(renamed.size).toBe(10);
        const other = await primaryEntry(replacement!.uuid);
        expect(await readBack(other)).toBe('other');
        expect(other.size).toBe(5);
    });

    it('records the size of bytes moved onto a file that moved during the move', async () => {
        const original = await writeFile(
            user,
            `${user.home}/Documents/drifter.txt`,
            'original',
        );
        const away = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/drift-away`,
        });
        const store = server.stores.s3Object;
        const copy = store.copyObjectOfAnySize.bind(store);
        vi.spyOn(store, 'copyObjectOfAnySize').mockImplementationOnce(
            async (...args) => {
                await fs.move(user.userId, {
                    source: original,
                    destinationParent: away,
                });
                return copy(...args);
            },
        );

        const error = await caught(() =>
            writeFile(
                user,
                `${user.home}/Documents/drifter.txt`,
                'replaced!!',
                {
                    overwrite: true,
                },
            ),
        );
        vi.restoreAllMocks();

        expect(error.statusCode).toBe(409);
        const moved = (await primaryEntry(original.uuid))!;
        expect(await readBack(moved)).toBe('replaced!!');
        expect(moved.size).toBe(10);
    });

    it('dedupes into an unused " (n)" name, skipping names already taken', async () => {
        await writeFile(user, `${user.home}/Documents/d.txt`, 'a');
        await writeFile(user, `${user.home}/Documents/d (1).txt`, 'a');

        const deduped = await writeFile(
            user,
            `${user.home}/Documents/d.txt`,
            'b',
            { dedupeName: true },
        );
        expect(deduped.path).toBe(`${user.home}/Documents/d (2).txt`);
    });

    it('refuses to overwrite a directory with a file', async () => {
        await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/adir`,
        });
        const error = await caught(() =>
            writeFile(user, `${user.home}/Documents/adir`, 'x', {
                overwrite: true,
            }),
        );
        expect(error.statusCode).toBe(409);
        expect(error.legacyCode).toBe('cannot_overwrite_a_directory');
    });

    it('creates missing parents only when asked', async () => {
        const missing = await caught(() =>
            writeFile(user, `${user.home}/Documents/nope/deep/a.txt`, 'x'),
        );
        expect(missing.statusCode).toBe(404);

        const created = await writeFile(
            user,
            `${user.home}/Documents/made/deep/a.txt`,
            'x',
            { createMissingParents: true },
        );
        expect(created.path).toBe(`${user.home}/Documents/made/deep/a.txt`);
        expect((await entryAt(user, '/Documents/made/deep'))?.isDir).toBe(true);
    });
});

describe('FSService storage allowance', () => {
    let limitedServer: PuterServer;
    let limitedFs: FSService;

    beforeAll(async () => {
        limitedServer = await setupTestServer({
            is_storage_limited: true,
        } as never);
        limitedFs = limitedServer.services.fs as unknown as FSService;
    });

    afterAll(async () => {
        await limitedServer?.shutdown();
    });

    // A fresh account per test: the allowance is SUM(size) over the user's
    // own entries, so sharing one would couple the cases together.
    const quotaUser = async (freeStorage: number) => {
        const username = `fsq-${Math.random().toString(36).slice(2, 10)}`;
        const created = await limitedServer.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
            free_storage: freeStorage,
            requires_email_confirmation: false,
        });
        await generateDefaultFsentries(
            limitedServer.clients.db,
            limitedServer.stores.user,
            created,
        );
        await clearUploadReservations(limitedServer, created.id);
        const home = `/${username}`;
        return {
            userId: created.id,
            home,
            write: (name: string, body: string, max?: number) =>
                limitedFs.write(
                    created.id,
                    {
                        fileMetadata: {
                            path: `${home}/Documents/${name}`,
                            size: Buffer.byteLength(body),
                        },
                        fileContent: body,
                    },
                    undefined,
                    max,
                ),
        };
    };

    it('reports the user allowance and rejects an unparseable user id', async () => {
        const user = await quotaUser(64);

        await expect(
            limitedFs.getUsersStorageAllowance(user.userId),
        ).resolves.toEqual({ curr: 0, max: 64 });
        await expect(
            limitedFs.getUsersStorageAllowance(String(user.userId)),
        ).resolves.toEqual({ curr: 0, max: 64 });

        await user.write('used.txt', 'x'.repeat(20));
        await expect(
            limitedFs.getUsersStorageAllowance(user.userId),
        ).resolves.toEqual({ curr: 20, max: 64 });

        const error = await caught(() =>
            limitedFs.getUsersStorageAllowance('not-a-number'),
        );
        expect(error.statusCode).toBe(400);
        expect(error.message).toBe('Invalid user id');
    });

    it('rejects a write that would exceed the allowance', async () => {
        const user = await quotaUser(64);
        const error = await caught(() =>
            user.write('too-big.txt', 'x'.repeat(65)),
        );
        expect(error.statusCode).toBe(413);
        expect(error.legacyCode).toBe('storage_limit_reached');
    });

    it('admits only as many simultaneous writes as fit', async () => {
        const user = await quotaUser(100);
        for (const declared of [40, 0]) {
            const results = await Promise.allSettled(
                Array.from({ length: 6 }, (_, i) =>
                    limitedFs.write(user.userId, {
                        fileMetadata: {
                            path: `${user.home}/Documents/at-once-${declared}-${i}.txt`,
                            size: declared,
                        },
                        // Undeclared, it is only known once it was read.
                        fileContent: Readable.from([Buffer.alloc(40, 'x')]),
                    }),
                ),
            );
            const stored = results.flatMap((result) =>
                result.status === 'fulfilled' ? [result.value.fsEntry] : [],
            );
            expect(stored.length).toBeGreaterThan(0);
            expect(stored.length).toBeLessThanOrEqual(2);
            for (const result of results) {
                if (result.status === 'fulfilled') continue;
                expect(result.reason).toMatchObject({
                    statusCode: 413,
                    legacyCode: 'storage_limit_reached',
                });
            }

            for (const entry of stored) {
                await limitedFs.remove(user.userId, { entry });
            }
            await clearUploadReservations(limitedServer, user.userId);
        }
    });

    it('stops holding what a failed write reserved', async () => {
        const user = await quotaUser(64);
        const path = `${user.home}/Documents/failed.txt`;
        const outstanding = () =>
            limitedServer.stores.uploadReservation.outstanding(user.userId);

        const error = await caught(() =>
            limitedFs.write(user.userId, {
                fileMetadata: { path, size: 40 },
                fileContent: 'x'.repeat(40),
                beforeCommit: async () => {
                    await expect(outstanding()).resolves.toEqual({
                        activeBytes: 40,
                        settledBytes: 0,
                    });
                    throw new HttpError(403, 'No longer allowed');
                },
            }),
        );
        expect(error.statusCode).toBe(403);
        await expect(outstanding()).resolves.toMatchObject({ activeBytes: 0 });

        // Longer than declared, so it is refused before any of it is stored.
        await expect(
            limitedFs.write(user.userId, {
                fileMetadata: { path, size: 40 },
                fileContent: 'x'.repeat(65),
            }),
        ).rejects.toMatchObject({ statusCode: 413 });
        await expect(outstanding()).resolves.toMatchObject({ activeBytes: 0 });

        await expect(
            user.write('fits.txt', 'x'.repeat(64)),
        ).resolves.toMatchObject({ wasOverwrite: false });
    });

    it('holds what an admitted batch declared until it ends', async () => {
        const user = await quotaUser(100);
        const admit = async (name: string) => {
            const prepared = await limitedFs.prepareBatchWrites(
                user.userId,
                ['a', 'b'].map((part) => ({
                    fileMetadata: {
                        path: `${user.home}/Documents/${name}-${part}.txt`,
                        size: 20,
                    },
                })),
            );
            await limitedFs.assertStorageAllowanceForPreparedBatch(prepared);
            return prepared;
        };
        const upload = (
            preparedBatch: Awaited<ReturnType<typeof admit>>,
            itemIndex: number,
        ) =>
            limitedFs.uploadPreparedBatchItem({
                preparedBatch,
                itemIndex,
                fileContent: 'x'.repeat(20),
            });
        const refused = { statusCode: 413 };

        const first = await admit('first');
        const second = await admit('second');
        await expect(admit('third')).rejects.toMatchObject(refused);

        // One that failed makes room; one that was stored doesn't.
        await limitedFs.cleanupPreparedBatchUploads(second, []);
        await limitedFs.finalizePreparedBatchWrites(first, [
            await upload(first, 0),
            await upload(first, 1),
        ]);
        await admit('fourth');
        await expect(admit('fifth')).rejects.toMatchObject(refused);
    });

    it('admits only as many simultaneous copies as fit', async () => {
        const user = await quotaUser(100);
        const { fsEntry: source } = await user.write('src.txt', 'x'.repeat(30));
        const documents = (await limitedServer.stores.fsEntry.getEntryByPath(
            `${user.home}/Documents`,
        ))!;
        await Promise.allSettled(
            Array.from({ length: 6 }, (_, i) =>
                limitedFs.copy(user.userId, {
                    source,
                    destinationParent: documents,
                    newName: `copy-${i}.txt`,
                }),
            ),
        );
        const { curr } = await limitedFs.getUsersStorageAllowance(user.userId);
        expect(curr).toBeGreaterThan(30);
        expect(curr).toBeLessThanOrEqual(100);
        await expect(
            limitedServer.stores.uploadReservation.outstanding(user.userId),
        ).resolves.toMatchObject({ activeBytes: 0 });
    });

    it('takes what the overwritten file frees off the bytes past the declared size', async () => {
        const user = await quotaUser(64);
        await user.write('grown.txt', 'x'.repeat(40));
        const overwrite = (size: number, body: string) =>
            limitedFs.write(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/grown.txt`,
                    size,
                    overwrite: true,
                },
                fileContent: Readable.from([Buffer.from(body)]),
            });

        await expect(overwrite(0, 'y'.repeat(64))).resolves.toMatchObject({
            wasOverwrite: true,
        });
        await expect(overwrite(0, 'z'.repeat(65))).rejects.toMatchObject({
            statusCode: 413,
        });
    });

    it('lets a per-request override raise the ceiling', async () => {
        const user = await quotaUser(64);
        await expect(
            user.write('raised.txt', 'x'.repeat(65), 1024),
        ).resolves.toMatchObject({ wasOverwrite: false });
    });

    it("judges a write into another user's tree by that owner's allowance", async () => {
        const owner = await quotaUser(8);
        const writer = await quotaUser(1024);

        // The override comes off the ACTING user's row — a roomy writer must
        // not raise a full owner's cap when writing into the owner's tree
        // (e.g. through a shared folder).
        const error = await caught(() =>
            limitedFs.write(
                writer.userId,
                {
                    fileMetadata: {
                        path: `${owner.home}/Documents/big.txt`,
                        size: 16,
                        contentType: 'text/plain',
                    },
                    fileContent: 'x'.repeat(16),
                },
                undefined,
                1024,
            ),
        );
        expect(error.statusCode).toBe(413);
        expect(error.legacyCode).toBe('storage_limit_reached');

        // The same override still applies to the writer's own tree.
        await expect(
            writer.write('big.txt', 'x'.repeat(16), 1024),
        ).resolves.toMatchObject({ wasOverwrite: false });
    });

    it('writes past a full account when the caller waives the quota', async () => {
        const user = await quotaUser(64);
        await user.write('fills-it.txt', 'x'.repeat(64));
        await expect(user.write('over.txt', 'x')).rejects.toMatchObject({
            statusCode: 413,
        });

        await expect(
            user.write(
                'system.png',
                'x'.repeat(80),
                UNLIMITED_STORAGE_ALLOWANCE,
            ),
        ).resolves.toMatchObject({ wasOverwrite: false });
    });

    it('waives the quota for a batch too', async () => {
        const user = await quotaUser(64);
        await user.write('fills-it.txt', 'x'.repeat(64));

        await expect(
            limitedFs.batchWrites(
                user.userId,
                [
                    {
                        fileMetadata: {
                            path: `${user.home}/Documents/sys1.txt`,
                            size: 40,
                        },
                        fileContent: 'x'.repeat(40),
                    },
                    {
                        fileMetadata: {
                            path: `${user.home}/Documents/sys2.txt`,
                            size: 40,
                        },
                        fileContent: 'x'.repeat(40),
                    },
                ],
                UNLIMITED_STORAGE_ALLOWANCE,
            ),
        ).resolves.toHaveLength(2);
    });

    it('never lets an override lower the ceiling', async () => {
        const user = await quotaUser(64);
        await expect(
            user.write('within.txt', 'x'.repeat(60), 1),
        ).resolves.toMatchObject({ wasOverwrite: false });
    });

    it('ignores a nonsensical override', async () => {
        const user = await quotaUser(64);
        for (const override of [-5, Number.POSITIVE_INFINITY, Number.NaN]) {
            await expect(
                user.write(`bad-${override}.txt`, 'x'.repeat(65), override),
            ).rejects.toMatchObject({ statusCode: 413 });
        }
    });

    it('counts the whole batch against the allowance, not each item alone', async () => {
        const user = await quotaUser(64);
        const error = await caught(() =>
            limitedFs.batchWrites(user.userId, [
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/b1.txt`,
                        size: 40,
                    },
                    fileContent: 'x'.repeat(40),
                },
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/b2.txt`,
                        size: 40,
                    },
                    fileContent: 'x'.repeat(40),
                },
            ]),
        );
        expect(error.statusCode).toBe(413);
        expect(error.legacyCode).toBe('storage_limit_reached');
    });

    it('discounts the size of the file being overwritten', async () => {
        const user = await quotaUser(64);
        const path = `${user.home}/Documents/replace.txt`;
        await limitedFs.write(user.userId, {
            fileMetadata: { path, size: 60 },
            fileContent: 'x'.repeat(60),
        });

        // 60 of 64 bytes are already used: the write only fits because the
        // overwritten entry's own size is released first.
        await expect(
            limitedFs.write(user.userId, {
                fileMetadata: { path, size: 60, overwrite: true },
                fileContent: 'y'.repeat(60),
            }),
        ).resolves.toMatchObject({ wasOverwrite: true });
    });

    it('leaves the file an overwrite refused after its upload would replace as it was', async () => {
        const user = await quotaUser(64);
        const path = `${user.home}/Documents/kept.txt`;
        const existing = (await user.write('kept.txt', 'old')).fsEntry;

        const prepared = await limitedFs.prepareBatchWrites(user.userId, [
            { fileMetadata: { path, size: 0, overwrite: true } },
        ]);
        await limitedFs.assertStorageAllowanceForPreparedBatch(prepared);
        const uploaded = await limitedFs.uploadPreparedBatchItem({
            preparedBatch: prepared,
            itemIndex: 0,
            fileContent: 'n'.repeat(40),
        });
        // Another write takes the room the overwrite was admitted with.
        await user.write('filler.txt', 'f'.repeat(40));

        const error = await caught(() =>
            limitedFs.finalizePreparedBatchWrites(prepared, [uploaded]),
        );
        expect(error.statusCode).toBe(413);

        const stored =
            (await limitedServer.stores.fsEntry.getEntryByUuidFromPrimary(
                existing.uuid,
            ))!;
        expect(stored.size).toBe(3);
        const read = await limitedFs.readContent(stored, {});
        const chunks: Buffer[] = [];
        for await (const chunk of read.body) chunks.push(Buffer.from(chunk));
        expect(Buffer.concat(chunks).toString()).toBe('old');
        const s3 = limitedServer.stores.s3Object;
        await expect(
            s3.headObjectSize(
                prepared.items[0]!.normalizedInput.bucket,
                uploaded.objectKey,
                prepared.items[0]!.normalizedInput.bucketRegion,
            ),
        ).rejects.toThrow();
    });

    it('rejects a signed write that would exceed the allowance', async () => {
        const user = await quotaUser(64);
        const error = await caught(() =>
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/signed-big.txt`,
                    size: 65,
                },
            }),
        );
        expect(error.statusCode).toBe(413);
    });

    it('rejects a copy that would exceed the allowance', async () => {
        const user = await quotaUser(64);
        const { fsEntry: source } = await user.write(
            'orig.txt',
            'x'.repeat(40),
        );
        const documents = (await limitedServer.stores.fsEntry.getEntryByPath(
            `${user.home}/Documents`,
        ))!;

        const error = await caught(() =>
            limitedFs.copy(user.userId, {
                source,
                destinationParent: documents,
                newName: 'orig-copy.txt',
            }),
        );
        expect(error.statusCode).toBe(413);
        expect(error.legacyCode).toBe('storage_limit_reached');
        expect(
            await limitedServer.stores.fsEntry.getEntryByPath(
                `${user.home}/Documents/orig-copy.txt`,
            ),
        ).toBeNull();
    });

    it('counts the whole subtree when copying a directory', async () => {
        const user = await quotaUser(64);
        await limitedFs.mkdir(user.userId, {
            path: `${user.home}/Documents/tree`,
        });
        await limitedFs.write(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/tree/a.txt`,
                size: 20,
            },
            fileContent: 'x'.repeat(20),
        });
        await limitedFs.write(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/tree/b.txt`,
                size: 20,
            },
            fileContent: 'x'.repeat(20),
        });
        const source = (await limitedServer.stores.fsEntry.getEntryByPath(
            `${user.home}/Documents/tree`,
        ))!;
        const desktop = (await limitedServer.stores.fsEntry.getEntryByPath(
            `${user.home}/Desktop`,
        ))!;

        // 40 of 64 bytes are used; duplicating the tree would need 40 more.
        const error = await caught(() =>
            limitedFs.copy(user.userId, {
                source,
                destinationParent: desktop,
            }),
        );
        expect(error.statusCode).toBe(413);
        expect(
            await limitedServer.stores.fsEntry.getEntryByPath(
                `${user.home}/Desktop/tree`,
            ),
        ).toBeNull();
    });

    it('discounts the entry an overwriting copy replaces', async () => {
        const user = await quotaUser(64);
        const { fsEntry: source } = await user.write('src.txt', 'x'.repeat(30));
        await user.write('dst.txt', 'y'.repeat(30));
        const documents = (await limitedServer.stores.fsEntry.getEntryByPath(
            `${user.home}/Documents`,
        ))!;

        // 60 of 64 bytes are used: the copy only fits because overwriting
        // dst.txt releases its 30 first.
        const copy = await limitedFs.copy(user.userId, {
            source,
            destinationParent: documents,
            newName: 'dst.txt',
            overwrite: true,
        });
        expect(copy.size).toBe(30);
    });

    it('lets a per-request override raise the ceiling for a copy', async () => {
        const user = await quotaUser(64);
        const { fsEntry: source } = await user.write(
            'over.txt',
            'x'.repeat(40),
        );
        const documents = (await limitedServer.stores.fsEntry.getEntryByPath(
            `${user.home}/Documents`,
        ))!;

        await expect(
            limitedFs.copy(user.userId, {
                source,
                destinationParent: documents,
                newName: 'over-copy.txt',
                storageAllowanceMax: 1024,
            }),
        ).resolves.toMatchObject({ size: 40 });
    });

    // `stale` is the row a copy request resolved before an overwrite of the
    // same file committed; the copy then duplicates the newer bytes.
    const growUnderCopy = async (
        user: Awaited<ReturnType<typeof quotaUser>>,
        before: number,
        after: number,
    ) => {
        const { fsEntry: stale } = await user.write(
            'grown.txt',
            'x'.repeat(before),
        );
        await limitedFs.write(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/grown.txt`,
                size: after,
                overwrite: true,
            },
            fileContent: 'y'.repeat(after),
        });
        const documents = (await limitedServer.stores.fsEntry.getEntryByPath(
            `${user.home}/Documents`,
        ))!;
        return { stale, documents };
    };

    it('records the bytes a copy duplicated, not the size it was resolved with', async () => {
        const user = await quotaUser(1024);
        const { stale, documents } = await growUnderCopy(user, 10, 50);

        const copy = await limitedFs.copy(user.userId, {
            source: stale,
            destinationParent: documents,
            newName: 'grown-copy.txt',
        });

        expect(copy.size).toBe(50);
        await expect(
            limitedFs.getUsersStorageAllowance(user.userId),
        ).resolves.toEqual({ curr: 100, max: 1024 });
    });

    it('rejects a copy whose duplicated bytes exceed the allowance', async () => {
        const user = await quotaUser(64);
        const { stale, documents } = await growUnderCopy(user, 10, 40);

        // 10 more bytes fit beside the 40 in use; the 40 actually copied don't.
        const error = await caught(() =>
            limitedFs.copy(user.userId, {
                source: stale,
                destinationParent: documents,
                newName: 'grown-copy.txt',
            }),
        );
        expect(error.statusCode).toBe(413);
        expect(
            await limitedServer.stores.fsEntry.getEntryByPath(
                `${user.home}/Documents/grown-copy.txt`,
            ),
        ).toBeNull();
        await expect(
            limitedFs.getUsersStorageAllowance(user.userId),
        ).resolves.toEqual({ curr: 40, max: 64 });
    });

    it('rejects a batch signed write that would exceed the allowance', async () => {
        const user = await quotaUser(64);
        const error = await caught(() =>
            limitedFs.batchStartUrlWrites(user.userId, [
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/s1.txt`,
                        size: 40,
                    },
                },
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/s2.txt`,
                        size: 40,
                    },
                },
            ]),
        );
        expect(error.statusCode).toBe(413);
    });

    // -- Pending signed uploads count against the allowance ------------

    it('counts a still-pending signed upload against the next start', async () => {
        const user = await quotaUser(64);
        await expect(
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/pending-1.txt`,
                    size: 40,
                },
            }),
        ).resolves.toMatchObject({ uploadMode: 'single' });

        const error = await caught(() =>
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/pending-2.txt`,
                    size: 40,
                },
            }),
        );
        expect(error.statusCode).toBe(413);
        expect(error.legacyCode).toBe('storage_limit_reached');
    });

    it('rejects the excess of a parallel burst of starts instead of admitting all of it', async () => {
        const user = await quotaUser(100);
        const results = await Promise.allSettled(
            Array.from({ length: 10 }, (_, i) =>
                limitedFs.startUrlWrite(user.userId, {
                    fileMetadata: {
                        path: `${user.home}/Documents/burst-${i}.txt`,
                        size: 30,
                    },
                }),
            ),
        );
        const fulfilled = results.filter(
            (result) => result.status === 'fulfilled',
        );
        const rejected = results.filter(
            (result): result is PromiseRejectedResult =>
                result.status === 'rejected',
        );
        expect(fulfilled).toHaveLength(3);
        for (const result of rejected) {
            expect(result.reason).toMatchObject({
                statusCode: 413,
                legacyCode: 'storage_limit_reached',
            });
        }
    });

    it('judges a parallel burst of batch starts together', async () => {
        const user = await quotaUser(100);
        const results = await Promise.allSettled(
            Array.from({ length: 4 }, (_, i) =>
                limitedFs.batchStartUrlWrites(user.userId, [
                    {
                        fileMetadata: {
                            path: `${user.home}/Documents/pbatch-${i}-a.txt`,
                            size: 20,
                        },
                    },
                    {
                        fileMetadata: {
                            path: `${user.home}/Documents/pbatch-${i}-b.txt`,
                            size: 20,
                        },
                    },
                ]),
            ),
        );
        expect(
            results.filter((result) => result.status === 'fulfilled'),
        ).toHaveLength(2);
    });

    it('reserves a multipart start’s declared size and rejects a second that no longer fits', async () => {
        const maxSingle = limitedFs.getMaxSingleUploadSize();
        const user = await quotaUser(maxSingle * 3);
        const first = await limitedFs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/mp-1.bin`,
                size: maxSingle * 2,
            },
            uploadMode: 'multipart',
        });
        expect(first.uploadMode).toBe('multipart');

        const error = await caught(() =>
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/mp-2.bin`,
                    size: maxSingle * 2,
                },
                uploadMode: 'multipart',
            }),
        );
        expect(error.statusCode).toBe(413);

        await limitedFs.abortUrlWrite(user.userId, first.sessionId);
    });

    it('settles on completion so the next start sees exact committed usage', async () => {
        const user = await quotaUser(64);
        const started = await limitedFs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/settle.txt`,
                size: 40,
            },
        });
        await fetch(started.url!, { method: 'PUT', body: 'x'.repeat(40) });
        await limitedFs.completeUrlWrite(user.userId, {
            uploadId: started.sessionId,
        });

        await expect(
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/after-1.txt`,
                    size: 20,
                },
            }),
        ).resolves.toMatchObject({ uploadMode: 'single' });

        const error = await caught(() =>
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/after-2.txt`,
                    size: 10,
                },
            }),
        );
        expect(error.statusCode).toBe(413);
    });

    it('settles a batch completion the same way', async () => {
        const user = await quotaUser(64);
        const [started] = await limitedFs.batchStartUrlWrites(user.userId, [
            {
                fileMetadata: {
                    path: `${user.home}/Documents/bsettle.txt`,
                    size: 40,
                },
            },
        ]);
        await fetch(started!.url!, { method: 'PUT', body: 'x'.repeat(40) });
        await limitedFs.batchCompleteUrlWrite(user.userId, [
            { uploadId: started!.sessionId },
        ]);

        await expect(
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/bafter-1.txt`,
                    size: 20,
                },
            }),
        ).resolves.toMatchObject({ uploadMode: 'single' });

        const error = await caught(() =>
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/bafter-2.txt`,
                    size: 10,
                },
            }),
        );
        expect(error.statusCode).toBe(413);
    });

    it('a start that only fits once settled bytes are excluded still passes', async () => {
        const user = await quotaUser(64);
        const started = await limitedFs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/exact-1.txt`,
                size: 40,
            },
        });
        await fetch(started.url!, { method: 'PUT', body: 'x'.repeat(40) });
        await limitedFs.completeUrlWrite(user.userId, {
            uploadId: started.sessionId,
        });

        // Fast path double-counts here: curr(40) + settled(40) + 24 > 64.
        // Only the primary re-check — which excludes settled bytes already
        // reflected in curr — lets this through.
        await expect(
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/exact-2.txt`,
                    size: 24,
                },
            }),
        ).resolves.toMatchObject({ uploadMode: 'single' });
    });

    it('abort releases the reservation for reuse', async () => {
        const user = await quotaUser(64);
        const started = await limitedFs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/abort-1.txt`,
                size: 40,
            },
        });
        await limitedFs.abortUrlWrite(user.userId, started.sessionId);

        await expect(
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/abort-2.txt`,
                    size: 40,
                },
            }),
        ).resolves.toMatchObject({ uploadMode: 'single' });
    });

    it('abort of an overwrite session also releases its reservation', async () => {
        const user = await quotaUser(64);
        await user.write('overwrite-abort.txt', 'kept');

        const started = await limitedFs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/overwrite-abort.txt`,
                size: 40,
                overwrite: true,
            },
        });
        await limitedFs.abortUrlWrite(user.userId, started.sessionId);

        await expect(
            limitedServer.stores.uploadReservation.outstanding(user.userId),
        ).resolves.toEqual({ activeBytes: 0, settledBytes: 4 });
    });

    it('leaves the file alone when a session signed before staging aborts', async () => {
        // Rolling deploy: the old code signed against the live key.
        const user = await quotaUser(64);
        await user.write('straddle-abort.txt', 'kept');
        const entry = await limitedServer.stores.fsEntry.getEntryByPath(
            `${user.home}/Documents/straddle-abort.txt`,
        );

        const started = await limitedFs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/straddle-abort.txt`,
                size: 40,
                overwrite: true,
            },
        });
        // Hand abort the session shape the previous release wrote.
        const real =
            await limitedServer.stores.fsEntry.getPendingEntryBySessionId(
                started.sessionId,
            );
        vi.spyOn(
            limitedServer.stores.fsEntry,
            'getPendingEntryBySessionId',
        ).mockResolvedValue({ ...real, objectKey: entry.uuid });

        const deleteObject = vi.spyOn(
            limitedServer.stores.s3Object,
            'deleteObject',
        );
        await limitedFs.abortUrlWrite(user.userId, started.sessionId);

        expect(
            deleteObject.mock.calls.some((call) => call[1] === entry.uuid),
        ).toBe(false);
        vi.restoreAllMocks();
    });

    it('a failed pending-row write releases its reservation', async () => {
        const user = await quotaUser(64);
        const createPendingEntry = vi
            .spyOn(limitedServer.stores.fsEntry, 'createPendingEntry')
            .mockRejectedValueOnce(new Error('pending row write failed'));

        await expect(
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/reserve-fail-1.txt`,
                    size: 40,
                },
            }),
        ).rejects.toThrow('pending row write failed');
        createPendingEntry.mockRestore();

        await expect(
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/reserve-fail-2.txt`,
                    size: 40,
                },
            }),
        ).resolves.toMatchObject({ uploadMode: 'single' });
    });

    // -- Quota is judged before any directory is created --------------

    it('refuses an over-quota batch before creating any directory', async () => {
        const user = await quotaUser(64);
        await user.write('full.txt', 'x'.repeat(64));
        const ensureDirectories = vi.spyOn(
            limitedServer.stores.fsEntry,
            'ensureDirectoriesForUserWithCreated',
        );
        const resolveParents = vi.spyOn(
            limitedServer.stores.fsEntry,
            'resolveParentDirectoriesBatchWithCreated',
        );

        const error = await caught(() =>
            limitedFs.batchStartUrlWrites(user.userId, [
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/oq/dir`,
                        size: 0,
                        createMissingParents: true,
                    },
                    directory: true,
                },
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/oq/parent/f.txt`,
                        size: 1,
                        createMissingParents: true,
                    },
                },
            ]),
        );
        const ensureCalls = ensureDirectories.mock.calls.length;
        const resolveCalls = resolveParents.mock.calls.length;
        ensureDirectories.mockRestore();
        resolveParents.mockRestore();

        expect(error.statusCode).toBe(413);
        expect(error.legacyCode).toBe('storage_limit_reached');
        expect(ensureCalls).toBe(0);
        expect(resolveCalls).toBe(0);
        await expect(
            limitedServer.stores.fsEntry.getEntryByPath(
                `${user.home}/Documents/oq`,
                { useTryHardRead: true, skipCache: true },
            ),
        ).resolves.toBeNull();
        await expect(
            limitedServer.stores.uploadReservation.outstanding(user.userId),
        ).resolves.toEqual({ activeBytes: 0, settledBytes: 64 });
    });

    it('refuses an over-quota signed start before creating its parents', async () => {
        const user = await quotaUser(64);
        await user.write('full.txt', 'x'.repeat(64));
        const resolveParents = vi.spyOn(
            limitedServer.stores.fsEntry,
            'resolveParentDirectoriesBatchWithCreated',
        );

        const error = await caught(() =>
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/oq-single/f.txt`,
                    size: 1,
                    createMissingParents: true,
                },
            }),
        );
        const resolveCalls = resolveParents.mock.calls.length;
        resolveParents.mockRestore();

        expect(error.statusCode).toBe(413);
        expect(resolveCalls).toBe(0);
        await expect(
            limitedServer.stores.fsEntry.getEntryByPath(
                `${user.home}/Documents/oq-single`,
                { useTryHardRead: true, skipCache: true },
            ),
        ).resolves.toBeNull();
    });

    it.each([
        [
            'a batch whose parent resolution fails',
            'resolveParentDirectoriesBatchWithCreated',
            (userId: number, home: string) =>
                limitedFs.batchStartUrlWrites(userId, [
                    {
                        fileMetadata: {
                            path: `${home}/Documents/dir-fail/f.txt`,
                            size: 40,
                            createMissingParents: true,
                        },
                    },
                ]),
        ],
        [
            'a batch whose directory creation fails',
            'ensureDirectoriesForUserWithCreated',
            (userId: number, home: string) =>
                limitedFs.batchStartUrlWrites(userId, [
                    {
                        fileMetadata: {
                            path: `${home}/Documents/dir-fail`,
                            size: 0,
                            createMissingParents: true,
                        },
                        directory: true,
                    },
                    {
                        fileMetadata: {
                            path: `${home}/Documents/dir-fail.txt`,
                            size: 40,
                        },
                    },
                ]),
        ],
        [
            'a single start whose parent resolution fails',
            'resolveParentDirectoriesBatchWithCreated',
            (userId: number, home: string) =>
                limitedFs.startUrlWrite(userId, {
                    fileMetadata: {
                        path: `${home}/Documents/dir-fail/f.txt`,
                        size: 40,
                        createMissingParents: true,
                    },
                }),
        ],
    ] as const)(
        '%s releases its reservation',
        async (_label, method, start) => {
            const user = await quotaUser(64);
            const failing = vi
                .spyOn(limitedServer.stores.fsEntry, method)
                .mockRejectedValueOnce(new Error('directory write failed'));

            await expect(start(user.userId, user.home)).rejects.toThrow(
                'directory write failed',
            );
            failing.mockRestore();

            await expect(
                limitedServer.stores.uploadReservation.outstanding(user.userId),
            ).resolves.toEqual({ activeBytes: 0, settledBytes: 0 });
        },
    );

    it('a refused completion releases its reservation', async () => {
        const user = await quotaUser(64);
        const started = await limitedFs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/refuse-release.txt`,
                size: 40,
            },
        });
        const consoleWarn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);

        await expect(
            limitedFs.completeUrlWrite(user.userId, {
                uploadId: started.sessionId,
            }),
        ).rejects.toMatchObject({ statusCode: 400 });

        await expect(
            limitedServer.stores.uploadReservation.outstanding(user.userId),
        ).resolves.toEqual({ activeBytes: 0, settledBytes: 0 });

        await expect(
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/refuse-release-2.txt`,
                    size: 40,
                },
            }),
        ).resolves.toMatchObject({ uploadMode: 'single' });

        consoleWarn.mockRestore();
    });

    it('a refused batch item releases only its own lease', async () => {
        const user = await quotaUser(64);
        const responses = await limitedFs.batchStartUrlWrites(user.userId, [
            {
                fileMetadata: {
                    path: `${user.home}/Documents/batch-lease-a.txt`,
                    size: 30,
                },
            },
            {
                fileMetadata: {
                    path: `${user.home}/Documents/batch-lease-b.txt`,
                    size: 30,
                },
            },
        ]);
        await fetch(responses[0]!.url!, {
            method: 'PUT',
            body: 'x'.repeat(30),
        });
        // No PUT for responses[1] — refused, its lease is released.
        const consoleWarn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);

        await expect(
            limitedFs.batchCompleteUrlWrite(user.userId, [
                { uploadId: responses[0]!.sessionId },
                { uploadId: responses[1]!.sessionId },
            ]),
        ).rejects.toMatchObject({ statusCode: 400 });

        // a's 30-byte lease is still held (nothing committed): 30 + 40 > 64.
        const error = await caught(() =>
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/batch-lease-c.txt`,
                    size: 40,
                },
            }),
        );
        expect(error.statusCode).toBe(413);

        // Only b's 30-byte lease was released: 30 + 30 still fits in 64.
        await expect(
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/batch-lease-d.txt`,
                    size: 30,
                },
            }),
        ).resolves.toMatchObject({ uploadMode: 'single' });

        consoleWarn.mockRestore();
    });

    it('a pending signed upload counts against a direct write too', async () => {
        const user = await quotaUser(64);
        await limitedFs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/write-block.txt`,
                size: 40,
            },
        });

        const error = await caught(() =>
            limitedFs.write(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/direct.txt`,
                    size: 40,
                },
                fileContent: 'x'.repeat(40),
            }),
        );
        expect(error.statusCode).toBe(413);
        expect(error.legacyCode).toBe('storage_limit_reached');
    });

    it('an overwrite only reserves the size it adds beyond what it replaces', async () => {
        const user = await quotaUser(64);
        const path = `${user.home}/Documents/overwrite-target.txt`;
        await limitedFs.write(user.userId, {
            fileMetadata: { path, size: 40 },
            fileContent: 'x'.repeat(40),
        });

        await expect(
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: { path, size: 50, overwrite: true },
            }),
        ).resolves.toMatchObject({ uploadMode: 'single' });

        const error = await caught(() =>
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/overwrite-new-20.txt`,
                    size: 20,
                },
            }),
        );
        expect(error.statusCode).toBe(413);

        await expect(
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/overwrite-new-14.txt`,
                    size: 14,
                },
            }),
        ).resolves.toMatchObject({ uploadMode: 'single' });
    });

    it('an unlimited override reserves nothing', async () => {
        const user = await quotaUser(64);
        await limitedFs.startUrlWrite(
            user.userId,
            {
                fileMetadata: {
                    path: `${user.home}/Documents/unlimited.txt`,
                    size: 100,
                },
            },
            UNLIMITED_STORAGE_ALLOWANCE,
        );

        expect(
            await limitedServer.stores.uploadReservation.outstanding(
                user.userId,
            ),
        ).toEqual({ activeBytes: 0, settledBytes: 0 });
    });

    // Filling 10,000 real leases through the cache mock is slow — well past
    // the default test timeout.
    it('maps a refused reservation to the existing too-many-requests shape', async () => {
        const service = limitedFs.constructor as typeof FSService;
        const cap = service.MAX_PENDING_UPLOADS_PER_OWNER;
        service.MAX_PENDING_UPLOADS_PER_OWNER = 5;
        try {
            const user = await quotaUser(64);
            const leases = Array.from({ length: 5 }, () => ({
                sessionId: uuidv4(),
                bytes: 1,
                deadline: Date.now() + 60_000,
            }));
            const filled = await limitedServer.stores.uploadReservation.take(
                user.userId,
                leases,
                5,
            );
            expect(filled).toMatchObject({ added: true });

            const error = await caught(() =>
                limitedFs.startUrlWrite(user.userId, {
                    fileMetadata: {
                        path: `${user.home}/Documents/capped.txt`,
                        size: 1,
                    },
                }),
            );
            expect(error.statusCode).toBe(429);
            expect(error.legacyCode).toBe('too_many_requests');
        } finally {
            service.MAX_PENDING_UPLOADS_PER_OWNER = cap;
        }
    });

    it('fails open when the cache errors: usage alone still gates a 413', async () => {
        const user = await quotaUser(64);
        // Trigger lazy script registration before spying on the command.
        const warm = await limitedFs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/warmup.txt`,
                size: 1,
            },
        });
        await limitedFs.abortUrlWrite(user.userId, warm.sessionId);

        const redis = limitedServer.clients.redis as unknown as {
            uploadReservationTake: () => Promise<unknown>;
        };
        const spy = vi
            .spyOn(redis, 'uploadReservationTake')
            .mockRejectedValue(new Error('cache down'));

        await expect(
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/fail-open-ok.txt`,
                    size: 30,
                },
            }),
        ).resolves.toMatchObject({ uploadMode: 'single' });

        const error = await caught(() =>
            limitedFs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/fail-open-over.txt`,
                    size: 80,
                },
            }),
        );
        expect(error.statusCode).toBe(413);

        spy.mockRestore();
    });
});

describe('FSService batch writes', () => {
    let user: TestUser;
    beforeAll(async () => {
        user = await makeUser();
    });

    it('returns an empty result for an empty batch', async () => {
        await expect(fs.batchWrites(user.userId, [])).resolves.toEqual([]);
        const prepared = await fs.prepareBatchWrites(user.userId, []);
        expect(prepared).toMatchObject({ userId: user.userId, items: [] });
        await expect(
            fs.assertStorageAllowanceForPreparedBatch(prepared),
        ).resolves.toBeUndefined();
    });

    it('writes every item and reports per-item overwrite state', async () => {
        await writeFile(user, `${user.home}/Documents/batch-b.txt`, 'old');

        const results = await fs.batchWrites(user.userId, [
            {
                fileMetadata: {
                    path: `${user.home}/Documents/batch-a.txt`,
                    size: 1,
                },
                fileContent: 'A',
            },
            {
                fileMetadata: {
                    path: `${user.home}/Documents/batch-b.txt`,
                    size: 3,
                    overwrite: true,
                },
                fileContent: 'BBB',
            },
        ]);

        expect(results.map((result) => result.wasOverwrite)).toEqual([
            false,
            true,
        ]);
        expect(await readBack(results[0]!.fsEntry)).toBe('A');
        expect(await readBack(results[1]!.fsEntry)).toBe('BBB');
    });

    it('rejects a batch that targets the same path twice', async () => {
        const error = await caught(() =>
            fs.batchWrites(user.userId, [
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/same.txt`,
                        size: 1,
                        overwrite: true,
                    },
                    fileContent: 'A',
                },
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/same.txt`,
                        size: 1,
                        overwrite: true,
                    },
                    fileContent: 'B',
                },
            ]),
        );
        expect(error.statusCode).toBe(409);
        expect(error.message).toContain('duplicate target path');
    });

    it('dedupes a within-batch collision instead of failing when asked', async () => {
        const results = await fs.batchWrites(user.userId, [
            {
                fileMetadata: {
                    path: `${user.home}/Documents/dd.txt`,
                    size: 1,
                    dedupeName: true,
                },
                fileContent: 'A',
            },
            {
                fileMetadata: {
                    path: `${user.home}/Documents/dd.txt`,
                    size: 1,
                    dedupeName: true,
                },
                fileContent: 'B',
            },
        ]);

        expect(results.map((result) => result.fsEntry.path)).toEqual([
            `${user.home}/Documents/dd.txt`,
            `${user.home}/Documents/dd (1).txt`,
        ]);
    });

    it('reports the metadata index that has no prepared item', async () => {
        const prepared = await fs.prepareBatchWrites(user.userId, [
            {
                fileMetadata: {
                    path: `${user.home}/Documents/prep.txt`,
                    size: 1,
                },
            },
        ]);

        const error = await caught(() =>
            fs.uploadPreparedBatchItem({
                preparedBatch: prepared,
                itemIndex: 7,
                fileContent: 'x',
            }),
        );
        expect(error.statusCode).toBe(400);
        expect(error.message).toContain('index 7');
    });

    it('fails finalization when an upload result is missing', async () => {
        const prepared = await fs.prepareBatchWrites(user.userId, [
            {
                fileMetadata: {
                    path: `${user.home}/Documents/partial.txt`,
                    size: 1,
                },
            },
        ]);

        const error = await caught(() =>
            fs.finalizePreparedBatchWrites(prepared, []),
        );
        expect(error.statusCode).toBe(400);
        expect(error.message).toBe(
            'Some batch files were missing upload content',
        );
        // The row was never created.
        expect(await entryAt(user, '/Documents/partial.txt')).toBeNull();
    });

    it('carries the uploaded thumbnail and content hash through finalization', async () => {
        const prepared = await fs.prepareBatchWrites(user.userId, [
            {
                fileMetadata: {
                    path: `${user.home}/Documents/thumbed.txt`,
                    size: 5,
                },
                thumbnailData: 'data:image/png;base64,AAAA',
            },
        ]);
        const uploaded = await fs.uploadPreparedBatchItem({
            preparedBatch: prepared,
            itemIndex: 0,
            fileContent: 'hello',
        });
        expect(uploaded.uploadedSize).toBe(5);

        const [finalized] = await fs.finalizePreparedBatchWrites(prepared, [
            uploaded,
        ]);
        expect(finalized?.requestedThumbnail).toBe(
            'data:image/png;base64,AAAA',
        );
        expect(finalized?.contentHashSha256).toBe(
            '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
        );
    });

    it('removes newly uploaded objects when one item of the batch fails', async () => {
        const deleteObject = vi.spyOn(server.stores.s3Object, 'deleteObject');
        const uploadFromServer = vi
            .spyOn(server.stores.s3Object, 'uploadFromServer')
            .mockImplementationOnce(async () => undefined)
            .mockImplementationOnce(async () => {
                throw new Error('s3 upload failed');
            });

        await expect(
            fs.batchWrites(user.userId, [
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/rollback-a.txt`,
                        size: 1,
                    },
                    fileContent: 'A',
                },
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/rollback-b.txt`,
                        size: 1,
                    },
                    fileContent: 'B',
                },
            ]),
        ).rejects.toThrow('s3 upload failed');

        expect(deleteObject).toHaveBeenCalledTimes(1);
        expect(await entryAt(user, '/Documents/rollback-a.txt')).toBeNull();
        expect(await entryAt(user, '/Documents/rollback-b.txt')).toBeNull();

        uploadFromServer.mockRestore();
        deleteObject.mockRestore();
    });

    it("drops an overwrite's upload but never the file it replaces when cleaning up a failed batch", async () => {
        const existing = await writeFile(
            user,
            `${user.home}/Documents/keepme.txt`,
            'original',
        );
        const deleteObject = vi.spyOn(server.stores.s3Object, 'deleteObject');

        const prepared = await fs.prepareBatchWrites(user.userId, [
            {
                fileMetadata: {
                    path: `${user.home}/Documents/keepme.txt`,
                    size: 1,
                    overwrite: true,
                },
            },
        ]);
        const staged = prepared.items[0]!.objectKey;
        expect(staged).not.toBe(existing.uuid);
        await fs.cleanupPreparedBatchUploads(prepared, [
            {
                index: 0,
                objectKey: existing.uuid,
                uploadedSize: 1,
                contentHashSha256: null,
            },
        ]);
        expect(deleteObject).not.toHaveBeenCalled();

        await fs.cleanupPreparedBatchUploads(prepared, [
            {
                index: 0,
                objectKey: staged,
                uploadedSize: 1,
                contentHashSha256: null,
            },
        ]);
        expect(deleteObject).toHaveBeenCalledTimes(1);
        expect(deleteObject.mock.calls[0]?.[1]).toBe(staged);
        expect(await readBack(existing)).toBe('original');
        deleteObject.mockRestore();
    });

    it('drops the staged object of an item whose upload failed, since the store may hold it', async () => {
        const existing = await writeFile(
            user,
            `${user.home}/Documents/failed-keep.txt`,
            'original',
        );
        const deleteObject = vi.spyOn(server.stores.s3Object, 'deleteObject');
        const prepared = await fs.prepareBatchWrites(user.userId, [
            {
                fileMetadata: {
                    path: `${user.home}/Documents/failed-keep.txt`,
                    size: 1,
                    overwrite: true,
                },
            },
            {
                fileMetadata: {
                    path: `${user.home}/Documents/failed-new.txt`,
                    size: 1,
                },
            },
        ]);

        await fs.cleanupPreparedBatchUploads(prepared, [], [0, 1, 7]);

        expect(deleteObject.mock.calls.map(([, key]) => key).sort()).toEqual(
            prepared.items.map((item) => item.objectKey).sort(),
        );
        expect(await readBack(existing)).toBe('original');
        deleteObject.mockRestore();
    });

    it('leaves an overwritten file as it was when another item of the batch fails', async () => {
        const existing = await writeFile(
            user,
            `${user.home}/Documents/sibling-keep.txt`,
            'original',
        );
        const store = server.stores.s3Object;
        const upload = store.uploadFromServer.bind(store);
        vi.spyOn(store, 'uploadFromServer').mockImplementation(
            async (input, region) => {
                if (input.contentType === 'text/x-refused') {
                    throw new Error('s3 upload failed');
                }
                return upload(input, region);
            },
        );

        await expect(
            fs.batchWrites(user.userId, [
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/sibling-keep.txt`,
                        size: 11,
                        overwrite: true,
                    },
                    fileContent: 'replacement',
                },
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/sibling-fail.txt`,
                        size: 1,
                        contentType: 'text/x-refused',
                    },
                    fileContent: 'B',
                },
            ]),
        ).rejects.toThrow('s3 upload failed');
        vi.restoreAllMocks();

        const stored = (await entryAt(user, '/Documents/sibling-keep.txt'))!;
        expect(stored.uuid).toBe(existing.uuid);
        expect(stored.size).toBe(8);
        expect(await readBack(stored)).toBe('original');
    });

    it('keeps the rows a failed batch already wrote readable', async () => {
        const path = (name: string) => `${user.home}/Documents/${name}`;
        const prepared = await fs.prepareBatchWrites(user.userId, [
            { fileMetadata: { path: path('kept-a.txt'), size: 1 } },
            {
                fileMetadata: {
                    path: path('kept-b.txt'),
                    size: 1,
                    overwrite: true,
                },
            },
        ]);
        await fs.assertStorageAllowanceForPreparedBatch(prepared);
        const uploaded = await Promise.all(
            ['a', 'b'].map((fileContent, itemIndex) =>
                fs.uploadPreparedBatchItem({
                    preparedBatch: prepared,
                    itemIndex,
                    fileContent,
                }),
            ),
        );
        // Another writer creates kept-b first, and deletes it again while
        // this batch's bytes are moving onto its key.
        const winner = await writeFile(user, path('kept-b.txt'), 'w');
        const store = server.stores.s3Object;
        const copy = store.copyObjectOfAnySize.bind(store);
        vi.spyOn(store, 'copyObjectOfAnySize').mockImplementationOnce(
            async (...args) => {
                await fs.remove(user.userId, { entry: winner });
                return copy(...args);
            },
        );

        const error = await caught(() =>
            fs.finalizePreparedBatchWrites(prepared, uploaded),
        );
        vi.restoreAllMocks();

        expect(error.statusCode).toBe(409);
        const created = (await entryAt(user, '/Documents/kept-a.txt'))!;
        expect(await readBack(created)).toBe('a');
        await expect(
            store.headObjectSize(
                store.resolveBucket(winner.bucket),
                winner.uuid,
                store.resolveRegion(winner.bucketRegion),
            ),
        ).rejects.toThrow();
    });

    type WriteResult = Awaited<ReturnType<typeof server.clients.db.write>>;

    /** Runs the batch INSERT carrying `key` through `around`. */
    const aroundInsertOf = (
        key: string,
        around: (insert: () => Promise<WriteResult>) => Promise<WriteResult>,
    ) => {
        const db = server.clients.db;
        const write = (Object.getPrototypeOf(db) as typeof db).write;
        let ran = false;
        vi.spyOn(db, 'write').mockImplementation(async (sql, params) => {
            const insert = () => write.call(db, sql, params);
            if (
                ran ||
                !/INTO\s+`?fsentries`?/i.test(sql) ||
                !(params ?? []).includes(key)
            ) {
                return insert();
            }
            ran = true;
            return around(insert);
        });
    };

    const prepareAndUpload = async (
        items: Array<{ path: string; content: string; overwrite?: boolean }>,
    ) => {
        const prepared = await fs.prepareBatchWrites(
            user.userId,
            items.map(({ path, content, overwrite }) => ({
                fileMetadata: { path, size: content.length, overwrite },
            })),
        );
        await fs.assertStorageAllowanceForPreparedBatch(prepared);
        const uploaded = await Promise.all(
            items.map(({ content }, itemIndex) =>
                fs.uploadPreparedBatchItem({
                    preparedBatch: prepared,
                    itemIndex,
                    fileContent: content,
                }),
            ),
        );
        return { prepared, uploaded };
    };

    it('keeps the objects of rows a refused batch inserted', async () => {
        const path = (name: string) => `${user.home}/Documents/${name}`;
        const { prepared, uploaded } = await prepareAndUpload([
            { path: path('landed-a.txt'), content: 'a' },
            { path: path('landed-b.txt'), content: 'b' },
        ]);
        // b's row is gone again by the time the batch reads its rows back.
        const lost = uploaded[1]!.objectKey;
        aroundInsertOf(lost, async (insert) => {
            const written = await insert();
            await server.clients.db.write(
                'DELETE FROM fsentries WHERE uuid = ?',
                [lost],
            );
            return written;
        });

        const error = await caught(() =>
            fs.finalizePreparedBatchWrites(prepared, uploaded),
        );
        vi.restoreAllMocks();

        expect(error.statusCode).toBe(409);
        const created = (await entryAt(user, '/Documents/landed-a.txt'))!;
        expect(created.uuid).toBe(uploaded[0]!.objectKey);
        expect(await readBack(created)).toBe('a');
        const store = server.stores.s3Object;
        await expect(
            store.headObjectSize(
                store.resolveBucket(created.bucket),
                lost,
                store.resolveRegion(created.bucketRegion),
            ),
        ).rejects.toThrow();
    });

    it('checks a full signed batch a bounded number of objects at a time, in request order', async () => {
        const owner = await makeUser();
        const paths = Array.from(
            { length: 500 },
            (_, i) => `${owner.home}/Documents/bulk-${i}.txt`,
        );
        const started = await fs.batchStartUrlWrites(
            owner.userId,
            paths.map((path) => ({ fileMetadata: { path, size: 1 } })),
        );
        const s3 = server.stores.s3Object;
        for (const item of started) {
            await s3.uploadFromServer(
                {
                    bucket: s3.resolveBucket(null),
                    objectKey: item!.objectKey,
                    contentType: 'text/plain',
                    body: 'x',
                },
                s3.resolveRegion(null),
            );
        }

        const client = server.clients.s3.get(s3.resolveRegion(null));
        const original = client.send.bind(client);
        let inFlight = 0;
        let mostInFlight = 0;
        const send = vi.spyOn(client, 'send').mockImplementation((async (
            command: unknown,
        ) => {
            if (!(command instanceof HeadObjectCommand)) {
                return original(command as never);
            }
            inFlight++;
            mostInFlight = Math.max(mostInFlight, inFlight);
            try {
                return await original(command as never);
            } finally {
                inFlight--;
            }
        }) as never);
        let completed: Awaited<ReturnType<typeof fs.batchCompleteUrlWrite>>;
        try {
            completed = await fs.batchCompleteUrlWrite(
                owner.userId,
                started.map((item) => ({ uploadId: item!.sessionId })),
            );
        } finally {
            send.mockRestore();
        }

        expect(mostInFlight).toBe(BATCH_OBJECT_REQUEST_CONCURRENCY);
        expect(completed.map((item) => item.fsEntry.path)).toEqual(paths);
    }, 60_000);

    it('keeps the file a refused signed batch landed once the upload retries each item and aborts the rest', async () => {
        const landedPath = `${user.home}/Documents/signed-landed.txt`;
        const lostPath = `${user.home}/Documents/signed-lost.txt`;
        const started = await fs.batchStartUrlWrites(user.userId, [
            { fileMetadata: { path: landedPath, size: 6 } },
            { fileMetadata: { path: lostPath, size: 4 } },
        ]);
        await fetch(started[0]!.url!, { method: 'PUT', body: 'landed' });
        await fetch(started[1]!.url!, { method: 'PUT', body: 'lost' });
        const lost = started[1]!.objectKey;
        aroundInsertOf(lost, async (insert) => {
            await writeFile(user, lostPath, 'theirs');
            const written = await insert();
            await server.clients.db.write(
                'DELETE FROM fsentries WHERE uuid = ?',
                [lost],
            );
            return written;
        });

        const error = await caught(() =>
            fs.batchCompleteUrlWrite(
                user.userId,
                started.map((item) => ({ uploadId: item!.sessionId })),
            ),
        );
        vi.restoreAllMocks();
        expect(error.statusCode).toBe(409);

        const retried = await Promise.allSettled(
            started.map((item) =>
                fs.completeUrlWrite(user.userId, { uploadId: item!.sessionId }),
            ),
        );
        for (const [i, result] of retried.entries()) {
            if (result.status === 'rejected') {
                await fs.abortUrlWrite(user.userId, started[i]!.sessionId);
            }
        }

        const contentAt = async (path: string) => {
            const entry = await entryAt(user, path);
            return entry
                ? readBack(entry).catch((e: HttpError) => e.statusCode)
                : null;
        };
        expect({
            retried: retried.map((result) =>
                result.status === 'fulfilled'
                    ? 'completed'
                    : (result.reason as HttpError).statusCode,
            ),
            landed: await contentAt('/Documents/signed-landed.txt'),
            lost: await contentAt('/Documents/signed-lost.txt'),
        }).toEqual({
            retried: ['completed', 409],
            landed: 'landed',
            lost: 'theirs',
        });
    });

    it('keeps the file a refused signed batch landed when the upload aborts it without completing it', async () => {
        const landedPath = `${user.home}/Documents/signed-abort-landed.txt`;
        const lostPath = `${user.home}/Documents/signed-abort-lost.txt`;
        const started = await fs.batchStartUrlWrites(user.userId, [
            { fileMetadata: { path: landedPath, size: 6 } },
            { fileMetadata: { path: lostPath, size: 4 } },
        ]);
        await fetch(started[0]!.url!, { method: 'PUT', body: 'landed' });
        await fetch(started[1]!.url!, { method: 'PUT', body: 'lost' });
        const lost = started[1]!.objectKey;
        aroundInsertOf(lost, async (insert) => {
            await writeFile(user, lostPath, 'theirs');
            const written = await insert();
            await server.clients.db.write(
                'DELETE FROM fsentries WHERE uuid = ?',
                [lost],
            );
            return written;
        });
        const error = await caught(() =>
            fs.batchCompleteUrlWrite(
                user.userId,
                started.map((item) => ({ uploadId: item!.sessionId })),
            ),
        );
        vi.restoreAllMocks();
        expect(error.statusCode).toBe(409);

        for (const item of started) {
            await fs.abortUrlWrite(user.userId, item!.sessionId);
        }

        const landed = (await entryAt(
            user,
            '/Documents/signed-abort-landed.txt',
        ))!;
        expect(await readBack(landed)).toBe('landed');
        expect(
            await readBack(
                (await entryAt(user, '/Documents/signed-abort-lost.txt'))!,
            ),
        ).toBe('theirs');
    });

    it('refuses to take over a file another writer created in another bucket', async () => {
        const path = `${user.home}/Documents/remote-winner.txt`;
        const { prepared, uploaded } = await prepareAndUpload([
            { path, content: 'ours', overwrite: true },
        ]);
        const store = server.stores.s3Object;
        await server.clients.s3
            .get('eu-central-1')
            .send(new CreateBucketCommand({ Bucket: 'race-far-bucket' }));
        let winner: FSEntry | undefined;
        aroundInsertOf(uploaded[0]!.objectKey, async () => {
            winner = await writeFile(user, path, 'theirs');
            await store.uploadFromServer(
                {
                    bucket: 'race-far-bucket',
                    objectKey: winner.uuid,
                    contentType: 'text/plain',
                    body: 'theirs',
                },
                'eu-central-1',
            );
            await server.clients.db.write(
                'UPDATE fsentries SET bucket = ?, bucket_region = ? WHERE uuid = ?',
                ['race-far-bucket', 'eu-central-1', winner.uuid],
            );
            await server.stores.fsEntry.invalidateEntryCacheByUuid(winner.uuid);
            // The winner took the path, so this batch's insert is ignored.
            return { affectedRows: 0 } as WriteResult;
        });

        const error = await caught(() =>
            fs.finalizePreparedBatchWrites(prepared, uploaded),
        );
        vi.restoreAllMocks();

        expect(error.statusCode).toBe(409);
        const stored = await primaryEntry(winner!.uuid);
        expect(stored.bucket).toBe('race-far-bucket');
        expect(await readBack(stored)).toBe('theirs');
        await expect(
            store.headObjectSize(
                store.resolveBucket(prepared.items[0]!.normalizedInput.bucket),
                uploaded[0]!.objectKey,
                store.resolveRegion(
                    prepared.items[0]!.normalizedInput.bucketRegion,
                ),
            ),
        ).rejects.toThrow();
    });
});

describe('FSService signed (direct-to-S3) writes', () => {
    let user: TestUser;
    beforeAll(async () => {
        user = await makeUser();
    });

    const start = (path: string, over: Record<string, unknown> = {}) =>
        fs.startUrlWrite(user.userId, {
            fileMetadata: { path, size: 5, contentType: 'text/plain' },
            ...over,
        });

    it('issues a single-part upload session backed by a pending row', async () => {
        const response = await start(`${user.home}/Documents/signed.txt`);

        expect(response.uploadMode).toBe('single');
        expect(response.url).toContain(response.objectKey);
        expect(response.bucket).toBe('puter-local');
        expect(response.bucketRegion).toBe('us-west-2');
        expect(response.contentType).toBe('text/plain');

        const session = await server.stores.fsEntry.getPendingEntryBySessionId(
            response.sessionId,
        );
        expect(session).toMatchObject({
            userId: user.userId,
            targetPath: `${user.home}/Documents/signed.txt`,
            targetName: 'signed.txt',
            parentPath: `${user.home}/Documents`,
            status: 'pending',
            uploadMode: 'single',
            objectKey: response.objectKey,
        });
    });

    it('completes a signed upload and records the true uploaded size', async () => {
        const response = await start(`${user.home}/Documents/reconcile.txt`);
        // The client declared 5 bytes; PUT 11 through the presigned URL.
        const uploaded = await fetch(response.url!, {
            method: 'PUT',
            body: 'hello world',
            headers: { 'content-type': 'text/plain' },
        });
        expect(uploaded.ok).toBe(true);

        const completed = await fs.completeUrlWrite(user.userId, {
            uploadId: response.sessionId,
        });

        expect(completed.wasOverwrite).toBe(false);
        expect(completed.fsEntry.size).toBe(11);
        expect(await readBack(completed.fsEntry)).toBe('hello world');
    });

    it('refuses to complete a single upload whose object never arrived', async () => {
        const response = await start(`${user.home}/Documents/nobytes.txt`);
        const consoleWarn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);

        let error!: HttpError;
        const discards = await collectUploadDiscards(async () => {
            error = await caught(() =>
                fs.completeUrlWrite(user.userId, {
                    uploadId: response.sessionId,
                }),
            );
        });
        expect(discards).toEqual([
            { uuid: response.objectKey, sessionKey: response.objectKey },
        ]);
        expect(error.statusCode).toBe(400);
        expect(error.legacyCode).toBe('bad_request');
        expect(error.message).toBe('Upload content was not received');

        const session = await server.stores.fsEntry.getPendingEntryBySessionId(
            response.sessionId,
        );
        expect(session?.status).toBe('failed');
        expect(session?.failureReason).toBe('Upload content was not received');
        expect(await entryAt(user, '/Documents/nobytes.txt')).toBeNull();

        // Replaying the completion keeps answering the same way.
        const replayed = await caught(() =>
            fs.completeUrlWrite(user.userId, { uploadId: response.sessionId }),
        );
        expect(replayed.statusCode).toBe(400);
        expect(replayed.legacyCode).toBe('bad_request');

        consoleWarn.mockRestore();
    });

    it('keeps the declared size when the size check itself fails', async () => {
        const response = await start(`${user.home}/Documents/head-fails.txt`);
        // The object actually landed (11 bytes) but the confirming HEAD is
        // about to fail transiently — the declared 5 must survive, not 11.
        await fetch(response.url!, { method: 'PUT', body: 'hello world' });
        const headObject = vi
            .spyOn(server.stores.s3Object, 'headObject')
            .mockRejectedValueOnce(
                Object.assign(new Error('service unavailable'), {
                    name: 'Unknown',
                    $metadata: { httpStatusCode: 503 },
                }),
            );
        const consoleWarn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);

        const completed = await fs.completeUrlWrite(user.userId, {
            uploadId: response.sessionId,
        });
        expect(completed.fsEntry.size).toBe(5);

        headObject.mockRestore();
        consoleWarn.mockRestore();
    });

    it('completes a zero-byte upload that actually PUT empty content', async () => {
        const response = await fs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/zero.txt`,
                size: 0,
                contentType: 'text/plain',
            },
        });
        await fetch(response.url!, { method: 'PUT', body: '' });

        const completed = await fs.completeUrlWrite(user.userId, {
            uploadId: response.sessionId,
        });
        expect(completed.fsEntry.size).toBe(0);
        expect(await readBack(completed.fsEntry)).toBe('');
    });

    it('refuses a zero-byte upload with no PUT at all', async () => {
        const response = await fs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/zero-missing.txt`,
                size: 0,
                contentType: 'text/plain',
            },
        });
        const consoleWarn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);

        const error = await caught(() =>
            fs.completeUrlWrite(user.userId, { uploadId: response.sessionId }),
        );
        expect(error.statusCode).toBe(400);

        consoleWarn.mockRestore();
    });

    it('refuses to complete an overwrite that uploaded nothing', async () => {
        const path = `${user.home}/Documents/overwrite-lenient.txt`;
        const original = await writeFile(user, path, 'original');

        const response = await fs.startUrlWrite(user.userId, {
            fileMetadata: { path, size: 999, overwrite: true },
        });
        // Nothing was PUT, and the session's own key is empty.
        const error = await caught(() =>
            fs.completeUrlWrite(user.userId, { uploadId: response.sessionId }),
        );
        expect(error.statusCode).toBe(400);
        expect(await readBack(original)).toBe('original');
    });

    it('abort of an overwrite session leaves the live file readable', async () => {
        const path = `${user.home}/Documents/abort-overwrite.txt`;
        await writeFile(user, path, 'kept');

        const response = await fs.startUrlWrite(user.userId, {
            fileMetadata: { path, size: 40, overwrite: true },
        });
        await fetch(response.url!, { method: 'PUT', body: 'x'.repeat(40) });
        const deleteObject = vi.spyOn(server.stores.s3Object, 'deleteObject');

        await fs.abortUrlWrite(user.userId, response.sessionId);

        // The session's own key goes; the live one was never its to write.
        expect(deleteObject).toHaveBeenCalledWith(
            response.bucket,
            response.objectKey,
            response.bucketRegion,
        );
        const stillThere = await entryAt(
            user,
            '/Documents/abort-overwrite.txt',
        );
        expect(stillThere).not.toBeNull();
        expect(await readBack(stillThere!)).toBe('kept');
        const session = await server.stores.fsEntry.getPendingEntryBySessionId(
            response.sessionId,
        );
        expect(session?.status).toBe('aborted');

        deleteObject.mockRestore();
    });

    it('abort of an overwrite leaves the object under a touch-created target', async () => {
        const path = `${user.home}/Documents/touch-overwrite-abort.txt`;
        const touched = await fs.touch(user.userId, { path });

        const response = await fs.startUrlWrite(user.userId, {
            fileMetadata: { path, size: 40, overwrite: true },
        });
        // A key of its own, so the empty entry keeps whatever it had.
        expect(response.objectKey).not.toBe(touched.uuid);
        await fetch(response.url!, { method: 'PUT', body: 'x'.repeat(40) });
        const deleteObject = vi.spyOn(server.stores.s3Object, 'deleteObject');

        await fs.abortUrlWrite(user.userId, response.sessionId);

        expect(deleteObject).toHaveBeenCalledWith(
            response.bucket,
            response.objectKey,
            response.bucketRegion,
        );
        const stillThere = await entryAt(
            user,
            '/Documents/touch-overwrite-abort.txt',
        );
        expect(stillThere).not.toBeNull();
        expect(await readBack(stillThere!)).toBe('');

        deleteObject.mockRestore();
    });

    it('abort of an overwrite deletes its object whether or not the target remains', async () => {
        const path = `${user.home}/Documents/overwrite-target-gone.txt`;
        const original = await writeFile(user, path, 'original');

        const response = await fs.startUrlWrite(user.userId, {
            fileMetadata: { path, size: 40, overwrite: true },
        });
        await fetch(response.url!, { method: 'PUT', body: 'x'.repeat(40) });
        // Removed out from under the pending session, which changes nothing.
        await fs.remove(user.userId, { entry: original });
        const deleteObject = vi.spyOn(server.stores.s3Object, 'deleteObject');

        await fs.abortUrlWrite(user.userId, response.sessionId);

        expect(deleteObject).toHaveBeenCalledWith(
            response.bucket,
            response.objectKey,
            response.bucketRegion,
        );

        deleteObject.mockRestore();
    });

    it('abort after completion leaves the committed file readable and the session completed', async () => {
        const response = await start(
            `${user.home}/Documents/abort-after-complete.txt`,
        );
        await fetch(response.url!, { method: 'PUT', body: 'hello' });
        const completed = await fs.completeUrlWrite(user.userId, {
            uploadId: response.sessionId,
        });

        const deleteObject = vi.spyOn(server.stores.s3Object, 'deleteObject');
        await fs.abortUrlWrite(user.userId, response.sessionId);
        expect(deleteObject).not.toHaveBeenCalled();

        expect(await readBack(completed.fsEntry)).toBe('hello');
        const session = await server.stores.fsEntry.getPendingEntryBySessionId(
            response.sessionId,
        );
        expect(session?.status).toBe('completed');

        deleteObject.mockRestore();
    });

    it('creates a directory entry instead of an upload session', async () => {
        const response = await fs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/signed-dir`,
                size: 0,
                createMissingParents: true,
            },
            directory: true,
        });

        expect(response.sessionId).toBe('');
        expect(response.directoryCreated).toBe(true);
        expect(response.contentType).toBe('inode/directory');
        expect(response.fsEntry?.isDir).toBe(true);

        const again = await fs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/signed-dir`,
                size: 0,
                createMissingParents: true,
            },
            directory: true,
        });
        expect(again.directoryCreated).toBe(false);
        expect(again.objectKey).toBe(response.objectKey);
    });

    it('switches to multipart when the declared size exceeds the single-upload limit', async () => {
        const response = await fs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/big.bin`,
                size: fs.getMaxSingleUploadSize() * 2,
                contentType: 'application/octet-stream',
            },
        });

        expect(response.uploadMode).toBe('multipart');
        expect(response.multipartUploadId).toBeTruthy();
        expect(response.multipartPartCount).toBe(2);
        expect(response.multipartPartUrls).toHaveLength(2);

        await fs.abortUrlWrite(user.userId, response.sessionId);
    });

    it('keeps a zero-byte write single even when multipart is requested', async () => {
        // Multipart on a zero declared size is how a caller reaches for a part
        // URL carrying no size limit, against a quota check that saw nothing.
        const response = await fs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/empty.bin`,
                size: 0,
                contentType: 'application/octet-stream',
            },
            uploadMode: 'multipart',
        });

        expect(response.uploadMode).toBe('single');
        expect(response.multipartUploadId).toBeFalsy();
        expect(response.multipartPartUrls).toBeFalsy();

        await fs.abortUrlWrite(user.userId, response.sessionId);
    });

    it('aborts the multipart upload when the pending row cannot be written', async () => {
        const abort = vi.spyOn(server.stores.s3Object, 'abortMutipartUpload');
        const createPendingEntry = vi
            .spyOn(server.stores.fsEntry, 'createPendingEntry')
            .mockRejectedValueOnce(new Error('redis unavailable'));

        await expect(
            fs.startUrlWrite(user.userId, {
                fileMetadata: {
                    path: `${user.home}/Documents/orphan.bin`,
                    size: fs.getMaxSingleUploadSize() * 2,
                },
                uploadMode: 'multipart',
            }),
        ).rejects.toThrow('redis unavailable');
        expect(abort).toHaveBeenCalledTimes(1);

        createPendingEntry.mockRestore();
        abort.mockRestore();
    });

    it('rejects completion of an unknown, foreign, or already-consumed session', async () => {
        const unknown = await caught(() =>
            fs.completeUrlWrite(user.userId, { uploadId: 'nope' }),
        );
        expect(unknown.statusCode).toBe(404);

        const response = await start(`${user.home}/Documents/guarded.txt`);
        const foreign = await caught(() =>
            fs.completeUrlWrite(user.userId + 99_999, {
                uploadId: response.sessionId,
            }),
        );
        expect(foreign.statusCode).toBe(403);
        expect(foreign.legacyCode).toBe('forbidden');

        await fetch(response.url!, { method: 'PUT', body: '12345' });
        await fs.completeUrlWrite(user.userId, {
            uploadId: response.sessionId,
        });
        const replayed = await caught(() =>
            fs.completeUrlWrite(user.userId, { uploadId: response.sessionId }),
        );
        expect(replayed.statusCode).toBe(409);
        expect(replayed.message).toContain('status=completed');
    });

    it('fails an expired session and marks it failed', async () => {
        const response = await start(`${user.home}/Documents/expired.txt`);
        await expirePendingSession(response.sessionId);
        const markFailed = vi.spyOn(
            server.stores.fsEntry,
            'markPendingEntriesFailed',
        );

        const error = await caught(() =>
            fs.completeUrlWrite(user.userId, { uploadId: response.sessionId }),
        );

        expect(error.statusCode).toBe(400);
        expect(error.legacyCode).toBe('session_required');
        expect(markFailed).toHaveBeenCalledWith(
            [response.sessionId],
            'Upload session expired',
        );
        expect(await entryAt(user, '/Documents/expired.txt')).toBeNull();
        markFailed.mockRestore();
    });

    const objectSize = (response: SignedWriteResponse) =>
        server.stores.s3Object.headObjectSize(
            response.bucket,
            response.objectKey,
            response.bucketRegion,
        );

    it('deletes the uploaded object when the session has expired', async () => {
        const [single, first, second] = await Promise.all(
            ['one', 'two', 'three'].map((name) =>
                start(`${user.home}/Documents/expired-${name}.txt`),
            ),
        );
        for (const response of [single!, first!, second!]) {
            await fetch(response.url!, { method: 'PUT', body: '12345' });
            await expect(objectSize(response)).resolves.toBe(5);
            await expirePendingSession(response.sessionId);
        }

        await caught(() =>
            fs.completeUrlWrite(user.userId, { uploadId: single!.sessionId }),
        );
        await expect(objectSize(single!)).rejects.toBeTruthy();

        await caught(() =>
            fs.batchCompleteUrlWrite(user.userId, [
                { uploadId: first!.sessionId },
                { uploadId: second!.sessionId },
            ]),
        );
        await expect(objectSize(first!)).rejects.toBeTruthy();
        await expect(objectSize(second!)).rejects.toBeTruthy();
    });

    it('still finds a session that expired a while ago', async () => {
        const response = await start(`${user.home}/Documents/late.txt`);
        await fetch(response.url!, { method: 'PUT', body: '12345' });
        const now = vi
            .spyOn(Date, 'now')
            .mockReturnValue(response.expiresAt + 30 * 60 * 1000);
        let error!: HttpError;
        try {
            error = await caught(() =>
                fs.completeUrlWrite(user.userId, {
                    uploadId: response.sessionId,
                }),
            );
        } finally {
            now.mockRestore();
        }
        expect(error.legacyCode).toBe('session_required');
        await expect(objectSize(response)).rejects.toBeTruthy();
    });

    it('leaves the object and reservation of a session another completion got to', async () => {
        const response = await start(`${user.home}/Documents/expired-won.txt`);
        await expirePendingSession(response.sessionId);
        const markFailed = vi
            .spyOn(server.stores.fsEntry, 'markPendingEntriesFailed')
            .mockResolvedValueOnce(new Set());
        const deleteObject = vi.spyOn(server.stores.s3Object, 'deleteObject');
        const release = vi.spyOn(server.stores.uploadReservation, 'release');
        try {
            await caught(() =>
                fs.completeUrlWrite(user.userId, {
                    uploadId: response.sessionId,
                }),
            );
            expect(deleteObject).not.toHaveBeenCalled();
            expect(release).not.toHaveBeenCalled();
        } finally {
            release.mockRestore();
            deleteObject.mockRestore();
            markFailed.mockRestore();
        }
    });

    it('answers an expired session the same when its object cannot be deleted', async () => {
        const response = await start(`${user.home}/Documents/expired-stuck.txt`);
        await expirePendingSession(response.sessionId);
        const deleteObject = vi
            .spyOn(server.stores.s3Object, 'deleteObject')
            .mockRejectedValueOnce(new Error('storage down'));
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const error = await caught(() =>
                fs.completeUrlWrite(user.userId, {
                    uploadId: response.sessionId,
                }),
            );
            expect(error.legacyCode).toBe('session_required');
            expect(deleteObject).toHaveBeenCalledTimes(1);
        } finally {
            logged.mockRestore();
            deleteObject.mockRestore();
        }
    });

    it('requires parts to complete a multipart session and marks it failed', async () => {
        const response = await fs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/mp-noparts.bin`,
                size: fs.getMaxSingleUploadSize() * 2,
            },
            uploadMode: 'multipart',
        });

        const error = await caught(() =>
            fs.completeUrlWrite(user.userId, { uploadId: response.sessionId }),
        );
        expect(error.statusCode).toBe(400);
        expect(error.message).toBe(
            'Multipart upload completion requires parts',
        );
        expect(
            (
                await server.stores.fsEntry.getPendingEntryBySessionId(
                    response.sessionId,
                )
            )?.status,
        ).toBe('failed');

        await server.stores.s3Object.abortMutipartUpload(
            response.multipartUploadId!,
            response.bucketRegion,
            response.bucket,
            response.objectKey,
        );
    });

    it('aborts a session, deleting the staged object and marking it aborted', async () => {
        const response = await start(`${user.home}/Documents/aborted.txt`);
        await fetch(response.url!, { method: 'PUT', body: 'staged' });
        const deleteObject = vi.spyOn(server.stores.s3Object, 'deleteObject');

        await fs.abortUrlWrite(user.userId, response.sessionId);

        expect(deleteObject).toHaveBeenCalledWith(
            response.bucket,
            response.objectKey,
            response.bucketRegion,
        );
        expect(
            (
                await server.stores.fsEntry.getPendingEntryBySessionId(
                    response.sessionId,
                )
            )?.status,
        ).toBe('aborted');
        deleteObject.mockRestore();
    });

    // The PUT never reaches Puter, so the completion is what puts it in place.
    describe('an overwrite is staged until its completion is accepted', () => {
        const liveSize = async (entry: FSEntry) =>
            server.stores.s3Object.headObjectSize(
                entry.bucket!,
                entry.uuid,
                entry.bucketRegion!,
            );

        it('signs against a key of its own, not the live one', async () => {
            const existing = await writeFile(
                user,
                `${user.home}/Documents/staged-key.txt`,
                'OLD-CONTENT',
            );
            const started = await start(
                `${user.home}/Documents/staged-key.txt`,
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/staged-key.txt`,
                        size: 3,
                        overwrite: true,
                    },
                },
            );

            expect(started.objectKey).not.toBe(existing.uuid);
            expect(started.url).not.toContain(existing.uuid);

            await fs.abortUrlWrite(user.userId, started.sessionId);
        });

        it('leaves the live object alone until the upload is completed', async () => {
            const path = `${user.home}/Documents/staged-live.txt`;
            const existing = await writeFile(user, path, 'OLD-CONTENT');
            expect(await liveSize(existing)).toBe(11);

            const started = await start(path, {
                fileMetadata: { path, size: 3, overwrite: true },
            });
            await fetch(started.url!, { method: 'PUT', body: 'NEW' });

            // The bytes are in the store, and the owner's file is untouched.
            expect(await liveSize(existing)).toBe(11);

            await fs.completeUrlWrite(user.userId, {
                uploadId: started.sessionId,
            });

            expect(await liveSize(existing)).toBe(3);
        });

        it('keeps the entry uuid, so what was granted on it still is', async () => {
            const path = `${user.home}/Documents/staged-uuid.txt`;
            const existing = await writeFile(user, path, 'OLD-CONTENT');

            const started = await start(path, {
                fileMetadata: { path, size: 3, overwrite: true },
            });
            await fetch(started.url!, { method: 'PUT', body: 'NEW' });
            const completed = await fs.completeUrlWrite(user.userId, {
                uploadId: started.sessionId,
            });

            expect(completed.wasOverwrite).toBe(true);
            expect(completed.fsEntry.uuid).toBe(existing.uuid);
        });

        it('stages a batch-signed overwrite too, which is the path the SDK takes', async () => {
            const path = `${user.home}/Documents/staged-batch.txt`;
            const existing = await writeFile(user, path, 'OLD-CONTENT');
            expect(await liveSize(existing)).toBe(11);

            const [started] = await fs.batchStartUrlWrites(user.userId, [
                { fileMetadata: { path, size: 3, overwrite: true } },
            ]);
            expect(started!.objectKey).not.toBe(existing.uuid);
            expect(started!.entryUid).toBe(existing.uuid);

            await fetch(started!.url!, { method: 'PUT', body: 'NEW' });
            expect(await liveSize(existing)).toBe(11);

            const copy = vi.spyOn(
                server.stores.s3Object,
                'copyObjectOfAnySize',
            );
            await fs.batchCompleteUrlWrite(user.userId, [
                { uploadId: started!.sessionId },
            ]);
            expect(await liveSize(existing)).toBe(3);
            expect(
                copy.mock.calls.map(([, , , how]) => how?.partsAtOnce),
            ).toEqual([undefined]);
            copy.mockRestore();
        });

        it('records the size of bytes promoted onto a file that moved during the promote', async () => {
            const path = `${user.home}/Documents/staged-drift.txt`;
            const existing = await writeFile(user, path, 'OLD-CONTENT');
            const away = await fs.mkdir(user.userId, {
                path: `${user.home}/Documents/staged-drift-away`,
            });
            const started = await start(path, {
                fileMetadata: { path, size: 3, overwrite: true },
            });
            await fetch(started.url!, { method: 'PUT', body: 'NEW' });
            const store = server.stores.s3Object;
            const copy = store.copyObjectOfAnySize.bind(store);
            vi.spyOn(store, 'copyObjectOfAnySize').mockImplementationOnce(
                async (...args) => {
                    await fs.move(user.userId, {
                        source: existing,
                        destinationParent: away,
                    });
                    return copy(...args);
                },
            );

            const error = await caught(() =>
                fs.completeUrlWrite(user.userId, {
                    uploadId: started.sessionId,
                }),
            );
            vi.restoreAllMocks();

            expect(error.statusCode).toBe(409);
            const moved = await primaryEntry(existing.uuid);
            expect(await readBack(moved)).toBe('NEW');
            expect(moved.size).toBe(3);
        });

        it('records the size of bytes promoted onto a file renamed and replaced during the promote', async () => {
            const path = `${user.home}/Documents/staged-swap.txt`;
            const existing = await writeFile(user, path, 'OLD-CONTENT');
            const started = await start(path, {
                fileMetadata: { path, size: 3, overwrite: true },
            });
            await fetch(started.url!, { method: 'PUT', body: 'NEW' });
            const store = server.stores.s3Object;
            const copy = store.copyObjectOfAnySize.bind(store);
            let replacement: FSEntry | undefined;
            vi.spyOn(store, 'copyObjectOfAnySize').mockImplementationOnce(
                async (...args) => {
                    await fs.move(user.userId, {
                        source: existing,
                        destinationParent: (await entryAt(user, '/Documents'))!,
                        newName: 'staged-swap-old.txt',
                    });
                    replacement = await writeFile(user, path, 'OTHER');
                    return copy(...args);
                },
            );

            const error = await caught(() =>
                fs.completeUrlWrite(user.userId, {
                    uploadId: started.sessionId,
                }),
            );
            vi.restoreAllMocks();

            expect(error.statusCode).toBe(409);
            const renamed = await primaryEntry(existing.uuid);
            expect(await readBack(renamed)).toBe('NEW');
            expect(renamed.size).toBe(3);
            expect(await readBack(await primaryEntry(replacement!.uuid))).toBe(
                'OTHER',
            );
        });

        it('records the size of a batch overwrite promoted beside one that was refused', async () => {
            const keptPath = `${user.home}/Documents/staged-pair-a.txt`;
            const movedPath = `${user.home}/Documents/staged-pair-b.txt`;
            const kept = await writeFile(user, keptPath, 'OLD-CONTENT');
            const moving = await writeFile(user, movedPath, 'OLD-CONTENT');
            const away = await fs.mkdir(user.userId, {
                path: `${user.home}/Documents/staged-pair-away`,
            });

            const started = await fs.batchStartUrlWrites(user.userId, [
                { fileMetadata: { path: keptPath, size: 3, overwrite: true } },
                { fileMetadata: { path: movedPath, size: 4, overwrite: true } },
            ]);
            await fetch(started[0]!.url!, { method: 'PUT', body: 'NEW' });
            await fetch(started[1]!.url!, { method: 'PUT', body: 'NEW!' });
            await fs.move(user.userId, {
                source: moving,
                destinationParent: away,
            });

            const error = await caught(() =>
                fs.batchCompleteUrlWrite(
                    user.userId,
                    started.map((item) => ({ uploadId: item!.sessionId })),
                ),
            );

            expect(error.statusCode).toBe(409);
            const stored = await primaryEntry(kept.uuid);
            expect(stored.size).toBe(Buffer.byteLength(await readBack(stored)));
            expect(await readBack(await primaryEntry(moving.uuid))).toBe(
                'OLD-CONTENT',
            );
        });

        it('spends only a promoted session when its row write is refused', async () => {
            const path = `${user.home}/Documents/staged-batch-moved.txt`;
            const freshPath = `${user.home}/Documents/staged-batch-fresh.txt`;
            const existing = await writeFile(user, path, 'OLD-CONTENT');
            const started = await fs.batchStartUrlWrites(user.userId, [
                { fileMetadata: { path, size: 3, overwrite: true } },
                { fileMetadata: { path: freshPath, size: 5 } },
            ]);
            await fetch(started[0]!.url!, { method: 'PUT', body: 'NEW' });
            await fetch(started[1]!.url!, { method: 'PUT', body: 'FRESH' });
            const store = server.stores.s3Object;
            const copy = store.copyObjectOfAnySize.bind(store);
            vi.spyOn(store, 'copyObjectOfAnySize').mockImplementationOnce(
                async (...args) => {
                    await fs.move(user.userId, {
                        source: existing,
                        destinationParent: (await entryAt(user, '/Documents'))!,
                        newName: 'staged-batch-moved-away.txt',
                    });
                    return copy(...args);
                },
            );

            const error = await caught(() =>
                fs.batchCompleteUrlWrite(
                    user.userId,
                    started.map((item) => ({ uploadId: item!.sessionId })),
                ),
            );
            vi.restoreAllMocks();

            expect(error.statusCode).toBe(409);
            const statusOf = async (sessionId: string) =>
                (
                    await server.stores.fsEntry.getPendingEntryBySessionId(
                        sessionId,
                    )
                )?.status;
            expect(await statusOf(started[0]!.sessionId)).toBe('failed');
            expect(await statusOf(started[1]!.sessionId)).toBe('pending');
            const moved = await primaryEntry(existing.uuid);
            expect(moved.size).toBe(Buffer.byteLength(await readBack(moved)));

            const [retried] = await fs.batchCompleteUrlWrite(user.userId, [
                { uploadId: started[1]!.sessionId },
            ]);
            expect(await readBack(retried!.fsEntry)).toBe('FRESH');
        });

        it('aborting a batch-signed overwrite leaves the live object alone', async () => {
            const path = `${user.home}/Documents/staged-batch-abort.txt`;
            const existing = await writeFile(user, path, 'OLD-CONTENT');

            const [started] = await fs.batchStartUrlWrites(user.userId, [
                { fileMetadata: { path, size: 3, overwrite: true } },
            ]);
            await fetch(started!.url!, { method: 'PUT', body: 'NEW' });
            await fs.abortUrlWrite(user.userId, started!.sessionId);

            expect(await liveSize(existing)).toBe(11);
        });

        it('refuses to land on a target that moved after the url was signed', async () => {
            const path = `${user.home}/Documents/staged-moved.txt`;
            const existing = await writeFile(user, path, 'OLD-CONTENT');

            const started = await start(path, {
                fileMetadata: { path, size: 3, overwrite: true },
            });
            await fetch(started.url!, { method: 'PUT', body: 'NEW' });

            const documents = await entryAt(user, '/Documents');
            await fs.move(user.userId, {
                source: existing,
                destinationParent: documents!,
                newName: 'staged-moved-elsewhere.txt',
            });

            const error = await caught(() =>
                fs.completeUrlWrite(user.userId, {
                    uploadId: started.sessionId,
                }),
            );
            expect(error.statusCode).toBe(409);
            expect(await liveSize(existing)).toBe(11);
        });

        it('drops the staged object when the upload is abandoned', async () => {
            const path = `${user.home}/Documents/staged-abort.txt`;
            const existing = await writeFile(user, path, 'OLD-CONTENT');

            const started = await start(path, {
                fileMetadata: { path, size: 3, overwrite: true },
            });
            await fetch(started.url!, { method: 'PUT', body: 'NEW' });
            await fs.abortUrlWrite(user.userId, started.sessionId);

            // The staged bytes go, and the file they were aimed at stays.
            await expect(
                server.stores.s3Object.headObjectSize(
                    existing.bucket!,
                    started.objectKey!,
                    existing.bucketRegion!,
                ),
            ).rejects.toMatchObject({ name: 'NotFound' });
            expect(await liveSize(existing)).toBe(11);
        });
    });

    it('discards the thumbnail of an aborted session', async () => {
        const response = await start(`${user.home}/Documents/abort-thumb.txt`);
        const discards = await collectUploadDiscards(() =>
            fs.abortUrlWrite(user.userId, response.sessionId),
        );
        expect(discards).toEqual([
            { uuid: response.objectKey, sessionKey: response.objectKey },
        ]);
    });

    it('keeps the thumbnail when a completion commits after the abort read the session', async () => {
        const response = await start(`${user.home}/Documents/abort-race.txt`);
        const stale = await server.stores.fsEntry.getPendingEntryBySessionId(
            response.sessionId,
        );
        await fetch(response.url!, { method: 'PUT', body: '12345' });
        await fs.completeUrlWrite(user.userId, {
            uploadId: response.sessionId,
        });
        const read = vi
            .spyOn(server.stores.fsEntry, 'getPendingEntryBySessionId')
            .mockResolvedValueOnce(stale);

        const discards = await collectUploadDiscards(() =>
            fs.abortUrlWrite(user.userId, response.sessionId),
        );
        read.mockRestore();

        expect(discards).toEqual([]);
        const session = await server.stores.fsEntry.getPendingEntryBySessionId(
            response.sessionId,
        );
        expect(session?.status).toBe('completed');
        expect(
            await readBack((await entryAt(user, '/Documents/abort-race.txt'))!),
        ).toBe('12345');
    });

    it('ignores an abort for an unknown session and refuses a foreign one', async () => {
        await expect(
            fs.abortUrlWrite(user.userId, 'no-such-session'),
        ).resolves.toBeUndefined();

        const response = await start(`${user.home}/Documents/foreign.txt`);
        const error = await caught(() =>
            fs.abortUrlWrite(user.userId + 99_999, response.sessionId),
        );
        expect(error.statusCode).toBe(403);
    });
});

describe('FSService multipart part signing', () => {
    let user: TestUser;
    let sessionId: string;
    let objectKey: string;
    let multipartUploadId: string;

    beforeAll(async () => {
        user = await makeUser();
        const response = await fs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/parts.bin`,
                size: fs.getMaxSingleUploadSize() * 3,
            },
            uploadMode: 'multipart',
        });
        sessionId = response.sessionId;
        objectKey = response.objectKey;
        multipartUploadId = response.multipartUploadId!;
    });

    afterAll(async () => {
        await server.stores.s3Object
            .abortMutipartUpload(
                multipartUploadId,
                'us-west-2',
                'puter-local',
                objectKey,
            )
            .catch(() => undefined);
    });

    it('signs the requested unique part numbers', async () => {
        const response = await fs.signMultipartParts(user.userId, {
            uploadId: sessionId,
            partNumbers: [1, 2, 2],
        });

        expect(response.multipartPartUrls.map((p) => p.partNumber)).toEqual([
            1, 2,
        ]);
        expect(response.multipartUploadId).toBe(multipartUploadId);
        expect(response.objectKey).toBe(objectKey);
        expect(response.expiresAt).toBeGreaterThan(Date.now());
    });

    it.each([
        [
            'a missing uploadId',
            { uploadId: '', partNumbers: [1] },
            'Missing uploadId',
        ],
        [
            'an empty part list',
            { uploadId: 'x', partNumbers: [] },
            'Missing partNumbers',
        ],
        [
            'a non-array part list',
            { uploadId: 'x', partNumbers: null },
            'Missing partNumbers',
        ],
    ])('rejects %s', async (_label, request, message) => {
        const error = await caught(() =>
            fs.signMultipartParts(
                user.userId,
                request as Parameters<FSService['signMultipartParts']>[1],
            ),
        );
        expect(error.statusCode).toBe(400);
        expect(error.message).toBe(message);
    });

    it.each([[0], [-1], [1.5]])(
        'rejects the invalid part number %s',
        async (partNumber) => {
            const error = await caught(() =>
                fs.signMultipartParts(user.userId, {
                    uploadId: sessionId,
                    partNumbers: [partNumber],
                }),
            );
            expect(error.statusCode).toBe(400);
            expect(error.message).toBe('Invalid partNumbers');
        },
    );

    it('rejects a part number beyond the session part count', async () => {
        const error = await caught(() =>
            fs.signMultipartParts(user.userId, {
                uploadId: sessionId,
                partNumbers: [99],
            }),
        );
        expect(error.statusCode).toBe(400);
        expect(error.message).toBe('Part number exceeds multipart part count');
    });

    it('rejects an unknown session and a session owned by someone else', async () => {
        const unknown = await caught(() =>
            fs.signMultipartParts(user.userId, {
                uploadId: 'nope',
                partNumbers: [1],
            }),
        );
        expect(unknown.statusCode).toBe(404);

        const foreign = await caught(() =>
            fs.signMultipartParts(user.userId + 99_999, {
                uploadId: sessionId,
                partNumbers: [1],
            }),
        );
        expect(foreign.statusCode).toBe(403);
    });

    it('rejects a single-part session', async () => {
        const single = await fs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/single-parts.txt`,
                size: 4,
            },
        });
        const error = await caught(() =>
            fs.signMultipartParts(user.userId, {
                uploadId: single.sessionId,
                partNumbers: [1],
            }),
        );
        expect(error.statusCode).toBe(400);
        expect(error.message).toBe('Upload session is not multipart');
    });

    it('rejects and fails an expired session', async () => {
        const response = await fs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/parts-expired.bin`,
                size: fs.getMaxSingleUploadSize() * 2,
            },
            uploadMode: 'multipart',
        });
        await expirePendingSession(response.sessionId);
        const markFailed = vi.spyOn(
            server.stores.fsEntry,
            'markPendingEntriesFailed',
        );
        const abortUpload = vi.spyOn(
            server.stores.s3Object,
            'abortMutipartUpload',
        );

        let error!: HttpError;
        const discards = await collectUploadDiscards(async () => {
            error = await caught(() =>
                fs.signMultipartParts(user.userId, {
                    uploadId: response.sessionId,
                    partNumbers: [1],
                }),
            );
        });

        expect(error.statusCode).toBe(400);
        expect(error.legacyCode).toBe('session_required');
        expect(discards).toEqual([
            { uuid: response.objectKey, sessionKey: response.objectKey },
        ]);
        expect(markFailed).toHaveBeenCalledWith(
            [response.sessionId],
            'Upload session expired',
        );
        markFailed.mockRestore();
        expect(abortUpload).toHaveBeenCalledWith(
            response.multipartUploadId,
            response.bucketRegion,
            response.bucket,
            response.objectKey,
        );
        abortUpload.mockRestore();
    });
});

describe('FSService batch signed writes', () => {
    let user: TestUser;
    beforeAll(async () => {
        user = await makeUser();
    });

    it('returns nothing for an empty batch', async () => {
        await expect(fs.batchStartUrlWrites(user.userId, [])).resolves.toEqual(
            [],
        );
        await expect(
            fs.batchCompleteUrlWrite(user.userId, []),
        ).resolves.toEqual([]);
    });

    it('mixes directory and file requests and preserves request order', async () => {
        const responses = await fs.batchStartUrlWrites(user.userId, [
            {
                fileMetadata: {
                    path: `${user.home}/Documents/bsw-dir`,
                    size: 0,
                    createMissingParents: true,
                },
                directory: true,
            },
            {
                fileMetadata: {
                    path: `${user.home}/Documents/bsw-file.txt`,
                    size: 3,
                    contentType: 'text/plain',
                },
            },
        ]);

        expect(responses[0]?.contentType).toBe('inode/directory');
        expect(responses[0]?.directoryCreated).toBe(true);
        expect(responses[1]?.url).toBeTruthy();
        expect(responses[1]?.sessionId).toBeTruthy();
    });

    it('rejects two directory requests for the same path', async () => {
        const error = await caught(() =>
            fs.batchStartUrlWrites(user.userId, [
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/dupdir`,
                        size: 0,
                        createMissingParents: true,
                    },
                    directory: true,
                },
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/dupdir`,
                        size: 0,
                        createMissingParents: true,
                    },
                    directory: true,
                },
            ]),
        );
        expect(error.statusCode).toBe(409);
        expect(error.message).toContain('duplicate target path');
    });

    it('reports the directories it had to create along the way', async () => {
        const result = await fs.batchStartUrlWritesWithCreatedDirectories(
            user.userId,
            [
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/auto/created/f.txt`,
                        size: 1,
                        createMissingParents: true,
                    },
                },
            ],
        );

        expect(
            result.createdDirectoryEntries.map((entry) => entry.path).sort(),
        ).toEqual([
            `${user.home}/Documents/auto`,
            `${user.home}/Documents/auto/created`,
        ]);
    });

    // File targets are resolved before the batch's directories exist.
    it('refuses a file where the same batch creates a directory', async () => {
        const error = await caught(() =>
            fs.batchStartUrlWrites(user.userId, [
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/clash/inner`,
                        size: 0,
                        createMissingParents: true,
                    },
                    directory: true,
                },
                {
                    fileMetadata: {
                        path: `${user.home}/Documents/clash`,
                        size: 1,
                        overwrite: true,
                    },
                },
            ]),
        );
        expect(error.statusCode).toBe(409);
        expect(error.legacyCode).toBe('cannot_overwrite_a_directory');
    });

    it('dedupes a file past a directory the same batch creates', async () => {
        const responses = await fs.batchStartUrlWrites(user.userId, [
            {
                fileMetadata: {
                    path: `${user.home}/Documents/clash-dd`,
                    size: 0,
                    createMissingParents: true,
                },
                directory: true,
            },
            {
                fileMetadata: {
                    path: `${user.home}/Documents/clash-dd`,
                    size: 1,
                    dedupeName: true,
                },
            },
        ]);

        const [session] = await fs.getUploadSessions(user.userId, [
            responses[1]!.sessionId,
        ]);
        expect(session?.targetPath).toBe(`${user.home}/Documents/clash-dd (1)`);
    });

    it('completes a batch of sessions and rejects duplicate upload ids', async () => {
        const responses = await fs.batchStartUrlWrites(user.userId, [
            {
                fileMetadata: {
                    path: `${user.home}/Documents/bc-1.txt`,
                    size: 2,
                },
            },
            {
                fileMetadata: {
                    path: `${user.home}/Documents/bc-2.txt`,
                    size: 2,
                },
            },
        ]);
        await fetch(responses[0]!.url!, { method: 'PUT', body: 'ab' });
        await fetch(responses[1]!.url!, { method: 'PUT', body: 'cdef' });

        const duplicate = await caught(() =>
            fs.batchCompleteUrlWrite(user.userId, [
                { uploadId: responses[0]!.sessionId },
                { uploadId: responses[0]!.sessionId },
            ]),
        );
        expect(duplicate.statusCode).toBe(409);
        expect(duplicate.message).toContain('duplicate upload session ids');

        const completed = await fs.batchCompleteUrlWrite(user.userId, [
            { uploadId: responses[0]!.sessionId },
            { uploadId: responses[1]!.sessionId },
        ]);
        expect(completed.map((result) => result.fsEntry.size)).toEqual([2, 4]);
        expect(completed.map((result) => result.fsEntry.path)).toEqual([
            `${user.home}/Documents/bc-1.txt`,
            `${user.home}/Documents/bc-2.txt`,
        ]);
    });

    it('rejects a batch containing an unknown, foreign or consumed session', async () => {
        const unknown = await caught(() =>
            fs.batchCompleteUrlWrite(user.userId, [{ uploadId: 'nope' }]),
        );
        expect(unknown.statusCode).toBe(404);

        const response = await fs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/bc-guard.txt`,
                size: 1,
            },
        });
        const foreign = await caught(() =>
            fs.batchCompleteUrlWrite(user.userId + 99_999, [
                { uploadId: response.sessionId },
            ]),
        );
        expect(foreign.statusCode).toBe(403);

        await fetch(response.url!, { method: 'PUT', body: 'x' });
        await fs.batchCompleteUrlWrite(user.userId, [
            { uploadId: response.sessionId },
        ]);
        const replayed = await caught(() =>
            fs.batchCompleteUrlWrite(user.userId, [
                { uploadId: response.sessionId },
            ]),
        );
        expect(replayed.statusCode).toBe(409);
    });

    it('marks every expired session in the batch failed', async () => {
        const response = await fs.startUrlWrite(user.userId, {
            fileMetadata: {
                path: `${user.home}/Documents/bc-expired.txt`,
                size: 1,
            },
        });
        await expirePendingSession(response.sessionId);
        const markFailed = vi.spyOn(
            server.stores.fsEntry,
            'markPendingEntriesFailed',
        );

        const error = await caught(() =>
            fs.batchCompleteUrlWrite(user.userId, [
                { uploadId: response.sessionId },
            ]),
        );

        expect(error.statusCode).toBe(400);
        expect(error.legacyCode).toBe('session_required');
        expect(markFailed).toHaveBeenCalledWith(
            [response.sessionId],
            'Upload session expired',
        );
        markFailed.mockRestore();
    });

    it('fails the whole batch and marks the session failed when a multipart completion has no parts', async () => {
        const responses = await fs.batchStartUrlWrites(user.userId, [
            {
                fileMetadata: {
                    path: `${user.home}/Documents/bc-mp.bin`,
                    size: fs.getMaxSingleUploadSize() * 2,
                },
                uploadMode: 'multipart',
            },
        ]);

        let error!: HttpError;
        const discards = await collectUploadDiscards(async () => {
            error = await caught(() =>
                fs.batchCompleteUrlWrite(user.userId, [
                    { uploadId: responses[0]!.sessionId },
                ]),
            );
        });
        expect(error.statusCode).toBe(400);
        expect(error.message).toBe(
            'Multipart upload completion requires parts',
        );
        expect(discards).toEqual([
            {
                uuid: responses[0]!.objectKey,
                sessionKey: responses[0]!.objectKey,
            },
        ]);
        expect(
            (
                await server.stores.fsEntry.getPendingEntryBySessionId(
                    responses[0]!.sessionId,
                )
            )?.status,
        ).toBe('failed');

        await server.stores.s3Object
            .abortMutipartUpload(
                responses[0]!.multipartUploadId!,
                responses[0]!.bucketRegion,
                responses[0]!.bucket,
                responses[0]!.objectKey,
            )
            .catch(() => undefined);
    });

    it('refuses a batch with an unreceived item, failing only that item', async () => {
        const responses = await fs.batchStartUrlWrites(user.userId, [
            {
                fileMetadata: {
                    path: `${user.home}/Documents/bc-recv-a.txt`,
                    size: 2,
                },
            },
            {
                fileMetadata: {
                    path: `${user.home}/Documents/bc-recv-b.txt`,
                    size: 2,
                },
            },
        ]);
        await fetch(responses[0]!.url!, { method: 'PUT', body: 'ab' });
        // No PUT for responses[1] — its object never arrives.
        const consoleWarn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);

        let error!: HttpError;
        const discards = await collectUploadDiscards(async () => {
            error = await caught(() =>
                fs.batchCompleteUrlWrite(user.userId, [
                    { uploadId: responses[0]!.sessionId },
                    { uploadId: responses[1]!.sessionId },
                ]),
            );
        });
        expect(error.statusCode).toBe(400);
        expect(discards).toEqual([
            {
                uuid: responses[1]!.objectKey,
                sessionKey: responses[1]!.objectKey,
            },
        ]);

        const sessionA = await server.stores.fsEntry.getPendingEntryBySessionId(
            responses[0]!.sessionId,
        );
        const sessionB = await server.stores.fsEntry.getPendingEntryBySessionId(
            responses[1]!.sessionId,
        );
        expect(sessionA?.status).toBe('pending');
        expect(sessionB?.status).toBe('failed');
        expect(sessionB?.failureReason).toBe('Upload content was not received');
        expect(await entryAt(user, '/Documents/bc-recv-a.txt')).toBeNull();
        expect(await entryAt(user, '/Documents/bc-recv-b.txt')).toBeNull();

        // The untouched sibling can still be completed on its own.
        const completedA = await fs.completeUrlWrite(user.userId, {
            uploadId: responses[0]!.sessionId,
        });
        expect(completedA.fsEntry.size).toBe(2);

        const stillRefusedB = await caught(() =>
            fs.completeUrlWrite(user.userId, {
                uploadId: responses[1]!.sessionId,
            }),
        );
        expect(stillRefusedB.statusCode).toBe(400);

        consoleWarn.mockRestore();
    });

    const startOverwriteAndNew = async (name: string) => {
        const livePath = `${user.home}/Documents/${name}-live.txt`;
        const existing = await writeFile(user, livePath, 'OLD');
        const [overwrite, fresh] = await fs.batchStartUrlWrites(user.userId, [
            { fileMetadata: { path: livePath, size: 3, overwrite: true } },
            {
                fileMetadata: {
                    path: `${user.home}/Documents/${name}-new.txt`,
                    size: 3,
                },
            },
        ]);
        await fetch(overwrite!.url!, { method: 'PUT', body: 'NEW' });
        await fetch(fresh!.url!, { method: 'PUT', body: 'abc' });
        return { existing, overwrite: overwrite!, fresh: fresh! };
    };

    it('discards every session thumbnail when a staged overwrite cannot be promoted', async () => {
        const { existing, overwrite, fresh } =
            await startOverwriteAndNew('bc-promote');
        const documents = await entryAt(user, '/Documents');
        await fs.move(user.userId, {
            source: existing,
            destinationParent: documents!,
            newName: 'bc-promote-moved.txt',
        });

        let error!: HttpError;
        const discards = await collectUploadDiscards(async () => {
            error = await caught(() =>
                fs.batchCompleteUrlWrite(user.userId, [
                    { uploadId: overwrite.sessionId },
                    { uploadId: fresh.sessionId },
                ]),
            );
        });
        expect(error.statusCode).toBe(409);
        expect(discards).toEqual([
            { uuid: existing.uuid, sessionKey: overwrite.objectKey },
            { uuid: fresh.objectKey, sessionKey: fresh.objectKey },
        ]);
    });

    it('discards only the spent sessions when the batch completion write fails', async () => {
        const { existing, overwrite, fresh } =
            await startOverwriteAndNew('bc-spent');
        const complete = vi
            .spyOn(server.stores.fsEntry, 'batchCompletePendingEntries')
            .mockRejectedValueOnce(new Error('write refused'));

        const discards = await collectUploadDiscards(async () => {
            await expect(
                fs.batchCompleteUrlWrite(user.userId, [
                    { uploadId: overwrite.sessionId },
                    { uploadId: fresh.sessionId },
                ]),
            ).rejects.toThrow('write refused');
        });
        complete.mockRestore();

        // The new file's session stays pending for a retry.
        expect(discards).toEqual([
            { uuid: existing.uuid, sessionKey: overwrite.objectKey },
        ]);
        const freshSession =
            await server.stores.fsEntry.getPendingEntryBySessionId(
                fresh.sessionId,
            );
        expect(freshSession?.status).toBe('pending');
        await fs.abortUrlWrite(user.userId, fresh.sessionId);
    });

    it('checks single-part objects before completing any multipart upload', async () => {
        const totalSize = fs.getMaxSingleUploadSize() * 2;
        const responses = await fs.batchStartUrlWrites(user.userId, [
            {
                fileMetadata: {
                    path: `${user.home}/Documents/bc-order-mp.bin`,
                    size: totalSize,
                },
                uploadMode: 'multipart',
            },
            {
                fileMetadata: {
                    path: `${user.home}/Documents/bc-order-single.txt`,
                    size: 5,
                },
            },
        ]);
        const multipart = responses[0]!;
        const partSize = multipart.multipartPartSize!;
        // Really PUT every part and carry real ETags — a fake/omitted parts
        // array would already 400 before completeMultipartUpload is ever
        // reached, which wouldn't prove anything about ordering. This way,
        // completeMultipartUpload would actually succeed if it ran, so
        // it not being called only holds if the single-item probe below
        // genuinely runs first.
        const uploadedParts: { partNumber: number; etag: string }[] = [];
        for (const { partNumber, url } of multipart.multipartPartUrls!) {
            const offset = (partNumber - 1) * partSize;
            const bodySize = Math.min(partSize, totalSize - offset);
            const uploaded = await fetch(url, {
                method: 'PUT',
                body: 'x'.repeat(bodySize),
            });
            uploadedParts.push({
                partNumber,
                etag: uploaded.headers.get('etag')!,
            });
        }
        // No PUT for the single item — it's what must be caught before the
        // (otherwise-successful) multipart completion is ever attempted.
        const completeMultipartUpload = vi.spyOn(
            server.stores.s3Object,
            'completeMultipartUpload',
        );
        const consoleWarn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);

        const error = await caught(() =>
            fs.batchCompleteUrlWrite(user.userId, [
                { uploadId: multipart.sessionId, parts: uploadedParts },
                { uploadId: responses[1]!.sessionId },
            ]),
        );
        expect(error.statusCode).toBe(400);
        expect(completeMultipartUpload).not.toHaveBeenCalled();
        expect(
            (
                await server.stores.fsEntry.getPendingEntryBySessionId(
                    multipart.sessionId,
                )
            )?.status,
        ).toBe('pending');

        completeMultipartUpload.mockRestore();
        consoleWarn.mockRestore();
        await server.stores.s3Object.abortMutipartUpload(
            multipart.multipartUploadId!,
            multipart.bucketRegion,
            multipart.bucket,
            multipart.objectKey,
        );
    });
});

describe('FSService reads', () => {
    let user: TestUser;
    beforeAll(async () => {
        user = await makeUser();
    });

    it('streams file content and honours a byte range', async () => {
        const entry = await writeFile(
            user,
            `${user.home}/Documents/read.txt`,
            'abcdefghij',
        );

        expect(await readBack(entry)).toBe('abcdefghij');

        const ranged = await fs.readContent(entry, { range: 'bytes=2-4' });
        expect(ranged.contentRange).toBe('bytes 2-4/10');
        const chunks: Buffer[] = [];
        for await (const chunk of ranged.body) chunks.push(Buffer.from(chunk));
        expect(Buffer.concat(chunks).toString()).toBe('cde');
    });

    it('refuses to read a directory', async () => {
        const dir = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/readdir`,
        });
        const error = await caught(() => fs.readContent(dir));
        expect(error.statusCode).toBe(400);
        expect(error.message).toBe('Cannot read content of a directory');
    });

    it('refuses to read a shortcut without resolving it first', async () => {
        const target = await writeFile(
            user,
            `${user.home}/Documents/target.txt`,
            'x',
        );
        const parent = (await entryAt(user, '/Documents'))!;
        const shortcut = await fs.mkshortcut(user.userId, {
            parent,
            name: 'link',
            target,
        });

        const error = await caught(() => fs.readContent(shortcut));
        expect(error.statusCode).toBe(400);
        expect(error.legacyCode).toBe('shortcut_target_not_found');
    });

    it('returns an empty stream for a file that never had a backing object', async () => {
        const touched = await fs.touch(user.userId, {
            path: `${user.home}/Documents/empty.txt`,
        });
        const result = await fs.readContent(touched);

        expect(result.contentLength).toBe(0);
        expect(result.etag).toBeNull();
        expect(result.lastModified).toBeInstanceOf(Date);
        expect(await readBack(touched)).toBe('');
    });

    it('deletes the row and reports 404 when the backing object has vanished', async () => {
        const entry = await writeFile(
            user,
            `${user.home}/Documents/ghost.txt`,
            'boo',
        );
        await server.stores.s3Object.deleteObject(
            entry.bucket!,
            entry.uuid,
            entry.bucketRegion!,
        );
        const consoleError = vi
            .spyOn(console, 'error')
            .mockImplementation(() => undefined);

        const error = await caught(() => fs.readContent(entry));
        expect(error.statusCode).toBe(404);
        expect(error.legacyCode).toBe('subject_does_not_exist');
        // A shared entry is addressed by uuid, not the owner's real path.
        expect(error.fields).toEqual({ uid: entry.uuid });
        expect(await entryAt(user, '/Documents/ghost.txt')).toBeNull();

        consoleError.mockRestore();
    });

    it('reports 416 when the range starts past the end of the object', async () => {
        const entry = await writeFile(
            user,
            `${user.home}/Documents/short.txt`,
            'abc',
        );
        const getObjectStream = vi
            .spyOn(server.stores.s3Object, 'getObjectStream')
            .mockRejectedValueOnce(
                Object.assign(new Error('range not satisfiable'), {
                    name: 'InvalidRange',
                }),
            );

        const error = await caught(() =>
            fs.readContent(entry, { range: 'bytes=10-' }),
        );
        expect(error.statusCode).toBe(416);
        expect(await entryAt(user, '/Documents/short.txt')).not.toBeNull();

        getObjectStream.mockRestore();
    });

    it('propagates a non-NoSuchKey storage failure unchanged', async () => {
        const entry = await writeFile(
            user,
            `${user.home}/Documents/broken.txt`,
            'x',
        );
        const getObjectStream = vi
            .spyOn(server.stores.s3Object, 'getObjectStream')
            .mockRejectedValueOnce(new Error('connection reset'));

        await expect(fs.readContent(entry)).rejects.toThrow('connection reset');
        // The row must survive an error that is not "object is gone".
        expect(await entryAt(user, '/Documents/broken.txt')).not.toBeNull();

        getObjectStream.mockRestore();
    });

    it('keeps the row when a second look finds the object', async () => {
        const entry = await writeFile(
            user,
            `${user.home}/Documents/flaky-read.txt`,
            'still here',
        );
        const getObjectStream = vi
            .spyOn(server.stores.s3Object, 'getObjectStream')
            .mockRejectedValueOnce(
                Object.assign(new Error('no such key'), { name: 'NoSuchKey' }),
            );
        const consoleError = vi
            .spyOn(console, 'error')
            .mockImplementation(() => undefined);

        const error = await caught(() => fs.readContent(entry));
        expect(error.statusCode).toBe(404);

        // The confirming HEAD found the object still there, so the row and
        // its bytes survive the spurious first miss.
        expect(await entryAt(user, '/Documents/flaky-read.txt')).not.toBeNull();
        expect(await readBack(entry)).toBe('still here');

        getObjectStream.mockRestore();
        consoleError.mockRestore();
    });

    it('keeps the row when the entry has no recorded region', async () => {
        const entry = await writeFile(
            user,
            `${user.home}/Documents/no-region.txt`,
            'x',
        );
        // Actually delete the backing object first: if the missing-region
        // guard didn't short-circuit, a confirming HEAD would genuinely find
        // it gone and delete the row.
        await server.stores.s3Object.deleteObject(
            entry.bucket!,
            entry.uuid,
            entry.bucketRegion!,
        );
        await server.clients.db.write(
            'UPDATE fsentries SET bucket_region = NULL WHERE uuid = ?',
            [entry.uuid],
        );
        const noRegionEntry = (await entryAt(
            user,
            '/Documents/no-region.txt',
        ))!;

        const getObjectStream = vi
            .spyOn(server.stores.s3Object, 'getObjectStream')
            .mockRejectedValueOnce(
                Object.assign(new Error('no such key'), { name: 'NoSuchKey' }),
            );
        const headObjectSize = vi.spyOn(
            server.stores.s3Object,
            'headObjectSize',
        );
        const consoleError = vi
            .spyOn(console, 'error')
            .mockImplementation(() => undefined);

        const error = await caught(() => fs.readContent(noRegionEntry));
        expect(error.statusCode).toBe(404);
        // With no recorded region there is nowhere safe to confirm from, so
        // the guard short-circuits before ever probing — the row survives
        // even though the object is genuinely gone.
        expect(headObjectSize).not.toHaveBeenCalled();
        expect(await entryAt(user, '/Documents/no-region.txt')).not.toBeNull();

        getObjectStream.mockRestore();
        headObjectSize.mockRestore();
        consoleError.mockRestore();
    });

    it('keeps the row when the confirming look fails', async () => {
        const entry = await writeFile(
            user,
            `${user.home}/Documents/confirm-fails.txt`,
            'x',
        );
        const getObjectStream = vi
            .spyOn(server.stores.s3Object, 'getObjectStream')
            .mockRejectedValueOnce(
                Object.assign(new Error('no such key'), { name: 'NoSuchKey' }),
            );
        const headObjectSize = vi
            .spyOn(server.stores.s3Object, 'headObjectSize')
            .mockRejectedValueOnce(new Error('connection reset'));
        const consoleError = vi
            .spyOn(console, 'error')
            .mockImplementation(() => undefined);

        const error = await caught(() => fs.readContent(entry));
        expect(error.statusCode).toBe(404);
        expect(
            await entryAt(user, '/Documents/confirm-fails.txt'),
        ).not.toBeNull();

        getObjectStream.mockRestore();
        headObjectSize.mockRestore();
        consoleError.mockRestore();
    });

    it('lists, counts and searches a directory tree', async () => {
        const root = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/tree`,
        });
        await writeFile(user, `${user.home}/Documents/tree/a.txt`, 'aaa');
        await writeFile(user, `${user.home}/Documents/tree/b.txt`, 'bb');
        await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/tree/sub`,
        });
        await writeFile(user, `${user.home}/Documents/tree/sub/c.txt`, 'c');

        const children = await fs.listDirectory(root.uuid, {
            sortBy: 'name',
            sortOrder: 'asc',
        });
        expect(children.map((entry) => entry.name)).toEqual([
            'a.txt',
            'b.txt',
            'sub',
        ]);
        await expect(fs.countDirectory(root.uuid)).resolves.toBe(3);

        const firstPage = await fs.listDirectoryPage(root.uuid, { limit: 2 });
        expect(firstPage.entries).toHaveLength(2);
        expect(firstPage.cursor).toBeTruthy();
        const secondPage = await fs.listDirectoryPage(root.uuid, {
            limit: 2,
            cursor: firstPage.cursor,
        });
        expect(secondPage.entries).toHaveLength(1);

        const deep = await fs.listDirectoryTreePage(
            user.userId,
            `${user.home}/Documents/tree`,
            { maxDepth: 2 },
        );
        expect(deep.entries.map((entry) => entry.name).sort()).toEqual([
            'a.txt',
            'b.txt',
            'c.txt',
            'sub',
        ]);
        await expect(
            fs.countDirectoryTree(
                user.userId,
                `${user.home}/Documents/tree`,
                1,
            ),
        ).resolves.toBe(3);

        await expect(
            fs.getSubtreeSize(user.userId, `${user.home}/Documents/tree`),
        ).resolves.toBe(6);

        const found = await fs.searchByName(user.userId, 'c.txt');
        expect(found.map((entry) => entry.path)).toContain(
            `${user.home}/Documents/tree/sub/c.txt`,
        );

        const scoped = await fs.searchByName(
            user.userId,
            'c.txt',
            10,
            `${user.home}/Desktop`,
        );
        expect(scoped).toEqual([]);
    });

    it('walks the ancestor chain', async () => {
        await writeFile(user, `${user.home}/Documents/anc.txt`, 'x');

        const chain = await fs.getAncestorChain(
            `${user.home}/Documents/anc.txt`,
        );
        expect(chain.map((node) => node.path)).toEqual([
            `${user.home}/Documents/anc.txt`,
            `${user.home}/Documents`,
            user.home,
        ]);
    });
});

/**
 * MySQL and Postgres keep `(parent_id, name)` unique; the SQLite test schema
 * only indexes it. Adds the key for one directory so a lost name race raises
 * the driver's real duplicate-key error. Returns the cleanup.
 */
const enforceUniqueNamesIn = async (directoryPath: string) => {
    const db = server.clients.db;
    const directory = await server.stores.fsEntry.getEntryByPath(directoryPath);
    const index = `idx_test_unique_name_${uuidv4().replaceAll('-', '')}`;
    // sqlite rejects bound parameters in a partial index's WHERE.
    await db.write(
        `CREATE UNIQUE INDEX ${index} ON fsentries (parent_id, name) WHERE parent_id = ${Number(directory!.id)}`,
    );
    return async () => {
        await db.write(`DROP INDEX ${index}`);
    };
};

describe('FSService mkdir, touch, rename and shortcuts', () => {
    let user: TestUser;
    beforeAll(async () => {
        user = await makeUser();
    });

    it('creates a directory and is idempotent for an existing one', async () => {
        const created = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/md`,
        });
        expect(created.isDir).toBe(true);

        const again = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/md`,
        });
        expect(again.uuid).toBe(created.uuid);
    });

    it('dedupes an existing directory name when asked', async () => {
        await fs.mkdir(user.userId, { path: `${user.home}/Documents/dd` });
        const deduped = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/dd`,
            dedupeName: true,
        });
        expect(deduped.path).toBe(`${user.home}/Documents/dd (1)`);
    });

    it('replaces a file occupant on overwrite and dedupes past one otherwise', async () => {
        await writeFile(user, `${user.home}/Documents/occupied`, 'x');
        const replaced = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/occupied`,
            overwrite: true,
        });
        expect(replaced.isDir).toBe(true);

        await writeFile(user, `${user.home}/Documents/occupied2`, 'x');
        const deduped = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/occupied2`,
            dedupeName: true,
        });
        expect(deduped.path).toBe(`${user.home}/Documents/occupied2 (1)`);
    });

    it('conflicts with an existing file when neither overwrite nor dedupe is set', async () => {
        await writeFile(user, `${user.home}/Documents/clash`, 'x');
        const error = await caught(() =>
            fs.mkdir(user.userId, { path: `${user.home}/Documents/clash` }),
        );
        expect(error.statusCode).toBe(409);
        expect(error.legacyCode).toBe('conflict');
    });

    it('creates intermediate directories only when asked', async () => {
        const missing = await caught(() =>
            fs.mkdir(user.userId, { path: `${user.home}/Documents/x/y/z` }),
        );
        expect(missing.statusCode).toBe(404);

        const created = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/p/q/r`,
            createMissingParents: true,
        });
        expect(created.path).toBe(`${user.home}/Documents/p/q/r`);
    });

    it('refuses to operate on root or directly under it', async () => {
        for (const path of ['/', '/toplevel']) {
            const error = await caught(() => fs.mkdir(user.userId, { path }));
            expect(error.statusCode).toBe(400);
        }
    });

    describe('parent and target lookups', () => {
        const store = () => server.stores.fsEntry;
        const realGetEntryByPath = () =>
            (Object.getPrototypeOf(store()) as ReturnType<typeof store>)
                .getEntryByPath;

        it('looks the target up while the parent lookup is still in flight', async () => {
            const parentPath = `${user.home}/Documents`;
            const path = `${parentPath}/alongside`;
            const original = realGetEntryByPath();
            let release!: () => void;
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            const looked: string[] = [];
            const spy = vi
                .spyOn(store(), 'getEntryByPath')
                .mockImplementation(async (candidate, options) => {
                    looked.push(candidate);
                    if (candidate === parentPath) await gate;
                    return original.call(store(), candidate, options);
                });
            try {
                const pending = fs.mkdir(user.userId, { path });
                await vi.waitFor(() =>
                    expect(looked).toEqual(
                        expect.arrayContaining([parentPath, path]),
                    ),
                );
                release();
                const created = await pending;
                expect(created.path).toBe(path);
                expect(created.isDir).toBe(true);
            } finally {
                release();
                spy.mockRestore();
            }
        });

        it('surfaces the parent error ahead of a failed target lookup, leaving nothing unhandled', async () => {
            const path = `${user.home}/Documents/nowhere/target`;
            const original = realGetEntryByPath();
            const spy = vi
                .spyOn(store(), 'getEntryByPath')
                .mockImplementation(async (candidate, options) => {
                    if (candidate === path) throw new Error('replica down');
                    return original.call(store(), candidate, options);
                });
            try {
                const error = await caught(() =>
                    fs.mkdir(user.userId, { path }),
                );
                expect(error.statusCode).toBe(404);
                expect(error.legacyCode).toBe('not_found');

                // With the parent in place, the target's own failure surfaces.
                await fs.mkdir(user.userId, {
                    path: `${user.home}/Documents/nowhere`,
                });
                await expect(fs.mkdir(user.userId, { path })).rejects.toThrow(
                    'replica down',
                );
            } finally {
                spy.mockRestore();
            }
        });

        it('writes and emits nothing when the parent is missing or a file', async () => {
            await writeFile(user, `${user.home}/Documents/a-file`, 'x');
            const cases = [
                [`${user.home}/Documents/absent/target`, 404],
                [`${user.home}/Documents/a-file/target`, 409],
            ] as const;
            for (const [path, status] of cases) {
                const lookups = vi.spyOn(store(), 'getEntryByPath');
                const writes = vi.spyOn(server.clients.db, 'write');
                const emits = vi.spyOn(server.clients.event, 'emit');
                try {
                    const error = await caught(() =>
                        fs.mkdir(user.userId, { path }),
                    );
                    expect(error.statusCode).toBe(status);
                    // The target was looked up, and that lookup changed nothing.
                    expect(lookups).toHaveBeenCalledWith(path, {
                        foldedNames: true,
                    });
                    expect(
                        writes.mock.calls.filter(([sql]) =>
                            /fsentries/i.test(String(sql)),
                        ),
                    ).toEqual([]);
                    expect(
                        emits.mock.calls.filter(([key]) =>
                            String(key).startsWith('fs.'),
                        ),
                    ).toEqual([]);
                } finally {
                    lookups.mockRestore();
                    writes.mockRestore();
                    emits.mockRestore();
                }
                await expect(store().getEntryByPath(path)).resolves.toBeNull();
            }
        });

        it('refuses a root path before looking anything up', async () => {
            const spy = vi.spyOn(store(), 'getEntryByPath');
            try {
                const error = await caught(() =>
                    fs.mkdir(user.userId, { path: '/toplevel' }),
                );
                expect(error.statusCode).toBe(400);
                expect(spy).not.toHaveBeenCalled();
            } finally {
                spy.mockRestore();
            }
        });

        it('creates missing parents and then the target', async () => {
            const path = `${user.home}/Documents/fresh-parent/fresh-child`;
            const created = await fs.mkdir(user.userId, {
                path,
                createMissingParents: true,
            });
            expect(created.path).toBe(path);
            const parent = await store().getEntryByPath(
                `${user.home}/Documents/fresh-parent`,
            );
            expect(created.parentUid).toBe(parent!.uuid);
        });
    });

    /**
     * Reproduce losing the mkdir race against a concurrent writer: the
     * existence probe finds nothing (it ran before the other writer's commit)
     * and the INSERT then trips the `(parent_id, name)` unique key.
     */
    const simulateLostMkdirRace = async (path: string) => {
        const store = server.stores.fsEntry;
        // Read the unpatched implementation off the prototype: the spy
        // installs an own property, so this stays the real method.
        const originalRead = (Object.getPrototypeOf(store) as typeof store)
            .getEntryByPath;
        const dropKey = await enforceUniqueNamesIn(
            path.slice(0, path.lastIndexOf('/')),
        );

        const probeSpy = vi
            .spyOn(store, 'getEntryByPath')
            .mockImplementation(async (candidate, options) => {
                if (candidate === path && !options?.primary) return null;
                return originalRead.call(store, candidate, options);
            });

        return async () => {
            probeSpy.mockRestore();
            await dropKey();
        };
    };

    it('returns the racing directory when a concurrent mkdir wins the insert', async () => {
        const path = `${user.home}/Documents/raced`;
        const winner = await fs.mkdir(user.userId, { path });
        const restore = await simulateLostMkdirRace(path);

        try {
            const raced = await fs.mkdir(user.userId, { path });
            expect(raced.uuid).toBe(winner.uuid);
        } finally {
            await restore();
        }
    });

    it('surfaces a conflict when the racing insert produced a file', async () => {
        const path = `${user.home}/Documents/racedfile`;
        await writeFile(user, path, 'x');
        const restore = await simulateLostMkdirRace(path);

        try {
            const error = await caught(() => fs.mkdir(user.userId, { path }));
            expect(error.statusCode).toBe(409);
            expect(error.message).toBe(
                'An entry named `racedfile` already exists',
            );
        } finally {
            await restore();
        }
    });

    it('rethrows an insert failure that is not a unique-key violation', async () => {
        const db = server.clients.db;
        const originalWrite = (Object.getPrototypeOf(db) as typeof db).write;
        const writeSpy = vi
            .spyOn(db, 'write')
            .mockImplementation(async (sql: string, params?: unknown[]) => {
                if (sql.includes('INSERT INTO fsentries')) {
                    throw new Error('disk is full');
                }
                return originalWrite.call(db, sql, params);
            });

        await expect(
            fs.mkdir(user.userId, { path: `${user.home}/Documents/diskfull` }),
        ).rejects.toThrow('disk is full');

        writeSpy.mockRestore();
    });

    it('touches a new empty file and then bumps its timestamps', async () => {
        const created = await fs.touch(user.userId, {
            path: `${user.home}/Documents/touched.txt`,
        });
        expect(created.size).toBe(0);
        expect(created.isDir).toBe(false);
        expect(created.bucket).toBeNull();

        const bumped = await fs.touch(user.userId, {
            path: `${user.home}/Documents/touched.txt`,
            setModified: true,
            setAccessed: true,
        });
        expect(bumped.uuid).toBe(created.uuid);
    });

    it('renames a file in place', async () => {
        const entry = await writeFile(
            user,
            `${user.home}/Documents/before.txt`,
            'x',
        );
        const renamed = await fs.rename(user.userId, entry, 'after.txt');

        expect(renamed.name).toBe('after.txt');
        expect(renamed.path).toBe(`${user.home}/Documents/after.txt`);
        expect(await entryAt(user, '/Documents/before.txt')).toBeNull();
    });

    it('rename returns the new path even when the replica lags behind the update', async () => {
        const entry = await writeFile(
            user,
            `${user.home}/Documents/stale-rename.txt`,
            'x',
        );

        const db = server.clients.db;
        const staleRows = (await db.read(
            'SELECT * FROM fsentries WHERE uuid = ?',
            [entry.uuid],
        )) as Array<Record<string, unknown>>;
        for (const row of staleRows) row.subdomains_agg = null;

        const originalTryHardRead = (Object.getPrototypeOf(db) as typeof db)
            .tryHardRead;
        const tryHardReadSpy = vi
            .spyOn(db, 'tryHardRead')
            .mockImplementation(
                async (query: string, params: unknown[] = []) => {
                    if (
                        query.includes('WHERE uuid = ? LIMIT 1') &&
                        params[0] === entry.uuid
                    ) {
                        return staleRows;
                    }
                    return originalTryHardRead.call(db, query, params);
                },
            );
        try {
            const renamed = await fs.rename(
                user.userId,
                entry,
                'stale-rename-2.txt',
            );

            expect(renamed.path).toBe(
                `${user.home}/Documents/stale-rename-2.txt`,
            );
        } finally {
            tryHardReadSpy.mockRestore();
        }
    });

    it('rewrites descendant paths when a directory is renamed', async () => {
        const dir = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/olddir`,
        });
        await writeFile(user, `${user.home}/Documents/olddir/inner.txt`, 'x');

        await fs.rename(user.userId, dir, 'newdir');

        expect(
            await entryAt(user, '/Documents/newdir/inner.txt'),
        ).not.toBeNull();
        expect(await entryAt(user, '/Documents/olddir/inner.txt')).toBeNull();
    });

    it('leaves nothing resolvable under the old path of a renamed directory', async () => {
        const dir = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/cachedir`,
        });
        const sub = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/cachedir/sub`,
        });
        // Cached the way a client browsing the folder caches it.
        await server.stores.fsEntry.getEntryByPath(sub.path);

        await fs.rename(user.userId, dir, 'cachedir-renamed');

        await expect(
            server.stores.fsEntry.getEntryByPath(sub.path),
        ).resolves.toBeNull();
        expect(
            (await server.stores.fsEntry.getEntryByUuid(sub.uuid))?.path,
        ).toBe(`${user.home}/Documents/cachedir-renamed/sub`);
        // A write under the old path finds no parent rather than landing at a
        // path the renamed parent no longer has.
        await caught(() => writeFile(user, `${sub.path}/late.txt`, 'x'));
        expect(
            await entryAt(user, '/Documents/cachedir/sub/late.txt'),
        ).toBeNull();
    });

    it('rejects an invalid rename and a colliding one', async () => {
        const entry = await writeFile(
            user,
            `${user.home}/Documents/ren.txt`,
            'x',
        );
        await writeFile(user, `${user.home}/Documents/taken.txt`, 'x');

        expect(
            (await caught(() => fs.rename(user.userId, entry, 'a/b'))).message,
        ).toBe('Name cannot contain a slash');
        expect(
            (await caught(() => fs.rename(user.userId, entry, '   '))).message,
        ).toBe('Name cannot be empty');
        expect(
            (await caught(() => fs.rename(user.userId, entry, 'taken.txt')))
                .statusCode,
        ).toBe(409);

        // Renaming to the current name is a no-op that returns the same row.
        await expect(fs.rename(user.userId, entry, 'ren.txt')).resolves.toBe(
            entry,
        );
    });

    it("refuses to rename another user's entry without write on it", async () => {
        const other = await makeUser();
        const entry = await writeFile(
            user,
            `${user.home}/Documents/theirs.txt`,
            'x',
        );

        // Unlike remove/move, rename only needs `write` on the entry itself —
        // but a caller holding nothing at all is still turned away.
        await expect(
            fs.rename(other.userId, entry, 'renamed.txt'),
        ).rejects.toMatchObject({ statusCode: 403 });
        expect(await entryAt(user, '/Documents/theirs.txt')).not.toBeNull();
    });

    it('creates a shortcut, conflicts on a taken name and dedupes on request', async () => {
        const target = await writeFile(
            user,
            `${user.home}/Documents/sc-target.txt`,
            'x',
        );
        const parent = (await entryAt(user, '/Documents'))!;

        const shortcut = await fs.mkshortcut(user.userId, {
            parent,
            name: 'sc',
            target,
        });
        expect(shortcut.isShortcut).toBe(true);
        expect(shortcut.shortcutTo).toBe(target.id);

        const error = await caught(() =>
            fs.mkshortcut(user.userId, { parent, name: 'sc', target }),
        );
        expect(error.statusCode).toBe(409);

        const deduped = await fs.mkshortcut(user.userId, {
            parent,
            name: 'sc',
            target,
            dedupeName: true,
        });
        expect(deduped.name).toBe('sc (1)');
    });

    it('rejects a shortcut name containing a slash before creating anything', async () => {
        const target = await writeFile(
            user,
            `${user.home}/Documents/sc-target2.txt`,
            'x',
        );
        const parent = (await entryAt(user, '/Documents'))!;

        const error = await caught(() =>
            fs.mkshortcut(user.userId, { parent, name: 'a/b', target }),
        );
        expect(error.statusCode).toBe(400);
        expect(await entryAt(user, '/Documents/a/b')).toBeNull();
    });

    it('rejects a thumbnail update without an entry identifier', async () => {
        const entry = await writeFile(
            user,
            `${user.home}/Documents/thumb-blank.txt`,
            'x',
        );
        const [blank, valid] = await fs.updateEntryThumbnails(user.userId, [
            { uuid: '', thumbnail: 'data:image/png;base64,A' },
            { uuid: entry.uuid, thumbnail: 'data:image/png;base64,B' },
        ]);
        expect(blank).toMatchObject({
            status: 'rejected',
            reason: { statusCode: 400 },
        });
        expect(valid).toMatchObject({
            status: 'fulfilled',
            value: { thumbnail: 'data:image/png;base64,B' },
        });
    });
});

describe('FSService remove', () => {
    let user: TestUser;
    beforeAll(async () => {
        user = await makeUser();
    });

    it('removes a folder caught in a parent loop, with the folder in it', async () => {
        const { a, b } = await makeFolderPair(user, 'loop-remove');
        await plantParentLoop(a, b);

        const walk = failSubtreeWalkAfter(50);
        try {
            await fs.remove(user.userId, {
                entry: await primaryEntry(a.uuid),
                recursive: true,
            });
        } finally {
            walk.mockRestore();
        }

        expect(
            await server.stores.fsEntry.getEntryByUuidFromPrimary(a.uuid),
        ).toBeNull();
        expect(
            await server.stores.fsEntry.getEntryByUuidFromPrimary(b.uuid),
        ).toBeNull();
    });

    it('deletes a file row and its backing object', async () => {
        const entry = await writeFile(
            user,
            `${user.home}/Documents/rm.txt`,
            'gone',
        );
        await fs.remove(user.userId, { entry });

        expect(await entryAt(user, '/Documents/rm.txt')).toBeNull();
        await expect(
            server.stores.s3Object.getObjectStream(
                { bucket: entry.bucket!, objectKey: entry.uuid },
                entry.bucketRegion!,
            ),
        ).rejects.toMatchObject({ name: 'NoSuchKey' });
    });

    it('keeps the row when the storage delete fails', async () => {
        const entry = await writeFile(
            user,
            `${user.home}/Documents/rm-fail.txt`,
            'x',
        );
        const deleteObject = vi
            .spyOn(server.stores.s3Object, 'deleteObject')
            .mockRejectedValueOnce(new Error('s3 down'));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const error = await caught(() => fs.remove(user.userId, { entry }));
        deleteObject.mockRestore();
        warn.mockRestore();

        expect(error.statusCode).toBe(500);
        expect(await entryAt(user, '/Documents/rm-fail.txt')).not.toBeNull();
        // The object is still where the row says, so a retry finishes the job.
        await fs.remove(user.userId, { entry });
        expect(await entryAt(user, '/Documents/rm-fail.txt')).toBeNull();
    });

    it('refuses to remove an entry owned by another user', async () => {
        const other = await makeUser();
        const entry = await writeFile(
            other,
            `${other.home}/Documents/theirs.txt`,
            'x',
        );

        const error = await caught(() => fs.remove(user.userId, { entry }));
        expect(error.statusCode).toBe(403);
        expect(error.legacyCode).toBe('forbidden');
        expect(
            await server.stores.fsEntry.getEntryByPath(entry.path, {
                skipCache: true,
            }),
        ).not.toBeNull();
    });

    it('refuses to remove a non-empty directory without recursion', async () => {
        const dir = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/nonempty`,
        });
        await writeFile(user, `${user.home}/Documents/nonempty/a.txt`, 'x');

        const error = await caught(() =>
            fs.remove(user.userId, { entry: dir }),
        );
        expect(error.statusCode).toBe(409);
        expect(error.message).toBe('Directory is not empty');
    });

    it('removes a whole tree recursively including backing objects', async () => {
        const dir = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/tree-rm`,
        });
        const file = await writeFile(
            user,
            `${user.home}/Documents/tree-rm/deep.txt`,
            'x',
        );
        await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/tree-rm/sub`,
        });

        await fs.remove(user.userId, { entry: dir, recursive: true });

        expect(await entryAt(user, '/Documents/tree-rm')).toBeNull();
        expect(await entryAt(user, '/Documents/tree-rm/sub')).toBeNull();
        await expect(
            server.stores.s3Object.getObjectStream(
                { bucket: file.bucket!, objectKey: file.uuid },
                file.bucketRegion!,
            ),
        ).rejects.toMatchObject({ name: 'NoSuchKey' });
    });

    describe('fs.remove.node emission', () => {
        /** Count `fs.remove.node` emissions per uuid while `fn` runs. */
        const countRemoveEvents = async (fn: () => Promise<void>) => {
            const counts = new Map<string, number>();
            const listener = (_key: string, data: unknown) => {
                const uuid = (data as { node?: FSEntry })?.node?.uuid;
                if (uuid) counts.set(uuid, (counts.get(uuid) ?? 0) + 1);
            };
            server.clients.event.on('fs.remove.node', listener);
            try {
                await fn();
            } finally {
                server.clients.event.off('fs.remove.node', listener);
            }
            return counts;
        };

        const makeTree = async (name: string) => {
            const root = await fs.mkdir(user.userId, {
                path: `${user.home}/Documents/${name}`,
            });
            const sub = await fs.mkdir(user.userId, {
                path: `${root.path}/sub`,
            });
            const empty = await fs.mkdir(user.userId, {
                path: `${root.path}/empty`,
            });
            const files = [
                await writeFile(user, `${root.path}/a.txt`, 'a'),
                await writeFile(user, `${root.path}/b.txt`, 'b'),
                await writeFile(user, `${root.path}/c.txt`, 'c'),
                await writeFile(user, `${sub.path}/d.txt`, 'd'),
            ];
            return { root, descendants: [sub, empty, ...files] };
        };

        it('emits once per entry on a recursive delete', async () => {
            const { root, descendants } = await makeTree('emit-once');

            const counts = await countRemoveEvents(() =>
                fs.remove(user.userId, { entry: root, recursive: true }),
            );

            const expected = [root, ...descendants].map((e) => e.uuid);
            expect([...counts.keys()].sort()).toEqual([...expected].sort());
            for (const uuid of expected) expect(counts.get(uuid)).toBe(1);
        });

        it('emits once per descendant and not for the kept directory', async () => {
            const { root, descendants } = await makeTree('emit-once-keep');

            const counts = await countRemoveEvents(() =>
                fs.remove(user.userId, {
                    entry: root,
                    recursive: true,
                    descendantsOnly: true,
                }),
            );

            const expected = descendants.map((e) => e.uuid);
            expect([...counts.keys()].sort()).toEqual([...expected].sort());
            for (const uuid of expected) expect(counts.get(uuid)).toBe(1);
        });
    });

    it('empties a directory but keeps it when descendantsOnly is set', async () => {
        const dir = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/emptyme`,
        });
        await writeFile(user, `${user.home}/Documents/emptyme/a.txt`, 'x');

        await fs.remove(user.userId, {
            entry: dir,
            recursive: true,
            descendantsOnly: true,
        });

        expect(await entryAt(user, '/Documents/emptyme')).not.toBeNull();
        expect(await entryAt(user, '/Documents/emptyme/a.txt')).toBeNull();
    });

    it('removes an empty directory without recursion', async () => {
        const dir = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/emptydir`,
        });
        await fs.remove(user.userId, { entry: dir });
        expect(await entryAt(user, '/Documents/emptydir')).toBeNull();
    });

    it('wipes every entry a user owns', async () => {
        const doomed = await makeUser();
        await writeFile(doomed, `${doomed.home}/Documents/a.txt`, 'a');
        await fs.mkdir(doomed.userId, {
            path: `${doomed.home}/Documents/d`,
        });
        await fs.touch(doomed.userId, {
            path: `${doomed.home}/Documents/empty.txt`,
        });

        await fs.removeAllForUser(doomed.userId);

        const remaining = (await server.clients.db.read(
            'SELECT COUNT(*) AS c FROM fsentries WHERE user_id = ?',
            [doomed.userId],
        )) as Array<{ c: number }>;
        expect(Number(remaining[0]?.c)).toBe(0);
    });
});

describe('FSService home directory guard', () => {
    // A home free to be renamed or moved can be parked on a name another
    // account later claims, and from then on both trees resolve at one path —
    // whichever row has the lower id answers, and new entries there inherit
    // ITS owner. Only `renameUserHome` writes a home's name.
    it('refuses to rename a home directory', async () => {
        const user = await makeUser();
        const root = (await server.stores.fsEntry.getRootEntryForUser(
            user.userId,
        ))!;

        const error = await caught(() =>
            fs.rename(user.userId, root, 'some-other-name'),
        );

        expect(error.statusCode).toBe(403);
        expect(error.message).toContain('home directory');
        const unchanged = await server.stores.fsEntry.getRootEntryForUser(
            user.userId,
        );
        expect(unchanged?.path).toBe(user.home);
    });

    it('refuses to move a home directory into another tree', async () => {
        const user = await makeUser();
        const other = await makeUser();
        const root = (await server.stores.fsEntry.getRootEntryForUser(
            user.userId,
        ))!;
        const destination = (await entryAt(other, '/Documents'))!;

        const error = await caught(() =>
            runWithContext({ actor: user.actor }, () =>
                fs.move(user.userId, {
                    source: root,
                    destinationParent: destination,
                }),
            ),
        );

        expect(error.statusCode).toBe(403);
        const unchanged = await server.stores.fsEntry.getRootEntryForUser(
            user.userId,
        );
        expect(unchanged?.path).toBe(user.home);
    });

    it('still renames an ordinary directory at the top of a home', async () => {
        const user = await makeUser();
        const dir = await fs.mkdir(user.userId, {
            path: `${user.home}/notahome`,
        });

        const renamed = await fs.rename(user.userId, dir, 'renamed');

        expect(renamed.path).toBe(`${user.home}/renamed`);
    });

    it('refuses to remove a home directory', async () => {
        const user = await makeUser();
        const root = (await server.stores.fsEntry.getRootEntryForUser(
            user.userId,
        ))!;

        const error = await caught(() =>
            runWithContext({ actor: user.actor }, () =>
                fs.remove(user.userId, { entry: root, recursive: true }),
            ),
        );

        expect(error.statusCode).toBe(403);
        expect(error.message).toContain('home directory');
        expect(
            await server.stores.fsEntry.getRootEntryForUser(user.userId),
        ).not.toBeNull();
    });

    it('still empties Trash with descendantsOnly', async () => {
        const user = await makeUser();
        const trash = (await entryAt(user, '/Trash'))!;
        await fs.mkdir(user.userId, { path: `${user.home}/Trash/leftover` });

        await fs.remove(user.userId, {
            entry: trash,
            recursive: true,
            descendantsOnly: true,
        });

        expect(await entryAt(user, '/Trash/leftover')).toBeNull();
        expect(await entryAt(user, '/Trash')).not.toBeNull();
    });

    it('empties a home directory with descendantsOnly and keeps the home', async () => {
        const user = await makeUser();
        const root = (await server.stores.fsEntry.getRootEntryForUser(
            user.userId,
        ))!;
        await fs.mkdir(user.userId, { path: `${user.home}/scratch` });

        await runWithContext({ actor: user.actor }, () =>
            fs.remove(user.userId, {
                entry: root,
                recursive: true,
                descendantsOnly: true,
            }),
        );

        expect(await entryAt(user, '/scratch')).toBeNull();
        expect(
            await server.stores.fsEntry.getRootEntryForUser(user.userId),
        ).not.toBeNull();
    });

    it('a systemInitiated removal bypasses the home-root guard', async () => {
        const user = await makeUser();
        const root = (await server.stores.fsEntry.getRootEntryForUser(
            user.userId,
        ))!;

        await fs.remove(user.userId, {
            entry: root,
            recursive: true,
            systemInitiated: true,
        });

        expect(
            await server.stores.fsEntry.getRootEntryForUser(user.userId),
        ).toBeNull();
    });
});

// The column itself: a path lookup would heal a stale row on the way.
const storedPaths = async (...entries: FSEntry[]) => {
    const rows = (await server.clients.db.read(
        `SELECT uuid, path FROM fsentries WHERE uuid IN (${entries.map(() => '?').join(', ')})`,
        entries.map((entry) => entry.uuid),
    )) as Array<{ uuid: string; path: string }>;
    const byUuid = new Map(rows.map((row) => [row.uuid, row.path]));
    return entries.map((entry) => byUuid.get(entry.uuid) ?? null);
};

describe('FSService names starting with a supplementary character', () => {
    let user: TestUser;
    beforeAll(async () => {
        user = await makeUser();
    });

    // `<top>/🔥 b/c.txt` under Documents.
    const seed = async (top: string) => {
        const inner = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/${top}/🔥 b`,
            createMissingParents: true,
        });
        const file = await writeFile(
            user,
            `${user.home}/Documents/${top}/🔥 b/c.txt`,
            'c',
        );
        const dir = (await entryAt(user, `/Documents/${top}`))!;
        return { dir, inner, file };
    };

    it('rewrites the subtree when the directory is renamed', async () => {
        const { dir, inner, file } = await seed('🔥 rename');

        await fs.rename(user.userId, dir, '🔥 renamed');

        expect(await storedPaths(inner, file)).toEqual([
            `${user.home}/Documents/🔥 renamed/🔥 b`,
            `${user.home}/Documents/🔥 renamed/🔥 b/c.txt`,
        ]);
    });

    it('rewrites the subtree when the directory is moved', async () => {
        const { dir, inner, file } = await seed('🔥 move');
        const destination = (await entryAt(user, '/Desktop'))!;

        await fs.move(user.userId, {
            source: dir,
            destinationParent: destination,
        });

        expect(await storedPaths(inner, file)).toEqual([
            `${user.home}/Desktop/🔥 move/🔥 b`,
            `${user.home}/Desktop/🔥 move/🔥 b/c.txt`,
        ]);
    });

    it('copies the whole subtree', async () => {
        const { dir } = await seed('🔥 copy');
        const destination = (await entryAt(user, '/Desktop'))!;

        await fs.copy(user.userId, {
            source: dir,
            destinationParent: destination,
        });

        const copied = await entryAt(user, '/Desktop/🔥 copy/🔥 b/c.txt');
        expect(copied).not.toBeNull();
        expect(await readBack(copied!)).toBe('c');
    });

    it('removes the whole subtree and its objects', async () => {
        const { dir, inner, file } = await seed('🔥 remove');

        await fs.remove(user.userId, { entry: dir, recursive: true });

        expect(await storedPaths(dir, inner, file)).toEqual([null, null, null]);
        await expect(
            server.stores.s3Object.getObjectStream(
                { bucket: file.bucket!, objectKey: file.uuid },
                file.bucketRegion!,
            ),
        ).rejects.toMatchObject({ name: 'NoSuchKey' });
    });
});

describe('FSService sibling folders a prefix pattern cannot tell apart', () => {
    let user: TestUser;
    beforeAll(async () => {
        user = await makeUser();
    });

    // `Notes/a.txt` beside `notes/b.txt`: SQLite's LIKE folds ASCII case.
    const seed = async (top: string) => {
        const base = `${user.home}/Documents/${top}`;
        const upper = await fs.mkdir(user.userId, {
            path: `${base}/Notes`,
            createMissingParents: true,
        });
        const lower = await fs.mkdir(user.userId, { path: `${base}/notes` });
        expect(lower.uuid).not.toBe(upper.uuid);
        const inUpper = await writeFile(user, `${base}/Notes/a.txt`, 'a');
        const inLower = await writeFile(user, `${base}/notes/b.txt`, 'b');
        return { base, upper, inUpper, inLower };
    };

    it('renames one and leaves the other subtree where it was', async () => {
        const { base, upper, inUpper, inLower } = await seed('twin-rename');

        await fs.rename(user.userId, upper, 'Archive');

        expect(await storedPaths(inUpper, inLower)).toEqual([
            `${base}/Archive/a.txt`,
            `${base}/notes/b.txt`,
        ]);
        const kept = await entryAt(user, '/Documents/twin-rename/notes/b.txt');
        expect(kept?.uuid).toBe(inLower.uuid);
        expect(await readBack(kept!)).toBe('b');
    });

    it('moves one, nested folders included, and leaves the other subtree where it was', async () => {
        const { base, upper, inUpper, inLower } = await seed('twin-move');
        await fs.mkdir(user.userId, { path: `${base}/Notes/deep` });
        const nested = await writeFile(user, `${base}/Notes/deep/c.txt`, 'c');
        const destination = (await entryAt(user, '/Desktop'))!;

        await fs.move(user.userId, {
            source: upper,
            destinationParent: destination,
            newName: 'twin-moved',
        });

        expect(await storedPaths(inUpper, nested, inLower)).toEqual([
            `${user.home}/Desktop/twin-moved/a.txt`,
            `${user.home}/Desktop/twin-moved/deep/c.txt`,
            `${base}/notes/b.txt`,
        ]);
        expect(
            await entryAt(user, '/Documents/twin-move/Notes/a.txt'),
        ).toBeNull();
    });
});

describe('FSService move', () => {
    let user: TestUser;
    beforeAll(async () => {
        user = await makeUser();
    });

    it('refuses a folder move into a destination that is now inside it, even through a stale destination', async () => {
        const { base, a, b } = await makeFolderPair(user, 'stale-dest');
        await fs.move(user.userId, { source: b, destinationParent: a });
        await server.clients.db.write(
            'UPDATE fsentries SET modified = modified - 100 WHERE uuid = ?',
            [a.uuid],
        );
        const before = await primaryEntry(a.uuid);

        const error = await caught(() =>
            fs.move(user.userId, { source: before, destinationParent: b }),
        );

        expect(error.legacyCode).toBe('cannot_move_directory_into_itself');
        const after = await primaryEntry(a.uuid);
        expect(after.parentUid).toBe(base.uuid);
        expect(after.path).toBe(before.path);
        expect(after.modified).toBe(before.modified);
        expect((await primaryEntry(b.uuid)).parentUid).toBe(a.uuid);
    });

    it('puts a looping move back under a deduped name when its old name was taken meanwhile', async () => {
        const { base, a, b } = await makeFolderPair(user, 'undo-taken');
        await fs.move(user.userId, { source: b, destinationParent: a });
        const before = await primaryEntry(a.uuid);
        const dropKey = await enforceUniqueNamesIn(base.path);
        const store = server.stores.fsEntry;
        const original = store.getAncestorUuidsFromPrimary.bind(store);
        let occupant: FSEntry | undefined;
        const chainSpy = vi
            .spyOn(store, 'getAncestorUuidsFromPrimary')
            .mockImplementationOnce(async (uuid) => {
                occupant = await fs.mkdir(user.userId, { path: before.path });
                return original(uuid);
            });

        let error: HttpError;
        try {
            error = await caught(() =>
                fs.move(user.userId, { source: before, destinationParent: b }),
            );
        } finally {
            chainSpy.mockRestore();
            await dropKey();
        }

        expect(error.legacyCode).toBe('cannot_move_directory_into_itself');
        expect(occupant!.uuid).not.toBe(a.uuid);
        expect((await primaryEntry(occupant!.uuid)).path).toBe(before.path);
        const after = await primaryEntry(a.uuid);
        expect(after.parentUid).toBe(base.uuid);
        expect(after.path).toBe(`${base.path}/A (1)`);
        expect((await primaryEntry(b.uuid)).path).toBe(`${base.path}/A (1)/B`);
        expect(
            await entryAt(user, '/Documents/undo-taken/A (1)/in-a.txt'),
        ).not.toBeNull();
    });

    it('moves a folder into a home folder without reading its parent chain', async () => {
        const folder = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/to-home`,
        });
        const chainSpy = vi.spyOn(
            server.stores.fsEntry,
            'getAncestorUuidsFromPrimary',
        );
        try {
            const moved = await fs.move(user.userId, {
                source: folder,
                destinationParent: (await entryAt(user, ''))!,
            });
            expect(moved.path).toBe(`${user.home}/to-home`);
            expect(chainSpy).not.toHaveBeenCalled();
        } finally {
            chainSpy.mockRestore();
        }
    });

    it('refuses a folder move into a folder whose parent chain never ends', async () => {
        const looped = await makeFolderPair(user, 'broken-dest');
        await plantParentLoop(looped.a, looped.b);
        const mover = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/mover`,
        });
        const destination = await primaryEntry(looped.a.uuid);

        const error = await caught(() =>
            fs.move(user.userId, {
                source: mover,
                destinationParent: destination,
            }),
        );

        expect(error.statusCode).toBe(409);
        expect(error.message).toBe(
            'Destination folder is not reachable from its home folder',
        );
        expect((await primaryEntry(mover.uuid)).path).toBe(mover.path);
    });

    it('moves a file into another directory', async () => {
        const entry = await writeFile(
            user,
            `${user.home}/Documents/mv.txt`,
            'x',
        );
        const destination = (await entryAt(user, '/Desktop'))!;

        const moved = await fs.move(user.userId, {
            source: entry,
            destinationParent: destination,
        });

        expect(moved.path).toBe(`${user.home}/Desktop/mv.txt`);
        expect(moved.parentUid).toBe(destination.uuid);
        expect(await entryAt(user, '/Documents/mv.txt')).toBeNull();
    });

    it('renames while moving and rewrites descendant paths', async () => {
        const dir = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/mvdir`,
        });
        await writeFile(user, `${user.home}/Documents/mvdir/in.txt`, 'x');
        const destination = (await entryAt(user, '/Desktop'))!;

        const moved = await fs.move(user.userId, {
            source: dir,
            destinationParent: destination,
            newName: 'moveddir',
        });

        expect(moved.path).toBe(`${user.home}/Desktop/moveddir`);
        expect(await entryAt(user, '/Desktop/moveddir/in.txt')).not.toBeNull();
    });

    it('leaves nothing resolvable under the old path of a moved directory', async () => {
        const dir = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/mvcache`,
        });
        const sub = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/mvcache/sub`,
        });
        await server.stores.fsEntry.getEntryByPath(sub.path);
        const destination = (await entryAt(user, '/Desktop'))!;

        await fs.move(user.userId, {
            source: dir,
            destinationParent: destination,
        });

        await expect(
            server.stores.fsEntry.getEntryByPath(sub.path),
        ).resolves.toBeNull();
        await caught(() => writeFile(user, `${sub.path}/late.txt`, 'x'));
        expect(
            await entryAt(user, '/Documents/mvcache/sub/late.txt'),
        ).toBeNull();
    });

    it('re-points the owner recorded on a share when a move re-owns the subtree', async () => {
        const other = await makeUser();
        const dir = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/ownerdir`,
        });
        const inside = await writeFile(
            user,
            `${user.home}/Documents/ownerdir/in.txt`,
            'x',
        );
        const destination = (await entryAt(other, '/Documents'))!;

        const ownerOf = async (uuid: string) => {
            const rows = (await server.clients.db.read(
                'SELECT s.`entry_owner_user_id` AS owner FROM `share` s ' +
                    'JOIN `fsentries` f ON f.`id` = s.`fsentry_id` ' +
                    'WHERE f.`uuid` = ?',
                [uuid],
            )) as Array<{ owner: number | null }>;
            return rows[0]?.owner ?? null;
        };
        const shareOn = async (entry: { uuid: string }) =>
            server.stores.share.upsertActive({
                issuerUserId: user.userId,
                holderUserId: other.userId,
                recipientEmail: other.email,
                fsentryId: (await server.stores.fsEntry.getEntryByUuid(
                    entry.uuid,
                ))!.id,
                mode: 'read',
            });

        await shareOn(dir);
        await shareOn(inside);
        expect(await ownerOf(dir.uuid)).toBe(user.userId);
        expect(await ownerOf(inside.uuid)).toBe(user.userId);

        await fs.move(user.userId, {
            source: dir,
            destinationParent: destination,
        });

        // The whole subtree changed hands, so both rows follow it.
        expect(await ownerOf(dir.uuid)).toBe(other.userId);
        expect(await ownerOf(inside.uuid)).toBe(other.userId);
    });

    it('refuses a name that would steer the move out of the destination', async () => {
        const entry = await writeFile(
            user,
            `${user.home}/Documents/steer.txt`,
            'x',
        );
        const destination = (await entryAt(user, '/Desktop'))!;

        for (const newName of ['../Documents/pwned.txt', 'a/b.txt', '..']) {
            const error = await caught(() =>
                fs.move(user.userId, {
                    source: entry,
                    destinationParent: destination,
                    newName,
                }),
            );
            expect(error.statusCode).toBe(400);
        }
        expect(await entryAt(user, '/Documents/steer.txt')).not.toBeNull();
    });

    it('deletes descendants a different user owns', async () => {
        // Rows predating the one-owner-per-subtree invariant: an app writing
        // into another user's AppData used to stamp itself as the owner. The
        // walk has to reach them, or the parent's deletion orphans them.
        const other = await makeUser();
        const dir = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/mixed`,
        });
        await writeFile(user, `${user.home}/Documents/mixed/mine.txt`, 'x');
        const foreign = await writeFile(
            user,
            `${user.home}/Documents/mixed/theirs.txt`,
            'x',
        );
        await server.clients.db.write(
            'UPDATE `fsentries` SET `user_id` = ? WHERE `uuid` = ?',
            [other.userId, foreign.uuid],
        );

        await fs.remove(user.userId, { entry: dir, recursive: true });

        expect(
            await server.stores.fsEntry.getEntryByUuid(foreign.uuid),
        ).toBeNull();
    });

    it('refuses to move another user’s entry', async () => {
        const other = await makeUser();
        const foreign = await writeFile(
            other,
            `${other.home}/Documents/foreign.txt`,
            'x',
        );
        const destination = (await entryAt(user, '/Desktop'))!;

        const error = await caught(() =>
            fs.move(user.userId, {
                source: foreign,
                destinationParent: destination,
            }),
        );
        expect(error.statusCode).toBe(403);
        expect(error.legacyCode).toBe('forbidden');
    });

    it('refuses a non-directory destination and a move into its own subtree', async () => {
        const file = await writeFile(
            user,
            `${user.home}/Documents/notadir.txt`,
            'x',
        );
        const dir = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/selfmove`,
        });
        const inner = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/selfmove/inner`,
        });

        const notADir = await caught(() =>
            fs.move(user.userId, {
                source: dir,
                destinationParent: file,
            }),
        );
        expect(notADir.legacyCode).toBe('dest_is_not_a_directory');

        const intoItself = await caught(() =>
            fs.move(user.userId, {
                source: dir,
                destinationParent: inner,
            }),
        );
        expect(intoItself.legacyCode).toBe('cannot_move_directory_into_itself');

        const ontoItself = await caught(() =>
            fs.move(user.userId, {
                source: dir,
                destinationParent: dir,
            }),
        );
        expect(ontoItself.legacyCode).toBe('cannot_move_directory_into_itself');
    });

    it('handles a destination collision by conflict, overwrite or dedupe', async () => {
        const destination = (await entryAt(user, '/Desktop'))!;
        await writeFile(user, `${user.home}/Desktop/coll.txt`, 'existing');

        const source = await writeFile(
            user,
            `${user.home}/Documents/coll.txt`,
            'incoming',
        );
        const conflict = await caught(() =>
            fs.move(user.userId, { source, destinationParent: destination }),
        );
        expect(conflict.statusCode).toBe(409);
        // v1 wire contract: the GUI's replace/skip prompts key on this
        // code + entry_name; a generic 'conflict' makes them fail silently.
        expect(conflict.legacyCode).toBe('item_with_same_name_exists');
        expect(conflict.fields).toMatchObject({ entry_name: 'coll.txt' });

        const deduped = await fs.move(user.userId, {
            source,
            destinationParent: destination,
            dedupeName: true,
        });
        expect(deduped.path).toBe(`${user.home}/Desktop/coll (1).txt`);

        const overwriter = await writeFile(
            user,
            `${user.home}/Documents/coll.txt`,
            'winner',
        );
        const overwritten = await fs.move(user.userId, {
            source: overwriter,
            destinationParent: destination,
            overwrite: true,
        });
        expect(overwritten.path).toBe(`${user.home}/Desktop/coll.txt`);
        expect(await readBack(overwritten)).toBe('winner');
    });

    it('refuses to overwrite a directory the moved entry sits inside', async () => {
        const outer = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/nest/photos/photos`,
            createMissingParents: true,
        });
        await writeFile(
            user,
            `${user.home}/Documents/nest/photos/photos/a.txt`,
            'keep',
        );
        const nest = (await entryAt(user, '/Documents/nest'))!;

        const refused = await caught(() =>
            fs.move(user.userId, {
                source: outer,
                destinationParent: nest,
                overwrite: true,
            }),
        );
        expect(refused.statusCode).toBe(400);
        expect(
            await entryAt(user, '/Documents/nest/photos/photos/a.txt'),
        ).toBeTruthy();
    });

    /**
     * Reproduce an occupant arriving after the collision probe: the probe
     * misses it (a concurrent move, or a replica that hasn't caught up) and the
     * UPDATE trips the `(parent_id, name)` unique key.
     */
    const simulateLostMoveRace = async (targetPath: string) => {
        const store = server.stores.fsEntry;
        const originalRead = (Object.getPrototypeOf(store) as typeof store)
            .getEntryByPath;
        const dropKey = await enforceUniqueNamesIn(
            targetPath.slice(0, targetPath.lastIndexOf('/')),
        );

        const probeSpy = vi
            .spyOn(store, 'getEntryByPath')
            .mockImplementation(async (candidate, options) => {
                if (candidate === targetPath && !options?.primary)
                    return null;
                return originalRead.call(store, candidate, options);
            });

        return async () => {
            probeSpy.mockRestore();
            await dropKey();
        };
    };

    it('reports a name taken after the collision check as a conflict', async () => {
        const destination = (await entryAt(user, '/Desktop'))!;
        const targetPath = `${user.home}/Desktop/race-409.txt`;
        await writeFile(user, targetPath, 'occupant');
        const source = await writeFile(
            user,
            `${user.home}/Documents/race-409.txt`,
            'incoming',
        );
        const restore = await simulateLostMoveRace(targetPath);

        try {
            const error = await caught(() =>
                fs.move(user.userId, {
                    source,
                    destinationParent: destination,
                }),
            );
            expect(error.statusCode).toBe(409);
            expect(error.legacyCode).toBe('item_with_same_name_exists');
            expect(error.fields).toMatchObject({ entry_name: 'race-409.txt' });
        } finally {
            await restore();
        }
        expect(await entryAt(user, '/Documents/race-409.txt')).not.toBeNull();
    });

    it('replaces an occupant that arrived after the collision check when overwriting', async () => {
        const destination = (await entryAt(user, '/Desktop'))!;
        const targetPath = `${user.home}/Desktop/race-overwrite.txt`;
        const occupant = await writeFile(user, targetPath, 'occupant');
        const source = await writeFile(
            user,
            `${user.home}/Documents/race-overwrite.txt`,
            'incoming',
        );
        const restore = await simulateLostMoveRace(targetPath);

        let moved: FSEntry;
        try {
            moved = await fs.move(user.userId, {
                source,
                destinationParent: destination,
                overwrite: true,
            });
        } finally {
            await restore();
        }
        expect(moved.path).toBe(targetPath);
        expect(moved.uuid).toBe(source.uuid);
        expect(await readBack(moved)).toBe('incoming');
        expect(
            await server.stores.fsEntry.getEntryByUuid(occupant.uuid),
        ).toBeNull();
    });

    it('dedupes against an occupant that arrived after the collision check', async () => {
        const destination = (await entryAt(user, '/Desktop'))!;
        const targetPath = `${user.home}/Desktop/race-dedupe.txt`;
        await writeFile(user, targetPath, 'occupant');
        const source = await writeFile(
            user,
            `${user.home}/Documents/race-dedupe.txt`,
            'incoming',
        );
        const restore = await simulateLostMoveRace(targetPath);

        let moved: FSEntry;
        try {
            moved = await fs.move(user.userId, {
                source,
                destinationParent: destination,
                dedupeName: true,
            });
        } finally {
            await restore();
        }
        expect(moved.path).toBe(`${user.home}/Desktop/race-dedupe (1).txt`);
    });

    it('replaces metadata on the moved entry and can clear it', async () => {
        const destination = (await entryAt(user, '/Desktop'))!;
        const entry = await writeFile(
            user,
            `${user.home}/Documents/meta-move.txt`,
            'x',
            { metadata: { keep: true } },
        );

        const moved = await fs.move(user.userId, {
            source: entry,
            destinationParent: destination,
            newMetadata: {
                original_path: entry.path,
                objectKey: 'should-be-stripped',
            },
        });
        expect(JSON.parse(moved.metadata!)).toEqual({
            original_path: entry.path,
        });

        const documents = (await entryAt(user, '/Documents'))!;
        const cleared = await fs.move(user.userId, {
            source: moved,
            destinationParent: documents,
            newMetadata: null,
        });
        expect(cleared.metadata).toBeNull();
    });
});

describe('FSService copy', () => {
    let user: TestUser;
    beforeAll(async () => {
        user = await makeUser();
    });

    it('copies a folder caught in a parent loop once', async () => {
        const { a, b } = await makeFolderPair(user, 'loop-copy');
        await plantParentLoop(a, b);

        const walk = failSubtreeWalkAfter(50);
        let copy: FSEntry;
        try {
            copy = await fs.copy(user.userId, {
                source: await primaryEntry(a.uuid),
                destinationParent: (await entryAt(user, '/Desktop'))!,
            });
        } finally {
            walk.mockRestore();
        }

        const children = await server.stores.fsEntry.listChildrenOfParents(
            [copy],
            { limit: 100 },
        );
        expect(children.map((entry) => entry.name).sort()).toEqual([
            'B',
            'in-a.txt',
        ]);
        const copiedB = children.find((entry) => entry.name === 'B')!;
        expect(
            await server.stores.fsEntry.listChildrenOfParents([copiedB], {
                limit: 100,
            }),
        ).toEqual([]);
    });

    it('copies a file, duplicating the bytes under a new key', async () => {
        const source = await writeFile(
            user,
            `${user.home}/Documents/cp.txt`,
            'contents',
        );
        const destination = (await entryAt(user, '/Desktop'))!;

        const copy = await fs.copy(user.userId, {
            source,
            destinationParent: destination,
        });

        expect(copy.uuid).not.toBe(source.uuid);
        expect(copy.path).toBe(`${user.home}/Desktop/cp.txt`);
        expect(copy.size).toBe(8);
        expect(await readBack(copy)).toBe('contents');
        // The source survives.
        expect(await readBack(source)).toBe('contents');
    });

    it('copies a directory tree, recreating children under the new root', async () => {
        await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/cpdir/sub`,
            createMissingParents: true,
        });
        await writeFile(user, `${user.home}/Documents/cpdir/a.txt`, 'a');
        await writeFile(user, `${user.home}/Documents/cpdir/sub/b.txt`, 'b');
        const source = (await entryAt(user, '/Documents/cpdir'))!;
        const destination = (await entryAt(user, '/Desktop'))!;

        const copy = await fs.copy(user.userId, {
            source,
            destinationParent: destination,
            newName: 'cpdir-copy',
        });

        expect(copy.path).toBe(`${user.home}/Desktop/cpdir-copy`);
        const copiedLeaf = await entryAt(user, '/Desktop/cpdir-copy/sub/b.txt');
        expect(copiedLeaf).not.toBeNull();
        expect(await readBack(copiedLeaf!)).toBe('b');
    });

    it('clones an empty file without touching storage', async () => {
        const source = await fs.touch(user.userId, {
            path: `${user.home}/Documents/cp-empty.txt`,
        });
        const destination = (await entryAt(user, '/Desktop'))!;
        const copyObject = vi.spyOn(server.stores.s3Object, 'copyObject');

        const copy = await fs.copy(user.userId, {
            source,
            destinationParent: destination,
        });

        expect(copy.size).toBe(0);
        expect(copy.bucket).toBeNull();
        expect(copyObject).not.toHaveBeenCalled();
        copyObject.mockRestore();
    });

    it('copies a file without metadata that is over the size limit', async () => {
        const destination = (await entryAt(user, '/Desktop'))!;
        const source = await writeFile(
            user,
            `${user.home}/Documents/cp-big-meta.txt`,
            'x',
            { metadata: '{"keep":1}' },
        );
        const kept = await fs.copy(user.userId, {
            source,
            destinationParent: destination,
            newName: 'cp-kept-meta.txt',
        });
        expect(JSON.parse(kept.metadata!)).toMatchObject({ keep: 1 });

        const copied = await fs.copy(user.userId, {
            source: {
                ...source,
                metadata: 'x'.repeat(MAX_ENTRY_METADATA_BYTES + 1),
            },
            destinationParent: destination,
        });
        expect(copied.metadata).toBe(null);
    });

    it('refuses a folder with too many items before removing what it would replace', async () => {
        const destination = (await entryAt(user, '/Desktop'))!;
        await writeFile(user, `${user.home}/Documents/cp-many/a.txt`, 'a', {
            createMissingParents: true,
        });
        await writeFile(user, `${user.home}/Desktop/cp-many/old.txt`, 'old', {
            createMissingParents: true,
        });
        const source = (await entryAt(user, '/Documents/cp-many'))!;
        const totals = vi
            .spyOn(server.stores.fsEntry, 'getSubtreeTotals')
            .mockResolvedValueOnce({ size: 1, entries: MAX_COPY_ENTRIES + 1 });
        try {
            await expect(
                fs.copy(user.userId, {
                    source,
                    destinationParent: destination,
                    overwrite: true,
                }),
            ).rejects.toMatchObject({ statusCode: 400 });
        } finally {
            totals.mockRestore();
        }
        expect(await entryAt(user, '/Desktop/cp-many/old.txt')).toBeTruthy();
    });

    it('clones shortcuts and symlinks as metadata only', async () => {
        const documents = (await entryAt(user, '/Documents'))!;
        const destination = (await entryAt(user, '/Desktop'))!;
        const target = await writeFile(
            user,
            `${user.home}/Documents/cp-target.txt`,
            'x',
        );

        const shortcut = await fs.mkshortcut(user.userId, {
            parent: documents,
            name: 'cp-shortcut',
            target,
        });
        const copiedShortcut = await fs.copy(user.userId, {
            source: shortcut,
            destinationParent: destination,
        });
        expect(copiedShortcut.isShortcut).toBe(true);
        expect(copiedShortcut.shortcutTo).toBe(target.id);

        const symlink = await server.stores.fsEntry.createNonFileEntry({
            userId: user.userId,
            parent: documents,
            name: 'cp-symlink',
            kind: 'symlink',
            symlinkPath: `${user.home}/Documents/cp-target.txt`,
        });
        const copiedSymlink = await fs.copy(user.userId, {
            source: symlink,
            destinationParent: destination,
        });
        expect(copiedSymlink.isSymlink).toBe(true);
        expect(copiedSymlink.symlinkPath).toBe(
            `${user.home}/Documents/cp-target.txt`,
        );
    });

    it('refuses a non-directory destination and a copy into its own subtree', async () => {
        const file = await writeFile(
            user,
            `${user.home}/Documents/cp-notadir.txt`,
            'x',
        );
        const dir = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/cp-self/inner`,
            createMissingParents: true,
        });
        const parentDir = (await entryAt(user, '/Documents/cp-self'))!;

        expect(
            (
                await caught(() =>
                    fs.copy(user.userId, {
                        source: parentDir,
                        destinationParent: file,
                    }),
                )
            ).legacyCode,
        ).toBe('dest_is_not_a_directory');

        expect(
            (
                await caught(() =>
                    fs.copy(user.userId, {
                        source: parentDir,
                        destinationParent: dir,
                    }),
                )
            ).legacyCode,
        ).toBe('cannot_copy_directory_into_itself');

        expect(
            (
                await caught(() =>
                    fs.copy(user.userId, {
                        source: parentDir,
                        destinationParent: parentDir,
                    }),
                )
            ).legacyCode,
        ).toBe('cannot_copy_directory_into_itself');
    });

    it('refuses to overwrite a directory the copied entry sits inside', async () => {
        const inner = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/cp-nest/photos/photos`,
            createMissingParents: true,
        });
        await writeFile(
            user,
            `${user.home}/Documents/cp-nest/photos/photos/a.txt`,
            'keep',
        );
        const nest = (await entryAt(user, '/Documents/cp-nest'))!;

        const refused = await caught(() =>
            fs.copy(user.userId, {
                source: inner,
                destinationParent: nest,
                overwrite: true,
            }),
        );
        expect(refused.statusCode).toBe(400);
        expect(
            await entryAt(user, '/Documents/cp-nest/photos/photos/a.txt'),
        ).toBeTruthy();
    });

    it('handles a destination collision by conflict, overwrite or dedupe', async () => {
        const destination = (await entryAt(user, '/Desktop'))!;
        const source = await writeFile(
            user,
            `${user.home}/Documents/cp-coll.txt`,
            'source',
        );
        await writeFile(user, `${user.home}/Desktop/cp-coll.txt`, 'existing');

        const conflict = await caught(() =>
            fs.copy(user.userId, {
                source,
                destinationParent: destination,
            }),
        );
        expect(conflict.statusCode).toBe(409);
        // v1 wire contract: the GUI's replace/skip prompts key on this
        // code + entry_name; a generic 'conflict' makes them fail silently.
        expect(conflict.legacyCode).toBe('item_with_same_name_exists');
        expect(conflict.fields).toMatchObject({ entry_name: 'cp-coll.txt' });

        const deduped = await fs.copy(user.userId, {
            source,
            destinationParent: destination,
            dedupeName: true,
        });
        expect(deduped.path).toBe(`${user.home}/Desktop/cp-coll (1).txt`);

        const overwritten = await fs.copy(user.userId, {
            source,
            destinationParent: destination,
            overwrite: true,
        });
        expect(await readBack(overwritten)).toBe('source');
    });

    it('does not see a phantom collision after the occupant is renamed', async () => {
        const destination = (await entryAt(user, '/Desktop'))!;
        const source = await writeFile(
            user,
            `${user.home}/Documents/phantom.txt`,
            'src',
        );

        // First copy occupies Desktop/phantom.txt (and primes the path cache).
        const first = await fs.copy(user.userId, {
            source,
            destinationParent: destination,
        });
        expect(first.path).toBe(`${user.home}/Desktop/phantom.txt`);

        // Renaming the occupant frees the path...
        await fs.rename(user.userId, first, 'phantom-renamed.txt');

        // ...so an immediate re-copy must succeed. A stale path-cache entry
        // for the old name used to surface a phantom conflict here — and a
        // Replace against it would have deleted the renamed file.
        const second = await fs.copy(user.userId, {
            source,
            destinationParent: destination,
        });
        expect(second.path).toBe(`${user.home}/Desktop/phantom.txt`);
    });

    it('cleans up and reports 404 when the source object has vanished', async () => {
        const source = await writeFile(
            user,
            `${user.home}/Documents/cp-ghost.txt`,
            'x',
        );
        await server.stores.s3Object.deleteObject(
            source.bucket!,
            source.uuid,
            source.bucketRegion!,
        );
        const destination = (await entryAt(user, '/Desktop'))!;
        const consoleError = vi
            .spyOn(console, 'error')
            .mockImplementation(() => undefined);

        const error = await caught(() =>
            fs.copy(user.userId, { source, destinationParent: destination }),
        );
        expect(error.statusCode).toBe(404);
        expect(error.legacyCode).toBe('subject_does_not_exist');
        expect(error.fields).toEqual({ uid: source.uuid });
        expect(await entryAt(user, '/Documents/cp-ghost.txt')).toBeNull();

        consoleError.mockRestore();
    });
});

describe('FSService copies racing onto one destination', () => {
    let user: TestUser;
    beforeAll(async () => {
        user = await makeUser();
    });

    const seedTree = async (root: string, content: string) => {
        for (const dir of ['', '/assets', '/icons']) {
            await fs.mkdir(user.userId, {
                path: `${user.home}/Documents/${root}${dir}`,
                createMissingParents: true,
            });
            for (const name of ['a.txt', 'b.txt', 'c.txt']) {
                await writeFile(
                    user,
                    `${user.home}/Documents/${root}${dir}/${name}`,
                    content,
                );
            }
        }
    };

    const treeUnder = async (path: string): Promise<string[]> => {
        const root = (await entryAt(user, path))!;
        const found: string[] = [];
        let level = [root];
        while (level.length > 0) {
            const children = await server.stores.fsEntry.listChildrenOfParents(
                level,
                { limit: 1000 },
            );
            found.push(
                ...children.map((entry) =>
                    entry.path.slice(root.path.length),
                ),
            );
            level = children.filter((entry) => entry.isDir);
        }
        return found.sort();
    };

    it('runs two overwriting directory copies one after the other', async () => {
        await seedTree('race-src', 'new');
        await seedTree('race-dst/race-src', 'old');
        const source = (await entryAt(user, '/Documents/race-src'))!;
        const destinationParent = (await entryAt(user, '/Documents/race-dst'))!;

        const copy = () =>
            fs.copy(user.userId, {
                source,
                destinationParent,
                overwrite: true,
            });

        // Hold the first copy after it removed the old tree, where a second
        // one would find no destination and start writing its own.
        const store = server.stores.fsEntry;
        const insert = store.createNonFileEntry.bind(store);
        let reached = () => {};
        let release = () => {};
        const held = new Promise<void>((resolve) => (reached = resolve));
        const gate = new Promise<void>((resolve) => (release = resolve));
        const spy = vi
            .spyOn(store, 'createNonFileEntry')
            .mockImplementation(async (...args: Parameters<typeof insert>) => {
                if (spy.mock.calls.length === 1) {
                    reached();
                    await gate;
                }
                return insert(...args);
            });

        let outcomes: PromiseSettledResult<unknown>[];
        try {
            const first = copy();
            await held;
            const second = copy();
            await new Promise((resolve) => setTimeout(resolve, 400));
            expect(spy).toHaveBeenCalledTimes(1);
            release();
            outcomes = await Promise.allSettled([first, second]);
        } finally {
            release();
            spy.mockRestore();
        }

        expect(outcomes.map((outcome) => outcome.status)).toEqual([
            'fulfilled',
            'fulfilled',
        ]);
        expect(await treeUnder('/Documents/race-dst/race-src')).toEqual(
            await treeUnder('/Documents/race-src'),
        );
        const leaf = await entryAt(
            user,
            '/Documents/race-dst/race-src/icons/c.txt',
        );
        expect(await readBack(leaf!)).toBe('new');
    });

    it('lets a copy that keeps both run while the destination is held', async () => {
        await seedTree('both-src', 'x');
        const source = (await entryAt(user, '/Documents/both-src'))!;
        const destinationParent = (await entryAt(user, '/Documents'))!;
        const redis = server.clients.redis as unknown as {
            set: (key: string, value: string) => Promise<unknown>;
            del: (key: string) => Promise<number>;
        };
        const key = `fs:copy:${destinationParent.uuid}:both-src`;
        await redis.set(key, 'another-copy');
        try {
            const copied = await fs.copy(user.userId, {
                source,
                destinationParent,
                dedupeName: true,
            });
            expect(copied.name).toBe('both-src (1)');
        } finally {
            await redis.del(key);
        }
    });

    it('answers 409 when the destination stays held by another copy', async () => {
        await seedTree('held-src', 'x');
        const source = (await entryAt(user, '/Documents/held-src'))!;
        const destinationParent = (await entryAt(user, '/Desktop'))!;
        const redis = server.clients.redis as unknown as {
            set: (key: string, value: string) => Promise<unknown>;
            del: (key: string) => Promise<number>;
        };
        const key = `fs:copy:${destinationParent.uuid}:held-src`;
        await redis.set(key, 'another-copy');

        vi.useFakeTimers({ toFake: ['setTimeout'] });
        try {
            const pending = caught(() =>
                fs.copy(user.userId, {
                    source,
                    destinationParent,
                    overwrite: true,
                }),
            );
            await vi.advanceTimersByTimeAsync(10_000);
            const refused = await pending;
            expect(refused.statusCode).toBe(409);
            expect(refused.legacyCode).toBe('conflict');
        } finally {
            vi.useRealTimers();
            await redis.del(key);
        }
        expect(await entryAt(user, '/Desktop/held-src')).toBeNull();
    });

    it('answers 409 when a directory the copy is filling was deleted', async () => {
        await seedTree('gone-src', 'x');
        const source = (await entryAt(user, '/Documents/gone-src'))!;
        const destinationParent = (await entryAt(user, '/Desktop'))!;
        const { db } = server.clients;
        const original = db.write.bind(db);
        let inserts = 0;
        const spy = vi
            .spyOn(db, 'write')
            .mockImplementation(async (sql: string, params?: unknown[]) => {
                if (!sql.includes('INSERT INTO fsentries')) {
                    return original(sql, params);
                }
                inserts += 1;
                // The first row is the copy's own root.
                if (inserts === 1) return original(sql, params);
                throw missingParentError();
            });

        let refused: HttpError;
        try {
            refused = await caught(() =>
                fs.copy(user.userId, { source, destinationParent }),
            );
        } finally {
            spy.mockRestore();
        }
        expect(inserts).toBeGreaterThan(1);
        expect(refused.statusCode).toBe(409);
        expect(refused.legacyCode).toBe('conflict');
    });
});

describe('FSService writes into a folder deleted under them', () => {
    let user: TestUser;
    beforeAll(async () => {
        user = await makeUser();
    });

    const expectRefused = async (run: (parent: FSEntry) => Promise<unknown>) => {
        const parent = (await entryAt(user, '/Desktop'))!;
        const db = server.clients.db;
        const original = db.write.bind(db);
        const write = vi
            .spyOn(db, 'write')
            .mockImplementation(async (sql: string, params?: unknown[]) => {
                if (!params?.includes(parent.uuid)) {
                    return original(sql, params);
                }
                throw missingParentError();
            });
        try {
            const error = await caught(() => run(parent));
            expect(error.statusCode).toBe(409);
            expect(error.legacyCode).toBe('conflict');
        } finally {
            write.mockRestore();
        }
    };

    it('refuses a mkdir', () =>
        expectRefused((parent) =>
            fs.mkdir(user.userId, { path: `${parent.path}/late` }),
        ));

    it('refuses a touch', () =>
        expectRefused((parent) =>
            fs.touch(user.userId, { path: `${parent.path}/late.txt` }),
        ));

    it('refuses a shortcut', async () => {
        const target = (await entryAt(user, '/Documents'))!;
        await expectRefused((parent) =>
            fs.mkshortcut(user.userId, { parent, name: 'late-link', target }),
        );
    });

    it('refuses a move and leaves the source where it was', async () => {
        const source = await writeFile(
            user,
            `${user.home}/Documents/stays.txt`,
            'x',
        );
        await expectRefused((destinationParent) =>
            fs.move(user.userId, { source, destinationParent }),
        );
        expect((await entryAt(user, '/Documents/stays.txt'))?.uuid).toBe(
            source.uuid,
        );
    });
});

describe('FSService copy event dispatch', () => {
    let eventsServer: PuterServer;
    let eventsFs: FSService;
    let user: TestUser;

    beforeAll(async () => {
        eventsServer = await setupTestServer({
            events: { enabled: true },
        } as unknown as IConfig);
        eventsFs = eventsServer.services.fs as unknown as FSService;
        const username = `fsev-${Math.random().toString(36).slice(2, 10)}`;
        const created = await eventsServer.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
            free_storage: 100 * 1024 * 1024,
            requires_email_confirmation: false,
        });
        await generateDefaultFsentries(
            eventsServer.clients.db,
            eventsServer.stores.user,
            created,
        );
        const refreshed = (await eventsServer.stores.user.getById(created.id))!;
        user = {
            userId: refreshed.id,
            username: refreshed.username,
            uuid: refreshed.uuid,
            home: `/${refreshed.username}`,
            actor: {
                user: {
                    id: refreshed.id,
                    uuid: refreshed.uuid,
                    username: refreshed.username,
                    email: refreshed.email ?? null,
                    email_confirmed: true,
                } as Actor['user'],
            },
        };
    });

    afterAll(async () => {
        await eventsServer?.shutdown();
    });

    const eventsWriteFile = async (
        path: string,
        content: string,
    ): Promise<FSEntry> => {
        const result = await eventsFs.write(user.userId, {
            fileMetadata: {
                path,
                size: Buffer.byteLength(content),
                contentType: 'text/plain',
            },
            fileContent: content,
        });
        return result.fsEntry;
    };

    const eventsEntryAt = (path: string) =>
        eventsServer.stores.fsEntry.getEntryByPath(`${user.home}${path}`, {
            useTryHardRead: true,
            skipCache: true,
        });

    type AncestorChainLike = Array<{ uid: string; path: string }>;

    // Fresh capture per test: the dispatch is fire-and-forget, so `dispatched`
    // fills in asynchronously and every caller must restore its own spies.
    const captureDispatches = () => {
        const dispatched: Array<{
            key: string;
            path: string;
            uid: string;
            ancestors: AncestorChainLike;
        }> = [];
        const dispatchSpy = vi
            .spyOn(eventsServer.services.events, 'dispatchFs')
            .mockImplementation(async (key, entry, options) => {
                dispatched.push({
                    key,
                    path: entry.path,
                    uid: entry.uid,
                    ancestors: [...((await options?.ancestors?.()) ?? [])],
                });
                return true;
            });
        const walkSpy = vi.spyOn(
            eventsServer.stores.fsEntry,
            'getAncestorChain',
        );
        return {
            dispatched,
            walkSpy,
            restore: () => {
                dispatchSpy.mockRestore();
                walkSpy.mockRestore();
            },
        };
    };

    it('publishes a copied file as a create', async () => {
        const source = await eventsWriteFile(
            `${user.home}/Documents/cpev-file.txt`,
            'x',
        );
        const destination = (await eventsEntryAt('/Desktop'))!;

        const { dispatched, restore } = captureDispatches();
        try {
            const copy = await eventsFs.copy(user.userId, {
                source,
                destinationParent: destination,
                overwrite: false,
            });

            await vi.waitFor(() => expect(dispatched).toHaveLength(1));
            expect(dispatched[0]).toMatchObject({
                key: 'fs.create.file',
                path: copy.path,
                uid: copy.uid,
            });
            expect(dispatched[0].ancestors[0]).toEqual({
                uid: copy.uid,
                path: copy.path,
            });
            expect(
                dispatched[0].ancestors.some((a) => a.uid === destination.uid),
            ).toBe(true);
        } finally {
            restore();
        }
    });

    it('publishes every entry a directory copy creates', async () => {
        await eventsFs.mkdir(user.userId, {
            path: `${user.home}/Documents/cpev/sub`,
            createMissingParents: true,
        });
        await eventsWriteFile(`${user.home}/Documents/cpev/a.txt`, 'a');
        await eventsWriteFile(`${user.home}/Documents/cpev/sub/b.txt`, 'b');
        const source = (await eventsEntryAt('/Documents/cpev'))!;
        const destination = (await eventsEntryAt('/Desktop'))!;

        const { dispatched, restore } = captureDispatches();
        try {
            await eventsFs.copy(user.userId, {
                source,
                destinationParent: destination,
                newName: 'cpev-copy',
                overwrite: false,
            });

            await vi.waitFor(() => expect(dispatched).toHaveLength(4));
            expect(dispatched.map((d) => d.key).sort()).toEqual([
                'fs.create.directory',
                'fs.create.directory',
                'fs.create.file',
                'fs.create.file',
            ]);
            // The source tree itself never publishes — only what the copy made.
            expect(
                dispatched.every((d) => !d.path.startsWith(source.path)),
            ).toBe(true);
        } finally {
            restore();
        }
    });

    it('walks the destination ancestors once for a whole tree', async () => {
        await eventsFs.mkdir(user.userId, {
            path: `${user.home}/Documents/cpev2/sub`,
            createMissingParents: true,
        });
        await eventsWriteFile(`${user.home}/Documents/cpev2/a.txt`, 'a');
        await eventsWriteFile(`${user.home}/Documents/cpev2/sub/b.txt`, 'b');
        const source = (await eventsEntryAt('/Documents/cpev2'))!;
        const destination = (await eventsEntryAt('/Desktop'))!;

        const { dispatched, walkSpy, restore } = captureDispatches();
        try {
            await eventsFs.copy(user.userId, {
                source,
                destinationParent: destination,
                newName: 'cpev2-copy',
                overwrite: false,
            });

            await vi.waitFor(() => expect(dispatched).toHaveLength(4));
            expect(walkSpy).toHaveBeenCalledTimes(1);
            expect(walkSpy.mock.calls[0]?.[0]).toBe(destination.path);

            const nested = dispatched.find((d) =>
                d.path.endsWith('/cpev2-copy/sub/b.txt'),
            )!;
            const destinationChain = await eventsFs.getAncestorChain(
                destination.path,
            );
            expect(nested.ancestors.map((a) => a.path)).toEqual([
                `${user.home}/Desktop/cpev2-copy/sub/b.txt`,
                `${user.home}/Desktop/cpev2-copy/sub`,
                `${user.home}/Desktop/cpev2-copy`,
                ...destinationChain.map((a) => a.path),
            ]);
        } finally {
            restore();
        }
    });

    it('publishes an empty-file clone as a create', async () => {
        const source = await eventsFs.touch(user.userId, {
            path: `${user.home}/Documents/cpev-empty.txt`,
        });
        const destination = (await eventsEntryAt('/Desktop'))!;

        const { dispatched, restore } = captureDispatches();
        try {
            const copy = await eventsFs.copy(user.userId, {
                source,
                destinationParent: destination,
                overwrite: false,
            });

            await vi.waitFor(() => expect(dispatched).toHaveLength(1));
            expect(dispatched[0]).toMatchObject({
                key: 'fs.create.file',
                path: copy.path,
                uid: copy.uid,
            });
        } finally {
            restore();
        }
    });

    it('leaves a copied shortcut and symlink unpublished', async () => {
        const documents = (await eventsEntryAt('/Documents'))!;
        const destination = (await eventsEntryAt('/Desktop'))!;
        const target = await eventsWriteFile(
            `${user.home}/Documents/cpev-link-target.txt`,
            'x',
        );
        const shortcut = await eventsFs.mkshortcut(user.userId, {
            parent: documents,
            name: 'cpev-shortcut',
            target,
        });
        const symlink = await eventsServer.stores.fsEntry.createNonFileEntry({
            userId: user.userId,
            parent: documents,
            name: 'cpev-symlink',
            kind: 'symlink',
            symlinkPath: `${user.home}/Documents/cpev-link-target.txt`,
        });

        const { dispatched, restore } = captureDispatches();
        try {
            await eventsFs.copy(user.userId, {
                source: shortcut,
                destinationParent: destination,
                overwrite: false,
            });
            await eventsFs.copy(user.userId, {
                source: symlink,
                destinationParent: destination,
                overwrite: false,
            });

            // Drain the microtask/nextTick queue so a stray dispatch has
            // somewhere to land before asserting none arrived.
            await new Promise((resolve) => setImmediate(resolve));
            expect(dispatched).toEqual([]);
        } finally {
            restore();
        }
    });

    it('completes the copy when the dispatcher throws', async () => {
        const source = await eventsWriteFile(
            `${user.home}/Documents/cpev-throws.txt`,
            'x',
        );
        const destination = (await eventsEntryAt('/Desktop'))!;
        const dispatchSpy = vi
            .spyOn(eventsServer.services.events, 'dispatchFs')
            .mockImplementation(() => {
                throw new Error('dispatcher is down');
            });

        try {
            const copy = await eventsFs.copy(user.userId, {
                source,
                destinationParent: destination,
                overwrite: false,
            });
            expect(copy.path).toBe(`${user.home}/Desktop/cpev-throws.txt`);
            await expect(
                eventsServer.stores.fsEntry.getEntryByPath(copy.path),
            ).resolves.toMatchObject({ uuid: copy.uuid });
        } finally {
            dispatchSpy.mockRestore();
        }
    });

    it('publishes a recursive delete once per entry, against one surviving chain', async () => {
        await eventsFs.mkdir(user.userId, {
            path: `${user.home}/Documents/rmev/sub`,
            createMissingParents: true,
        });
        await eventsWriteFile(`${user.home}/Documents/rmev/a.txt`, 'a');
        await eventsWriteFile(`${user.home}/Documents/rmev/sub/b.txt`, 'b');
        const root = (await eventsEntryAt('/Documents/rmev'))!;
        const survivors = await eventsServer.stores.fsEntry.getAncestorChain(
            `${user.home}/Documents`,
        );

        const { dispatched, walkSpy, restore } = captureDispatches();
        try {
            await eventsFs.remove(user.userId, {
                entry: root,
                recursive: true,
            });

            await vi.waitFor(() => expect(dispatched).toHaveLength(4));
            expect(new Set(dispatched.map((d) => d.uid)).size).toBe(4);
            for (const d of dispatched) {
                expect(d.key).toBe('fs.remove.node');
                expect(d.ancestors).toEqual(survivors);
            }
            expect(walkSpy).toHaveBeenCalledTimes(1);
            expect(walkSpy.mock.calls[0]?.[0]).toBe(`${user.home}/Documents`);
        } finally {
            restore();
        }
    });
});

describe('FSService restructuring a shared tree', () => {
    let owner: TestUser;
    let holder: TestUser;
    let shared: FSEntry;

    const shareWrite = (entry: FSEntry) =>
        server.services.acl.setUserUser(
            owner.actor,
            holder.actor,
            {
                path: entry.path,
                resolveAncestors: () => fs.getAncestorChain(entry.path),
            },
            'write',
        );

    const asHolder = <T>(run: () => Promise<T>): Promise<T> =>
        runWithContext({ actor: holder.actor }, run);

    const stillThere = async (path: string) =>
        (await server.stores.fsEntry.getEntryByPath(path, {
            skipCache: true,
        })) !== null;

    beforeAll(async () => {
        owner = await makeUser();
        holder = await makeUser();
        shared = await fs.mkdir(owner.userId, {
            path: `${owner.home}/Documents/Contents`,
        });
        await shareWrite(shared);
    });

    it('lets a recipient delete a file inside the shared folder', async () => {
        const file = await writeFile(owner, `${shared.path}/gone.txt`, 'x');

        await asHolder(() => fs.remove(holder.userId, { entry: file }));

        expect(await stillThere(file.path)).toBe(false);
    });

    it('lets a recipient delete a subfolder of the shared folder', async () => {
        const sub = await fs.mkdir(owner.userId, {
            path: `${shared.path}/sub`,
        });
        await writeFile(owner, `${sub.path}/deep.txt`, 'x');

        await asHolder(() =>
            fs.remove(holder.userId, { entry: sub, recursive: true }),
        );

        expect(await stillThere(sub.path)).toBe(false);
        expect(await stillThere(`${sub.path}/deep.txt`)).toBe(false);
    });

    it('lets a recipient rename a file inside the shared folder', async () => {
        const file = await writeFile(owner, `${shared.path}/before.txt`, 'x');

        const renamed = await asHolder(() =>
            fs.rename(holder.userId, file, 'after.txt'),
        );

        expect(renamed.path).toBe(`${shared.path}/after.txt`);
        expect(renamed.userId).toBe(owner.userId);
    });

    it('sends a recipient-trashed item to the owner’s trash, still owned by the owner', async () => {
        const file = await writeFile(owner, `${shared.path}/trashed.txt`, 'x');
        const ownerTrash = (await server.stores.fsEntry.getEntryByPath(
            `${owner.home}/Trash`,
        ))!;

        const moved = await asHolder(() =>
            fs.move(holder.userId, {
                source: file,
                destinationParent: ownerTrash,
                newName: file.uuid,
            }),
        );

        // Always renamed in, so the name cannot report on the Trash.
        expect(moved.path).toBe(
            `${owner.home}/Trash/${file.uuid} (${file.uuid.slice(0, 8)})`,
        );
        expect(moved.userId).toBe(owner.userId);
        expect(await stillThere(file.path)).toBe(false);
    });

    it('puts a trashed item beyond the recipient’s reach', async () => {
        const file = await writeFile(owner, `${shared.path}/hidden.txt`, 'x');
        const ownerTrash = (await server.stores.fsEntry.getEntryByPath(
            `${owner.home}/Trash`,
        ))!;

        const moved = await asHolder(() =>
            fs.move(holder.userId, {
                source: file,
                destinationParent: ownerTrash,
                newName: file.uuid,
            }),
        );

        const reachable = await server.services.acl.check(
            holder.actor,
            {
                path: moved.path,
                resolveAncestors: () => fs.getAncestorChain(moved.path),
            },
            'see',
        );
        expect(reachable).toBe(false);
    });

    it('refuses to let a recipient delete the shared folder itself', async () => {
        const error = await caught(() =>
            asHolder(() =>
                fs.remove(holder.userId, { entry: shared, recursive: true }),
            ),
        );

        expect(error.statusCode).toBe(403);
        expect(error.legacyCode).toBe('forbidden');
        expect(await stillThere(shared.path)).toBe(true);
    });

    it('lets a recipient rename a subfolder inside the shared folder', async () => {
        const sub = await fs.mkdir(owner.userId, {
            path: `${shared.path}/sub-to-rename`,
        });

        const renamed = await asHolder(() =>
            fs.rename(holder.userId, sub, 'sub-renamed'),
        );

        expect(renamed.path).toBe(`${shared.path}/sub-renamed`);
        expect(renamed.userId).toBe(owner.userId);
    });

    it('refuses to let a recipient rename the shared FOLDER itself', async () => {
        // A folder's name is structure the owner's subtree hangs off — only
        // a directly-shared FILE is renameable by its recipient.
        const error = await caught(() =>
            asHolder(() => fs.rename(holder.userId, shared, 'Renamed')),
        );

        expect(error.statusCode).toBe(403);
        expect(await stillThere(shared.path)).toBe(true);
    });

    it('lets a recipient rename a file shared directly with them', async () => {
        const file = await writeFile(owner, `${owner.home}/direct.txt`, 'x');
        await shareWrite(file);

        const renamed = await asHolder(() =>
            fs.rename(holder.userId, file, 'mine.txt'),
        );

        expect(renamed.path).toBe(`${owner.home}/mine.txt`);
        expect(renamed.userId).toBe(owner.userId);
    });

    it('refuses rename to a recipient who holds only read', async () => {
        const file = await writeFile(
            owner,
            `${owner.home}/lookdonttouch.txt`,
            'x',
        );
        await server.services.acl.setUserUser(
            owner.actor,
            holder.actor,
            {
                path: file.path,
                resolveAncestors: () => fs.getAncestorChain(file.path),
            },
            'read',
        );

        const error = await caught(() =>
            asHolder(() => fs.rename(holder.userId, file, 'touched.txt')),
        );

        expect(error.statusCode).toBe(403);
        expect(await stillThere(file.path)).toBe(true);
    });

    it('refuses a stranger with no share at all', async () => {
        const stranger = await makeUser();
        const file = await writeFile(owner, `${shared.path}/private.txt`, 'x');

        const error = await caught(() =>
            runWithContext({ actor: stranger.actor }, () =>
                fs.remove(stranger.userId, { entry: file }),
            ),
        );

        expect(error.statusCode).toBe(403);
        expect(await stillThere(file.path)).toBe(true);
    });
});

describe('FSService ownership in a shared tree', () => {
    let owner: TestUser;
    let holder: TestUser;
    let shared: FSEntry;

    const asHolder = <T>(run: () => Promise<T>): Promise<T> =>
        runWithContext({ actor: holder.actor }, run);

    beforeAll(async () => {
        owner = await makeUser();
        holder = await makeUser();
        shared = await fs.mkdir(owner.userId, {
            path: `${owner.home}/Documents/Team`,
        });
        await server.services.acl.setUserUser(
            owner.actor,
            holder.actor,
            {
                path: shared.path,
                resolveAncestors: () => fs.getAncestorChain(shared.path),
            },
            'write',
        );
    });

    it('gives a folder the recipient creates to the folder owner', async () => {
        const created = await asHolder(() =>
            fs.mkdir(holder.userId, { path: `${shared.path}/from-holder` }),
        );

        expect(created.userId).toBe(owner.userId);
    });

    it('gives a file the recipient writes to the folder owner', async () => {
        const created = await asHolder(() =>
            fs.write(holder.userId, {
                fileMetadata: {
                    path: `${shared.path}/note.txt`,
                    size: 1,
                    contentType: 'text/plain',
                },
                fileContent: 'x',
            }),
        );

        expect(created.fsEntry.userId).toBe(owner.userId);
    });

    it('gives a file the recipient touches to the folder owner', async () => {
        const created = await asHolder(() =>
            fs.touch(holder.userId, { path: `${shared.path}/touched.txt` }),
        );

        expect(created.userId).toBe(owner.userId);
    });

    it('gives intermediate directories to the folder owner', async () => {
        await asHolder(() =>
            fs.write(holder.userId, {
                fileMetadata: {
                    path: `${shared.path}/a/b/deep.txt`,
                    size: 1,
                    contentType: 'text/plain',
                    createMissingParents: true,
                },
                fileContent: 'x',
            }),
        );

        const a = await server.stores.fsEntry.getEntryByPath(
            `${shared.path}/a`,
        );
        const b = await server.stores.fsEntry.getEntryByPath(
            `${shared.path}/a/b`,
        );
        expect(a?.userId).toBe(owner.userId);
        expect(b?.userId).toBe(owner.userId);
    });

    it('gives a copy the recipient makes to the folder owner', async () => {
        const source = await writeFile(
            holder,
            `${holder.home}/Documents/mine.txt`,
            'x',
        );

        const copy = await asHolder(() =>
            fs.copy(holder.userId, {
                source,
                destinationParent: shared,
                newName: 'copied.txt',
            }),
        );

        expect(copy.userId).toBe(owner.userId);
        // The original stays where it was, with its own owner.
        expect(
            (await server.stores.fsEntry.getEntryByPath(source.path))?.userId,
        ).toBe(holder.userId);
    });

    it('hands over an entry the recipient moves in, subtree and all', async () => {
        const dir = await fs.mkdir(holder.userId, {
            path: `${holder.home}/Documents/handover`,
        });
        await writeFile(
            holder,
            `${holder.home}/Documents/handover/inside.txt`,
            'x',
        );

        const moved = await asHolder(() =>
            fs.move(holder.userId, { source: dir, destinationParent: shared }),
        );

        expect(moved.userId).toBe(owner.userId);
        const inside = await server.stores.fsEntry.getEntryByPath(
            `${shared.path}/handover/inside.txt`,
            { skipCache: true },
        );
        expect(inside?.userId).toBe(owner.userId);
    });
});

describe('FSService storage allowance in a shared tree', () => {
    let limitedServer: PuterServer;
    let limitedFs: FSService;

    beforeAll(async () => {
        limitedServer = await setupTestServer({
            is_storage_limited: true,
        } as never);
        limitedFs = limitedServer.services.fs as unknown as FSService;
    });

    afterAll(async () => {
        await limitedServer?.shutdown();
    });

    const quotaUser = async (freeStorage: number) => {
        const username = `fsqs-${Math.random().toString(36).slice(2, 10)}`;
        const created = await limitedServer.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
            free_storage: freeStorage,
            requires_email_confirmation: false,
        });
        await generateDefaultFsentries(
            limitedServer.clients.db,
            limitedServer.stores.user,
            created,
        );
        const refreshed = (await limitedServer.stores.user.getById(
            created.id,
        ))!;
        await clearUploadReservations(limitedServer, refreshed.id);
        return {
            userId: refreshed.id,
            home: `/${username}`,
            actor: {
                user: {
                    id: refreshed.id,
                    uuid: refreshed.uuid,
                    username: refreshed.username,
                    email: refreshed.email ?? null,
                    email_confirmed: true,
                } as Actor['user'],
            } as Actor,
        };
    };

    it('charges the folder owner, so their limit stops the writer', async () => {
        const owner = await quotaUser(64);
        const holder = await quotaUser(10 * 1024 * 1024);
        const shared = await limitedFs.mkdir(owner.userId, {
            path: `${owner.home}/Documents/Tight`,
        });
        await limitedServer.services.acl.setUserUser(
            owner.actor,
            holder.actor,
            {
                path: shared.path,
                resolveAncestors: () => limitedFs.getAncestorChain(shared.path),
            },
            'write',
        );

        const body = 'x'.repeat(4096);
        const error = await caught(() =>
            runWithContext({ actor: holder.actor }, () =>
                limitedFs.write(holder.userId, {
                    fileMetadata: {
                        path: `${shared.path}/big.txt`,
                        size: body.length,
                    },
                    fileContent: body,
                }),
            ),
        );

        expect(error.statusCode).toBe(413);
        expect(error.legacyCode).toBe('storage_limit_reached');
        // The same write into the writer's own roomy home still goes through,
        // so it was the owner's limit that stopped it, not a blanket refusal.
        await runWithContext({ actor: holder.actor }, () =>
            limitedFs.write(holder.userId, {
                fileMetadata: {
                    path: `${holder.home}/Documents/big.txt`,
                    size: body.length,
                },
                fileContent: body,
            }),
        );
    });

    it('counts a collaborator’s pending signed upload against the folder owner', async () => {
        const owner = await quotaUser(64);
        const holder = await quotaUser(10 * 1024 * 1024);
        const shared = await limitedFs.mkdir(owner.userId, {
            path: `${owner.home}/Documents/TightSigned`,
        });
        await limitedServer.services.acl.setUserUser(
            owner.actor,
            holder.actor,
            {
                path: shared.path,
                resolveAncestors: () => limitedFs.getAncestorChain(shared.path),
            },
            'write',
        );

        await runWithContext({ actor: holder.actor }, () =>
            limitedFs.startUrlWrite(holder.userId, {
                fileMetadata: { path: `${shared.path}/big.bin`, size: 40 },
            }),
        );

        const error = await caught(() =>
            runWithContext({ actor: owner.actor }, () =>
                limitedFs.startUrlWrite(owner.userId, {
                    fileMetadata: {
                        path: `${owner.home}/Documents/own.bin`,
                        size: 40,
                    },
                }),
            ),
        );
        expect(error.statusCode).toBe(413);
        expect(error.legacyCode).toBe('storage_limit_reached');

        // Unaffected: it was the owner's limit that stopped the write above,
        // not a blanket refusal of the holder.
        await expect(
            runWithContext({ actor: holder.actor }, () =>
                limitedFs.startUrlWrite(holder.userId, {
                    fileMetadata: {
                        path: `${holder.home}/Documents/own.bin`,
                        size: 40,
                    },
                }),
            ),
        ).resolves.toMatchObject({ uploadMode: 'single' });
    });

    // `holder` moves a file into a folder `owner` shared with write access,
    // over a 30-byte file of the owner's there.
    const moveOverOwnersFile = async (
        ownerFree: number,
        movedBytes: number,
    ) => {
        const owner = await quotaUser(ownerFree);
        const holder = await quotaUser(1024);
        const shared = await limitedFs.mkdir(owner.userId, {
            path: `${owner.home}/Documents/Inbox`,
        });
        await limitedServer.services.acl.setUserUser(
            owner.actor,
            holder.actor,
            {
                path: shared.path,
                resolveAncestors: () => limitedFs.getAncestorChain(shared.path),
            },
            'write',
        );
        await limitedFs.write(owner.userId, {
            fileMetadata: { path: `${shared.path}/report.txt`, size: 30 },
            fileContent: 'o'.repeat(30),
        });
        const { fsEntry: source } = await limitedFs.write(holder.userId, {
            fileMetadata: {
                path: `${holder.home}/Documents/report.txt`,
                size: movedBytes,
            },
            fileContent: 'h'.repeat(movedBytes),
        });
        const move = (overwrite = true) =>
            runWithContext({ actor: holder.actor }, () =>
                limitedFs.move(holder.userId, {
                    source,
                    destinationParent: shared,
                    overwrite,
                }),
            );
        const entryAt = (path: string) =>
            limitedServer.stores.fsEntry.getEntryByPath(path, {
                useTryHardRead: true,
            });
        return { owner, holder, shared, move, entryAt };
    };

    it("refuses a move into the owner's tree before its overwrite removes anything", async () => {
        // 30 of 64 bytes are used; 70 more don't fit even with the 30 freed.
        const { owner, holder, shared, move, entryAt } =
            await moveOverOwnersFile(64, 70);

        const error = await caught(() => move());
        expect(error.statusCode).toBe(413);
        expect(error.legacyCode).toBe('storage_limit_reached');
        const occupant = await entryAt(`${shared.path}/report.txt`);
        expect(occupant?.userId).toBe(owner.userId);
        expect(occupant?.size).toBe(30);
        expect(
            await entryAt(`${holder.home}/Documents/report.txt`),
        ).not.toBeNull();
    });

    it("credits the entry a move into the owner's tree replaces", async () => {
        // 30 of 64 bytes are used: the 50 moved fit only once the 30 are freed.
        const { owner, move } = await moveOverOwnersFile(64, 50);

        const moved = await move();
        expect(moved.userId).toBe(owner.userId);
        await expect(
            limitedFs.getUsersStorageAllowance(owner.userId),
        ).resolves.toEqual({ curr: 50, max: 64 });
    });

    it("answers a same-name move into a full owner's tree with the name conflict, then replaces it", async () => {
        // The owner's 30 of 30 bytes are the occupant; the move is 30 too.
        const { owner, shared, move, entryAt } = await moveOverOwnersFile(
            30,
            30,
        );

        const error = await caught(() => move(false));
        expect(error.statusCode).toBe(409);
        expect(error.legacyCode).toBe('item_with_same_name_exists');
        expect((await entryAt(`${shared.path}/report.txt`))?.userId).toBe(
            owner.userId,
        );

        const moved = await move(true);
        expect(moved.userId).toBe(owner.userId);
        await expect(
            limitedFs.getUsersStorageAllowance(owner.userId),
        ).resolves.toEqual({ curr: 30, max: 30 });
    });
});

describe('FSService access checks', () => {
    let owner: TestUser;
    let stranger: TestUser;
    let file: FSEntry;

    beforeAll(async () => {
        owner = await makeUser();
        stranger = await makeUser();
        file = await writeFile(owner, `${owner.home}/Documents/acl.txt`, 'x');
    });

    it('allows the owner to write their own file', async () => {
        await expect(
            fs.checkFSAccess(file, owner.actor, 'write'),
        ).resolves.toBeUndefined();
    });

    it('hides another user’s file behind a 404 rather than leaking its existence', async () => {
        const error = await caught(() =>
            fs.checkFSAccess(file, stranger.actor, 'read'),
        );
        expect(error.statusCode).toBe(404);
        expect(error.legacyCode).toBe('subject_does_not_exist');
    });

    it('allows a stranger once the owner grants read on the entry', async () => {
        await server.services.permission.grantUserUserPermission(
            owner.actor,
            stranger.username,
            `fs:${file.uuid}:read`,
        );

        await expect(
            fs.checkFSAccess(file, stranger.actor, 'read'),
        ).resolves.toBeUndefined();

        // …but not to write it.
        const error = await caught(() =>
            fs.checkFSAccess(file, stranger.actor, 'write'),
        );
        expect(error.statusCode).toBe(403);
        expect(error.legacyCode).toBe('access_denied');
    });

    it('rejects a missing entry', async () => {
        const error = await caught(() =>
            fs.checkFSAccess(null as unknown as FSEntry, owner.actor, 'read'),
        );
        expect(error.statusCode).toBe(400);
    });
});

describe('FSService permission rules', () => {
    let user: TestUser;
    let file: FSEntry;

    beforeAll(async () => {
        user = await makeUser();
        file = await writeFile(user, `${user.home}/Documents/perm.txt`, 'x');
    });

    it('rewrites a path-addressed fs permission to its uuid form', async () => {
        await expect(
            server.services.permission.rewritePermission(
                `fs:${file.path}:read`,
            ),
        ).resolves.toBe(`fs:${file.uuid}:read`);
    });

    it('keeps the manage prefix when rewriting', async () => {
        const rewritten = await server.services.permission.rewritePermission(
            `manage:fs:${file.path}:write`,
        );
        expect(rewritten).toBe(`manage:fs:${file.uuid}:write`);
    });

    it('rejects a path that does not resolve to an entry', async () => {
        const error = await caught(() =>
            server.services.permission.rewritePermission(
                `fs:${user.home}/Documents/missing.txt:read`,
            ),
        );
        expect(error.statusCode).toBe(404);
        expect(error.legacyCode).toBe('subject_does_not_exist');
    });

    // The old raw `split('fs:')` dropped the mode and stripped the trailing `fs`, resolving this to a bare `fs:<home_uuid>` that subsumes every mode.
    it('does not let an embedded fs: escalate a scoped grant to a bare one', async () => {
        const error = await caught(() =>
            server.services.permission.rewritePermission(
                `fs:${user.home}fs:junk:read`,
            ),
        );
        expect(error.statusCode).toBe(404);
        expect(error.legacyCode).toBe('subject_does_not_exist');
    });

    it('keeps the mode when a later component contains fs:', async () => {
        // `fs` in the mode position is data, not a delimiter: the path resolves and the mode is preserved, never collapsed to bare.
        await expect(
            server.services.permission.rewritePermission(
                `fs:${file.path}:fs:read`,
            ),
        ).resolves.toBe(`fs:${file.uuid}:fs:read`);
    });

    it('leaves uuid-addressed and non-fs permissions untouched', async () => {
        await expect(
            server.services.permission.rewritePermission(
                `fs:${file.uuid}:read`,
            ),
        ).resolves.toBe(`fs:${file.uuid}:read`);
        await expect(
            server.services.permission.rewritePermission('kv:read'),
        ).resolves.toBe('kv:read');
    });

    it('grants the owner every fs mode on their own entry', async () => {
        for (const mode of ['see', 'list', 'read', 'write']) {
            await expect(
                server.services.permission.check(
                    user.actor,
                    `fs:${file.uuid}:${mode}`,
                ),
            ).resolves.toBe(true);
        }
    });

    it('does not grant a different user anything on that entry', async () => {
        const stranger = await makeUser();
        await expect(
            server.services.permission.check(
                stranger.actor,
                `fs:${file.uuid}:read`,
            ),
        ).resolves.toBe(false);
    });

    it('does not treat a missing entry as owned', async () => {
        await expect(
            server.services.permission.check(user.actor, `fs:${uuidv4()}:read`),
        ).resolves.toBe(false);
    });

    it('gives an app implicit access inside its own AppData subtree only', async () => {
        const appUid = `app-${uuidv4()}`;
        const appDataRoot = await fs.mkdir(user.userId, {
            path: `${user.home}/AppData/${appUid}`,
        });
        const inside = await writeFile(
            user,
            `${user.home}/AppData/${appUid}/state.json`,
            '{}',
        );
        const outside = await writeFile(
            user,
            `${user.home}/Documents/outside.json`,
            '{}',
        );
        const appActor = makeActor({
            user: user.actor.user,
            app: { uid: appUid },
        });

        await expect(
            server.services.permission.check(
                appActor,
                `fs:${appDataRoot.uuid}:write`,
            ),
        ).resolves.toBe(true);
        await expect(
            server.services.permission.check(
                appActor,
                `fs:${inside.uuid}:write`,
            ),
        ).resolves.toBe(true);
        await expect(
            server.services.permission.check(
                appActor,
                `fs:${outside.uuid}:write`,
            ),
        ).resolves.toBe(false);
    });

    it('explodes a wide fs mode into the narrower ones plus manage', async () => {
        const higher = await server.services.permission.getHigherPermissions(
            `fs:${file.uuid}:see`,
        );

        expect(higher).toEqual(
            expect.arrayContaining([
                `fs:${file.uuid}:see`,
                `fs:${file.uuid}:list`,
                `fs:${file.uuid}:read`,
                `fs:${file.uuid}:write`,
                `manage:fs:${file.uuid}`,
            ]),
        );
    });

    it('keeps the sub-scope when it widens a mode', async () => {
        const higher = await server.services.permission.getHigherPermissions(
            `fs:${file.uuid}:see:thumbnail`,
        );

        expect(higher).toContain(`fs:${file.uuid}:read:thumbnail`);
    });

    it('does not widen the narrowest mode', async () => {
        const higher = await server.services.permission.getHigherPermissions(
            `fs:${file.uuid}:write`,
        );
        expect(higher).not.toContain(`fs:${file.uuid}:read`);
    });

    it('lets a manage grant answer a write on the narrowest mode', async () => {
        const higher = await server.services.permission.getHigherPermissions(
            `fs:${file.uuid}:write`,
        );
        expect(higher).toContain(`manage:fs:${file.uuid}`);
    });

    it('never offers the bare entry as a parent of a moded permission', async () => {
        const higher = await server.services.permission.getHigherPermissions(
            `fs:${file.uuid}:write`,
        );
        expect(higher).not.toContain(`fs:${file.uuid}`);
    });

    it('refuses to grant an entry with no mode', async () => {
        const stranger = await makeUser();
        for (const specifier of [file.path, file.uuid]) {
            const error = await caught(() =>
                server.services.permission.grantUserUserPermission(
                    user.actor,
                    stranger.username,
                    `fs:${specifier}`,
                ),
            );
            expect(error.statusCode).toBe(400);
            expect(error.legacyCode).toBe('bad_request');
        }
    });

    // A row an earlier bug could still have written: it names the entry and no
    // mode, so the parent walk once let it answer read, write and delete.
    it('resolves nothing for a stored permission with no mode', async () => {
        const app = (await server.stores.app.create(
            {
                name: `perm-${uuidv4()}`,
                title: 'FS permission test',
                index_url: 'https://perm.test/',
            },
            { ownerUserId: user.userId },
        )) as { id: number; uid: string };
        const appActor = makeActor({
            user: user.actor.user,
            app: { uid: app.uid, id: app.id },
        });

        await server.stores.permission.upsertUserAppPerm(
            user.userId,
            app.id,
            `fs:${file.uuid}`,
            {},
        );

        for (const mode of ['see', 'list', 'read', 'write']) {
            await expect(
                server.services.permission.check(
                    appActor,
                    `fs:${file.uuid}:${mode}`,
                ),
            ).resolves.toBe(false);
        }

        // The same row with a mode on it still resolves, and only that far.
        await server.services.permission.grantUserAppPermission(
            user.actor,
            app.uid,
            `fs:${file.uuid}:read`,
        );
        await expect(
            server.services.permission.check(appActor, `fs:${file.uuid}:read`),
        ).resolves.toBe(true);
        await expect(
            server.services.permission.check(appActor, `fs:${file.uuid}:write`),
        ).resolves.toBe(false);
    });
});

// -- Cross-app AppData (app-data:<uid>:fs:<class>) ----------------------

describe('FSService — cross-app AppData access', () => {
    let owner: TestUser;
    let calendar: { id: number; uid: string };
    let contacts: { id: number; uid: string };
    let calendarActor: Actor;
    let contactsFile: FSEntry;
    let contactsRoot: FSEntry;

    const makeRealApp = async (
        ownerUserId: number,
        fields: Record<string, unknown> = {},
    ): Promise<{ id: number; uid: string }> => {
        const name = `fsx-${uuidv4()}`;
        return (await server.stores.app.create(
            {
                name,
                title: 'FS cross-app test',
                index_url: `https://${name}.test/`,
                ...fields,
            },
            { ownerUserId },
        )) as { id: number; uid: string };
    };

    const grant = (permission: string) =>
        runWithContext({ actor: owner.actor }, () =>
            server.services.permission.grantUserAppPermission(
                owner.actor,
                calendar.uid,
                permission,
            ),
        );

    const asCalendar = <T>(fn: () => T | Promise<T>) =>
        runWithContext({ actor: calendarActor }, fn);

    /** An AppData subtree with one file in it, as opening the app would leave. */
    const seedAppData = async (
        appUid: string,
        name = 'state.json',
    ): Promise<FSEntry> => {
        await fs.mkdir(owner.userId, {
            path: `${owner.home}/AppData/${appUid}`,
            createMissingParents: true,
        });
        return writeFile(
            owner,
            `${owner.home}/AppData/${appUid}/${name}`,
            '{}',
        );
    };

    beforeEach(async () => {
        owner = await makeUser();
        calendar = await makeRealApp(owner.userId);
        contacts = await makeRealApp(owner.userId);
        calendarActor = makeActor({
            user: owner.actor.user,
            app: { uid: calendar.uid, id: calendar.id },
        });
        contactsRoot = await fs.mkdir(owner.userId, {
            path: `${owner.home}/AppData/${contacts.uid}`,
            createMissingParents: true,
        });
        contactsFile = await writeFile(
            owner,
            `${owner.home}/AppData/${contacts.uid}/state.json`,
            '{"a":1}',
        );
    });

    it('gives no access without a grant', async () => {
        await expect(
            server.services.permission.check(
                calendarActor,
                `fs:${contactsFile.uuid}:read`,
            ),
        ).resolves.toBe(false);
    });

    it('reads another app’s AppData with the read class', async () => {
        await grant(appDataPermission(contacts.uid, 'fs', 'read'));
        await expect(
            server.services.permission.check(
                calendarActor,
                `fs:${contactsFile.uuid}:read`,
            ),
        ).resolves.toBe(true);
        // Read does not carry write.
        await expect(
            server.services.permission.check(
                calendarActor,
                `fs:${contactsFile.uuid}:write`,
            ),
        ).resolves.toBe(false);
    });

    it('covers the subtree root and its descendants', async () => {
        await grant(appDataPermission(contacts.uid, 'fs', 'read'));
        for (const uuid of [contactsRoot.uuid, contactsFile.uuid]) {
            await expect(
                server.services.permission.check(
                    calendarActor,
                    `fs:${uuid}:read`,
                ),
            ).resolves.toBe(true);
        }
    });

    it('refuses when the target app has opted out of sharing', async () => {
        const closed = await makeRealApp(owner.userId, {
            metadata: JSON.stringify({ share_app_data: false }),
        });
        const closedFile = await seedAppData(closed.uid);
        await grant(appDataPermission(closed.uid, 'fs', 'read'));
        await expect(
            server.services.permission.check(
                calendarActor,
                `fs:${closedFile.uuid}:read`,
            ),
        ).resolves.toBe(false);
    });

    it('does not let a grant for one app reach another', async () => {
        const third = await makeRealApp(owner.userId);
        const thirdFile = await seedAppData(third.uid);
        await grant(appDataPermission(contacts.uid, 'fs', 'read'));
        await expect(
            server.services.permission.check(
                calendarActor,
                `fs:${thirdFile.uuid}:read`,
            ),
        ).resolves.toBe(false);
    });

    // -- The delete guard ------------------------------------------------

    it('refuses delete, move, and rename with only the write class', async () => {
        await grant(appDataPermission(contacts.uid, 'fs', 'write'));
        // ACL would allow all three: they ask for `fs:write`, which the grant
        // satisfies. The guard is what separates them.
        await expect(
            asCalendar(() => fs.remove(owner.userId, { entry: contactsFile })),
        ).rejects.toMatchObject({ statusCode: 403 });
        await expect(
            asCalendar(() =>
                fs.rename(owner.userId, contactsFile, 'renamed.json'),
            ),
        ).rejects.toMatchObject({ statusCode: 403 });

        const desktop = (await server.stores.fsEntry.getEntryByPath(
            `${owner.home}/Desktop`,
        ))!;
        await expect(
            asCalendar(() =>
                fs.move(owner.userId, {
                    source: contactsFile,
                    destinationParent: desktop as unknown as FSEntry,
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('allows delete once the delete class is granted', async () => {
        await grant(appDataPermission(contacts.uid, 'fs', 'delete'));
        await asCalendar(() =>
            fs.remove(owner.userId, { entry: contactsFile }),
        );
        expect(
            await server.stores.fsEntry.getEntryByPath(contactsFile.path),
        ).toBeFalsy();
    });

    it('allows rename once the delete class is granted', async () => {
        await grant(appDataPermission(contacts.uid, 'fs', 'delete'));
        const renamed = await asCalendar(() =>
            fs.rename(owner.userId, contactsFile, 'renamed.json'),
        );
        expect(renamed.name).toBe('renamed.json');
    });

    it('leaves an app’s own AppData deletable', async () => {
        // The guard must only fire on a *foreign* subtree, or every app loses
        // the ability to clean up after itself.
        const ownFile = await seedAppData(calendar.uid, 'own.json');
        await asCalendar(() => fs.remove(owner.userId, { entry: ownFile }));
        expect(
            await server.stores.fsEntry.getEntryByPath(ownFile.path),
        ).toBeFalsy();
    });

    it('leaves the owning user unaffected by the guard', async () => {
        // No app actor in context at all — the plain user path must not change.
        await fs.remove(owner.userId, { entry: contactsFile });
        expect(
            await server.stores.fsEntry.getEntryByPath(contactsFile.path),
        ).toBeFalsy();
    });

    it('refuses an access-token actor whose issuer is the granted app', async () => {
        // The token carries no `app` of its own, so a guard keyed on `actor.app`
        // would skip entirely — failing open where the read/write implicator
        // fails closed.
        await grant(appDataPermission(contacts.uid, 'fs', 'write'));
        const tokenActor = makeActor({
            user: owner.actor.user,
            accessToken: {
                uid: 'tok-cross-app',
                issuer: calendarActor,
                fullAccess: false,
            },
        });

        await expect(
            runWithContext({ actor: tokenActor }, () =>
                fs.remove(owner.userId, { entry: contactsFile }),
            ),
        ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('lets system-initiated repair through the guard', async () => {
        // Ghost-fsentry cleanup runs during an unrelated caller's *read*, so it
        // is not that caller's action. Without the opt-out the repair is refused
        // and the orphaned row is never reaped.
        await grant(appDataPermission(contacts.uid, 'fs', 'read'));
        await asCalendar(() =>
            fs.remove(owner.userId, {
                entry: contactsFile,
                systemInitiated: true,
            }),
        );
        expect(
            await server.stores.fsEntry.getEntryByPath(contactsFile.path),
        ).toBeFalsy();
    });

    // -- Carrying AppData out of AppData ---------------------------------

    describe('the AppData folder or home as a whole', () => {
        let appData: FSEntry;
        let desktop: FSEntry;
        let closedUid: string;
        let closedId: number;
        let closedFile: FSEntry;

        beforeEach(async () => {
            const closed = await makeRealApp(owner.userId, {
                metadata: JSON.stringify({ share_app_data: false }),
            });
            closedUid = closed.uid;
            closedId = closed.id;
            closedFile = await seedAppData(closed.uid);
            appData = (await entryAt(owner, '/AppData'))!;
            desktop = (await entryAt(owner, '/Desktop'))!;
        });

        it('refuses an app copying, moving or renaming it past a closed app', async () => {
            const into = { source: appData, destinationParent: desktop };
            await expect(
                asCalendar(() =>
                    fs.copy(owner.userId, { ...into, newName: 'grab' }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
            await expect(
                asCalendar(() =>
                    fs.move(owner.userId, { ...into, newName: 'grab' }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
            await expect(
                asCalendar(() => fs.rename(owner.userId, appData, 'grab')),
            ).rejects.toMatchObject({ statusCode: 403 });
            expect(await entryAt(owner, '/Desktop/grab')).toBeFalsy();
            expect(await entryAt(owner, '/grab')).toBeFalsy();

            // The home carries the same folder.
            const home = (await entryAt(owner, ''))!;
            const elsewhere = (await entryAt(await makeUser(), '/Desktop'))!;
            await expect(
                asCalendar(() =>
                    fs.copy(owner.userId, {
                        source: home,
                        destinationParent: elsewhere,
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it("keeps a closed app's folder out of what an app lists, deleted or not", async () => {
            const listed = async () => {
                const uids: string[] = [];
                for await (const page of fs.listDirectoryPages(appData.uuid))
                    uids.push(...page.map((entry) => entry.name));
                return uids;
            };
            const page = async () =>
                (await fs.listDirectory(appData.uuid)).map(({ name }) => name);
            for (const deleted of [false, true]) {
                if (deleted) await server.stores.app.delete(closedId);
                for (const list of [listed, page]) {
                    const names = await asCalendar(list);
                    expect(names).toContain(contacts.uid);
                    expect(names).not.toContain(closedUid);
                    expect(await list()).toContain(closedUid);
                }
            }
            await expect(
                asCalendar(() =>
                    fs.copy(owner.userId, {
                        source: appData,
                        destinationParent: desktop,
                        newName: 'grab',
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it("refuses an app deleting or emptying it past another app's data", async () => {
            const home = (await entryAt(owner, ''))!;
            for (const input of [
                { entry: appData, recursive: true },
                { entry: appData, recursive: true, descendantsOnly: true },
                { entry: home, recursive: true, descendantsOnly: true },
            ]) {
                await expect(
                    asCalendar(() => fs.remove(owner.userId, input)),
                ).rejects.toMatchObject({ statusCode: 403 });
            }
            expect(await entryAt(owner, '/Desktop')).toBeTruthy();
            expect(
                await entryAt(owner, `/AppData/${contacts.uid}/state.json`),
            ).toBeTruthy();
            expect(
                await entryAt(owner, `/AppData/${closedUid}/state.json`),
            ).toBeTruthy();
        });

        it("refuses an app creating a closed app's root before its first launch", async () => {
            const fresh = await makeRealApp(owner.userId, {
                metadata: JSON.stringify({ share_app_data: false }),
            });
            const target = `${owner.home}/AppData/${fresh.uid}`;
            const folder = await fs.mkdir(owner.userId, {
                path: `${owner.home}/Documents/plant-${uuidv4().slice(0, 8)}`,
            });

            await expect(
                asCalendar(() => writeFile(owner, target, 'x')),
            ).rejects.toMatchObject({ statusCode: 403 });
            await expect(
                asCalendar(() =>
                    writeFile(owner, `${target}/state.json`, 'x', {
                        createMissingParents: true,
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
            await expect(
                asCalendar(() =>
                    fs.copy(owner.userId, {
                        source: folder,
                        destinationParent: appData,
                        newName: fresh.uid,
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
            await expect(
                asCalendar(() => fs.mkdir(owner.userId, { path: target })),
            ).rejects.toMatchObject({ statusCode: 403 });
            await expect(
                asCalendar(() =>
                    fs.mkdir(owner.userId, {
                        path: `${target}/nested`,
                        createMissingParents: true,
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
            await expect(
                asCalendar(() => fs.touch(owner.userId, { path: target })),
            ).rejects.toMatchObject({ statusCode: 403 });
            const directory = {
                directory: true,
                fileMetadata: {
                    path: target,
                    size: 0,
                    createMissingParents: true,
                },
            };
            await expect(
                asCalendar(() => fs.startUrlWrite(owner.userId, directory)),
            ).rejects.toMatchObject({ statusCode: 403 });
            const sibling = `${owner.home}/Documents/batch-${uuidv4()}`;
            await expect(
                asCalendar(() =>
                    fs.batchStartUrlWrites(owner.userId, [
                        {
                            directory: true,
                            fileMetadata: { path: sibling, size: 0 },
                        },
                        directory,
                    ]),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
            expect(
                await server.stores.fsEntry.getEntryByPath(sibling),
            ).toBeFalsy();
            await expect(
                asCalendar(() =>
                    fs.mkshortcut(owner.userId, {
                        parent: appData,
                        name: fresh.uid,
                        target: folder,
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
            expect(await entryAt(owner, `/AppData/${fresh.uid}`)).toBeFalsy();

            // An app that shares its data has no such place to keep.
            const open = await makeRealApp(owner.userId);
            const copied = await asCalendar(() =>
                fs.copy(owner.userId, {
                    source: folder,
                    destinationParent: appData,
                    newName: open.uid,
                }),
            );
            expect(copied.path).toBe(`${owner.home}/AppData/${open.uid}`);
        });

        it('refuses an app moving or renaming it with only the write class', async () => {
            await fs.remove(owner.userId, {
                entry: (await entryAt(owner, `/AppData/${closedUid}`))!,
                recursive: true,
            });
            await grant(appDataPermission(contacts.uid, 'fs', 'write'));
            await expect(
                asCalendar(() =>
                    fs.move(owner.userId, {
                        source: appData,
                        destinationParent: desktop,
                        newName: 'grab',
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
            await expect(
                asCalendar(() => fs.rename(owner.userId, appData, 'grab')),
            ).rejects.toMatchObject({ statusCode: 403 });
            expect(
                await entryAt(owner, `/AppData/${contacts.uid}/state.json`),
            ).toBeTruthy();
        });

        describe('with only its own data there', () => {
            let folder: FSEntry;

            beforeEach(async () => {
                for (const uid of [closedUid, contacts.uid]) {
                    await fs.remove(owner.userId, {
                        entry: (await entryAt(owner, `/AppData/${uid}`))!,
                        recursive: true,
                    });
                }
                await seedAppData(calendar.uid, 'own.json');
                folder = await fs.mkdir(owner.userId, {
                    path: `${owner.home}/stand-in`,
                });
                await fs.mkdir(owner.userId, {
                    path: `${folder.path}/${closedUid}`,
                });
            });

            it('refuses an app moving or renaming it', async () => {
                await expect(
                    asCalendar(() => fs.rename(owner.userId, appData, 'old')),
                ).rejects.toMatchObject({ statusCode: 403 });
                await expect(
                    asCalendar(() =>
                        fs.move(owner.userId, {
                            source: appData,
                            destinationParent: desktop,
                        }),
                    ),
                ).rejects.toMatchObject({ statusCode: 403 });
                expect((await entryAt(owner, '/AppData'))?.uuid).toBe(
                    appData.uuid,
                );
            });

            it('refuses an app putting another folder in its place', async () => {
                const home = (await entryAt(owner, ''))!;
                await asCalendar(() =>
                    fs.remove(owner.userId, {
                        entry: appData,
                        recursive: true,
                    }),
                );
                for (const name of ['AppData', 'appdata']) {
                    const into = {
                        source: folder,
                        destinationParent: home,
                        newName: name,
                    };
                    for (const place of [
                        () => fs.rename(owner.userId, folder, name),
                        () => fs.move(owner.userId, into),
                        () => fs.copy(owner.userId, into),
                    ]) {
                        await expect(asCalendar(place)).rejects.toMatchObject({
                            statusCode: 403,
                        });
                    }
                }
                expect(await entryAt(owner, '/AppData')).toBeFalsy();

                // A new, empty one holds nobody's folder.
                await asCalendar(() =>
                    fs.mkdir(owner.userId, { path: `${owner.home}/AppData` }),
                );
                expect(await entryAt(owner, '/AppData')).toBeTruthy();
            });

            it('lets the user do both', async () => {
                const actor = makeActor({ user: owner.actor.user });
                const asOwner = <T>(fn: () => T | Promise<T>) =>
                    runWithContext({ actor }, fn);
                await asOwner(() => fs.rename(owner.userId, appData, 'old'));
                await asOwner(() => fs.rename(owner.userId, folder, 'AppData'));
                expect((await entryAt(owner, '/AppData'))?.uuid).toBe(
                    folder.uuid,
                );
            });
        });

        it('counts a folder in it that the replica has not seen yet', async () => {
            // Replica reads miss every child of AppData; SQLite's pread calls
            // read, so it is pinned to the real one.
            const db = server.clients.db;
            const read = (Object.getPrototypeOf(db) as typeof db).read;
            vi.spyOn(db, 'pread').mockImplementation((sql, params) =>
                read.call(db, sql, params),
            );
            vi.spyOn(db, 'read').mockImplementation(async (sql, params) =>
                sql.includes('ORDER BY parent_uid, id') &&
                params?.[0] === appData.uuid
                    ? []
                    : read.call(db, sql, params),
            );
            try {
                await expect(
                    asCalendar(() =>
                        fs.remove(owner.userId, {
                            entry: appData,
                            recursive: true,
                            descendantsOnly: true,
                        }),
                    ),
                ).rejects.toMatchObject({ statusCode: 403 });
                await expect(
                    asCalendar(() => fs.rename(owner.userId, appData, 'grab')),
                ).rejects.toMatchObject({ statusCode: 403 });
            } finally {
                vi.restoreAllMocks();
            }
            expect(await entryAt(owner, '/AppData')).toBeTruthy();
        });

        it('lets an app empty it once every other app there granted delete', async () => {
            await fs.remove(owner.userId, {
                entry: (await entryAt(owner, `/AppData/${closedUid}`))!,
                recursive: true,
            });
            await seedAppData(calendar.uid, 'own.json');
            await grant(appDataPermission(contacts.uid, 'fs', 'delete'));
            await asCalendar(() =>
                fs.remove(owner.userId, {
                    entry: appData,
                    recursive: true,
                    descendantsOnly: true,
                }),
            );
            expect(
                await entryAt(owner, `/AppData/${contacts.uid}`),
            ).toBeFalsy();
            expect(
                await entryAt(owner, `/AppData/${calendar.uid}`),
            ).toBeFalsy();
            expect(await entryAt(owner, '/AppData')).toBeTruthy();
        });

        it('lets an app delete it when only its own data is there', async () => {
            for (const uid of [closedUid, contacts.uid]) {
                await fs.remove(owner.userId, {
                    entry: (await entryAt(owner, `/AppData/${uid}`))!,
                    recursive: true,
                });
            }
            await seedAppData(calendar.uid, 'own.json');
            await asCalendar(() =>
                fs.remove(owner.userId, { entry: appData, recursive: true }),
            );
            expect(await entryAt(owner, '/AppData')).toBeFalsy();
        });

        it('lets an app empty it when its own folder is named in capitals', async () => {
            for (const uid of [closedUid, contacts.uid]) {
                await fs.remove(owner.userId, {
                    entry: (await entryAt(owner, `/AppData/${uid}`))!,
                    recursive: true,
                });
            }
            const own = `/AppData/${calendar.uid.toUpperCase()}`;
            await fs.mkdir(owner.userId, { path: `${owner.home}${own}` });
            await asCalendar(() =>
                fs.remove(owner.userId, {
                    entry: appData,
                    recursive: true,
                    descendantsOnly: true,
                }),
            );
            expect(await entryAt(owner, own)).toBeFalsy();
        });

        it('lets the user copy it', async () => {
            await runWithContext({ actor: owner.actor }, () =>
                fs.copy(owner.userId, {
                    source: appData,
                    destinationParent: desktop,
                    newName: 'grab',
                }),
            );
            expect(
                await entryAt(owner, `/Desktop/grab/${closedUid}/state.json`),
            ).toBeTruthy();
        });

        it('lets an app copy it while every other app shares', async () => {
            await fs.remove(owner.userId, {
                entry: (await entryAt(owner, `/AppData/${closedUid}`))!,
                recursive: true,
            });
            await asCalendar(() =>
                fs.copy(owner.userId, {
                    source: appData,
                    destinationParent: desktop,
                    newName: 'grab',
                }),
            );
            expect(
                await entryAt(
                    owner,
                    `/Desktop/grab/${contacts.uid}/state.json`,
                ),
            ).toBeTruthy();
        });

        it("leaves a closed app's entries out of an app's recursive listing", async () => {
            const list = () =>
                fs.listDirectoryTreePage(owner.userId, owner.home, {
                    maxDepth: 10,
                    limit: 1000,
                });
            const paths = (await asCalendar(list)).entries.map((e) => e.path);
            expect(paths).toContain(contactsFile.path);
            expect(paths).not.toContain(closedFile.path);
            expect(paths).not.toContain(`${owner.home}/AppData/${closedUid}`);

            const asUser = await runWithContext({ actor: owner.actor }, list);
            expect(asUser.entries.map((e) => e.path)).toContain(
                closedFile.path,
            );
        });

        it("leaves a closed app's root out of an app's plain listing", async () => {
            const closedRoot = `${owner.home}/AppData/${closedUid}`;
            const listings = async () => [
                (await fs.listDirectory(appData.uuid)).map((e) => e.path),
                (await fs.listDirectoryPage(appData.uuid)).entries.map(
                    (e) => e.path,
                ),
            ];

            for (const paths of await asCalendar(listings)) {
                expect(paths).toContain(contactsRoot.path);
                expect(paths).not.toContain(closedRoot);
            }
            for (const paths of await runWithContext(
                { actor: owner.actor },
                listings,
            )) {
                expect(paths).toContain(closedRoot);
            }
        });
    });
});

describe('FSService AppData root guard', () => {
    // Launch adopts whatever directory sits at `AppData/<appUid>`, and grants on
    // a directory follow it, so an app able to put its root in another app's
    // place would keep its access to everything that app stores there.
    let owner: TestUser;
    let appUid: string;
    let otherUid: string;
    let root: FSEntry;
    let userActor: Actor;
    let appActor: Actor;

    const as = <T>(actor: Actor, fn: () => Promise<T>) =>
        runWithContext({ actor }, fn);

    const tokenActor = (issuer: Actor, fullAccess: boolean) =>
        makeActor({
            user: owner.actor.user,
            accessToken: { uid: `tok-${uuidv4()}`, issuer, fullAccess },
        });

    beforeEach(async () => {
        owner = await makeUser();
        appUid = `app-${uuidv4()}`;
        otherUid = `app-${uuidv4()}`;
        root = await fs.mkdir(owner.userId, {
            path: `${owner.home}/AppData/${appUid}`,
            createMissingParents: true,
        });
        userActor = makeActor({ user: owner.actor.user });
        appActor = makeActor({ user: owner.actor.user, app: { uid: appUid } });
    });

    it('refuses an app renaming its root or moving it away', async () => {
        const trash = (await entryAt(owner, '/Trash'))!;

        await expect(
            as(appActor, () => fs.rename(owner.userId, root, otherUid)),
        ).rejects.toMatchObject({ statusCode: 403 });
        await expect(
            as(appActor, () =>
                fs.move(owner.userId, {
                    source: root,
                    destinationParent: trash,
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 403 });

        expect((await entryAt(owner, `/AppData/${appUid}`))?.uuid).toBe(
            root.uuid,
        );
    });

    it('refuses an app moving an entry into a root’s place', async () => {
        const inner = await fs.mkdir(owner.userId, {
            path: `${root.path}/inner`,
        });
        const appData = (await entryAt(owner, '/AppData'))!;

        await expect(
            as(appActor, () =>
                fs.move(owner.userId, {
                    source: inner,
                    destinationParent: appData,
                    newName: otherUid,
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 403 });

        expect(await entryAt(owner, `/AppData/${otherUid}`)).toBeNull();
    });

    it('rewrites a trash origin an app records other than the entry’s own', async () => {
        const inner = await fs.mkdir(owner.userId, {
            path: `${root.path}/inner`,
        });
        const trash = (await entryAt(owner, '/Trash'))!;
        const trashAs = (originalPath: string) =>
            as(appActor, () =>
                fs.move(owner.userId, {
                    source: inner,
                    destinationParent: trash,
                    newName: inner.uuid,
                    newMetadata: {
                        original_name: otherUid,
                        original_path: originalPath,
                        trashed_ts: 1,
                    },
                }),
            );

        // Refusing this would also break an ordinary app-initiated delete, so
        // the forged keys are corrected to the entry's own instead.
        const trashed = await trashAs(`${owner.home}/AppData/${otherUid}`);
        expect(trashed.path).toBe(`${owner.home}/Trash/${inner.uuid}`);
        const metadata = JSON.parse(trashed.metadata!) as Record<
            string,
            unknown
        >;
        expect(metadata.original_path).toBe(inner.path);
        expect(metadata.original_name).toBe('inner');
        expect(metadata.trashed_ts).not.toBe(1);
    });

    it('refuses an app-issued token and a scoped token', async () => {
        for (const actor of [
            tokenActor(appActor, false),
            tokenActor(userActor, false),
        ]) {
            await expect(
                as(actor, () => fs.rename(owner.userId, root, otherUid)),
            ).rejects.toMatchObject({ statusCode: 403 });
        }
    });

    it('still lets an app rename and move inside its root, and delete the root', async () => {
        const file = await writeFile(owner, `${root.path}/state.json`, '{}');
        const sub = await fs.mkdir(owner.userId, { path: `${root.path}/sub` });

        const renamed = await as(appActor, () =>
            fs.rename(owner.userId, file, 'state-2.json'),
        );
        const moved = await as(appActor, () =>
            fs.move(owner.userId, { source: renamed, destinationParent: sub }),
        );
        expect(moved.path).toBe(`${root.path}/sub/state-2.json`);

        await as(appActor, () =>
            fs.remove(owner.userId, { entry: root, recursive: true }),
        );
        expect(await entryAt(owner, `/AppData/${appUid}`)).toBeNull();
    });

    it('moves an entry for an app only with write on the folder it leaves', async () => {
        const app = (await server.stores.app.create(
            {
                name: `move-${uuidv4()}`,
                title: 'Move test',
                index_url: 'https://move.test/',
            },
            { ownerUserId: owner.userId },
        )) as { id: number; uid: string };
        const grantee = makeActor({
            user: owner.actor.user,
            app: { uid: app.uid, id: app.id },
        });
        const appRoot = await fs.mkdir(owner.userId, {
            path: `${owner.home}/AppData/${app.uid}`,
            createMissingParents: true,
        });
        const documents = (await entryAt(owner, '/Documents'))!;
        const trash = (await entryAt(owner, '/Trash'))!;
        const [kept, trashed, removed] = await Promise.all(
            ['kept', 'trashed', 'removed'].map((name) =>
                writeFile(owner, `${owner.home}/Documents/${name}.txt`, 'x'),
            ),
        );
        for (const file of [kept!, trashed!, removed!]) {
            await server.services.permission.grantUserAppPermission(
                owner.actor,
                app.uid,
                `fs:${file.uuid}:write`,
            );
        }
        const moveOut = () =>
            as(grantee, () =>
                fs.move(owner.userId, {
                    source: kept!,
                    destinationParent: appRoot,
                }),
            );

        const error = await caught(moveOut);
        expect(error.statusCode).toBe(403);
        expect(error.legacyCode).toBe('forbidden');

        // Trashing and deleting an entry it was granted are both a delete.
        const inTrash = await as(grantee, () =>
            fs.move(owner.userId, {
                source: trashed!,
                destinationParent: trash,
            }),
        );
        expect(inTrash.path.startsWith(`${trash.path}/`)).toBe(true);
        await as(grantee, () => fs.remove(owner.userId, { entry: removed! }));
        expect(await entryAt(owner, '/Documents/removed.txt')).toBeNull();

        await server.services.permission.grantUserAppPermission(
            owner.actor,
            app.uid,
            `fs:${documents.uuid}:write`,
        );
        const moved = await moveOut();
        expect(moved.path).toBe(`${appRoot.path}/kept.txt`);

        // Its own AppData needs no grant.
        const inside = await fs.mkdir(owner.userId, {
            path: `${appRoot.path}/inside`,
        });
        const again = await as(grantee, () =>
            fs.move(owner.userId, { source: moved, destinationParent: inside }),
        );
        expect(again.path).toBe(`${inside.path}/kept.txt`);
    });

    it('leaves the account free to trash, restore and rename a root', async () => {
        const trash = (await entryAt(owner, '/Trash'))!;
        const appData = (await entryAt(owner, '/AppData'))!;

        // As the desktop does it: trash under the entry's uid with its origin
        // recorded, then restore under the original name.
        const trashed = await as(userActor, () =>
            fs.move(owner.userId, {
                source: root,
                destinationParent: trash,
                newName: root.uuid,
                newMetadata: {
                    original_name: appUid,
                    original_path: root.path,
                    trashed_ts: 1,
                },
            }),
        );
        const restored = await as(userActor, () =>
            fs.move(owner.userId, {
                source: trashed,
                destinationParent: appData,
                newName: appUid,
                newMetadata: {},
            }),
        );
        expect(restored.path).toBe(root.path);

        const renamed = await as(tokenActor(userActor, true), () =>
            fs.rename(owner.userId, restored, otherUid),
        );
        expect(renamed.path).toBe(`${owner.home}/AppData/${otherUid}`);

        // No actor: an internal caller.
        const back = await fs.rename(owner.userId, renamed, appUid);
        expect(back.path).toBe(root.path);
    });

    it('drops forged trash metadata from a write, for an app or the account alike', async () => {
        // Nothing legitimate sets these through a write — the GUI only ever
        // sends them via move's trash step — so a write never keeps them,
        // regardless of who's writing.
        const forged = {
            original_path: `${owner.home}/AppData/${otherUid}`,
            original_name: otherUid,
            trashed_ts: 1,
            keep: 'value',
        };

        const fromApp = await as(appActor, () =>
            writeFile(owner, `${root.path}/evil.json`, '{}', {
                metadata: forged,
            }),
        );
        expect(JSON.parse(fromApp.metadata!)).toEqual({
            keep: 'value',
            contentType: 'text/plain',
        });

        const fromAccount = await as(userActor, () =>
            writeFile(owner, `${root.path}/legit.json`, '{}', {
                metadata: forged,
            }),
        );
        expect(JSON.parse(fromAccount.metadata!)).toEqual({
            keep: 'value',
            contentType: 'text/plain',
        });
    });

    it('refuses overwriting another app’s root via move, even with overwrite: true', async () => {
        const appData = (await entryAt(owner, '/AppData'))!;
        const otherRoot = await fs.mkdir(owner.userId, {
            path: `${owner.home}/AppData/${otherUid}`,
        });
        const inner = await fs.mkdir(owner.userId, {
            path: `${root.path}/inner`,
        });

        await expect(
            as(appActor, () =>
                fs.move(owner.userId, {
                    source: inner,
                    destinationParent: appData,
                    newName: otherUid,
                    overwrite: true,
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 403 });

        expect((await entryAt(owner, `/AppData/${otherUid}`))?.uuid).toBe(
            otherRoot.uuid,
        );
    });

    it('refuses another account putting an entry in a root’s place', async () => {
        const holder = await makeUser();
        const holderActor = makeActor({ user: holder.actor.user });
        const appData = (await entryAt(owner, '/AppData'))!;
        const folder = await fs.mkdir(holder.userId, {
            path: `${holder.home}/Documents/plant`,
        });
        // Write on the AppData folder reaches its roots, but naming one is
        // still the account's.
        await server.services.acl.setUserUser(
            userActor,
            holderActor,
            {
                path: appData.path,
                resolveAncestors: () => fs.getAncestorChain(appData.path),
            },
            'write',
        );

        await expect(
            as(holderActor, () =>
                writeFile(holder, `${owner.home}/AppData/${otherUid}`, 'x'),
            ),
        ).rejects.toMatchObject({ statusCode: 403 });
        await expect(
            as(holderActor, () =>
                fs.copy(holder.userId, {
                    source: folder,
                    destinationParent: appData,
                    newName: otherUid,
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 403 });
        await expect(
            as(holderActor, () =>
                fs.mkdir(holder.userId, {
                    path: `${owner.home}/AppData/${otherUid}`,
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 403 });
        await expect(
            as(holderActor, () => fs.rename(holder.userId, root, otherUid)),
        ).rejects.toMatchObject({ statusCode: 403 });
        expect(await entryAt(owner, `/AppData/${otherUid}`)).toBeNull();

        // The account itself still can.
        const mine = await fs.mkdir(owner.userId, {
            path: `${owner.home}/Documents/mine`,
        });
        const copied = await as(userActor, () =>
            fs.copy(owner.userId, {
                source: mine,
                destinationParent: appData,
                newName: otherUid,
            }),
        );
        expect(copied.path).toBe(`${owner.home}/AppData/${otherUid}`);
    });

    it('still protects a root after its AppData folder is renamed to a different case', async () => {
        const appData = (await entryAt(owner, '/AppData'))!;
        await as(userActor, () => fs.rename(owner.userId, appData, 'appdata'));

        const recased = (await entryAt(owner, `/appdata/${appUid}`))!;
        expect(recased.uuid).toBe(root.uuid);

        await expect(
            as(appActor, () => fs.rename(owner.userId, recased, otherUid)),
        ).rejects.toMatchObject({ statusCode: 403 });

        expect((await entryAt(owner, `/appdata/${appUid}`))?.uuid).toBe(
            root.uuid,
        );
    });
});

describe('FSService trash metadata across a share', () => {
    // The trash keys steer a later restore, so a recipient never sets them.
    let owner: TestUser;
    let holder: TestUser;
    let ownerActor: Actor;
    let holderActor: Actor;
    let shared: FSEntry;

    const as = <T>(actor: Actor, fn: () => Promise<T>) =>
        runWithContext({ actor }, fn);

    beforeEach(async () => {
        owner = await makeUser();
        holder = await makeUser();
        // `makeActor` resolves `effectiveApp`, which account context reads.
        ownerActor = makeActor({ user: owner.actor.user });
        holderActor = makeActor({ user: holder.actor.user });
        shared = await fs.mkdir(owner.userId, {
            path: `${owner.home}/Documents/Shared`,
        });
        await server.services.acl.setUserUser(
            ownerActor,
            holderActor,
            {
                path: shared.path,
                resolveAncestors: () => fs.getAncestorChain(shared.path),
            },
            'write',
        );
    });

    it('drops forged trash metadata from a recipient’s write into the shared folder', async () => {
        const forged = {
            original_path: `${owner.home}/AppData/some-other-app`,
            original_name: 'some-other-app',
            trashed_ts: 1,
        };

        const written = await as(holderActor, () =>
            writeFile(holder, `${shared.path}/evil.txt`, 'x', {
                metadata: forged,
            }),
        );
        expect(JSON.parse(written.metadata!)).toEqual({
            contentType: 'text/plain',
        });
    });

    it('recomputes original_path/original_name when a recipient trashes with forged new_metadata', async () => {
        const file = await writeFile(owner, `${shared.path}/theirs.txt`, 'x');
        const trash = (await entryAt(owner, '/Trash'))!;

        const moved = await as(holderActor, () =>
            fs.move(holder.userId, {
                source: file,
                destinationParent: trash,
                newName: file.uuid,
                newMetadata: {
                    original_name: 'not-theirs',
                    original_path: `${owner.home}/AppData/some-other-app`,
                    trashed_ts: 1,
                },
            }),
        );

        const metadata = JSON.parse(moved.metadata!) as Record<string, unknown>;
        expect(metadata.original_path).toBe(file.path);
        expect(metadata.original_name).toBe(file.name);
        expect(metadata.trashed_ts).not.toBe(1);
    });

    it('keeps what the owner’s own session sends when trashing its own tree', async () => {
        const file = await writeFile(owner, `${shared.path}/mine.txt`, 'x');
        const trash = (await entryAt(owner, '/Trash'))!;

        const moved = await as(ownerActor, () =>
            fs.move(owner.userId, {
                source: file,
                destinationParent: trash,
                newName: file.uuid,
                newMetadata: {
                    original_name: file.name,
                    original_path: file.path,
                    trashed_ts: 1,
                },
            }),
        );

        expect(JSON.parse(moved.metadata!)).toEqual({
            original_name: file.name,
            original_path: file.path,
            trashed_ts: 1,
        });
    });

    it('drops forged new_metadata when a recipient moves its own file into the shared folder', async () => {
        const seed = await writeFile(
            holder,
            `${holder.home}/Documents/seed.txt`,
            'x',
        );

        const moved = await as(holderActor, () =>
            fs.move(holder.userId, {
                source: seed,
                destinationParent: shared,
                newMetadata: {
                    original_path: `${owner.home}/AppData/some-other-app`,
                    original_name: 'some-other-app',
                    trashed_ts: 1,
                    keep: true,
                },
            }),
        );

        expect(JSON.parse(moved.metadata!)).toEqual({ keep: true });
    });

    it('drops trash metadata a recipient set in its own tree once the file moves into the shared folder', async () => {
        // A recipient may set anything on its own file; it must not survive
        // the move into someone else's tree.
        const seed = await writeFile(
            holder,
            `${holder.home}/Documents/seed.txt`,
            'x',
            {
                metadata: {
                    original_path: `${owner.home}/AppData/some-other-app`,
                    original_name: 'some-other-app',
                    trashed_ts: 1,
                },
            },
        );

        const moved = await as(holderActor, () =>
            fs.move(holder.userId, {
                source: seed,
                destinationParent: shared,
            }),
        );

        expect(JSON.parse(moved.metadata!)).toEqual({
            contentType: 'text/plain',
        });
    });

    it('leaves metadata alone when a recipient moves an entry without trash keys', async () => {
        const file = await writeFile(owner, `${shared.path}/plain.txt`, 'x', {
            metadata: { keep: true },
        });
        const sub = await fs.mkdir(owner.userId, {
            path: `${shared.path}/sub`,
        });

        const moved = await as(holderActor, () =>
            fs.move(holder.userId, { source: file, destinationParent: sub }),
        );

        expect(moved.metadata).toBe(file.metadata);
    });

    it('accepts non-object new_metadata from a recipient', async () => {
        const file = await writeFile(owner, `${shared.path}/odd.txt`, 'x');
        const sub = await fs.mkdir(owner.userId, {
            path: `${shared.path}/odd-sub`,
        });

        await as(holderActor, () =>
            fs.move(holder.userId, {
                source: file,
                destinationParent: sub,
                newMetadata: 'x' as never,
            }),
        );
    });

    it('does not carry trash metadata forward onto a copy of a trashed directory', async () => {
        const trash = (await entryAt(owner, '/Trash'))!;
        const dir = await fs.mkdir(owner.userId, {
            path: `${owner.home}/Documents/ToTrash`,
        });
        const trashedDir = await as(ownerActor, () =>
            fs.move(owner.userId, {
                source: dir,
                destinationParent: trash,
                newName: dir.uuid,
                newMetadata: {
                    original_name: dir.name,
                    original_path: dir.path,
                    trashed_ts: 1,
                },
            }),
        );

        const documents = (await entryAt(owner, '/Documents'))!;
        const copiedDir = await as(ownerActor, () =>
            fs.copy(owner.userId, {
                source: trashedDir,
                destinationParent: documents,
                newName: 'CopiedDir',
            }),
        );
        expect(JSON.parse(copiedDir.metadata!)).toEqual({});
    });

    it('does not carry trash metadata forward onto a copy of a trashed empty file', async () => {
        const trash = (await entryAt(owner, '/Trash'))!;
        const file = await fs.touch(owner.userId, {
            path: `${owner.home}/Documents/empty.txt`,
        });
        const trashedFile = await as(ownerActor, () =>
            fs.move(owner.userId, {
                source: file,
                destinationParent: trash,
                newName: file.uuid,
                newMetadata: {
                    original_name: file.name,
                    original_path: file.path,
                    trashed_ts: 1,
                },
            }),
        );

        const documents = (await entryAt(owner, '/Documents'))!;
        const copiedFile = await as(ownerActor, () =>
            fs.copy(owner.userId, {
                source: trashedFile,
                destinationParent: documents,
                newName: 'restored-copy.txt',
            }),
        );
        expect(JSON.parse(copiedFile.metadata!)).toEqual({});
    });
});

describe('FSService home-region placement', () => {
    let regionServer: PuterServer;
    let regionFs: FSService;

    // A deployment that knows about two nodes. `node-far` is the home region
    // under test; `node-here` stands in for this node's own bucket, which is
    // configured separately below so the two are distinguishable.
    beforeAll(async () => {
        regionServer = await setupTestServer({
            s3_bucket: 'puter-local',
            s3_region: 'us-west-2',
            servers: {
                'node-far': {
                    bucket: 'puter-far',
                    bucketRegion: 'eu-central-1',
                },
                'node-here': {
                    bucket: 'puter-local',
                    bucketRegion: 'us-west-2',
                },
            },
        } as never);
        regionFs = regionServer.services.fs as unknown as FSService;
        await regionServer.clients.s3
            .get('eu-central-1')
            .send(new CreateBucketCommand({ Bucket: 'puter-far' }));
    });

    afterAll(async () => {
        await regionServer?.shutdown();
    });

    const regionUser = async () => {
        const username = `fsr-${Math.random().toString(36).slice(2, 10)}`;
        const created = await regionServer.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
            free_storage: 100 * 1024 * 1024,
            requires_email_confirmation: false,
        });
        await generateDefaultFsentries(
            regionServer.clients.db,
            regionServer.stores.user,
            created,
        );
        return { userId: created.id, home: `/${username}` };
    };

    const writeIn = async (
        user: { userId: number; home: string },
        name: string,
        body: string,
        homeRegion?: string,
        extra: Record<string, unknown> = {},
    ) => {
        const { fsEntry } = await regionFs.write(
            user.userId,
            {
                fileMetadata: {
                    path: `${user.home}/Documents/${name}`,
                    size: Buffer.byteLength(body),
                    contentType: 'text/plain',
                    ...extra,
                },
                fileContent: body,
            },
            undefined,
            undefined,
            homeRegion,
        );
        return fsEntry;
    };

    const readFrom = async (entry: FSEntry): Promise<string> => {
        const result = await regionFs.readContent(entry, {});
        const chunks: Buffer[] = [];
        for await (const chunk of result.body) chunks.push(Buffer.from(chunk));
        return Buffer.concat(chunks).toString();
    };

    it("stores a write in the home region's bucket and reads it back", async () => {
        const user = await regionUser();
        const entry = await writeIn(user, 'mail.eml', 'hello', 'node-far');

        expect(entry.bucket).toBe('puter-far');
        expect(entry.bucketRegion).toBe('eu-central-1');
        // The row is what reads resolve from, so a foreign bucket has to be
        // readable through the ordinary path.
        expect(await readFrom(entry)).toBe('hello');
    });

    it('falls back to this server’s bucket for a region it does not know', async () => {
        const user = await regionUser();
        // A node id this deployment's config says nothing about.
        const entry = await writeIn(user, 'unmapped.eml', 'hi', 'node-absent');

        expect(entry.bucket).toBe('puter-local');
        expect(entry.bucketRegion).toBe('us-west-2');
        expect(await readFrom(entry)).toBe('hi');
    });

    it('places a write with no home region exactly as before', async () => {
        const user = await regionUser();
        const entry = await writeIn(user, 'plain.txt', 'unchanged');

        expect(entry.bucket).toBe('puter-local');
        expect(entry.bucketRegion).toBe('us-west-2');
    });

    it('keeps an overwrite where the row already points, home region or not', async () => {
        const user = await regionUser();
        const first = await writeIn(user, 'pinned.eml', 'first', 'node-far');
        expect(first.bucket).toBe('puter-far');

        // The entry outranks the hint: moving the bytes would repoint the row
        // and strand the original object.
        const second = await writeIn(
            user,
            'pinned.eml',
            'second',
            'node-here',
            {
                overwrite: true,
            },
        );

        expect(second.uuid).toBe(first.uuid);
        expect(second.bucket).toBe('puter-far');
        expect(second.bucketRegion).toBe('eu-central-1');
        expect(await readFrom(second)).toBe('second');
    });
});

describe('FSService subtree paging', () => {
    let user: TestUser;

    beforeAll(async () => {
        user = await makeUser();
    });

    /** Run `fn` with subtree walks paged `size` rows at a time. */
    const withPageSize = async (size: number, fn: () => Promise<void>) => {
        const service = fs.constructor as typeof FSService;
        const previous = service.SUBTREE_PAGE_SIZE;
        service.SUBTREE_PAGE_SIZE = size;
        try {
            await fn();
        } finally {
            service.SUBTREE_PAGE_SIZE = previous;
        }
    };

    /** Three levels: files at each, and an empty directory. */
    const makeTree = async (name: string) => {
        const root = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/${name}`,
        });
        await fs.mkdir(user.userId, {
            path: `${root.path}/sub/deep`,
            createMissingParents: true,
        });
        await fs.mkdir(user.userId, { path: `${root.path}/empty` });
        const files = [
            await writeFile(user, `${root.path}/a.txt`, 'a'),
            await writeFile(user, `${root.path}/b.txt`, 'b'),
            await writeFile(user, `${root.path}/c.txt`, 'c'),
            await writeFile(user, `${root.path}/sub/d.txt`, 'd'),
            await writeFile(user, `${root.path}/sub/e.txt`, 'e'),
            await writeFile(user, `${root.path}/sub/deep/f.txt`, 'f'),
        ];
        const descendants = await server.stores.fsEntry.listDescendantsByPath(
            root.path,
        );
        return { root, files, descendants };
    };

    it('deletes a tree larger than a page, every row and object once', async () => {
        const { root, files, descendants } = await makeTree('page-rm');
        expect(descendants).toHaveLength(9);

        const counts = new Map<string, number>();
        const listener = (_key: string, data: unknown) => {
            const uuid = (data as { node?: FSEntry })?.node?.uuid;
            if (uuid) counts.set(uuid, (counts.get(uuid) ?? 0) + 1);
        };
        const pages = vi.spyOn(server.stores.fsEntry, 'listChildrenOfParents');
        server.clients.event.on('fs.remove.node', listener);
        try {
            await withPageSize(2, () =>
                fs.remove(user.userId, { entry: root, recursive: true }),
            );
            // 2 a page: the root's 5 children in three, then `sub` and `empty`
            // together in two, then `deep` in one.
            expect(pages).toHaveBeenCalledTimes(6);
            expect(pages.mock.calls.every(([, opts]) => opts.limit === 2)).toBe(
                true,
            );
        } finally {
            server.clients.event.off('fs.remove.node', listener);
            pages.mockRestore();
        }

        expect(
            await server.stores.fsEntry.listDescendantsByPath(root.path),
        ).toEqual([]);
        expect(await entryAt(user, '/Documents/page-rm')).toBeNull();
        for (const entry of [root, ...descendants])
            expect(counts.get(entry.uuid)).toBe(1);
        for (const file of files) {
            await expect(
                server.stores.s3Object.getObjectStream(
                    { bucket: file.bucket!, objectKey: file.uuid },
                    file.bucketRegion!,
                ),
            ).rejects.toMatchObject({ name: 'NoSuchKey' });
        }
    });

    it('refuses a non-empty directory with one probe, never listing it', async () => {
        const { root } = await makeTree('page-probe');
        const probe = vi.spyOn(server.stores.fsEntry, 'hasChildren');
        const pages = vi.spyOn(server.stores.fsEntry, 'listChildrenOfParents');
        const listAll = vi.spyOn(
            server.stores.fsEntry,
            'listDescendantsByPath',
        );
        try {
            const error = await caught(() =>
                fs.remove(user.userId, { entry: root }),
            );
            expect(error.statusCode).toBe(409);
            expect(probe).toHaveBeenCalledTimes(1);
            expect(pages).not.toHaveBeenCalled();
            expect(listAll).not.toHaveBeenCalled();

            const empty = (await entryAt(user, '/Documents/page-probe/empty'))!;
            await fs.remove(user.userId, { entry: empty });
            expect(
                await entryAt(user, '/Documents/page-probe/empty'),
            ).toBeNull();
        } finally {
            probe.mockRestore();
            pages.mockRestore();
            listAll.mockRestore();
        }
    });

    it('refuses a directory whose only child links to it by uuid alone', async () => {
        const dir = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/page-uid-child`,
        });
        // The old backend wrote `parent_uid` and never `parent_id`.
        const childUuid = uuidv4();
        const now = Math.floor(Date.now() / 1000);
        await server.clients.db.write(
            `INSERT INTO fsentries
             (uuid, user_id, parent_uid, name, path, is_dir, created, modified)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                childUuid,
                user.userId,
                dir.uuid,
                'old',
                `${dir.path}/old`,
                server.clients.db.booleanValue(true),
                now,
                now,
            ],
        );

        const error = await caught(() =>
            fs.remove(user.userId, { entry: dir }),
        );

        expect(error.statusCode).toBe(409);
        expect(await entryAt(user, '/Documents/page-uid-child')).not.toBeNull();
        await expect(
            server.clients.db.read('SELECT id FROM fsentries WHERE uuid = ?', [
                childUuid,
            ]),
        ).resolves.toHaveLength(1);
    });

    it('copies a tree larger than a page, contents and all', async () => {
        const { root, descendants } = await makeTree('page-cp');
        const destination = (await entryAt(user, '/Desktop'))!;

        let copy: FSEntry | undefined;
        await withPageSize(2, async () => {
            copy = await fs.copy(user.userId, {
                source: root,
                destinationParent: destination,
            });
        });

        const copied = await server.stores.fsEntry.listDescendantsByPath(
            copy!.path,
        );
        const relative = (entries: FSEntry[], base: string) =>
            entries.map((e) => e.path.slice(base.length)).sort();
        expect(relative(copied, copy!.path)).toEqual(
            relative(descendants, root.path),
        );
        const leaf = copied.find((e) => e.path.endsWith('/sub/deep/f.txt'))!;
        expect(await readBack(leaf)).toBe('f');
    });

    it('copies each level of files as one insert', async () => {
        const { root } = await makeTree('level-cp');
        const destination = (await entryAt(user, '/Desktop'))!;
        const inserts = vi.spyOn(server.stores.fsEntry, 'batchCreateEntries');
        const objects = vi.spyOn(server.stores.s3Object, 'copyObject');
        try {
            await fs.copy(user.userId, {
                source: root,
                destinationParent: destination,
                newName: 'level-cp-copy',
            });
            // Files sit at three depths: one insert each, not one per file.
            expect(inserts).toHaveBeenCalledTimes(3);
            expect(objects).toHaveBeenCalledTimes(6);
        } finally {
            inserts.mockRestore();
            objects.mockRestore();
        }
    });

    it('walks a page of directories in batches, empty ones and all', async () => {
        const root = await fs.mkdir(user.userId, {
            path: `${user.home}/Documents/page-batches`,
        });
        for (const name of ['e1', 'e2', 'e3', 'd1', 'd2']) {
            await fs.mkdir(user.userId, { path: `${root.path}/${name}` });
        }
        await writeFile(user, `${root.path}/d1/x.txt`, 'x');
        await writeFile(user, `${root.path}/d2/y.txt`, 'y');
        const descendants = await server.stores.fsEntry.listDescendantsByPath(
            root.path,
        );
        const destination = (await entryAt(user, '/Desktop'))!;

        const service = fs.constructor as typeof FSService;
        const previous = service.SUBTREE_WALK_PARENTS;
        service.SUBTREE_WALK_PARENTS = 2;
        const counts = new Map<string, number>();
        const listener = (_key: string, data: unknown) => {
            const uuid = (data as { node?: FSEntry })?.node?.uuid;
            if (uuid) counts.set(uuid, (counts.get(uuid) ?? 0) + 1);
        };
        server.clients.event.on('fs.remove.node', listener);
        try {
            // [e1, e2] hold nothing; [e3, d1] and [d2] each hold a file.
            const copy = await fs.copy(user.userId, {
                source: root,
                destinationParent: destination,
                newName: 'page-batches-copy',
            });
            const copied = await server.stores.fsEntry.listDescendantsByPath(
                copy.path,
            );
            const relative = (entries: FSEntry[], base: string) =>
                entries.map((e) => e.path.slice(base.length)).sort();
            expect(relative(copied, copy.path)).toEqual(
                relative(descendants, root.path),
            );

            await fs.remove(user.userId, { entry: root, recursive: true });
        } finally {
            service.SUBTREE_WALK_PARENTS = previous;
            server.clients.event.off('fs.remove.node', listener);
        }

        expect(
            await server.stores.fsEntry.listDescendantsByPath(root.path),
        ).toEqual([]);
        for (const entry of [root, ...descendants])
            expect(counts.get(entry.uuid)).toBe(1);
    });

    it('deletes a tree through index lookups alone, never scanning or sorting it', async () => {
        // The plan is SQLite's; Postgres sorts each page's rows by id.
        if (server.clients.db.engineName !== 'sqlite') return;
        const { root } = await makeTree('page-plan');
        const reads = vi.spyOn(server.clients.db, 'read');
        let statements: unknown[][] = [];
        try {
            await withPageSize(2, () =>
                fs.remove(user.userId, { entry: root, recursive: true }),
            );
            statements = reads.mock.calls.filter(([sql]) =>
                /\bfsentries\b/.test(String(sql)),
            );
        } finally {
            reads.mockRestore();
        }

        expect(statements.length).toBeGreaterThan(0);
        for (const [sql, params] of statements) {
            const plan = (await server.clients.db.read(
                `EXPLAIN QUERY PLAN ${sql}`,
                params as unknown[],
            )) as Array<{ detail: string }>;
            const steps = plan.map((step) => step.detail).join('; ');
            expect(steps).not.toMatch(
                /\bSCAN (TABLE )?fsentries\b|TEMP B-TREE/,
            );
        }
    });

    it('copies and deletes a child stored without a path', async () => {
        const { root } = await makeTree('page-legacy');
        const legacy = await writeFile(user, `${root.path}/sub/old.txt`, 'old');
        // Rows from before paths were stored carry only their parent link.
        await server.clients.db.write(
            'UPDATE fsentries SET path = NULL WHERE uuid = ?',
            [legacy.uuid],
        );
        const destination = (await entryAt(user, '/Desktop'))!;

        await fs.copy(user.userId, {
            source: root,
            destinationParent: destination,
            newName: 'page-legacy-copy',
        });
        const copied = await entryAt(
            user,
            '/Desktop/page-legacy-copy/sub/old.txt',
        );
        expect(copied && (await readBack(copied))).toBe('old');

        const removed: FSEntry[] = [];
        const listener = (_key: string, data: unknown) => {
            const node = (data as { node?: FSEntry })?.node;
            if (node?.uuid === legacy.uuid) removed.push(node);
        };
        server.clients.event.on('fs.remove.node', listener);
        try {
            await fs.remove(user.userId, { entry: root, recursive: true });
        } finally {
            server.clients.event.off('fs.remove.node', listener);
        }

        expect(removed.map((entry) => entry.path)).toEqual([
            `${root.path}/sub/old.txt`,
        ]);
        await expect(
            server.clients.db.read('SELECT id FROM fsentries WHERE uuid = ?', [
                legacy.uuid,
            ]),
        ).resolves.toEqual([]);
        await expect(
            server.stores.s3Object.getObjectStream(
                { bucket: legacy.bucket!, objectKey: legacy.uuid },
                legacy.bucketRegion!,
            ),
        ).rejects.toMatchObject({ name: 'NoSuchKey' });
    });
});

describe('FSService storage failures during removal', () => {
    const countOwned = async (userId: number) =>
        Number(
            (
                await server.clients.db.pread(
                    'SELECT COUNT(*) AS c FROM fsentries WHERE user_id = ?',
                    [userId],
                )
            )[0]?.c,
        );

    it('keeps the entry whose object stayed, and every directory above it', async () => {
        const user = await makeUser();
        const stuck = await writeFile(
            user,
            `${user.home}/top/mid/stuck.txt`,
            's',
            {
                createMissingParents: true,
            },
        );
        await writeFile(user, `${user.home}/top/mid/fine.txt`, 'f', {
            createMissingParents: true,
        });
        await writeFile(user, `${user.home}/top/other/gone.txt`, 'g', {
            createMissingParents: true,
        });
        const top = (await entryAt(user, '/top'))!;
        const deleteObjects = vi
            .spyOn(server.stores.s3Object, 'deleteObjects')
            .mockImplementation(async (input) =>
                input.objectKeys.filter((key) => key === stuck.uuid),
            );

        const error = await caught(() =>
            fs.remove(user.userId, { entry: top, recursive: true }),
        );
        deleteObjects.mockRestore();

        expect(error.statusCode).toBe(500);
        expect(await entryAt(user, '/top/mid/stuck.txt')).not.toBeNull();
        expect(await entryAt(user, '/top/mid')).not.toBeNull();
        expect(await entryAt(user, '/top')).not.toBeNull();
        expect(await entryAt(user, '/top/mid/fine.txt')).toBeNull();
        expect(await entryAt(user, '/top/other')).toBeNull();

        // Storage is back: the same call finishes what was left.
        await fs.remove(user.userId, { entry: top, recursive: true });
        expect(await entryAt(user, '/top')).toBeNull();
    });

    it('wipes a tree deeper than a cascading delete can follow', async () => {
        const doomed = await makeUser();
        const deep = Array.from({ length: 20 }, (_, i) => `d${i}`).join('/');
        await writeFile(doomed, `${doomed.home}/${deep}/leaf.txt`, 'leaf', {
            createMissingParents: true,
        });

        await fs.removeAllForUser(doomed.userId);

        expect(await countOwned(doomed.userId)).toBe(0);
    });

    it('wipes what a user owns inside another user’s directory', async () => {
        const host = await makeUser();
        const doomed = await makeUser();
        const dir = await fs.mkdir(host.userId, {
            path: `${host.home}/Documents/guest`,
        });
        const file = await writeFile(
            host,
            `${host.home}/Documents/guest/theirs.txt`,
            'x',
            {
                createMissingParents: true,
            },
        );
        await server.clients.db.write(
            'UPDATE fsentries SET user_id = ? WHERE id IN (?, ?)',
            [doomed.userId, dir.id, file.id],
        );

        await fs.removeAllForUser(doomed.userId);

        expect(await countOwned(doomed.userId)).toBe(0);
        expect(await entryAt(host, '/Documents')).not.toBeNull();
    });

    it('wipes everything else, reports the failure, and finishes on a rerun', async () => {
        const doomed = await makeUser();
        const stuck = await writeFile(
            doomed,
            `${doomed.home}/Documents/stuck.txt`,
            's',
            {
                createMissingParents: true,
            },
        );
        await writeFile(doomed, `${doomed.home}/Pictures/fine.txt`, 'f', {
            createMissingParents: true,
        });
        const deleteObjects = vi
            .spyOn(server.stores.s3Object, 'deleteObjects')
            .mockImplementation(async (input) =>
                input.objectKeys.filter((key) => key === stuck.uuid),
            );

        await expect(fs.removeAllForUser(doomed.userId)).rejects.toMatchObject({
            statusCode: 500,
        });
        deleteObjects.mockRestore();

        // The file, its folder and the home: the path back to the object.
        const left = (await server.clients.db.pread(
            'SELECT path FROM fsentries WHERE user_id = ? ORDER BY path',
            [doomed.userId],
        )) as Array<{ path: string }>;
        expect(left.map((row) => row.path)).toEqual([
            doomed.home,
            `${doomed.home}/Documents`,
            `${doomed.home}/Documents/stuck.txt`,
        ]);

        await fs.removeAllForUser(doomed.userId);
        expect(await countOwned(doomed.userId)).toBe(0);
    });

    it('stops between batches once its signal aborts', async () => {
        const doomed = await makeUser();
        await writeFile(doomed, `${doomed.home}/Documents/a.txt`, 'a', {
            createMissingParents: true,
        });
        const controller = new AbortController();
        controller.abort(new Error('lease lost'));

        await expect(
            fs.removeAllForUser(doomed.userId, controller.signal),
        ).rejects.toThrow('lease lost');
        expect(await countOwned(doomed.userId)).toBeGreaterThan(0);
    });
});

describe('FSService removal behind a lagging replica', () => {
    it('removes files the replica has not seen yet', async () => {
        const user = await makeUser();
        await writeFile(user, `${user.home}/Documents/cache/old/a.txt`, 'a', {
            createMissingParents: true,
        });
        // A listing of the folders under `cache` now sees only what is above.
        const replica = await lagReadReplica(server, /parent_uid IN \(/, {
            mode: 'frozen',
        });
        let late: FSEntry;
        try {
            late = await writeFile(
                user,
                `${user.home}/Documents/cache/old/b.txt`,
                'b',
            );
            await fs.remove(user.userId, {
                entry: (await entryAt(user, '/Documents/cache'))!,
                recursive: true,
                descendantsOnly: true,
            });
        } finally {
            replica.catchUp();
        }

        expect(await entryAt(user, '/Documents/cache')).not.toBeNull();
        expect(await entryAt(user, '/Documents/cache/old')).toBeNull();
        await expect(
            server.stores.s3Object.getObjectStream(
                { bucket: late.bucket!, objectKey: late.uuid },
                late.bucketRegion!,
            ),
        ).rejects.toMatchObject({ name: 'NoSuchKey' });
    });

    it('removes a folder whose newest file the replica has not seen yet', async () => {
        const user = await makeUser();
        await writeFile(user, `${user.home}/Documents/cache/a.txt`, 'a', {
            createMissingParents: true,
        });
        const replica = await lagReadReplica(server, /parent_uid IN \(/, {
            mode: 'frozen',
        });
        try {
            await writeFile(user, `${user.home}/Documents/cache/b.txt`, 'b');
            await fs.remove(user.userId, {
                entry: (await entryAt(user, '/Documents/cache'))!,
                recursive: true,
            });
        } finally {
            replica.catchUp();
        }

        expect(await entryAt(user, '/Documents/cache/b.txt')).toBeNull();
        expect(await entryAt(user, '/Documents/cache')).toBeNull();
    });
});

describe('FSService removal during writes', () => {
    /** Runs `write` after each of the removal's first `times` row deletes. */
    const writeDuringRemoval = (
        times: number,
        write: () => Promise<unknown>,
    ) => {
        const { fsEntry } = server.stores;
        const deleteEntries = fsEntry.deleteEntries.bind(fsEntry);
        let writes = 0;
        return vi
            .spyOn(fsEntry, 'deleteEntries')
            .mockImplementation(async (entries) => {
                await deleteEntries(entries);
                if (entries.length > 0 && writes++ < times) await write();
            });
    };

    it.each(['project', 'project/sub'])(
        'removes files written into %s after it was listed',
        async (folder) => {
            const user = await makeUser();
            await writeFile(user, `${user.home}/project/sub/a.txt`, 'a', {
                createMissingParents: true,
            });
            await writeFile(user, `${user.home}/project/b.txt`, 'b');
            const project = (await entryAt(user, '/project'))!;
            const late: FSEntry[] = [];
            const spy = writeDuringRemoval(3, async () => {
                const path = `${user.home}/${folder}/late-${late.length}.txt`;
                late.push(await writeFile(user, path, 'late'));
            });
            try {
                await fs.remove(user.userId, {
                    entry: project,
                    recursive: true,
                });
            } finally {
                spy.mockRestore();
            }

            expect(
                await server.clients.db.pread(
                    'SELECT path FROM fsentries WHERE user_id = ? AND path LIKE ?',
                    [user.userId, `${user.home}/project%`],
                ),
            ).toEqual([]);
            expect(late).toHaveLength(3);
            for (const file of late) {
                await expect(
                    server.stores.s3Object.getObjectStream(
                        { bucket: file.bucket!, objectKey: file.uuid },
                        file.bucketRegion!,
                    ),
                ).rejects.toMatchObject({ name: 'NoSuchKey' });
            }
        },
    );

    it('gives up on a folder that never stops filling, keeping what is in it', async () => {
        const user = await makeUser();
        await writeFile(user, `${user.home}/busy/0.txt`, '0', {
            createMissingParents: true,
        });
        const busy = (await entryAt(user, '/busy'))!;
        let last = 0;
        const spy = writeDuringRemoval(Infinity, () =>
            writeFile(user, `${user.home}/busy/${++last}.txt`, 'x'),
        );
        const error = await caught(() =>
            fs.remove(user.userId, { entry: busy, recursive: true }),
        );
        spy.mockRestore();

        expect(error.statusCode).toBe(500);
        expect(await entryAt(user, '/busy')).not.toBeNull();
        expect(await entryAt(user, `/busy/${last}.txt`)).not.toBeNull();
    });
});

describe('FSService Empty Trash', () => {
    const emptyTrash = async (user: TestUser) =>
        fs.remove(user.userId, {
            entry: (await entryAt(user, '/Trash'))!,
            recursive: true,
            descendantsOnly: true,
        });
    const purgeRoots = async (userId: number) =>
        (await server.clients.db.pread(
            "SELECT uuid, path FROM fsentries WHERE user_id = ? AND parent_uid IS NULL AND name LIKE '.purge-%'",
            [userId],
        )) as Array<{ uuid: string; path: string }>;
    const pendingPurges = async (rootUid: string) =>
        server.clients.db.pread(
            "SELECT subject FROM `background_tasks` WHERE `kind` = 'fs.purge' AND `subject` = ?",
            [rootUid],
        );
    const trashed = async (user: TestUser) => {
        const file = await writeFile(
            user,
            `${user.home}/Trash/album/deep/photo.txt`,
            'pixels',
            {
                createMissingParents: true,
            },
        );
        await writeFile(user, `${user.home}/Trash/note.txt`, 'note', {
            createMissingParents: true,
        });
        return file;
    };

    it('empties Trash at once and deletes its contents in the background', async () => {
        const user = await makeUser();
        const file = await trashed(user);
        const trash = (await entryAt(user, '/Trash'))!;
        const removed: string[] = [];
        const off = vi.spyOn(server.clients.event, 'emit').mockImplementation(((
            key: string,
            data: { entry?: FSEntry },
        ) => {
            // Other tests' purges may be waiting too.
            if (key !== 'fs.remove.node') return;
            if (data.entry?.userId === user.userId) {
                removed.push(data.entry.path);
            }
        }) as never);

        await emptyTrash(user);

        // Gone from Trash, by listing and by path, but not deleted yet.
        expect(await server.stores.fsEntry.hasChildren(trash)).toBe(false);
        expect(await entryAt(user, '/Trash/note.txt')).toBeNull();
        expect(await entryAt(user, '/Trash/album/deep/photo.txt')).toBeNull();
        const [root] = await purgeRoots(user.userId);
        expect(root).toBeDefined();
        const moved = await server.stores.fsEntry.getEntryByUuidFromPrimary(
            file.uuid,
        );
        expect(moved?.path).toBe(`${root!.path}/album/deep/photo.txt`);
        expect(await pendingPurges(root!.uuid)).toHaveLength(1);
        expect(removed).toEqual([]);

        await server.services.backgroundTasks.sweep();
        off.mockRestore();

        expect(await purgeRoots(user.userId)).toEqual([]);
        expect(
            await server.stores.fsEntry.getEntryByUuidFromPrimary(file.uuid),
        ).toBeNull();
        expect(await pendingPurges(root!.uuid)).toEqual([]);
        expect(removed).toHaveLength(4);
        await expect(
            server.stores.s3Object.getObjectStream(
                { bucket: file.bucket!, objectKey: file.uuid },
                file.bucketRegion!,
            ),
        ).rejects.toMatchObject({ name: 'NoSuchKey' });
        expect(await entryAt(user, '/Trash')).not.toBeNull();
    });

    it('stops counting emptied entries toward storage at once', async () => {
        const user = await makeUser();
        await trashed(user);
        const used = async () =>
            (
                await server.stores.fsEntry.getUserStorageAllowance(
                    user.userId,
                    { consistentRead: true },
                )
            ).curr;
        const before = await used();
        const heldBefore = await server.stores.fsEntry.getHeldBytes(
            user.userId,
        );

        await emptyTrash(user);

        expect(await purgeRoots(user.userId)).toHaveLength(1);
        expect(await used()).toBe(before - 'pixels'.length - 'note'.length);
        expect(await server.stores.fsEntry.getHeldBytes(user.userId)).toBe(
            heldBefore - 'pixels'.length - 'note'.length,
        );
        await server.services.backgroundTasks.sweep();
    });

    it('moves a large Trash a batch of rows per statement', async () => {
        const user = await makeUser();
        const files = [];
        for (let i = 0; i < 5; i++) {
            files.push(
                await writeFile(user, `${user.home}/Trash/f${i}.txt`, 'x', {
                    createMissingParents: true,
                }),
            );
            files.push(
                await writeFile(user, `${user.home}/Trash/dir/g${i}.txt`, 'y', {
                    createMissingParents: true,
                }),
            );
        }
        const trash = (await entryAt(user, '/Trash'))!;
        const batch = FSEntryStore.PURGE_MOVE_BATCH;
        FSEntryStore.PURGE_MOVE_BATCH = 2;
        const write = vi.spyOn(server.clients.db, 'write');
        let rowsPerUpdate: number[];
        try {
            await emptyTrash(user);
            rowsPerUpdate = write.mock.calls.flatMap(([sql]) => {
                const ids = /^\s*UPDATE fsentries[\s\S]*WHERE id IN \(([?, ]+)\)/.exec(
                    String(sql),
                );
                return ids ? [ids[1]!.split('?').length - 1] : [];
            });
        } finally {
            write.mockRestore();
            FSEntryStore.PURGE_MOVE_BATCH = batch;
        }

        // Six children of Trash moved, then five paths below `dir` rewritten.
        expect(rowsPerUpdate).toEqual([2, 2, 2, 2, 2, 1]);
        expect(await server.stores.fsEntry.hasChildren(trash)).toBe(false);
        const [root] = await purgeRoots(user.userId);
        for (const file of files) {
            const moved =
                await server.stores.fsEntry.getEntryByUuidFromPrimary(
                    file.uuid,
                );
            expect(moved?.path).toBe(
                `${root!.path}${file.path.slice(`${user.home}/Trash`.length)}`,
            );
        }
        await server.services.backgroundTasks.sweep();
        expect(await purgeRoots(user.userId)).toEqual([]);
    });

    it('starts the purge once an entry trashed during the move has moved too', async () => {
        const user = await makeUser();
        await writeFile(user, `${user.home}/Trash/a.txt`, 'a', {
            createMissingParents: true,
        });
        const trash = (await entryAt(user, '/Trash'))!;
        const store = server.stores.fsEntry;
        const move = store.moveChildrenToPurgeRoot.bind(store);
        let late: FSEntry | undefined;
        const moving = vi
            .spyOn(store, 'moveChildrenToPurgeRoot')
            .mockImplementation(async (directory, root) => {
                await move(directory, root);
                late ??= await writeFile(user, `${user.home}/Trash/late.txt`, 'l');
            });
        const tasks = server.services.backgroundTasks;
        const invoke = tasks.invoke.bind(tasks);
        const leftWhenPurgeStarted: boolean[] = [];
        const invoking = vi
            .spyOn(tasks, 'invoke')
            .mockImplementation(async (kind, subject, payload, options) => {
                if (!options?.delayMs) {
                    leftWhenPurgeStarted.push(await store.hasChildren(trash));
                }
                return invoke(kind, subject, payload, options);
            });
        try {
            await emptyTrash(user);
        } finally {
            moving.mockRestore();
            invoking.mockRestore();
        }

        expect(leftWhenPurgeStarted).toEqual([false]);
        await tasks.sweep();
        expect(await store.getEntryByUuidFromPrimary(late!.uuid)).toBeNull();
    });

    it('keeps the home findable and the waiting entries out of search', async () => {
        const user = await makeUser();
        await trashed(user);
        const home = await server.stores.fsEntry.getRootEntryForUser(
            user.userId,
        );

        await emptyTrash(user);

        expect(
            (await server.stores.fsEntry.getRootEntryForUser(user.userId))
                ?.uuid,
        ).toBe(home!.uuid);
        expect(
            await server.stores.fsEntry.searchByNameForUser(
                user.userId,
                'photo',
            ),
        ).toEqual([]);
        await server.services.backgroundTasks.sweep();
    });

    it('takes a Trash item added afterwards as a separate purge', async () => {
        const user = await makeUser();
        await trashed(user);
        await emptyTrash(user);
        await writeFile(user, `${user.home}/Trash/note.txt`, 'again', {
            createMissingParents: true,
        });

        expect(await entryAt(user, '/Trash/note.txt')).not.toBeNull();
        await emptyTrash(user);
        expect(await entryAt(user, '/Trash/note.txt')).toBeNull();
        expect(await purgeRoots(user.userId)).toHaveLength(2);

        await server.services.backgroundTasks.sweep();
        expect(await purgeRoots(user.userId)).toEqual([]);
    });

    it('queues nothing for a Trash that is already empty', async () => {
        const user = await makeUser();

        await emptyTrash(user);

        expect(await purgeRoots(user.userId)).toEqual([]);
    });

    it('retries a purge whose storage delete failed, keeping what is left', async () => {
        const user = await makeUser();
        const file = await trashed(user);
        await emptyTrash(user);
        const deleteObjects = vi
            .spyOn(server.stores.s3Object, 'deleteObjects')
            .mockImplementation(async (input) =>
                input.objectKeys.filter((key) => key === file.uuid),
            );
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

        await server.services.backgroundTasks.sweep();
        deleteObjects.mockRestore();
        errors.mockRestore();

        const [root] = await purgeRoots(user.userId);
        expect(root).toBeDefined();
        expect(
            await server.stores.fsEntry.getEntryByUuidFromPrimary(file.uuid),
        ).not.toBeNull();

        await server.clients.db.write(
            'UPDATE `background_tasks` SET `next_attempt_at` = 0 WHERE `subject` = ?',
            [root!.uuid],
        );
        await server.services.backgroundTasks.sweep();
        expect(await purgeRoots(user.userId)).toEqual([]);
    });

    it('wipes purge roots along with the rest of an account', async () => {
        const user = await makeUser();
        await trashed(user);
        await emptyTrash(user);

        await fs.removeAllForUser(user.userId);

        const left = await server.clients.db.pread(
            'SELECT id FROM fsentries WHERE user_id = ?',
            [user.userId],
        );
        expect(left).toEqual([]);
        // The purge finds nothing to do.
        await server.services.backgroundTasks.sweep();
    });

    it('deletes in the request when emptying any other directory', async () => {
        const user = await makeUser();
        const file = await writeFile(
            user,
            `${user.home}/Documents/x/y.txt`,
            'y',
            {
                createMissingParents: true,
            },
        );
        const documents = (await entryAt(user, '/Documents'))!;

        await fs.remove(user.userId, {
            entry: documents,
            recursive: true,
            descendantsOnly: true,
        });

        expect(
            await server.stores.fsEntry.getEntryByUuidFromPrimary(file.uuid),
        ).toBeNull();
        expect(await purgeRoots(user.userId)).toEqual([]);
    });
});

describe('FSService Empty Trash edge cases', () => {
    const emptyTrash = async (user: TestUser) =>
        fs.remove(user.userId, {
            entry: (await entryAt(user, '/Trash'))!,
            recursive: true,
            descendantsOnly: true,
        });
    const rowOf = async (uuid: string) =>
        (
            await server.clients.db.pread(
                'SELECT id, path, parent_uid FROM fsentries WHERE uuid = ?',
                [uuid],
            )
        )[0];
    const purgeOf = async (userId: number) =>
        (
            await server.clients.db.pread(
                "SELECT t.subject, t.next_attempt_at FROM `background_tasks` t JOIN fsentries f ON f.uuid = t.subject WHERE t.kind = 'fs.purge' AND f.user_id = ?",
                [userId],
            )
        )[0];

    it('leaves a folder whose name only differs from Trash by case alone', async () => {
        const user = await makeUser();
        const lookalike = await fs.mkdir(user.userId, {
            path: `${user.home}/trash`,
        });
        const keep = await writeFile(user, `${user.home}/trash/keep.txt`, 'k');
        await writeFile(user, `${user.home}/Trash/gone.txt`, 'g');

        await emptyTrash(user);

        expect(await rowOf(keep.uuid)).toMatchObject({
            path: `${user.home}/trash/keep.txt`,
            parent_uid: lookalike.uuid,
        });
        await server.services.backgroundTasks.sweep('fs.purge');
        expect(await rowOf(keep.uuid)).toBeDefined();
        expect(await entryAt(user, '/Trash/gone.txt')).toBeNull();
    });

    it('drops a path too long to rewrite and still purges the entry', async () => {
        const user = await makeUser();
        const folders = Array.from({ length: 28 }, () => 'a'.repeat(140));
        const base = `${user.home}/Trash/${folders.join('/')}`;
        // As long as a path may be.
        const name = `${'f'.repeat(4096 - base.length - 1 - 4)}.txt`;
        const file = await writeFile(user, `${base}/${name}`, 'x', {
            createMissingParents: true,
        });
        expect(file.path).toHaveLength(4096);

        await emptyTrash(user);

        expect((await rowOf(file.uuid))?.path).toBeNull();
        await server.services.backgroundTasks.sweep('fs.purge');
        expect(await rowOf(file.uuid)).toBeUndefined();
    });

    it('still purges what moved when the request dies part-way', async () => {
        const user = await makeUser();
        const file = await writeFile(
            user,
            `${user.home}/Trash/doomed.txt`,
            'd',
        );
        const store = server.stores.fsEntry;
        const move = store.moveChildrenToPurgeRoot.bind(store);
        const died = vi
            .spyOn(store, 'moveChildrenToPurgeRoot')
            .mockImplementationOnce(async (directory, root) => {
                await move(directory, root);
                throw new Error('request died');
            });

        await expect(emptyTrash(user)).rejects.toThrow('request died');
        died.mockRestore();

        // Queued before the move, held until the request would have finished.
        const purge = await purgeOf(user.userId);
        expect(Number(purge?.next_attempt_at)).toBeGreaterThan(Date.now());
        await server.services.backgroundTasks.sweep('fs.purge');
        expect(await rowOf(file.uuid)).toBeDefined();

        await server.clients.db.write(
            'UPDATE `background_tasks` SET `next_attempt_at` = 0 WHERE `subject` = ?',
            [purge!.subject],
        );
        await server.services.backgroundTasks.sweep('fs.purge');
        expect(await rowOf(file.uuid)).toBeUndefined();
        expect(await purgeOf(user.userId)).toBeUndefined();
    });

    it('keeps a site rooted in an emptied Trash folder from being served', async () => {
        const user = await makeUser();
        const folder = await fs.mkdir(user.userId, {
            path: `${user.home}/Trash/site`,
        });

        await emptyTrash(user);

        expect(
            await server.stores.subdomain.trashedRootDirIds([folder.id]),
        ).toEqual(new Set([folder.id]));
        await server.services.backgroundTasks.sweep('fs.purge');
    });
});

describe('FSService entries linked only by parent_id', () => {
    const unlinkUid = (entry: FSEntry) =>
        server.clients.db.write(
            'UPDATE fsentries SET parent_uid = NULL WHERE id = ?',
            [entry.id],
        );
    const objectOf = (entry: FSEntry) =>
        server.stores.s3Object.getObjectStream(
            { bucket: entry.bucket!, objectKey: entry.uuid },
            entry.bucketRegion!,
        );

    it('keeps a folder, and the file in it, that a listing cannot see', async () => {
        const user = await makeUser();
        const file = await writeFile(
            user,
            `${user.home}/Documents/old/legacy.txt`,
            'l',
            { createMissingParents: true },
        );
        await unlinkUid(file);
        const folder = (await entryAt(user, '/Documents/old'))!;

        const error = await caught(() =>
            fs.remove(user.userId, { entry: folder, recursive: true }),
        );

        expect(error.statusCode).toBe(500);
        expect(await entryAt(user, '/Documents/old')).not.toBeNull();
        await expect(objectOf(file)).resolves.toBeDefined();
    });

    it('wipes an account whose files and folders are linked that way', async () => {
        const doomed = await makeUser();
        const file = await writeFile(
            doomed,
            `${doomed.home}/Documents/old/legacy.txt`,
            'l',
            { createMissingParents: true },
        );
        const nested = await writeFile(
            doomed,
            `${doomed.home}/Documents/old/deep/inner.txt`,
            'i',
            { createMissingParents: true },
        );
        await unlinkUid(file);
        await unlinkUid((await entryAt(doomed, '/Documents/old/deep'))!);

        await fs.removeAllForUser(doomed.userId);

        expect(
            await server.clients.db.pread(
                'SELECT id FROM fsentries WHERE user_id = ?',
                [doomed.userId],
            ),
        ).toEqual([]);
        for (const entry of [file, nested]) {
            await expect(objectOf(entry)).rejects.toMatchObject({
                name: 'NoSuchKey',
            });
        }
    });
});
