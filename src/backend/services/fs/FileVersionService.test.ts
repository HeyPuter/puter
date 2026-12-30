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

import { AsyncLocalStorage } from 'node:async_hooks';
import {
    CreateBucketCommand,
    PutBucketVersioningCommand,
    ListObjectVersionsCommand,
} from '@aws-sdk/client-s3';
import { v4 as uuidv4 } from 'uuid';
import {
    afterAll,
    afterEach,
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
import type { PuterServer } from '../../server.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import { VersionedS3 } from '../../stores/fs/versionedS3TestUtil.js';
import { lagReadReplica, setupTestServer } from '../../testUtil.js';
import type { IConfig, IFileLibraryConfig } from '../../types.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';
import type { FileVersion } from './FileVersionService.js';
import { RECORD_RETRY_MS, RECORD_WAIT_MS } from './FileVersionService.js';
import {
    REASSIGN_VERSIONS_TASK,
    RESTORE_TASK,
    SIZE_CHECK_DELAY_MS,
} from './FSService.js';

/**
 * An S3-compatible endpoint that keeps versions, credentials in the URL, to run
 * the shared cases against as well: `http://key:secret@127.0.0.1:9100`.
 */
const REMOTE = process.env.PUTER_TEST_S3_VERSIONED_ENDPOINT;
const REMOTE_BUCKET = 'fl-versions-test';

const remoteS3Config = (): IConfig => {
    const url = new URL(REMOTE!);
    return {
        s3_bucket: REMOTE_BUCKET,
        s3: {
            s3Config: {
                endpoint: url.origin,
                accessKeyId: decodeURIComponent(url.username),
                secretAccessKey: decodeURIComponent(url.password),
                region: 'us-west-2',
                forcePathStyle: true,
            },
        },
    } as IConfig;
};

interface TestUser {
    id: number;
    username: string;
    home: string;
    actor: Actor;
}

let server: PuterServer;
let switches: IFileLibraryConfig;
let putPresigned: (url: string, body: string) => Promise<string>;

const boot = async (overrides: IConfig = {} as IConfig) => {
    server = await setupTestServer({
        is_storage_limited: true,
        fileLibrary: { metadata: true, versions: true },
        // The plan that lets an account keep as many as it wants.
        unlimitedMetering: true,
        ...overrides,
    } as IConfig);
    // Read on every use, so tests flip the switches in place.
    switches = (
        server.services.fileVersion as unknown as {
            config: { fileLibrary: IFileLibraryConfig };
        }
    ).config.fileLibrary;
};

const makeUser = async (freeStorage = 100 * 1024 * 1024): Promise<TestUser> => {
    const username = `fvs-${Math.random().toString(36).slice(2, 10)}`;
    const created = await server.stores.user.create({
        username,
        uuid: uuidv4(),
        password: null,
        email: `${username}@test.local`,
        free_storage: freeStorage,
        requires_email_confirmation: false,
    });
    await generateDefaultFsentries(
        server.clients.db,
        server.stores.user,
        created,
    );
    await server.stores.user.updateMetadata(created.id, { versionsKept: 1000 });
    const user = (await server.stores.user.getById(created.id))!;
    return {
        id: user.id,
        username: user.username,
        home: `/${user.username}`,
        actor: makeActor({ user } as Omit<Actor, 'effectiveApp'>),
    };
};

/** `fn` as a request of `user`'s. */
const as = <T>(user: TestUser, fn: () => Promise<T>): Promise<T> =>
    runWithContext({ actor: user.actor }, fn);

const write = async (
    user: TestUser,
    path: string,
    content: string,
    extra: Record<string, unknown> = {},
): Promise<FSEntry> => {
    const { fsEntry } = await as(user, () =>
        server.services.fs.write(user.id, {
            fileMetadata: {
                path,
                size: Buffer.byteLength(content),
                contentType: 'text/plain',
                overwrite: true,
                ...extra,
            },
            fileContent: content,
        }),
    );
    return fsEntry;
};

const contentOf = async (body: AsyncIterable<unknown>): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk as Buffer));
    return Buffer.concat(chunks).toString('utf8');
};

const readVersion = async (entry: FSEntry, version: string) =>
    contentOf((await server.services.fileVersion.read(entry, version)).body);

const readLive = async (entry: FSEntry) =>
    contentOf((await server.services.fs.readContent(entry)).body);

/** Each version's content and author, newest first. */
const history = async (entry: FSEntry) => {
    const { items } = await server.services.fileVersion.list(entry);
    return Promise.all(
        items.map(async ({ id, user }) => ({
            content: await readVersion(entry, id),
            by: user?.username ?? null,
        })),
    );
};

const caught = async (fn: () => Promise<unknown>): Promise<HttpError> => {
    try {
        await fn();
    } catch (err) {
        expect(err).toBeInstanceOf(HttpError);
        return err as HttpError;
    }
    throw new Error('expected a refusal');
};

const authorRows = (entry: FSEntry) =>
    server.clients.db.pread(
        'SELECT `version_id`, `user_id` FROM `file_versions` WHERE `fsentry_id` = ?',
        [entry.id],
    );

/** What holds on any store that keeps versions. */
const sharedCases = () => {
    let owner: TestUser;
    let other: TestUser;
    let at: (name: string) => string;

    beforeEach(async () => {
        [owner, other] = [await makeUser(), await makeUser()];
        await server.services.fileSearch.ensureLibrary(owner.id);
        at = (name) => `${owner.home}/Documents/${name}`;
    });

    it('lists each write with its author, newest first', async () => {
        await write(owner, at('notes.txt'), 'one');
        await write(other, at('notes.txt'), 'two!');
        const entry = await write(owner, at('notes.txt'), 'three');

        const { items, cursor } = await server.services.fileVersion.list(entry);
        expect(cursor).toBeUndefined();
        expect(items).toEqual([
            {
                id: expect.any(String),
                modified: expect.any(Number),
                size: 5,
                isCurrent: true,
                user: { username: owner.username },
                archived: false,
            },
            expect.objectContaining({
                size: 4,
                isCurrent: false,
                user: { username: other.username },
            }),
            expect.objectContaining({
                size: 3,
                isCurrent: false,
                user: { username: owner.username },
            }),
        ]);
        expect(Math.abs(items[0]!.modified - Date.now() / 1000)).toBeLessThan(
            120,
        );
        expect(await history(entry)).toEqual([
            { content: 'three', by: owner.username },
            { content: 'two!', by: other.username },
            { content: 'one', by: owner.username },
        ]);
    });

    it('gives writers overwriting at the same moment their own version each', async () => {
        const entry = await write(owner, at('contested.txt'), 'start');
        await Promise.all([
            write(owner, at('contested.txt'), owner.username),
            write(other, at('contested.txt'), other.username),
        ]);

        const versions = await history(entry);
        expect(versions).toHaveLength(3);
        for (const { content, by } of versions.slice(0, 2)) {
            expect(by).toBe(content);
        }
    });

    it('gives a writer whose new file met another one its own version', async () => {
        const db = server.clients.db;
        const real = db.write.bind(db);
        let entry!: FSEntry;
        const insert = vi
            .spyOn(db, 'write')
            .mockImplementation(async (sql, params) => {
                if (!/INTO\s+\W?fsentries\W/i.test(sql))
                    return real(sql, params);
                insert.mockRestore();
                entry = await write(owner, at('new.txt'), 'first');
                // The path is taken now, so the insert is ignored.
                return { affectedRows: 0 } as Awaited<ReturnType<typeof real>>;
            });
        const adopted = await write(other, at('new.txt'), 'second');

        expect(adopted.uuid).toBe(entry.uuid);
        expect(await history(adopted)).toEqual([
            { content: 'second', by: other.username },
            { content: 'first', by: owner.username },
        ]);
    });

    it('records who completed a signed upload, single or multipart', async () => {
        const fs = server.services.fs;
        const upload = async (
            user: TestUser,
            name: string,
            uploadMode: 'single' | 'multipart',
            content: string,
        ) => {
            const session = await as(user, () =>
                fs.startUrlWrite(user.id, {
                    fileMetadata: {
                        path: at(name),
                        size: content.length,
                        contentType: 'text/plain',
                        overwrite: true,
                    },
                    uploadMode,
                }),
            );
            const url =
                uploadMode === 'single'
                    ? session.url!
                    : (
                          await as(user, () =>
                              fs.signMultipartParts(user.id, {
                                  uploadId: session.sessionId,
                                  partNumbers: [1],
                              }),
                          )
                      ).multipartPartUrls[0]!.url;
            const etag = await putPresigned(url, content);
            return {
                uploadId: session.sessionId,
                ...(uploadMode === 'multipart'
                    ? { parts: [{ partNumber: 1, etag }] }
                    : {}),
            };
        };
        const complete = async (
            user: TestUser,
            ...args: Parameters<typeof upload> extends [unknown, ...infer R]
                ? R
                : never
        ) => {
            const request = await upload(user, ...args);
            const { fsEntry } = await as(user, () =>
                fs.completeUrlWrite(user.id, request),
            );
            return fsEntry;
        };

        await complete(owner, 'signed.txt', 'single', 'one');
        await complete(other, 'signed.txt', 'single', 'two');
        await complete(owner, 'signed.txt', 'multipart', 'three');
        const requests = [
            await upload(other, 'signed.txt', 'multipart', 'four'),
            await upload(other, 'signed-2.txt', 'single', 'five'),
            await upload(other, 'signed-3.txt', 'multipart', 'six'),
        ];
        const [first, second, third] = await as(other, () =>
            fs.batchCompleteUrlWrite(other.id, requests),
        );

        expect(await history(first!.fsEntry)).toEqual([
            { content: 'four', by: other.username },
            { content: 'three', by: owner.username },
            { content: 'two', by: other.username },
            { content: 'one', by: owner.username },
        ]);
        expect(await history(second!.fsEntry)).toEqual([
            { content: 'five', by: other.username },
        ]);
        expect(await history(third!.fsEntry)).toEqual([
            { content: 'six', by: other.username },
        ]);
    });

    it('records who wrote a batch, and who copied a file', async () => {
        const fs = server.services.fs;
        const old = await write(owner, at('b-old.txt'), 'old');
        const [replaced, created] = await as(other, () =>
            fs.batchWrites(
                other.id,
                ['b-old.txt', 'b-new.txt'].map((name) => ({
                    fileMetadata: { path: at(name), size: 3, overwrite: true },
                    fileContent: 'new',
                })),
            ),
        );
        const copy = await as(other, async () =>
            fs.copy(other.id, {
                source: created!.fsEntry,
                destinationParent: (await server.stores.fsEntry.getEntryByPath(
                    `${owner.home}/Documents`,
                ))!,
                newName: 'b-copy.txt',
            }),
        );

        expect(replaced!.fsEntry.uuid).toBe(old.uuid);
        expect(await history(old)).toEqual([
            { content: 'new', by: other.username },
            { content: 'old', by: owner.username },
        ]);
        for (const entry of [created!.fsEntry, copy]) {
            expect(await history(entry)).toEqual([
                { content: 'new', by: other.username },
            ]);
        }
    });

    it('pages through one file only', async () => {
        const list = server.services.fileVersion;
        const entry = await write(owner, at('paged.txt'), 'v0');
        for (let i = 1; i < 5; i++) {
            await write(owner, at('paged.txt'), `v${i}`);
        }
        // Its key starts with this file's.
        await server.stores.s3Object.uploadFromServer(
            {
                bucket: server.stores.s3Object.resolveBucket(entry.bucket),
                objectKey: `${entry.uuid}-other`,
                contentType: 'text/plain',
                body: 'not this file',
            },
            server.stores.s3Object.resolveRegion(entry.bucketRegion),
        );

        const seen: FileVersion[] = [];
        let cursor: string | undefined;
        let pages = 0;
        do {
            const page = await list.list(entry, { limit: 2, cursor });
            seen.push(...page.items);
            cursor = page.cursor;
            pages++;
        } while (cursor);

        expect(pages).toBe(3);
        expect(
            await Promise.all(seen.map(({ id }) => readVersion(entry, id))),
        ).toEqual(['v4', 'v3', 'v2', 'v1', 'v0']);
        expect(seen.map(({ isCurrent }) => isCurrent)).toEqual([
            true,
            false,
            false,
            false,
            false,
        ]);
    });

    it('answers for a missing version without touching the file', async () => {
        const entry = await write(owner, at('kept.txt'), 'kept');
        const elsewhere = await write(owner, at('elsewhere.txt'), 'x');
        const [foreign] = (await server.services.fileVersion.list(elsewhere))
            .items;

        for (const version of [uuidv4(), 'not-a-version', foreign!.id]) {
            for (const use of [
                () => server.services.fileVersion.read(entry, version),
                () =>
                    as(owner, () =>
                        server.services.fileVersion.restore(
                            owner.id,
                            entry,
                            version,
                        ),
                    ),
            ]) {
                const error = await caught(use);
                expect(error.statusCode).toBe(404);
                expect(error.legacyCode).toBe('version_not_found');
            }
        }
        expect(
            await server.stores.fsEntry.getEntryByUuidFromPrimary(entry.uuid),
        ).not.toBeNull();
        expect(await readLive(entry)).toBe('kept');
        expect(await history(entry)).toHaveLength(1);
    });

    it('restores by writing the old version again', async () => {
        const fs = server.services.fs;
        const original = await write(owner, at('back.txt'), 'original', {
            metadata: { note: 'keep' },
        });
        const replaced = await write(owner, at('back.txt'), 'replacement', {
            metadata: { note: 'keep' },
        });
        await server.stores.fsEntry.updateEntry(replaced.uuid, {
            thumbnail: 'data:image/png;base64,AAAA',
        });
        const entry = (await server.stores.fsEntry.getEntryByUuidFromPrimary(
            original.uuid,
        ))!;
        const [, old] = (await server.services.fileVersion.list(entry)).items;
        const written: string[] = [];
        const onWrite = (_key: string, data: { uid: string }) => {
            written.push(data.uid);
        };
        server.clients.event.on('fs.write.file', onWrite as never);

        const restored = await as(other, () =>
            server.services.fileVersion.restore(other.id, entry, old!.id),
        );
        server.clients.event.off('fs.write.file', onWrite as never);

        expect(restored).toMatchObject({
            uuid: entry.uuid,
            userId: owner.id,
            path: entry.path,
            size: 'original'.length,
            thumbnail: null,
        });
        expect(JSON.parse(restored.metadata!)).toMatchObject({
            note: 'keep',
            contentType: 'text/plain',
        });
        expect(written).toEqual([entry.uuid]);
        expect(await readLive(restored)).toBe('original');
        expect((await fs.readContent(restored)).contentType).toBe('text/plain');
        expect(await history(restored)).toEqual([
            { content: 'original', by: other.username },
            { content: 'replacement', by: owner.username },
            { content: 'original', by: owner.username },
        ]);
    });

    it('keeps nothing of the copy a restore goes by', async () => {
        await write(owner, at('copied.txt'), 'old');
        const entry = await write(owner, at('copied.txt'), 'new');
        const [, old] = (await server.services.fileVersion.list(entry)).items;
        const s3 = server.stores.s3Object;
        const copy = vi.spyOn(s3, 'copyObjectOfAnySize');
        await as(owner, () =>
            server.services.fileVersion.restore(owner.id, entry, old!.id),
        );
        // A large version is copied a few parts at a time, both times.
        expect(copy.mock.calls.map(([, , , how]) => how)).toEqual([
            { partsAtOnce: 4 },
            { partsAtOnce: 4 },
        ]);
        const { destinationBucket, destinationKey } = copy.mock.calls[0]![0];
        expect(destinationKey).not.toBe(entry.uuid);

        const { Versions = [], DeleteMarkers = [] } = await server.clients.s3
            .get(s3.resolveRegion(entry.bucketRegion))
            .send(
                new ListObjectVersionsCommand({
                    Bucket: destinationBucket,
                    Prefix: destinationKey,
                }),
            );
        expect([...Versions, ...DeleteMarkers]).toEqual([]);
    });

    it('restores an empty version', async () => {
        await write(owner, at('empty.txt'), '');
        const entry = await write(owner, at('empty.txt'), 'full');
        const [, old] = (await server.services.fileVersion.list(entry)).items;
        const restored = await as(owner, () =>
            server.services.fileVersion.restore(owner.id, entry, old!.id),
        );
        expect(restored.size).toBe(0);
        expect(await readLive(restored)).toBe('');
        expect(await readVersion(restored, old!.id)).toBe('');
    });

    it('refuses to restore more than the owner has room for', async () => {
        const small = await makeUser(1000);
        const path = `${small.home}/Documents/big.txt`;
        await write(small, path, 'x'.repeat(600));
        const entry = await write(small, path, 'tiny');
        const [, old] = (await server.services.fileVersion.list(entry)).items;

        const error = await caught(() =>
            as(small, () =>
                server.services.fileVersion.restore(small.id, entry, old!.id),
            ),
        );
        expect(error.legacyCode).toBe('storage_limit_reached');
        expect(await readLive(entry)).toBe('tiny');
        expect(await history(entry)).toHaveLength(2);
    });

    it('reads a range of a version', async () => {
        const entry = await write(owner, at('ranged.txt'), '0123456789');
        const [only] = (await server.services.fileVersion.list(entry)).items;
        const read = (range: string) =>
            server.services.fileVersion.read(entry, only!.id, { range });
        const part = await read('bytes=2-4');
        expect(await contentOf(part.body)).toBe('234');
        expect(part.contentRange).toBe('bytes 2-4/10');
        expect((await caught(() => read('bytes=50-'))).statusCode).toBe(416);
    });
};

describe('FileVersionService', () => {
    let bucket: VersionedS3;

    beforeAll(async () => {
        await boot();
    });
    afterAll(async () => {
        await server?.shutdown();
    });
    beforeEach(() => {
        bucket = new VersionedS3().install(server);
        putPresigned = (url, body) => bucket.putPresigned(url, body);
        Object.assign(switches, {
            metadata: true,
            versions: true,
            userIds: undefined,
        });
    });
    afterEach(() => {
        bucket.uninstall();
        vi.restoreAllMocks();
    });

    sharedCases();

    describe('listing', () => {
        let owner: TestUser;
        let entry: FSEntry;
        const stored = () => bucket.objects.get(entry.uuid)!;

        beforeEach(async () => {
            owner = await makeUser();
            for (const content of ['v0', 'v1', 'v2', 'v3']) {
                entry = await write(
                    owner,
                    `${owner.home}/Documents/list.txt`,
                    content,
                );
            }
        });

        const listAll = async (limit: number) => {
            const ids: string[] = [];
            let cursor: string | undefined;
            do {
                const page = await server.services.fileVersion.list(entry, {
                    limit,
                    cursor,
                });
                expect(page.items.length).toBeLessThanOrEqual(limit);
                ids.push(...page.items.map(({ id }) => id));
                cursor = page.cursor;
            } while (cursor);
            return ids;
        };

        it('follows the pages of the store, whatever their size', async () => {
            const all = bucket.versionsOf(entry.uuid).map(({ id }) => id);
            for (const maxKeys of [1, 2, 3, 1000]) {
                bucket.maxKeys = maxKeys;
                for (const limit of [1, 2, 3, 4, 10]) {
                    expect(await listAll(limit)).toEqual(all);
                }
            }
        });

        it('skips delete markers', async () => {
            const marker = { ...stored()[0]!, id: uuidv4(), body: null };
            stored().splice(2, 0, marker);
            const ids = await listAll(10);
            expect(ids).toHaveLength(4);
            expect(ids).not.toContain(marker.id);
            expect(
                (
                    await caught(() =>
                        server.services.fileVersion.read(entry, marker.id),
                    )
                ).legacyCode,
            ).toBe('version_not_found');
        });

        /** Stores `count` versions a second apart, and returns their ids. */
        const agedVersions = async (count: number) => {
            const [version] = stored();
            const versions = Array.from({ length: count }, (_, i) => ({
                ...version!,
                id: uuidv4(),
                modified: new Date(1_800_000_000_000 + i * 1000),
            }));
            bucket.objects.set(entry.uuid, versions);
            await server.stores.fileVersion.record(
                versions.map(({ id }, i) => ({
                    entryId: entry.id,
                    entryUuid: entry.uuid,
                    versionId: id,
                    size: 2,
                    userId: null,
                    isEarlier: i < count - 1,
                })),
            );
            return versions.map(({ id }) => id).reverse();
        };

        it('ends where the version it would resume from has expired', async () => {
            await agedVersions(4);
            const first = await server.services.fileVersion.list(entry, {
                limit: 2,
            });
            stored().splice(0, 3);
            expect(
                await server.services.fileVersion.list(entry, {
                    limit: 2,
                    cursor: first.cursor,
                }),
            ).toEqual({ items: [] });
        });

        it.each([1, 2, 3, 1000])(
            'goes on from where a deleted version was, %i to a page of the store',
            async (maxKeys) => {
                bucket.maxKeys = maxKeys;
                const ids = await agedVersions(30);
                const page = (cursor?: string) =>
                    server.services.fileVersion.list(entry, {
                        limit: 4,
                        cursor,
                    });
                const { cursor } = await page();
                stored().splice(
                    stored().findIndex(({ id }) => id === ids[3]),
                    1,
                );
                let listings = 0;
                bucket.onSend = (name) => {
                    if (name === 'ListObjectVersionsCommand') listings++;
                };
                const { items } = await page(cursor);
                expect(items.map(({ id }) => id)).toEqual(ids.slice(4, 8));
                // Not through the rest of the history.
                expect(listings).toBeLessThanOrEqual(Math.ceil(10 / maxKeys));
            },
        );

        it('takes only a cursor it gave out for the same file', async () => {
            const { cursor } = await server.services.fileVersion.list(entry, {
                limit: 1,
            });
            expect(Buffer.from(cursor!, 'base64url').toString()).not.toContain(
                entry.uuid,
            );
            const sibling = await write(
                owner,
                `${owner.home}/Documents/sibling.txt`,
                'x',
            );
            const altered = Buffer.from(cursor!, 'base64url');
            altered[altered.length - 1] ^= 1;
            const plain = Buffer.from(
                JSON.stringify({ file: entry.uuid, after: 'x' }),
            ).toString('base64');
            for (const [file, given] of [
                [sibling, cursor],
                [entry, altered.toString('base64url')],
                [entry, plain],
                [entry, 7],
            ] as const) {
                expect(
                    (
                        await caught(() =>
                            server.services.fileVersion.list(file, {
                                cursor: given,
                            }),
                        )
                    ).statusCode,
                ).toBe(400);
            }
        });

        it('shows only what was the file at some point', async () => {
            const { fs, fileVersion } = server.services;
            const session = await as(owner, () =>
                fs.startUrlWrite(owner.id, {
                    fileMetadata: {
                        path: `${owner.home}/Documents/signed.txt`,
                        size: 3,
                        contentType: 'text/plain',
                    },
                    uploadMode: 'single',
                }),
            );
            await bucket.putPresigned(session.url!, 'one');
            const { fsEntry: file } = await as(owner, () =>
                fs.completeUrlWrite(owner.id, { uploadId: session.sessionId }),
            );
            for (const content of ['two', 'six', 'ten']) {
                await bucket.putPresigned(session.url!, content);
            }
            const [current, ...others] = bucket.versionsOf(file.uuid);
            expect(others).toHaveLength(3);

            const { items } = await fileVersion.list(file);
            expect(items.map(({ id }) => id)).toEqual([current!.id]);
            expect(await readVersion(file, current!.id)).toBe('ten');
            for (const { id } of others) {
                for (const use of [
                    () => fileVersion.read(file, id),
                    () => fileVersion.restore(owner.id, file, id),
                ]) {
                    expect(await caught(use)).toMatchObject({
                        statusCode: 404,
                        legacyCode: 'version_not_found',
                    });
                }
            }

            await write(owner, file.path, 'new');
            expect((await history(file)).map(({ content }) => content)).toEqual(
                ['new', 'ten'],
            );
        });

        it('finds a version a replica has not caught up on', async () => {
            const [, replaced] = bucket.versionsOf(entry.uuid);
            const lag = await lagReadReplica(server, /file_versions/);
            try {
                expect(await readVersion(entry, replaced!.id)).toBe('v2');
                expect(await listAll(10)).toHaveLength(4);
            } finally {
                lag.catchUp();
            }
        });

        it('marks archived versions, and neither reads nor restores them', async () => {
            const [oldest, second] = stored();
            oldest!.storageClass = 'GLACIER';
            second!.storageClass = 'GLACIER';
            second!.restore = { inProgress: false };

            const { items } = await server.services.fileVersion.list(entry);
            expect(items.map(({ archived }) => archived)).toEqual([
                false,
                false,
                false,
                true,
            ]);
            for (const use of [
                () => server.services.fileVersion.read(entry, oldest!.id),
                () =>
                    server.services.fileVersion.restore(
                        owner.id,
                        entry,
                        oldest!.id,
                    ),
            ]) {
                const error = await caught(use);
                expect(error.statusCode).toBe(409);
                expect(error.legacyCode).toBe('version_archived');
            }
            expect(await readVersion(entry, second!.id)).toBe('v1');
            expect(await readLive(entry)).toBe('v3');
        });

        it('says so where no versions are kept', async () => {
            bucket.versioning = undefined;
            const versions = server.services.fileVersion;
            const s3 = server.stores.s3Object;
            // Another bucket: that this one keeps versions is remembered.
            vi.spyOn(s3, 'resolveBucket').mockReturnValue('unversioned');
            for (const use of [
                () => versions.list(entry),
                () => versions.read(entry, 'null'),
                () => versions.restore(owner.id, entry, 'null'),
            ]) {
                const error = await caught(use);
                expect(error.statusCode).toBe(400);
                expect(error.legacyCode).toBe('versions_unavailable');
            }
        });

        it('only reads where the bucket will not say whether it keeps versions', async () => {
            const versions = server.services.fileVersion;
            vi.spyOn(
                server.stores.s3Object,
                'bucketVersioning',
            ).mockResolvedValue('unknown');
            const { items } = await versions.list(entry);
            expect(items).toHaveLength(4);
            const oldest = items.at(-1)!.id;
            expect(await readVersion(entry, oldest)).toBe('v0');

            const before = [...stored()];
            for (const use of [
                () => versions.restore(owner.id, entry, oldest),
                () =>
                    write(owner, entry.path, 'v4', { expectedUid: entry.uuid }),
            ]) {
                expect(await caught(use)).toMatchObject({
                    statusCode: 400,
                    legacyCode: 'versions_unavailable',
                });
            }
            expect(stored()).toEqual(before);
        });

        it('has no history for a folder or a file that was never written to', async () => {
            const parent = (await server.stores.fsEntry.getEntryByPath(
                `${owner.home}/Documents`,
            ))!;
            expect(
                (await caught(() => server.services.fileVersion.list(parent)))
                    .statusCode,
            ).toBe(400);
            const touched = await as(owner, () =>
                server.services.fs.touch(owner.id, {
                    path: `${owner.home}/Documents/touched.txt`,
                }),
            );
            expect(await server.services.fileVersion.list(touched)).toEqual({
                items: [],
            });
        });
    });

    describe('restoring while something else happens', () => {
        const THUMBNAIL = 'data:image/png;base64,AAAA';
        let owner: TestUser;
        let path: string;
        let entry: FSEntry;
        let png: string;
        let jpeg: string;
        let written: string[];
        const onWrite = (_key: string, { uid }: { uid: string }) => {
            written.push(uid);
        };

        // All as long as each other, so sizes tell nothing.
        beforeEach(async () => {
            owner = await makeUser();
            path = `${owner.home}/Documents/raced.dat`;
            await write(owner, path, 'png', { contentType: 'image/png' });
            await write(owner, path, 'jpg', { contentType: 'image/jpeg' });
            entry = await write(owner, path, 'gif', {
                contentType: 'image/gif',
            });
            [, jpeg, png] = (
                await server.services.fileVersion.list(entry)
            ).items.map(({ id }) => id) as [string, string, string];
            await server.clients.db.write(
                'DELETE FROM `background_tasks` WHERE `kind` = ?',
                [RESTORE_TASK],
            );
            written = [];
            server.clients.event.on('fs.write.file', onWrite as never);
        });
        afterEach(() => {
            server.clients.event.off('fs.write.file', onWrite as never);
        });

        const restore = (versionId: string) =>
            as(owner, () =>
                server.services.fileVersion.restore(owner.id, entry, versionId),
            );

        /** Runs `then` once, as soon as new bytes are on the file's own key. */
        const onceReplaced = (then: () => Promise<unknown>) => {
            const s3 = server.stores.s3Object;
            const copy = s3.copyObjectOfAnySize.bind(s3);
            const spy = vi
                .spyOn(s3, 'copyObjectOfAnySize')
                .mockImplementation(async (input, ...rest) => {
                    const versionId = await copy(input, ...rest);
                    if (input.destinationKey === entry.uuid) {
                        spy.mockRestore();
                        await then();
                    }
                    return versionId;
                });
        };

        const queuedTasks = () =>
            server.clients.db.pread(
                'SELECT `subject` FROM `background_tasks` WHERE `kind` = ?',
                [RESTORE_TASK],
            );

        /** Has the tasks that are left tried once, as another process would. */
        const tryTasks = async () => {
            await server.clients.db.write(
                'UPDATE `background_tasks` SET `next_attempt_at` = 0 WHERE `kind` = ?',
                [RESTORE_TASK],
            );
            await server.services.backgroundTasks.sweep(RESTORE_TASK);
        };
        const runTasks = async () => {
            await tryTasks();
            expect(await queuedTasks()).toEqual([]);
        };

        const storedKeys = () => [...bucket.objects.keys()].sort();

        /** No staged copy can be deleted until the result is called. */
        const failStagedDeletes = () => {
            const s3 = server.stores.s3Object;
            const real = s3.deleteObject.bind(s3);
            const spy = vi
                .spyOn(s3, 'deleteObject')
                .mockImplementation(async (name, key, ...rest) => {
                    if (key !== entry.uuid) throw new Error('slow down');
                    return real(name, key, ...rest);
                });
            return () => spy.mockRestore();
        };

        /** Holds the checks made once writes settle; the result runs them. */
        const holdChecks = () => {
            const schedule = globalThis.setTimeout;
            const held: Array<() => Promise<void>> = [];
            const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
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
            return async () => {
                spy.mockRestore();
                await Promise.all(held.map((check) => check()));
            };
        };

        const setThumbnail = () =>
            server.stores.fsEntry.updateEntry(entry.uuid, {
                thumbnail: THUMBNAIL,
            });

        const row = async () => {
            const stored =
                (await server.stores.fsEntry.getEntryByUuidFromPrimary(
                    entry.uuid,
                ))!;
            return {
                path: stored.path,
                size: stored.size,
                thumbnail: stored.thumbnail,
                type: JSON.parse(stored.metadata!).contentType,
            };
        };

        it('describes the bytes of the restore that landed last', async () => {
            onceReplaced(() => restore(jpeg));
            await restore(png);
            expect(await readLive(entry)).toBe('jpg');
            expect(await row()).toMatchObject({ type: 'image/jpeg' });
        });

        it('leaves an overwrite that landed after it alone', async () => {
            onceReplaced(() =>
                write(owner, path, 'longer', { contentType: 'image/webp' }),
            );
            await restore(png);
            expect(await readLive(entry)).toBe('longer');
            expect(await row()).toMatchObject({ type: 'image/webp', size: 6 });
        });

        it('corrects the row of an overwrite it landed after', async () => {
            const settle = holdChecks();
            onceReplaced(() => restore(png));
            await write(owner, path, 'web', { contentType: 'image/webp' });
            await setThumbnail();
            expect(await readLive(entry)).toBe('png');

            written = [];
            await settle();
            expect(await row()).toEqual({
                path,
                size: 3,
                thumbnail: null,
                type: 'image/png',
            });
            // So the thumbnail and the index are made again.
            expect(written).toEqual([entry.uuid]);
        });

        it('changes nothing later when nothing raced it', async () => {
            const settle = holdChecks();
            await restore(png);
            await setThumbnail();
            const before = await row();
            written = [];
            await settle();
            expect(await row()).toEqual(before);
            expect(written).toEqual([]);
        });

        it('finishes for a file renamed meanwhile', async () => {
            await setThumbnail();
            onceReplaced(() =>
                as(owner, () =>
                    server.services.fs.rename(owner.id, entry, 'moved.dat'),
                ),
            );
            const restored = await restore(png);
            const moved = `${owner.home}/Documents/moved.dat`;
            expect(restored.path).toBe(moved);
            expect(await row()).toEqual({
                path: moved,
                size: 3,
                thumbnail: null,
                type: 'image/png',
            });
            expect(written).toEqual([entry.uuid]);
        });

        it('keeps what was noted on the file meanwhile', async () => {
            onceReplaced(async () => {
                const { metadata } =
                    (await server.stores.fsEntry.getEntryByUuidFromPrimary(
                        entry.uuid,
                    ))!;
                await server.stores.fsEntry.updateEntry(entry.uuid, {
                    metadata: JSON.stringify({
                        ...JSON.parse(metadata!),
                        original_path: path,
                    }),
                });
            });
            const restored = await restore(png);
            expect(JSON.parse(restored.metadata!)).toEqual({
                contentType: 'image/png',
                original_path: path,
            });
        });

        /** Fails the next `times` updates of the file's row. */
        const failRowWrites = (times: number) => {
            const db = server.clients.db;
            const real = db.write.bind(db);
            const spy = vi
                .spyOn(db, 'write')
                .mockImplementation(async (sql, params) => {
                    if (/^\s*UPDATE fsentries/i.test(sql) && times-- > 0) {
                        throw new Error('lock wait timeout');
                    }
                    return real(sql, params);
                });
            return () => spy.mockRestore();
        };

        it('gets past a row that cannot be written at first', async () => {
            failRowWrites(1);
            await restore(png);
            expect(await row()).toMatchObject({ type: 'image/png' });
            expect(written).toEqual([entry.uuid]);
        });

        it('describes the bytes later when the row cannot be written', async () => {
            const settle = holdChecks();
            await setThumbnail();
            const recover = failRowWrites(Infinity);
            await expect(restore(png)).rejects.toThrow('lock wait timeout');
            recover();
            expect(await readLive(entry)).toBe('png');
            expect(written).toEqual([]);

            await settle();
            expect(await row()).toMatchObject({
                thumbnail: null,
                type: 'image/png',
            });
            expect(written).toEqual([entry.uuid]);
        });

        it('is finished after a restart when the row could not be written', async () => {
            holdChecks(); // Gone with the process.
            await setThumbnail();
            const recover = failRowWrites(Infinity);
            await expect(restore(png)).rejects.toThrow('lock wait timeout');
            recover();

            await runTasks();
            expect(await row()).toEqual({
                path,
                size: 3,
                thumbnail: null,
                type: 'image/png',
            });
            expect(written).toEqual([entry.uuid]);
        });

        it('is finished after a restart when only the copy was made', async () => {
            holdChecks();
            const keys = storedKeys();
            const s3 = server.stores.s3Object;
            const copy = s3.copyObjectOfAnySize.bind(s3);
            vi.spyOn(s3, 'copyObjectOfAnySize').mockImplementation(
                async (input, ...rest) => {
                    const versionId = await copy(input, ...rest);
                    if (input.destinationKey !== entry.uuid) return versionId;
                    throw new Error('socket hang up');
                },
            );
            vi.spyOn(s3, 'deleteObject').mockRejectedValueOnce(
                new Error('socket hang up'),
            );
            const editor = await makeUser();
            await expect(
                as(editor, () =>
                    server.services.fileVersion.restore(editor.id, entry, png),
                ),
            ).rejects.toThrow('socket hang up');
            vi.restoreAllMocks();
            expect(await readLive(entry)).toBe('png');
            expect(await row()).toMatchObject({ type: 'image/gif' });
            expect(written).toEqual([]);

            await runTasks();
            expect(await row()).toMatchObject({ size: 3, type: 'image/png' });
            expect(written).toEqual([entry.uuid]);
            expect((await history(entry))[0]).toEqual({
                content: 'png',
                by: editor.username,
            });
            expect(storedKeys()).toEqual(keys);
        });

        it('has nothing to finish when the copy was never made', async () => {
            const s3 = server.stores.s3Object;
            const copy = s3.copyObjectOfAnySize.bind(s3);
            vi.spyOn(s3, 'copyObjectOfAnySize').mockImplementation(
                async (input, ...rest) => {
                    if (input.destinationKey === entry.uuid) {
                        throw new Error('slow down');
                    }
                    return copy(input, ...rest);
                },
            );
            await expect(restore(png)).rejects.toThrow('slow down');
            expect(await queuedTasks()).toHaveLength(1);
            const before = await row();
            await runTasks();
            expect(await row()).toEqual(before);
            expect(written).toEqual([]);
        });

        it('keeps its task until the staged copy is gone', async () => {
            const settle = holdChecks();
            const keys = storedKeys();
            const recover = failStagedDeletes();
            await restore(png);
            await settle();
            expect(storedKeys()).toHaveLength(keys.length + 1);
            expect(await queuedTasks()).toHaveLength(1);

            await tryTasks();
            expect(await queuedTasks()).toHaveLength(1);

            // The file is as it should be, and later tries leave it so.
            const before = await row();
            written = [];
            await tryTasks();
            expect(await queuedTasks()).toHaveLength(1);
            recover();
            await runTasks();
            expect(storedKeys()).toEqual(keys);
            expect(await row()).toEqual(before);
            expect(written).toEqual([]);
        });

        it('deletes the staged copy later when that fails at first', async () => {
            const settle = holdChecks();
            const keys = storedKeys();
            const recover = failStagedDeletes();
            await restore(png);
            recover();
            await settle();
            expect(storedKeys()).toEqual(keys);
            expect(await queuedTasks()).toEqual([]);
            expect(written).toEqual([entry.uuid]);
        });

        it('leaves no copy of a restore whose process stopped while staging', async () => {
            const keys = storedKeys();
            const s3 = server.stores.s3Object;
            const copy = s3.copyObjectOfAnySize.bind(s3);
            await new Promise<void>((staged, failed) => {
                vi.spyOn(s3, 'copyObjectOfAnySize').mockImplementationOnce(
                    async (...args) => {
                        await copy(...args);
                        staged();
                        return new Promise(() => undefined);
                    },
                );
                restore(png).catch(failed);
            });
            expect(storedKeys()).toHaveLength(keys.length + 1);

            await runTasks();
            expect(storedKeys()).toEqual(keys);
            expect(await readLive(entry)).toBe('gif');
            expect(written).toEqual([]);
        });

        it('describes its bytes later when they were not seen at first', async () => {
            const settle = holdChecks();
            const s3 = server.stores.s3Object;
            const head = s3.headObject.bind(s3);
            let stale = 1;
            vi.spyOn(s3, 'headObject').mockImplementation(
                async (name, key, region, versionId) => {
                    const found = await head(name, key, region, versionId);
                    // As it was before the restore.
                    return versionId === undefined && stale-- > 0
                        ? { ...found, metadata: {} }
                        : found;
                },
            );
            await restore(png);
            expect(await row()).toMatchObject({ type: 'image/gif' });
            await settle();
            expect(await row()).toMatchObject({ type: 'image/png' });
            expect(written).toEqual([entry.uuid]);
        });

        it('leaves no task behind once it has settled', async () => {
            const settle = holdChecks();
            await restore(png);
            expect(await queuedTasks()).toHaveLength(1);
            await settle();
            expect(await queuedTasks()).toEqual([]);
            expect(written).toEqual([entry.uuid]);
        });

        it('does not bring back a file deleted meanwhile', async () => {
            onceReplaced(() =>
                as(owner, () => server.services.fs.remove(owner.id, { entry })),
            );
            const error = await caught(() => restore(png));
            expect(error.statusCode).toBe(404);
            expect(bucket.versionsOf(entry.uuid)[0]!.body).toBeNull();
        });

        it('shares the room that is left between two restores', async () => {
            const small = await makeUser(1000);
            const shrunk = async (name: string) => {
                const at = `${small.home}/Documents/${name}`;
                await write(small, at, 'x'.repeat(300));
                const file = await write(small, at, 'tiny');
                const { fileVersion } = server.services;
                const [, big] = (await fileVersion.list(file)).items;
                return () =>
                    as(small, () =>
                        fileVersion.restore(small.id, file, big!.id),
                    );
            };
            const [first, second] = [await shrunk('one'), await shrunk('two')];
            const results = await Promise.allSettled([first(), second()]);
            const refusals = results.flatMap((result) =>
                result.status === 'rejected' ? [result.reason] : [],
            );
            expect(refusals).toMatchObject([
                { legacyCode: 'storage_limit_reached' },
            ]);
            const { curr } =
                await server.stores.fsEntry.getUserStorageAllowance(small.id, {
                    consistentRead: true,
                });
            expect(curr).toBeLessThanOrEqual(1000);
        });

        it('leaves neither a copy nor a reservation behind', async () => {
            const before = storedKeys();
            const reserve = vi.spyOn(server.stores.uploadReservation, 'take');
            const s3 = server.stores.s3Object;
            const copy = s3.copyObjectOfAnySize.bind(s3);

            await restore(png);
            expect(storedKeys()).toEqual(before);

            vi.spyOn(s3, 'copyObjectOfAnySize').mockImplementation(
                async (input, ...rest) => {
                    if (input.destinationKey === entry.uuid) {
                        throw new Error('slow down');
                    }
                    return copy(input, ...rest);
                },
            );
            await expect(restore(jpeg)).rejects.toThrow('slow down');
            expect(storedKeys()).toEqual(before);

            expect(reserve).toHaveBeenCalledTimes(2);
            const { activeBytes } =
                await server.stores.uploadReservation.outstanding(owner.id);
            expect(activeBytes).toBe(0);
        });

        it('needs the bucket to keep versions still', async () => {
            const { fileVersion } = server.services;
            // It did a moment ago.
            await fileVersion.list(entry);
            bucket.versioning = 'Suspended';
            const before = new Map(bucket.objects);

            const error = await caught(() => restore(png));
            expect(error.legacyCode).toBe('versions_unavailable');
            expect(bucket.objects).toEqual(before);
            expect(await readVersion(entry, png)).toBe('png');
            expect((await fileVersion.list(entry)).items).toHaveLength(3);
        });
    });

    describe('writing over one file in particular', () => {
        let owner: TestUser;
        let path: string;
        let entry: FSEntry;

        beforeEach(async () => {
            owner = await makeUser();
            path = `${owner.home}/Documents/chosen.txt`;
            entry = await write(owner, path, 'old');
        });

        interface Attempt {
            expectedUid?: string;
            /** Done once the contents are uploaded, before the write ends. */
            during?: () => Promise<unknown>;
        }

        const metadataFor = (expectedUid?: string) => ({
            path,
            size: 3,
            contentType: 'text/plain',
            overwrite: true,
            ...(expectedUid === undefined ? {} : { expectedUid }),
        });

        const signed = async ({ expectedUid, during }: Attempt) => {
            const { fs } = server.services;
            const [session] = await fs.batchStartUrlWrites(owner.id, [
                { fileMetadata: metadataFor(expectedUid) },
            ]);
            await putPresigned(session!.url!, 'new');
            await during?.();
            return { uploadId: session!.sessionId };
        };

        const ways: Record<string, (attempt: Attempt) => Promise<unknown>> = {
            write: ({ expectedUid, during }) =>
                server.services.fs.write(owner.id, {
                    fileMetadata: metadataFor(expectedUid),
                    fileContent: 'new',
                    beforeCommit: async () => {
                        await during?.();
                    },
                }),
            'batch write': async ({ expectedUid, during }) => {
                const { fs } = server.services;
                const preparedBatch = await fs.prepareBatchWrites(owner.id, [
                    { fileMetadata: metadataFor(expectedUid) },
                ]);
                const uploaded = await fs.uploadPreparedBatchItem({
                    preparedBatch,
                    itemIndex: 0,
                    fileContent: 'new',
                });
                await during?.();
                return fs.finalizePreparedBatchWrites(preparedBatch, [
                    uploaded,
                ]);
            },
            'signed upload': async (attempt) =>
                server.services.fs.completeUrlWrite(
                    owner.id,
                    await signed(attempt),
                ),
            'signed batch': async (attempt) =>
                server.services.fs.batchCompleteUrlWrite(owner.id, [
                    await signed(attempt),
                ]),
        };

        /** The contents the bucket holds, by key, earlier versions included. */
        const stored = () =>
            Object.fromEntries(
                [...bucket.objects].flatMap(([key, versions]) => {
                    const bodies = versions.flatMap(({ body }) =>
                        body ? [body.toString()] : [],
                    );
                    return bodies.length > 0 ? [[key, bodies]] : [];
                }),
            );

        const at = (where: string) =>
            server.stores.fsEntry.getEntryByPath(where, { skipCache: true });

        const moveAway = () =>
            as(owner, () =>
                server.services.fs.rename(owner.id, entry, 'moved.txt'),
            );

        describe.each(Object.keys(ways))('by %s', (name) => {
            const attempt = (options: Attempt) =>
                as(owner, () => ways[name]!(options));

            it('replaces the file with that uid', async () => {
                await attempt({ expectedUid: entry.uuid });
                expect(await readLive((await at(path))!)).toBe('new');
                expect((await at(path))!.uuid).toBe(entry.uuid);
            });

            it('refuses another file at the path', async () => {
                const before = stored();
                const { statusCode, legacyCode } = await caught(() =>
                    attempt({ expectedUid: uuidv4() }),
                );
                expect([statusCode, legacyCode]).toEqual([
                    409,
                    'write_target_changed',
                ]);
                expect(stored()).toEqual(before);
            });

            it('refuses when no file is at the path', async () => {
                await moveAway();
                const before = stored();
                const { statusCode, legacyCode } = await caught(() =>
                    attempt({ expectedUid: entry.uuid }),
                );
                expect([statusCode, legacyCode]).toEqual([
                    409,
                    'write_target_changed',
                ]);
                expect(stored()).toEqual(before);
                expect(await at(path)).toBeNull();
            });

            it('refuses when the file left during the upload', async () => {
                const before = stored();
                const { statusCode, legacyCode } = await caught(() =>
                    attempt({ expectedUid: entry.uuid, during: moveAway }),
                );
                expect([statusCode, legacyCode]).toEqual([
                    409,
                    'write_target_changed',
                ]);
                expect(stored()).toEqual(before);
                expect(await at(path)).toBeNull();
            });

            it('refuses when another file took the path during the upload', async () => {
                let others = {};
                const error = await caught(() =>
                    attempt({
                        expectedUid: entry.uuid,
                        during: async () => {
                            await moveAway();
                            await write(owner, path, 'theirs');
                            others = Object.fromEntries(
                                Object.entries(stored()).filter(
                                    ([, [first]]) => first !== 'new',
                                ),
                            );
                        },
                    }),
                );
                expect(error.legacyCode).toBe('write_target_changed');
                expect(stored()).toEqual(others);
                expect(await readLive((await at(path))!)).toBe('theirs');
            });

            it.each(['Suspended', undefined] as const)(
                'refuses where versions are not kept (%s)',
                async (versioning) => {
                    bucket.versioning = versioning;
                    // Not what the bucket said earlier.
                    server.stores.s3Object.bucketVersioning = async () =>
                        versioning ? 'suspended' : 'none';
                    try {
                        const before = stored();
                        const { statusCode, legacyCode } = await caught(() =>
                            attempt({ expectedUid: entry.uuid }),
                        );
                        expect([statusCode, legacyCode]).toEqual([
                            400,
                            'versions_unavailable',
                        ]);
                        expect(stored()).toEqual(before);
                    } finally {
                        delete (
                            server.stores.s3Object as {
                                bucketVersioning?: unknown;
                            }
                        ).bucketVersioning;
                    }
                },
            );

            it('refuses where versions are off for either account', async () => {
                const other = await makeUser();
                const before = stored();
                const sent: string[] = [];
                bucket.onSend = (command) => sent.push(command);
                for (const [who, userIds] of [
                    [owner, []],
                    [other, [other.id]],
                    [other, [owner.id]],
                ] as const) {
                    switches.userIds = [...userIds];
                    expect(
                        await caught(() =>
                            as(who, () =>
                                ways[name]!({ expectedUid: entry.uuid }),
                            ),
                        ),
                    ).toMatchObject({
                        statusCode: 404,
                        legacyCode: 'not_enabled',
                    });
                }
                expect(sent).toEqual([]);
                expect(stored()).toEqual(before);
            });

            it('refuses when versions stopped being kept unnoticed', async () => {
                await server.services.fileVersion.list(entry);
                bucket.versioning = 'Suspended';
                const before = stored();
                const error = await caught(() =>
                    attempt({ expectedUid: entry.uuid }),
                );
                expect(error.legacyCode).toBe('versions_unavailable');
                expect(stored()).toEqual(before);
            });
        });

        it.each([null, '', 7])('refuses %j for a uid', async (expectedUid) => {
            const error = await caught(() =>
                as(owner, () =>
                    ways.write!({ expectedUid: expectedUid as string }),
                ),
            );
            expect(error.statusCode).toBe(400);
            expect(await readLive(entry)).toBe('old');
        });

        it('puts nothing next to the file when asked not to overwrite', async () => {
            const error = await caught(() =>
                as(owner, () =>
                    server.services.fs.write(owner.id, {
                        fileMetadata: {
                            ...metadataFor(entry.uuid),
                            overwrite: false,
                            dedupeName: true,
                        },
                        fileContent: 'new',
                    }),
                ),
            );
            expect(error.legacyCode).toBe('item_with_same_name_exists');
        });
    });

    describe('authors', () => {
        it('leaves a write nobody is known to have made unattributed', async () => {
            const owner = await makeUser();
            await server.services.fileSearch.ensureLibrary(owner.id);
            const { fsEntry } = await server.services.fs.write(owner.id, {
                fileMetadata: {
                    path: `${owner.home}/Documents/unknown.txt`,
                    size: 1,
                },
                fileContent: 'x',
            });
            expect(await authorRows(fsEntry)).toEqual([]);
            const { items } = await server.services.fileVersion.list(fsEntry);
            expect(items.map(({ user }) => user)).toEqual([null]);
        });

        it('finds an author a replica has not caught up on', async () => {
            const owner = await makeUser();
            const other = await makeUser();
            const entry = await write(
                other,
                `${owner.home}/Documents/lagging.txt`,
                'x',
            );
            const lag = await lagReadReplica(server, /file_versions/);
            try {
                expect(await history(entry)).toEqual([
                    { content: 'x', by: other.username },
                ]);
            } finally {
                lag.catchUp();
            }
        });

        it('reads as unknown once the author is gone', async () => {
            const owner = await makeUser();
            const other = await makeUser();
            const entry = await write(
                other,
                `${owner.home}/Documents/orphaned.txt`,
                'x',
            );
            await server.clients.db.write('DELETE FROM `user` WHERE `id` = ?', [
                other.id,
            ]);
            expect(await history(entry)).toEqual([{ content: 'x', by: null }]);
        });

        it('does not fail a write whose author cannot be recorded', async () => {
            const owner = await makeUser();
            const other = await makeUser();
            vi.spyOn(server.stores.fileVersion, 'record').mockRejectedValue(
                new Error('lock wait timeout'),
            );
            const warn = vi.spyOn(console, 'warn').mockReturnValue();
            const entry = await write(
                other,
                `${owner.home}/Documents/unrecorded.txt`,
                'x',
            );
            expect(await readLive(entry)).toBe('x');
            expect(warn).toHaveBeenCalled();
        });

        it('keeps a refused overwrite whose bytes already moved to its writer', async () => {
            const owner = await makeUser();
            const other = await makeUser();
            const path = `${owner.home}/Documents/refused.txt`;
            const entry = await write(owner, path, 'before');
            vi.spyOn(
                server.stores.fsEntry,
                'batchCreateEntries',
            ).mockRejectedValueOnce(new HttpError(409, 'moved'));
            await caught(() => write(other, path, 'after'));
            expect(await history(entry)).toEqual([
                { content: 'after', by: other.username },
                { content: 'before', by: null },
            ]);
        });
    });

    describe('cost of a write', () => {
        const SQL = /file_versions|fsentry_search_libraries/;
        /** What earlier versions add up to, read with the rest of the usage. */
        const USAGE = /SUM\(.*file_versions/;

        // Calls of the measured write only, not of work an earlier one left.
        const measured = new AsyncLocalStorage<{
            statements: string[];
            s3: string[];
        }>();

        /** Database and object store calls `fn` makes. */
        const callsOf = async (fn: () => Promise<unknown>) => {
            const db = server.clients.db;
            const calls = { statements: [] as string[], s3: [] as string[] };
            bucket.onSend = (name) => measured.getStore()?.s3.push(name);
            const spies = (
                ['read', 'pread', 'write', 'batchWrite'] as const
            ).map((name) => {
                const real = (db[name] as (...a: unknown[]) => unknown).bind(
                    db,
                );
                return vi.spyOn(db, name).mockImplementation(((
                    ...args: unknown[]
                ) => {
                    measured
                        .getStore()
                        ?.statements.push(JSON.stringify(args[0]));
                    return real(...args);
                }) as never);
            });
            try {
                await measured.run(calls, fn);
            } finally {
                for (const spy of spies) spy.mockRestore();
                bucket.onSend = undefined;
            }
            const statements = calls.statements.filter(
                (sql) => !USAGE.test(sql),
            );
            return {
                db: statements.length,
                extra: statements.filter((sql) => SQL.test(sql)),
                s3: [...calls.s3],
            };
        };

        /** Each way of storing a file, creating one and replacing it. */
        const measure = async (writer: TestUser, home: string) => {
            const fs = server.services.fs;
            const dir = `${home}/Documents/${uuidv4()}`;
            await as(writer, () => fs.mkdir(writer.id, { path: dir }));
            const signed = async (batch: boolean) => {
                const request = {
                    fileMetadata: {
                        path: `${dir}/signed-${batch}.txt`,
                        size: 1,
                        overwrite: true,
                    },
                };
                const session = await fs.startUrlWrite(writer.id, request);
                await putPresigned(session.url!, 'x');
                const done = { uploadId: session.sessionId };
                return batch
                    ? fs.batchCompleteUrlWrite(writer.id, [done])
                    : fs.completeUrlWrite(writer.id, done);
            };
            const ways = {
                write: () =>
                    fs.write(writer.id, {
                        fileMetadata: {
                            path: `${dir}/plain.txt`,
                            size: 1,
                            overwrite: true,
                        },
                        fileContent: 'x',
                    }),
                batch: () =>
                    fs.batchWrites(writer.id, [
                        {
                            fileMetadata: {
                                path: `${dir}/batch.txt`,
                                size: 1,
                                overwrite: true,
                            },
                            fileContent: 'x',
                        },
                    ]),
                signed: () => signed(false),
                signedBatch: () => signed(true),
            };
            const calls: Record<
                string,
                Awaited<ReturnType<typeof callsOf>>
            > = {};
            for (const [name, way] of Object.entries(ways)) {
                calls[`${name}: new`] = await callsOf(() => as(writer, way));
                calls[`${name}: overwrite`] = await callsOf(() =>
                    as(writer, way),
                );
            }
            return calls;
        };

        const UPLOAD = ['PutObjectCommand'];
        const REPLACE = [
            'PutObjectCommand',
            'CopyObjectCommand',
            'DeleteObjectCommand',
        ];
        const COMPLETE = ['HeadObjectCommand'];
        const PROMOTE = [
            'HeadObjectCommand',
            'CopyObjectCommand',
            'DeleteObjectCommand',
        ];
        const LOOKUP = ['ListObjectVersionsCommand'];
        /** `lookup` is what an overwrite takes on top. */
        const s3Calls = (lookup: string[] = []) => ({
            'write: new': UPLOAD,
            'write: overwrite': [...REPLACE, ...lookup],
            'batch: new': UPLOAD,
            'batch: overwrite': [...REPLACE, ...lookup],
            'signed: new': COMPLETE,
            'signed: overwrite': [...PROMOTE, ...lookup],
            'signedBatch: new': COMPLETE,
            'signedBatch: overwrite': [...PROMOTE, ...lookup],
        });
        const s3Of = (calls: Awaited<ReturnType<typeof measure>>) =>
            Object.fromEntries(
                Object.entries(calls).map(([name, { s3 }]) => [name, s3]),
            );
        const dbOf = (calls: Awaited<ReturnType<typeof measure>>) =>
            Object.fromEntries(
                Object.entries(calls).map(([name, { db }]) => [name, db]),
            );

        it.each([
            ['with the switch off', { metadata: false, versions: false }],
            ['for an owner off the list', { userIds: [] }],
        ])('is unchanged %s, whoever writes', async (_, off) => {
            const owner = await makeUser();
            const other = await makeUser();
            await server.services.fileSearch.ensureLibrary(owner.id);
            Object.assign(switches, off);
            for (const writer of [owner, other]) {
                const calls = await measure(writer, owner.home);
                for (const { extra } of Object.values(calls)) {
                    expect(extra).toEqual([]);
                }
                expect(s3Of(calls)).toEqual(s3Calls());
            }
        });

        const extraOf = (
            calls: Awaited<ReturnType<typeof measure>>,
            kind: string,
        ) =>
            Object.entries(calls)
                .filter(([name]) => name.endsWith(`: ${kind}`))
                .map(([, { extra }]) => extra);
        const inserts = (sql: string) =>
            sql.match(/INSERT INTO `file_versions`/g)?.length;
        /** The rows recorded, by the calls that did: one each way of storing. */
        const recordedBy = (
            calls: Awaited<ReturnType<typeof measure>>,
            kind: string,
        ) => extraOf(calls, kind).map((extra) => extra.map(inserts));

        // The in-memory Postgres is slow enough for caches to expire meanwhile.
        it.skipIf(
            process.env.PUTER_TEST_DB_ENGINE?.toLowerCase() === 'postgres',
        )(
            'is a lookup and a batch for an overwrite, nothing for a new file',
            async () => {
                const owner = await makeUser();
                Object.assign(switches, { metadata: false, versions: false });
                await measure(owner, owner.home); // fills the entry caches
                const off = dbOf(await measure(owner, owner.home));

                for (const metadata of [false, true]) {
                    Object.assign(switches, { metadata, versions: true });
                    // One lookup says there is no library, for a while.
                    await server.services.fileSearch.hasLibrary(owner.id);
                    await measure(owner, owner.home); // and the bucket's versioning
                    const on = await measure(owner, owner.home);
                    expect(s3Of(on)).toEqual(s3Calls(LOOKUP));
                    expect(extraOf(on, 'new')).toEqual([[], [], [], []]);
                    expect(recordedBy(on, 'overwrite')).toEqual([
                        [2],
                        [2],
                        [2],
                        [2],
                    ]);
                    for (const [name, db] of Object.entries(dbOf(on))) {
                        if (name.endsWith(': new')) {
                            expect(db).toBe(off[name]);
                        } else if (name.endsWith(': overwrite')) {
                            expect(db).toBe(off[name]! + 1);
                        }
                    }
                }
            },
        );

        it('is one insert for a new file of someone else', async () => {
            const owner = await makeUser();
            const other = await makeUser();
            Object.assign(switches, { metadata: false, versions: true });
            await measure(other, owner.home);
            const shared = await measure(other, owner.home);
            expect(s3Of(shared)).toEqual(s3Calls(LOOKUP));
            expect(recordedBy(shared, 'new')).toEqual([[1], [1], [1], [1]]);
        });
    });

    describe('as storage', () => {
        let owner: TestUser;
        let path: string;
        beforeEach(async () => {
            owner = await makeUser(1000);
            path = `${owner.home}/Documents/kept.txt`;
        });

        const usageOf = async ({ id }: TestUser) => {
            const { fsEntry } = server.stores;
            const { curr, versions } = await fsEntry.getUserStorageAllowance(
                id,
                { consistentRead: true },
            );
            // Every way of adding it up agrees.
            expect(await fsEntry.getHeldBytes(id)).toBe(curr);
            const several = await fsEntry.getHeldBytesForUsers([id]);
            expect(several.get(id)).toBe(curr);
            return { used: curr, versions };
        };
        const of = (size: number) => 'x'.repeat(size);
        const isFull = { legacyCode: 'storage_limit_reached' };

        const signedUpload = async (size: number) => {
            const { fs } = server.services;
            const session = await as(owner, () =>
                fs.startUrlWrite(owner.id, {
                    fileMetadata: { path, size, overwrite: true },
                }),
            );
            await putPresigned(session.url!, of(size));
            await as(owner, () =>
                fs.completeUrlWrite(owner.id, { uploadId: session.sessionId }),
            );
        };
        const batch = (sizes: number[]) =>
            as(owner, () =>
                server.services.fs.batchWrites(
                    owner.id,
                    sizes.map((size) => ({
                        fileMetadata: { path, size, overwrite: true },
                        fileContent: of(size),
                    })),
                ),
            );

        it('counts what each kind of write replaces', async () => {
            expect(await usageOf(owner)).toEqual({ used: 0, versions: 0 });
            await write(owner, path, of(10));
            expect(await usageOf(owner)).toEqual({ used: 10, versions: 0 });
            await write(owner, path, of(20));
            expect(await usageOf(owner)).toEqual({ used: 30, versions: 10 });
            await batch([40]);
            expect(await usageOf(owner)).toEqual({ used: 70, versions: 30 });
            await signedUpload(80);
            expect(await usageOf(owner)).toEqual({ used: 150, versions: 70 });
            const entry = await write(owner, path, '');
            expect(await usageOf(owner)).toEqual({ used: 150, versions: 150 });

            const { items } = await server.services.fileVersion.list(entry);
            const first = items.at(-1)!;
            await as(owner, () =>
                server.services.fileVersion.restore(owner.id, entry, first.id),
            );
            expect(await usageOf(owner)).toEqual({ used: 160, versions: 150 });
        });

        it('counts the owner of the file, whoever writes it', async () => {
            const other = await makeUser(1000);
            await write(owner, path, of(10));
            await write(other, path, of(20));
            expect(await usageOf(owner)).toEqual({ used: 30, versions: 10 });
            expect(await usageOf(other)).toEqual({ used: 0, versions: 0 });
        });

        it('leaves out what was replaced while versions were off', async () => {
            switches.versions = false;
            await write(owner, path, of(1));
            await write(owner, path, of(2));
            expect(await usageOf(owner)).toEqual({ used: 2 });
            switches.versions = true;
            await write(owner, path, of(4));
            expect(await usageOf(owner)).toEqual({ used: 6, versions: 2 });
            switches.versions = false;
            expect(await usageOf(owner)).toEqual({ used: 4 });
        });

        it('refuses an overwrite there is no room for next to the old bytes', async () => {
            const entry = await write(owner, path, of(600));
            expect(
                await caught(() => write(owner, path, of(500))),
            ).toMatchObject(isFull);
            expect(await caught(() => signedUpload(500))).toMatchObject(isFull);
            await expect(batch([500])).rejects.toMatchObject(isFull);
            expect(await readLive(entry)).toBe(of(600));
            expect(await usageOf(owner)).toEqual({ used: 600, versions: 0 });
            await write(owner, path, of(400));
            expect(await usageOf(owner)).toEqual({ used: 1000, versions: 600 });

            switches.versions = false;
            await write(owner, path, of(900));
        });

        it('charges the difference where the bucket keeps nothing', async () => {
            bucket.versioning = undefined;
            // Not the state of the bucket that is remembered.
            vi.spyOn(
                server.stores.s3Object,
                'bucketVersioning',
            ).mockResolvedValue('none');
            await write(owner, path, of(600));
            await write(owner, path, of(900));
            expect(await usageOf(owner)).toEqual({ used: 900, versions: 0 });
        });

        it('stops with the file, not in Trash', async () => {
            await write(owner, path, of(10));
            const entry = await write(owner, path, of(20));
            const trash = (await server.stores.fsEntry.getEntryByPath(
                `${owner.home}/Trash`,
            ))!;
            const trashed = await as(owner, () =>
                server.services.fs.move(owner.id, {
                    source: entry,
                    destinationParent: trash,
                }),
            );
            expect(await usageOf(owner)).toEqual({ used: 30, versions: 10 });
            await as(owner, () =>
                server.services.fs.remove(owner.id, { entry: trashed }),
            );
            expect(await usageOf(owner)).toEqual({ used: 0, versions: 0 });
        });

        it('leaves out what waits to be purged', async () => {
            const { fsEntry } = server.stores;
            await write(owner, path, of(10));
            await write(owner, path, of(20));
            const documents = (await fsEntry.getEntryByPath(
                `${owner.home}/Documents`,
            ))!;
            const root = await fsEntry.createPurgeRoot(owner.id);
            await fsEntry.moveChildrenToPurgeRoot(documents, root);
            expect(await usageOf(owner)).toEqual({ used: 0, versions: 0 });
        });

        it('stays with the original when copied, and goes when copied over', async () => {
            await write(owner, path, of(300));
            const source = await write(owner, path, of(20));
            const over = `${owner.home}/Documents/over.txt`;
            await write(owner, over, of(100));
            await write(owner, over, of(500));
            expect(await usageOf(owner)).toEqual({ used: 920, versions: 400 });
            const parent = (await server.stores.fsEntry.getEntryByPath(
                `${owner.home}/Documents`,
            ))!;
            await as(owner, () =>
                server.services.fs.copy(owner.id, {
                    source,
                    destinationParent: parent,
                    newName: 'over.txt',
                    overwrite: true,
                }),
            );
            expect(await usageOf(owner)).toEqual({ used: 340, versions: 300 });
        });

        it('moves to another account with the folder it is in', async () => {
            const { fs } = server.services;
            const folder = await as(owner, () =>
                fs.mkdir(owner.id, { path: `${owner.home}/Documents/moved` }),
            );
            // MySQL doesn't find a name like this by the folder's path alone.
            const inner = `${folder.path}/\u{1F525} hot`;
            await as(owner, () => fs.mkdir(owner.id, { path: inner }));
            await write(owner, `${folder.path}/a.txt`, of(300));
            await write(owner, `${folder.path}/a.txt`, of(50));
            await write(owner, `${inner}/b.txt`, of(100));
            await write(owner, `${inner}/b.txt`, of(50));
            const move = async (to: TestUser) => {
                const parent = (await server.stores.fsEntry.getEntryByPath(
                    `${to.home}/Documents`,
                ))!;
                return as(owner, () =>
                    fs.move(owner.id, {
                        source: folder,
                        destinationParent: parent,
                    }),
                );
            };
            const small = await makeUser(450);
            expect(await caught(() => move(small))).toMatchObject(isFull);
            const other = await makeUser(500);
            await move(other);
            expect(await usageOf(owner)).toEqual({ used: 0, versions: 0 });
            expect(await usageOf(other)).toEqual({ used: 500, versions: 400 });
        });

        it('moves to another account later when it cannot at once', async () => {
            const { fs } = server.services;
            const { fsEntry } = server.stores;
            const other = await makeUser();
            const documents = (await fsEntry.getEntryByPath(
                `${other.home}/Documents`,
            ))!;
            const source = await as(owner, () =>
                fs.mkdir(owner.id, { path: `${owner.home}/Documents/late` }),
            );
            await write(owner, `${source.path}/a.txt`, of(300));
            const file = await write(owner, `${source.path}/a.txt`, of(50));
            vi.spyOn(fsEntry, 'reassignEarlierBytes').mockRejectedValueOnce(
                new Error('lock wait timeout'),
            );
            vi.spyOn(console, 'warn').mockReturnValue();
            const announced: string[] = [];
            const onMove = (_key: string, { toPath }: { toPath: string }) =>
                void announced.push(toPath);
            server.clients.event.on('fs.move.node', onMove as never);
            const moved = await as(owner, () =>
                fs.move(owner.id, { source, destinationParent: documents }),
            );
            server.clients.event.off('fs.move.node', onMove as never);
            expect(announced).toEqual([moved.path]);

            // Out of the folder before its versions followed.
            await as(other, async () =>
                fs.move(other.id, {
                    source: (await fsEntry.getEntryByUuidFromPrimary(
                        file.uuid,
                    ))!,
                    destinationParent: documents,
                }),
            );
            await server.services.backgroundTasks.sweep(REASSIGN_VERSIONS_TASK);
            await vi.waitFor(async () =>
                expect(await usageOf(other)).toEqual({
                    used: 350,
                    versions: 300,
                }),
            );
            expect(await usageOf(owner)).toEqual({ used: 0, versions: 0 });
        });

        it('adds up a folder as the usage of its owner does', async () => {
            const other = await makeUser();
            await write(owner, path, of(300));
            const entry = await write(owner, path, of(50));
            const under = (user: TestUser) =>
                server.stores.fsEntry.getSubtreeEarlierBytes(
                    user.id,
                    `${owner.home}/Documents`,
                );
            expect(await under(owner)).toBe(300);
            // Counted towards someone else, until that is made up for.
            await server.clients.db.write(
                'UPDATE `file_versions` SET `owner_id` = ? WHERE `fsentry_id` = ?',
                [other.id, entry.id],
            );
            expect(await under(owner)).toBe(0);
            expect(await usageOf(owner)).toEqual({ used: 50, versions: 0 });
        });

        it('is read apart from the reads other requests wait on', async () => {
            const alone = vi.spyOn(server.clients.db, 'readAlone');
            await server.stores.fsEntry.getUserStorageAllowance(owner.id);
            expect(alone.mock.calls.map(([sql]) => sql)).toEqual([
                expect.stringContaining('`file_versions`'),
            ]);
        });

        it('counts every version but the current one after a race', async () => {
            const entry = await write(owner, path, of(1));
            // More at once than one page of the lookup.
            bucket.maxKeys = 4;
            const sizes = Array.from({ length: 15 }, (_, i) => i + 2);
            await Promise.all(
                sizes.map((size) => write(owner, path, of(size))),
            );
            const { items } = await server.services.fileVersion.list(entry);
            expect(items).toHaveLength(16);
            const total = 1 + sizes.reduce((sum, size) => sum + size, 0);
            await server.stores.fsEntry.setSizeIfUnchanged(
                entry.uuid,
                (await server.stores.fsEntry.getEntryByUuidFromPrimary(
                    entry.uuid,
                ))!.size!,
                items[0]!.size,
            );
            expect(await usageOf(owner)).toEqual({
                used: total,
                versions: total - items[0]!.size,
            });
        });

        it('counts a version that lands below one written meanwhile', async () => {
            await write(owner, path, of(1));
            const entry = await write(owner, path, of(2));
            // As the store places a write that began before the last one.
            const versions = bucket.objects.get(entry.uuid)!;
            const [live] = bucket.versionsOf(entry.uuid);
            const late = { ...live!, id: 'late', body: Buffer.from(of(4)) };
            versions.splice(-1, 0, late);
            expect(
                bucket.versionsOf(entry.uuid).map(({ body }) => body?.length),
            ).toEqual([2, 4, 1]);
            await server.services.fileVersion.noteWritten([
                { entry, versionId: late.id, replaces: true },
            ]);
            expect(await usageOf(owner)).toEqual({ used: 7, versions: 5 });
        });

        it('counts what is replaced once versions are on again', async () => {
            await write(owner, path, of(1));
            await write(owner, path, of(2));
            switches.versions = false;
            await write(owner, path, of(4));
            switches.versions = true;
            await write(owner, path, of(8));
            // Not the 2, which went while versions were off.
            expect(await usageOf(owner)).toEqual({ used: 13, versions: 5 });
        });

        it('counts all of a batch that is refused after its bytes landed', async () => {
            const { fs } = server.services;
            const { uuid } = await write(owner, path, of(100));
            const uploads: Array<{ uploadId: string }> = [];
            for (const size of [2, 4]) {
                const session = await as(owner, () =>
                    fs.startUrlWrite(owner.id, {
                        fileMetadata: { path, size, overwrite: true },
                    }),
                );
                await putPresigned(session.url!, of(size));
                uploads.push({ uploadId: session.sessionId });
            }
            await expect(
                as(owner, () => fs.batchCompleteUrlWrite(owner.id, uploads)),
            ).rejects.toThrow();
            const [live] = bucket.versionsOf(uuid);
            expect((await usageOf(owner)).versions).toBe(
                106 - live!.body!.length,
            );
        });

        it('counts what a batch wrote over before another part of it failed', async () => {
            const { fs } = server.services;
            const { fsEntry } = server.stores;
            const taken = `${owner.home}/Documents/taken.dat`;
            await write(owner, path, of(100));
            const create = fsEntry.batchCreateEntries.bind(fsEntry);
            const spy = vi.spyOn(fsEntry, 'batchCreateEntries');
            spy.mockImplementationOnce(async (...args) => {
                await write(owner, taken, of(5));
                spy.mockRejectedValueOnce(new Error('gone'));
                return create(...args);
            });
            await expect(
                as(owner, () =>
                    fs.batchWrites(
                        owner.id,
                        [path, taken].map((each) => ({
                            fileMetadata: {
                                path: each,
                                size: 1,
                                overwrite: true,
                            },
                            fileContent: 'x',
                        })),
                    ),
                ),
            ).rejects.toThrow('gone');
            expect(await usageOf(owner)).toEqual({ used: 107, versions: 105 });
        });

        it('locks versions in one order, whichever way they come', async () => {
            const entry = await write(owner, path, of(1));
            const { db } = server.clients;
            const batch = vi.spyOn(db, 'batchWrite');
            const versions = ['b', 'a'].map((versionId) => ({
                entryId: entry.id,
                entryUuid: entry.uuid,
                versionId,
                size: 1,
                userId: null,
                isEarlier: true,
            }));
            await server.stores.fileVersion.record(versions);
            await server.stores.fileVersion.record(versions.toReversed());
            const orders = batch.mock.calls.map(([statements]) =>
                statements.map(({ values }) => values![0]),
            );
            expect(orders).toEqual([
                ['a', 'b'],
                ['a', 'b'],
            ]);
        });

        /** Holds back the second try at a record; the result runs it. */
        const holdRetries = () => {
            vi.spyOn(console, 'warn').mockReturnValue();
            const schedule = globalThis.setTimeout;
            const held: Array<() => void> = [];
            const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
                callback: () => void,
                ms?: number,
                ...args: unknown[]
            ) => {
                // Shared with the size check, which has nothing to do here.
                if (ms !== RECORD_RETRY_MS) {
                    return schedule(callback, ms, ...args);
                }
                held.push(callback);
                return { unref: () => undefined };
            }) as unknown as typeof setTimeout);
            return () => {
                spy.mockRestore();
                for (const retry of held) retry();
            };
        };

        it('looks up again what it could not, and loses nothing else', async () => {
            const { fs } = server.services;
            const paths = ['a', 'b', 'c'].map(
                (name) => `${owner.home}/Documents/${name}`,
            );
            for (const each of paths) await write(owner, each, of(10));
            const retry = holdRetries();
            const { s3Object } = server.stores;
            vi.spyOn(s3Object, 'listObjectVersions').mockRejectedValueOnce(
                new Error('slow down'),
            );
            await as(owner, () =>
                fs.batchWrites(
                    owner.id,
                    paths.map((each) => ({
                        fileMetadata: { path: each, size: 1, overwrite: true },
                        fileContent: 'x',
                    })),
                ),
            );
            expect(await usageOf(owner)).toEqual({ used: 23, versions: 20 });
            retry();
            await vi.waitFor(async () =>
                expect(await usageOf(owner)).toEqual({
                    used: 33,
                    versions: 30,
                }),
            );
        });

        it('answers a write whose version takes long to look up', async () => {
            await write(owner, path, of(1));
            const { s3Object } = server.stores;
            const list = s3Object.listObjectVersions.bind(s3Object);
            let answer!: () => void;
            const answered = new Promise<void>((resolve) => (answer = resolve));
            vi.spyOn(s3Object, 'listObjectVersions').mockImplementationOnce(
                async (...args) => {
                    await answered;
                    return list(...args);
                },
            );
            // Without the wait itself.
            const schedule = globalThis.setTimeout;
            const spy = vi
                .spyOn(globalThis, 'setTimeout')
                .mockImplementation(((
                    callback: () => void,
                    ms?: number,
                    ...args: unknown[]
                ) =>
                    schedule(
                        callback,
                        ms === RECORD_WAIT_MS ? 0 : ms,
                        ...args,
                    )) as unknown as typeof setTimeout);
            const entry = await write(owner, path, of(2));
            spy.mockRestore();
            expect(await readLive(entry)).toBe(of(2));
            expect(await usageOf(owner)).toEqual({ used: 2, versions: 0 });
            answer();
            await vi.waitFor(async () =>
                expect(await usageOf(owner)).toEqual({ used: 3, versions: 1 }),
            );
        });

        it('looks again for a version that is not listed yet', async () => {
            await write(owner, path, of(1));
            const retry = holdRetries();
            vi.spyOn(
                server.stores.s3Object,
                'listObjectVersions',
            ).mockResolvedValueOnce({ versions: [] });
            await write(owner, path, of(2));
            expect(await usageOf(owner)).toEqual({ used: 2, versions: 0 });
            retry();
            await vi.waitFor(async () =>
                expect(await usageOf(owner)).toEqual({ used: 3, versions: 1 }),
            );
        });

        it('makes up for versions that could not be recorded', async () => {
            await write(owner, path, of(1));
            await write(owner, path, of(2));
            const retry = holdRetries();
            vi.spyOn(server.stores.fileVersion, 'record').mockRejectedValueOnce(
                new Error('lock wait timeout'),
            );
            await write(owner, path, of(4));
            expect(await usageOf(owner)).toEqual({ used: 5, versions: 1 });
            // Written over before it is tried again.
            await write(owner, path, of(8));
            retry();
            await vi.waitFor(async () =>
                expect(await usageOf(owner)).toEqual({
                    used: 15,
                    versions: 7,
                }),
            );
        });

        it('takes the owner and the size as they are, not as noted', async () => {
            const other = await makeUser();
            await write(owner, path, of(10));
            const entry = await write(owner, path, of(20));
            const [live] = bucket.versionsOf(entry.uuid);
            const { fileVersion } = server.services;
            const noted = { ...entry, userId: other.id, size: 999 };
            await fileVersion.noteWritten([
                { entry: noted, versionId: live!.id, replaces: true },
            ]);
            await write(owner, path, of(40));
            expect(await usageOf(owner)).toEqual({ used: 70, versions: 30 });
            expect(await usageOf(other)).toEqual({ used: 0, versions: 0 });
        });

        it('records nothing for a file that is gone', async () => {
            const entry = await write(owner, path, of(10));
            await server.stores.fileVersion.record([
                {
                    entryId: entry.id,
                    entryUuid: uuidv4(),
                    versionId: 'v',
                    size: 5,
                    userId: null,
                    isEarlier: true,
                },
            ]);
            expect(await usageOf(owner)).toEqual({ used: 10, versions: 0 });
        });

        it('follows a move between accounts it is off for', async () => {
            const other = await makeUser();
            await write(owner, path, of(300));
            const source = await write(owner, path, of(50));
            Object.assign(switches, { userIds: [] });
            const destinationParent =
                (await server.stores.fsEntry.getEntryByPath(
                    `${other.home}/Documents`,
                ))!;
            await as(owner, () =>
                server.services.fs.move(owner.id, {
                    source,
                    destinationParent,
                }),
            );
            Object.assign(switches, { userIds: [other.id] });
            expect(await usageOf(other)).toEqual({ used: 350, versions: 300 });
        });
    });
});

describe.skipIf(!REMOTE)(
    'FileVersionService on a real versioned bucket',
    () => {
        beforeAll(async () => {
            await boot(remoteS3Config());
            const client = server.clients.s3.get('us-west-2');
            try {
                await client.send(
                    new CreateBucketCommand({ Bucket: REMOTE_BUCKET }),
                );
            } catch (err) {
                if (!/AlreadyOwned|AlreadyExists/.test((err as Error).name)) {
                    throw err;
                }
            }
            await client.send(
                new PutBucketVersioningCommand({
                    Bucket: REMOTE_BUCKET,
                    VersioningConfiguration: { Status: 'Enabled' },
                }),
            );
            putPresigned = async (url, body) => {
                const response = await fetch(url, {
                    method: 'PUT',
                    body,
                    headers: url.includes('partNumber')
                        ? {}
                        : { 'content-type': 'text/plain' },
                });
                expect(response.status, await response.text()).toBe(200);
                return response.headers.get('etag')!;
            };
        });
        afterAll(async () => {
            await server?.shutdown();
        });

        sharedCases();
    },
);
