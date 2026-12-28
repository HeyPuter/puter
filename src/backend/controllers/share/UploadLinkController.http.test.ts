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

import MockRedis from 'ioredis-mock';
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
import type { Actor } from '../../core/actor.js';
import { UPLOAD_LINK_METADATA_KEY } from '../../services/fs/FSService.js';
import {
    STORAGE_OP_COSTS,
    STORAGE_OP_USAGE_TYPES,
} from '../../services/metering/costs.js';
import type { UploadLinkSettings } from '../../services/share/uploadLink.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import { VersionedS3 } from '../../stores/fs/versionedS3TestUtil.js';
import { installSeatStub } from '../../testFixtures/seatStub.js';
import {
    createTestUser,
    setupPuterTestEnv,
    setupTestServer,
    type PuterTestEnv,
    type TestUserCredentials,
} from '../../testUtil.js';
import { newLinkNonce, publicLinkToken } from '../../util/publicLinkToken.js';
import { UPLOAD_LINK_FINISH_LIMIT, UPLOAD_LINK_START_LIMIT } from './limits.js';

const HOUR = 3_600_000;
const WRITES = STORAGE_OP_USAGE_TYPES.write;
const DEAD = {
    error: 'This link does not exist or no longer works',
    message: 'This link does not exist or no longer works',
    code: 'link_not_found',
};
const FULL = {
    error: "This link can't take more files",
    message: "This link can't take more files",
    code: 'upload_link_full',
};

/**
 * Opt-in: `http://key:secret@host:port` of a real object store, on whose
 * versioned bucket the whole file then runs.
 */
const REMOTE = process.env.PUTER_TEST_S3_VERSIONED_ENDPOINT;
const remoteS3Config = () => {
    const url = new URL(REMOTE!);
    return {
        s3_bucket: 'fl-versions-test',
        s3: {
            s3Config: {
                endpoint: url.origin,
                accessKeyId: decodeURIComponent(url.username),
                secretAccessKey: decodeURIComponent(url.password),
                region: 'us-west-2',
                forcePathStyle: true,
            },
        },
    };
};

/** Files sent through a link by nobody in particular, over HTTP. */
describe('links that take files', () => {
    let env: PuterTestEnv;
    let stores: PuterTestEnv['server']['stores'];
    let services: PuterTestEnv['server']['services'];
    const paid = new Set<string>();

    const config = {
        is_storage_limited: true,
        storage_capacity: 100 * 1024 ** 2,
        fileLibrary: { publicLinks: true, uploadLinks: true },
        ...(REMOTE ? remoteS3Config() : {}),
    } as never;
    const usePlans = (server: PuterTestEnv['server']) =>
        vi
            .spyOn(server.services.metering, 'getActorSubscription')
            .mockImplementation(
                async (actor) =>
                    ({
                        id: paid.has(actor.user?.username ?? '')
                            ? 'business'
                            : 'user_free',
                    }) as never,
            );

    beforeAll(async () => {
        env = await setupPuterTestEnv(config);
        ({ stores, services } = env.server);
        usePlans(env.server);
    }, 120_000);
    afterAll(async () => {
        await env?.shutdown();
    });

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
    });
    afterEach(() => {
        vi.useRealTimers();
    });
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

    let versioned: VersionedS3 | undefined;
    /** For this test, storage keeps versions. The test server's own doesn't. */
    const keepVersions = () => {
        if (!REMOTE) versioned = new VersionedS3().install(env.server);
    };
    afterEach(() => {
        versioned?.uninstall();
        versioned = undefined;
    });

    // -- The owner's side ---------------------------------------------

    type Owner = TestUserCredentials & { id: number };
    const makeUser = async (): Promise<Owner> => {
        const username = `ul${Math.random().toString(36).slice(2, 9)}`;
        const user = await createTestUser(env.server, {
            username,
            password: 'puter-test-user-password',
        });
        paid.add(username);
        const row = await env.server.stores.user.getByUsername(username);
        return { ...user, id: row!.id };
    };
    const entryAt = async (path: string): Promise<FSEntry> => {
        const entry = await stores.fsEntry.getEntryByPath(path);
        if (!entry) throw new Error(`nothing at ${path}`);
        return entry;
    };
    const makeFolder = async (owner: Owner, path: string) => {
        await services.fs.mkdir(owner.id, {
            path: `/${owner.username}/${path}`,
            createMissingParents: true,
        } as never);
        return entryAt(`/${owner.username}/${path}`);
    };
    const makeUploadLink = async (
        owner: Owner,
        folder: FSEntry,
        changes: Partial<UploadLinkSettings> = {},
        rotate = false,
    ) => {
        const row = await stores.share.saveUploadLink({
            issuerUserId: owner.id,
            fsentryId: folder.id,
            nonce: newLinkNonce(),
            rotate,
            changes,
            defaults: {
                expiresAt: Date.now() + 14 * 24 * HOUR,
                title: 'Photos from Saturday',
                maxFileSize: 1000,
                maxFiles: 100,
                maxTotalSize: 10_000,
            },
        });
        return { uid: row!.uid as string, token: tokenOf(row!) };
    };
    const configOf = () =>
        (
            services.uploadLink as unknown as {
                config: {
                    url_signature_secret: string;
                    fileLibrary: Record<string, unknown>;
                };
            }
        ).config;
    const tokenOf = (row: { uid: string; link_nonce: string }) =>
        publicLinkToken(configOf(), row.uid, row.link_nonce);
    const makeViewingLink = async (
        owner: Owner,
        entry: FSEntry,
        noAccount = true,
    ) => {
        const row = await stores.share.upsertAnyone({
            issuerUserId: owner.id,
            fsentryId: entry.id,
            mode: 'read',
            noAccount: noAccount
                ? { nonce: newLinkNonce(), replace: false }
                : null,
        });
        return noAccount ? tokenOf(row!) : '';
    };
    /** A folder with a link, ready to be sent to. */
    const setUp = async (changes: Partial<UploadLinkSettings> = {}) => {
        const owner = await makeUser();
        const folder = await makeFolder(owner, 'inbox');
        return {
            owner,
            folder,
            ...(await makeUploadLink(owner, folder, changes)),
        };
    };
    const received = async (uid: string) => {
        const { files, bytes } = (await stores.share.getUploadLink(uid))!
            .upload;
        return { files, bytes };
    };
    const childrenOf = async (folder: FSEntry): Promise<FSEntry[]> =>
        (
            await services.fs.listDirectoryPage(folder.uuid, { limit: 200 })
        ).entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    const namesIn = async (folder: FSEntry) =>
        (await childrenOf(folder)).map(({ name }) => name);
    const contentOf = async (entry: FSEntry) => {
        const { body } = await services.fs.readContent(entry);
        const chunks: Buffer[] = [];
        for await (const chunk of body as AsyncIterable<Uint8Array>) {
            chunks.push(Buffer.from(chunk));
        }
        return Buffer.concat(chunks).toString();
    };

    // -- The visitor's side: no session, no token but the link's ------

    const visit = async (method: string, path: string, body?: unknown) => {
        const res = await fetch(
            new URL(`/share/public/${path}`, env.apiOrigin),
            {
                method,
                headers: { 'content-type': 'application/json' },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            },
        );
        const text = await res.text();
        return {
            status: res.status,
            headers: res.headers,
            text,
            body: JSON.parse(text),
        };
    };
    interface Started {
        uploadId: string;
        partSize: number;
        parts: { partNumber: number; url: string }[];
        expiresAt: number;
    }
    const start = (token: string, name: string, size: number, extra = {}) =>
        visit('POST', `${token}/uploads`, { name, size, ...extra });
    const begin = async (token: string, name: string, content: string) => {
        const res = await start(token, name, Buffer.byteLength(content));
        expect(res.body).toMatchObject({ uploadId: expect.any(String) });
        const { uploadId, parts: addresses } = res.body as Started;
        const { url } = addresses[0]!;
        const put = async () => {
            const sent = await fetch(url, { method: 'PUT', body: content });
            expect(sent.status).toBe(200);
            return sent.headers.get('etag')!;
        };
        const etag = await (versioned?.putPresigned(url, content) ?? put());
        return { uploadId, url, content, parts: [{ partNumber: 1, etag }] };
    };
    const finish = (
        token: string,
        { uploadId, parts }: { uploadId: string; parts: unknown },
        extra = {},
    ) =>
        visit('POST', `${token}/uploads/${uploadId}/complete`, {
            parts,
            ...extra,
        });
    const send = async (token: string, name: string, content = 'hello') =>
        finish(token, await begin(token, name, content));

    // -- The owner's requests -----------------------------------------

    const ask = async (owner: Owner, path: string, body: unknown) => {
        const res = await fetch(new URL(path, env.apiOrigin), {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${owner.token}`,
            },
            body: JSON.stringify(body),
        });
        return { status: res.status, body: await res.json() };
    };
    const startOwn = (owner: Owner, size: number) =>
        ask(owner, '/fs/startWrite', {
            fileMetadata: { path: `/${owner.username}/own.txt`, size },
            uploadMode: 'multipart',
        });
    /** Gives the link on a folder a new address. */
    const renew = async (owner: Owner, folder: FSEntry): Promise<string> => {
        const { body } = await ask(owner, '/share', {
            recipients: [{ anyone: true, requireAccount: false }],
            items: [{ uid: folder.uuid }],
            mode: 'upload',
            rotate: true,
        });
        expect(body.results[0]).toMatchObject({ status: 'success' });
        return body.results[0].url.split('/s/')[1];
    };

    /** Makes the next calls fail. Returns what ends that. */
    const failOnce = (target: object, method: string, times = 1) => {
        const spy = vi.spyOn(
            target as Record<string, () => Promise<unknown>>,
            method,
        );
        for (let i = 0; i < times; i++) {
            spy.mockRejectedValueOnce(new Error('the database is away'));
        }
        return () => spy.mockRestore();
    };

    // -- Sending ------------------------------------------------------

    it('says whose folder it is and no more, and takes a file', async () => {
        const { owner, folder, uid, token } = await setUp();
        const about = await visit('GET', token);
        expect(about.body).toEqual({
            mode: 'upload',
            title: 'Photos from Saturday',
            username: owner.username,
            maxFileSize: 1000,
            full: false,
            expiresAt: expect.any(String),
        });
        expect(about.headers.get('cache-control')).toBe('private, no-store');

        const events: FSEntry[] = [];
        const told: unknown[] = [];
        env.server.clients.event.on('fs.create.file', (_key, data) => {
            events.push((data as unknown as { entry: FSEntry }).entry);
        });
        env.server.clients.event.on('outer.gui.item.added', (_key, data) => {
            told.push(data?.user_id_list);
        });
        const done = await send(token, 'beach.txt', 'sand');
        expect([done.status, done.body]).toEqual([200, {}]);
        expect(done.headers.get('cache-control')).toBe('private, no-store');

        const [file] = await childrenOf(folder);
        expect(file).toMatchObject({
            name: 'beach.txt',
            size: 4,
            userId: owner.id,
            parentUid: folder.uuid,
        });
        expect(JSON.parse(file!.metadata!)).toEqual({
            contentType: 'text/plain; charset=utf-8',
            [UPLOAD_LINK_METADATA_KEY]: {
                uid,
                title: 'Photos from Saturday',
                receivedAt: expect.any(String),
            },
        });
        expect(await contentOf(file!)).toBe('sand');
        expect(await received(uid)).toEqual({ files: 1, bytes: 4 });
        expect(events.map(({ uuid }) => uuid)).toContain(file!.uuid);
        expect(told).toContainEqual([owner.id]);
    });

    it('takes a file in several parts', async () => {
        const size = 11 * 1024 ** 2;
        const { folder, token } = await setUp({
            maxFileSize: size,
            maxTotalSize: size,
        });
        // As small as that however much storage takes at a time.
        const { s3 } = env.server.clients;
        const { maxSingleUploadSize } = s3;
        s3.maxSingleUploadSize = 128 * 1024 ** 2;
        const { body } = await start(token, 'long.bin', size);
        s3.maxSingleUploadSize = maxSingleUploadSize;
        const { parts, partSize, uploadId } = body as Started;
        expect([partSize, parts.length]).toEqual([10 * 1024 ** 2, 2]);
        const done = await Promise.all(
            parts.map(async ({ partNumber, url }) => {
                const length = partNumber === 1 ? partSize : size - partSize;
                const res = await fetch(url, {
                    method: 'PUT',
                    body: Buffer.alloc(length, partNumber),
                });
                return { partNumber, etag: res.headers.get('etag') };
            }),
        );
        expect((await finish(token, { uploadId, parts: done })).status).toBe(
            200,
        );
        expect(await childrenOf(folder)).toMatchObject([
            { name: 'long.bin', size },
        ]);
    });

    it('signs no more than 100 parts, however large the file', async () => {
        const MB = 1024 ** 2;
        const size = 5 * 1024 * MB;
        const limits = { maxFileSize: size, maxTotalSize: size };
        const { owner, token } = await setUp(limits);
        await env.server.clients.db.write(
            'UPDATE `user` SET `free_storage` = ? WHERE `id` = ?',
            [size, owner.id],
        );
        await stores.user.invalidateById(owner.id);
        const { body } = await start(token, 'long.bin', size);
        const { parts, partSize } = body as Started;
        expect([partSize, parts.length]).toEqual([52 * MB, 99]);
    });

    it('answers a repeated completion without doing it again', async () => {
        const { folder, uid, token } = await setUp();
        const upload = await begin(token, 'twice.txt', 'hello');
        const answers = await Promise.all([
            finish(token, upload),
            finish(token, upload),
        ]);
        // The other one is told that it's being finished, or that it was.
        expect(answers.map(({ status }) => status)).toContain(200);
        for (const { status, body } of answers) {
            if (status !== 200) expect(body.code).toBe('conflict');
        }
        expect((await finish(token, upload)).status).toBe(200);
        expect(await namesIn(folder)).toEqual(['twice.txt']);
        expect(await received(uid)).toEqual({ files: 1, bytes: 5 });
    });

    it('finishes a whole file or none when it is given up meanwhile', async () => {
        const { folder, uid, token } = await setUp();
        for (let i = 0; i < 5; i++) {
            const upload = await begin(token, `${i}.txt`, 'hello');
            await Promise.all([
                finish(token, upload),
                visit('DELETE', `${token}/uploads/${upload.uploadId}`),
            ]);
        }
        const files = await childrenOf(folder);
        for (const file of files) expect(await contentOf(file)).toBe('hello');
        expect((await received(uid)).files).toBe(files.length);
    });

    // -- Using up what the owner has ----------------------------------

    it('takes no more than the link allows in all', async () => {
        const { folder, uid, token } = await setUp({ maxTotalSize: 12 });
        expect((await send(token, 'a.txt')).status).toBe(200);
        expect((await send(token, 'b.txt')).status).toBe(200);
        const more = await start(token, 'c.txt', 5);
        expect([more.status, more.body]).toEqual([409, FULL]);
        expect((await send(token, 'c.txt', 'hi')).status).toBe(200);
        expect(await received(uid)).toEqual({ files: 3, bytes: 12 });
        expect(await namesIn(folder)).toHaveLength(3);
    });

    it('refuses a larger file than the link takes, and an empty one', async () => {
        const { token } = await setUp();
        expect(await start(token, 'big.bin', 1001)).toMatchObject({
            status: 413,
            body: { code: 'file_too_large', maxFileSize: 1000 },
        });
        for (const size of [0, -1, 1.5, '5', null]) {
            expect((await start(token, 'a', size as never)).status).toBe(400);
        }
    });

    it('takes no more and no fewer bytes than were announced', async () => {
        const { folder, uid, token } = await setUp();
        for (const content of ['way more', 'no']) {
            const { uploadId, parts } = (await start(token, 'a.txt', 5))
                .body as Started;
            const sent = await fetch(parts[0]!.url, {
                method: 'PUT',
                body: content,
            });
            await sent.arrayBuffer();
            // The address is bound to the size, where storage looks at that.
            if (REMOTE) expect(sent.status).toBe(403);
            const res = await finish(token, {
                uploadId,
                parts: [
                    { partNumber: 1, etag: sent.headers.get('etag') ?? 'none' },
                ],
            });
            expect(res.status).toBeGreaterThanOrEqual(400);
            if (!REMOTE) expect(res.body.code).toBe('upload_failed');
        }
        expect(await namesIn(folder)).toEqual([]);
        expect(await received(uid)).toEqual({ files: 0, bytes: 0 });
        expect((await send(token, 'a.txt')).status).toBe(200);
    });

    it('answers alike when the owner is out of room or credit', async () => {
        const { owner, token } = await setUp();
        await env.server.clients.db.write(
            'UPDATE `user` SET `free_storage` = 4 WHERE `id` = ?',
            [owner.id],
        );
        await stores.user.invalidateById(owner.id);
        const noRoom = await start(token, 'a.txt', 5);
        expect([noRoom.status, noRoom.body]).toEqual([409, FULL]);
        // Not a visitor's to know before they send anything.
        expect((await visit('GET', token)).body.full).toBe(false);

        const { token: other } = await setUp();
        const credit = vi
            .spyOn(services.metering, 'creditStateCached')
            .mockResolvedValue({ hasCredits: false, hasStorageReserve: false });
        try {
            const noCredit = await start(other, 'a.txt', 5);
            expect([noCredit.status, noCredit.body]).toEqual([409, FULL]);
        } finally {
            credit.mockRestore();
        }
    });

    it('holds room for what is underway, and gives it back in time', async () => {
        const { token } = await setUp({ maxTotalSize: 10 });
        const first = await start(token, 'a.txt', 6);
        expect(first.status).toBe(200);
        expect((await start(token, 'b.txt', 5)).body).toEqual(FULL);
        // Given up.
        const gone = await visit(
            'DELETE',
            `${token}/uploads/${first.body.uploadId}`,
        );
        expect(gone.status).toBe(200);
        expect((await start(token, 'b.txt', 5)).status).toBe(200);
        // Never sent.
        expect((await start(token, 'c.txt', 6)).body).toEqual(FULL);
        later(16 * 60_000);
        expect((await start(token, 'c.txt', 6)).status).toBe(200);
    });

    it('takes no more files than the link allows', async () => {
        const { uid, token } = await setUp({ maxFiles: 2 });
        const open = await start(token, 'a.txt', 1);
        expect((await send(token, 'b.txt', 'b')).status).toBe(200);
        expect((await start(token, 'c.txt', 1)).body).toEqual(FULL);
        await visit('DELETE', `${token}/uploads/${open.body.uploadId}`);
        // Only held, so there may be room again.
        expect((await visit('GET', token)).body.full).toBe(false);
        expect((await send(token, 'c.txt', 'c')).status).toBe(200);
        expect((await start(token, 'd.txt', 1)).body).toEqual(FULL);
        expect(await received(uid)).toEqual({ files: 2, bytes: 2 });
        expect((await visit('GET', token)).body.full).toBe(true);
    });

    it('is full once its bytes are used up', async () => {
        const { token } = await setUp({ maxTotalSize: 4 });
        expect((await send(token, 'a.txt', 'sand')).status).toBe(200);
        expect((await visit('GET', token)).body.full).toBe(true);
    });

    it('has 100 uploads underway at most, and other links go on', async () => {
        const { owner, token } = await setUp({ maxFiles: 10_000 });
        const other = await makeUploadLink(
            owner,
            await makeFolder(owner, 'other'),
        );
        const statuses: number[] = [];
        for (let sent = 0; sent < 110; sent += 10) {
            statuses.push(
                ...(await Promise.all(
                    Array.from({ length: 10 }, async () => {
                        return (await start(token, 'a.txt', 1)).status;
                    }),
                )),
            );
        }
        expect(statuses.filter((status) => status === 200)).toHaveLength(100);
        expect(statuses.filter((status) => status === 429)).toHaveLength(10);
        expect((await send(other.token, 'a.txt')).status).toBe(200);
    });

    it('gives the last place to one of two that finish at once', async () => {
        const { folder, uid, token } = await setUp({ maxFiles: 2 });
        const uploads = [
            await begin(token, 'a.txt', 'a'),
            await begin(token, 'b.txt', 'b'),
        ];
        // One more arrived meanwhile.
        await env.server.clients.db.write(
            'UPDATE `share_uploads` SET `files` = 1, `bytes` = 1 WHERE `share_id` = ?',
            [(await stores.share.getUploadLink(uid))!.id],
        );
        const answers = await Promise.all(
            uploads.map((upload) => finish(token, upload)),
        );
        expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
        expect(answers.find(({ status }) => status === 409)!.body).toEqual(
            FULL,
        );
        expect(await namesIn(folder)).toHaveLength(1);
        expect(await received(uid)).toEqual({ files: 2, bytes: 2 });
    });

    it('limits each link by its whole token', async () => {
        const keyOf = (token: string) =>
            [UPLOAD_LINK_START_LIMIT, UPLOAD_LINK_FINISH_LIMIT].map(({ key }) =>
                (key as (req: unknown) => string)({ params: { token } }),
            );
        const { uid, token } = await setUp();
        const wrong = `${uid}.${'A'.repeat(43)}`;
        expect(keyOf(token)[0]).not.toContain(token);
        expect(keyOf(token)).not.toEqual(keyOf(wrong));
        expect(keyOf('nonsense')).toEqual(['malformed', 'malformed']);

        for (let sent = 0; sent < 600; sent += 50) {
            const some = await Promise.all(
                Array.from({ length: 50 }, () => start(wrong, 'a', 1)),
            );
            expect(new Set(some.map(({ status }) => status))).toEqual(
                new Set([404]),
            );
        }
        expect((await start(wrong, 'a', 1)).status).toBe(429);
        expect((await start(token, 'a.txt', 1)).status).toBe(200);
    }, 60_000);

    // -- Names, types and other things a visitor says -----------------

    it('never replaces a file, and never says that a name was taken', async () => {
        const { folder, token } = await setUp();
        for (let i = 0; i < 13; i++) {
            const lookups = vi.spyOn(
                stores.fsEntry,
                'getEntriesByPathsForUser',
            );
            const upload = await begin(token, 'report.pdf', `copy ${i}`);
            lookups.mockClear();
            const done = await finish(token, upload);
            expect(done.text).toBe('{}');
            expect(lookups).toHaveBeenCalledTimes(1);
            lookups.mockRestore();
        }
        const files = await childrenOf(folder);
        expect(files.map(({ name }) => name)).toEqual(
            expect.arrayContaining([
                'report.pdf',
                ...Array.from(
                    { length: 10 },
                    (_, i) => `report (${i + 1}).pdf`,
                ),
            ]),
        );
        expect(
            files.filter(({ name }) => /^report [0-9a-f]{8}\.pdf$/.test(name)),
        ).toHaveLength(2);
        const first = files.find(({ name }) => name === 'report.pdf')!;
        expect(await contentOf(first)).toBe('copy 0');
    });

    it('keeps every one of several sent at once under one name', async () => {
        const { folder, uid, token } = await setUp();
        const contents = Array.from({ length: 6 }, (_, i) => `content ${i}`);
        const uploads = await Promise.all(
            contents.map((content) => begin(token, 'same.txt', content)),
        );
        const answers = await Promise.all(
            uploads.map((upload) => finish(token, upload)),
        );
        expect(answers.map(({ status }) => status)).toEqual(
            contents.map(() => 200),
        );
        const files = await childrenOf(folder);
        expect((await Promise.all(files.map(contentOf))).sort()).toEqual(
            contents,
        );
        expect(await received(uid)).toEqual({ files: 6, bytes: 6 * 9 });
    });

    it('puts a file in the folder and nowhere else, whatever its name', async () => {
        const { owner, folder, token } = await setUp();
        await makeFolder(owner, 'inbox/sub');
        const RLO = '\u202e';
        for (const name of [
            '../../escape.txt',
            'sub/inner.txt',
            '..',
            '.hidden',
            `photo${RLO}gpj.exe`,
            'sub',
            // The desktop starts what these name.
            'Invoice.pdf.app',
            'photo.APP',
            'a.WebLink',
        ]) {
            expect((await send(token, name)).status).toBe(200);
        }
        expect(await namesIn(folder)).toEqual(
            [
                'a.WebLink.txt',
                'escape.txt',
                'file',
                'hidden',
                'inner.txt',
                'Invoice.pdf.app.txt',
                'photo.APP.txt',
                'photogpj.exe',
                'sub',
                'sub (1)',
            ].sort((a, b) => a.localeCompare(b, 'en')),
        );
        for (const name of ['', '   ', 'x'.repeat(5000)]) {
            expect((await send(token, name)).status).toBe(200);
        }
        expect((await start(token, 7 as never, 1)).status).toBe(400);
    });

    it('stores what a browser would run as plain bytes', async () => {
        const { folder, token } = await setUp();
        for (const name of ['a.html', 'b.svg', 'c.xhtml', 'd.png']) {
            await send(token, name, '<script>alert(1)</script>');
        }
        const types = await Promise.all(
            (await childrenOf(folder)).map(async (entry) => [
                entry.name,
                JSON.parse(entry.metadata!).contentType,
                (await services.fs.readContent(entry)).contentType,
            ]),
        );
        const bytes = 'application/octet-stream';
        expect(types).toEqual([
            ['a.html', bytes, bytes],
            ['b.svg', bytes, bytes],
            ['c.xhtml', bytes, bytes],
            ['d.png', 'image/png', 'image/png'],
        ]);
    });

    it('takes a name and a size from a visitor, and nothing else', async () => {
        const { owner, folder, token } = await setUp();
        const thumbnail = 'data:image/png;base64,iVBORw0KGgo=';
        const extra = {
            contentType: 'text/html',
            metadata: {
                [UPLOAD_LINK_METADATA_KEY]: { uid: 'mine' },
                trashed_ts: 1,
            },
            thumbnail,
            thumbnailData: thumbnail,
            fileMetadata: { path: `/${owner.username}/x`, overwrite: true },
            path: `/${owner.username}/x`,
            overwrite: true,
        };
        const res = await start(token, 'a.txt', 5, extra);
        const { uploadId, parts } = res.body as Started;
        const put = await fetch(parts[0]!.url, {
            method: 'PUT',
            body: 'hello',
        });
        const done = await finish(
            token,
            {
                uploadId,
                parts: [{ partNumber: 1, etag: put.headers.get('etag') }],
            },
            extra,
        );
        expect(done.status).toBe(200);
        const [file] = await childrenOf(folder);
        expect(file).toMatchObject({ name: 'a.txt', thumbnail: null });
        expect(JSON.parse(file!.metadata!)).toMatchObject({
            contentType: 'text/plain; charset=utf-8',
            [UPLOAD_LINK_METADATA_KEY]: { title: 'Photos from Saturday' },
        });
        expect(JSON.parse(file!.metadata!)).not.toHaveProperty('trashed_ts');
    });

    it('lets nobody write that a file came through a link', async () => {
        const owner = await makeUser();
        await services.fs.write(owner.id, {
            fileMetadata: {
                path: `/${owner.username}/fake.txt`,
                size: 1,
                metadata: {
                    [UPLOAD_LINK_METADATA_KEY]: { uid: 'x' },
                    // An app's own.
                    uploadLink: { uid: 'x' },
                },
            },
            fileContent: 'x',
        } as never);
        const entry = await entryAt(`/${owner.username}/fake.txt`);
        const metadata = JSON.parse(entry.metadata!);
        expect(metadata).toMatchObject({ uploadLink: { uid: 'x' } });
        expect(metadata).not.toHaveProperty([UPLOAD_LINK_METADATA_KEY]);
    });

    // -- Uploads that should be over ----------------------------------

    it("can't change a file through the address it was sent to", async () => {
        const { folder, token } = await setUp();
        const upload = await begin(token, 'final.txt', 'first');
        expect((await finish(token, upload)).status).toBe(200);
        const again = await fetch(upload.url, { method: 'PUT', body: 'other' });
        await again.arrayBuffer();
        expect(again.status).toBe(404);
        const [file] = await childrenOf(folder);
        expect(await contentOf(file!)).toBe('first');
    });

    const sessionOf = async ({ uploadId }: { uploadId: string }) =>
        (await stores.fsEntry.getPendingEntryBySessionId(uploadId))!;
    /** All that storage has under an upload's key, deleted or not. */
    const storedOf = async (upload: { uploadId: string }) => {
        const { bucket, objectKey, bucketRegion } = await sessionOf(upload);
        const { versions } = await stores.s3Object.listObjectVersions(
            { bucket: bucket!, objectKey },
            bucketRegion!,
        );
        return versions;
    };
    const isPutTogether = async ({
        uploadId,
        parts,
    }: Awaited<ReturnType<typeof begin>>) => {
        const session = await sessionOf({ uploadId });
        try {
            await stores.s3Object.completeMultipartUpload(
                {
                    bucket: session.bucket!,
                    objectKey: session.objectKey,
                    multipartUploadId: session.multipartUploadId!,
                    parts,
                },
                session.bucketRegion!,
            );
            return true;
        } catch {
            return false;
        }
    };

    it('drops what was never finished, once its time is up', async () => {
        const { folder, uid, token } = await setUp();
        const late = await begin(token, 'late.txt', 'hello');
        const left = await begin(token, 'left.txt', 'hello');
        later(16 * 60_000);
        const refused = await finish(token, late);
        expect([refused.status, refused.body.code]).toEqual([
            400,
            'session_required',
        ]);
        await runDropTasks();
        for (const upload of [late, left]) {
            expect(await stores.linkUpload.get(upload.uploadId)).toBeNull();
            expect(await isPutTogether(upload)).toBe(false);
        }
        expect(await namesIn(folder)).toEqual([]);
        expect(await received(uid)).toEqual({ files: 0, bytes: 0 });
    });

    it('drops the bytes of a file whose row could not be made', async () => {
        keepVersions();
        const { folder, uid, token } = await setUp();
        const upload = await begin(token, 'lost.txt', 'hello');
        const place = failOnce(stores.fsEntry, 'completePendingEntry');
        const res = await finish(token, upload);
        place();
        expect(res.status).toBe(500);
        expect(await namesIn(folder)).toEqual([]);
        expect(await received(uid)).toEqual({ files: 0, bytes: 0 });
        expect(await storedOf(upload)).toEqual([]);
        // The visitor starts over, and that works.
        expect((await finish(token, upload)).body.code).toBe('upload_failed');
        expect((await send(token, 'lost.txt')).status).toBe(200);
    });

    it('goes on dropping those bytes until they are gone', async () => {
        keepVersions();
        const { uid, token } = await setUp();
        const upload = await begin(token, 'lost.txt', 'hello');
        const restore = [
            failOnce(stores.fsEntry, 'completePendingEntry'),
            failOnce(stores.s3Object, 'deleteObject', 2),
        ];
        expect((await finish(token, upload)).status).toBe(500);
        expect((await finish(token, upload)).body.code).toBe('conflict');
        await runDropTasks();
        expect(await stores.linkUpload.get(upload.uploadId)).not.toBeNull();
        expect(await storedOf(upload)).toHaveLength(1);
        restore.forEach((done) => done());

        await runDropTasks();
        expect(await stores.linkUpload.get(upload.uploadId)).toBeNull();
        expect(await storedOf(upload)).toEqual([]);
        expect(await received(uid)).toEqual({ files: 0, bytes: 0 });
    });

    it.each([
        ['session', () => failOnce(stores.kv, 'batchPut', 5)],
        ['version', () => failOnce(services.fileVersion, 'noteWritten')],
    ])(
        "keeps a file whose %s can't be noted once its row is in",
        async (_what, fail) => {
            const { folder, uid, token } = await setUp();
            const upload = await begin(token, 'in.txt', 'hello');
            const recover = fail();
            const done = await finish(token, upload);
            recover();
            expect([done.status, done.body]).toEqual([200, {}]);
            expect((await finish(token, upload)).status).toBe(200);
            await runDropTasks();
            const files = await childrenOf(folder);
            expect(files).toHaveLength(1);
            expect(await contentOf(files[0]!)).toBe('hello');
            expect(await received(uid)).toEqual({ files: 1, bytes: 5 });
        },
    );

    it('leaves a finished file alone when its task runs all the same', async () => {
        const { folder, token } = await setUp();
        const cancel = failOnce(services.backgroundTasks, 'cancel');
        expect((await send(token, 'stays.txt', 'hello')).status).toBe(200);
        cancel();
        await runDropTasks();
        const [file] = await childrenOf(folder);
        expect(await contentOf(file!)).toBe('hello');
    });

    const DEATHS: [
        string,
        boolean,
        () => [object, string, 'before' | 'after'],
    ][] = [
        [
            'claimed it',
            false,
            () => [services.fs, 'completeUrlWrite', 'before'],
        ],
        [
            'had storage put it together',
            false,
            () => [stores.s3Object, 'completeMultipartUpload', 'after'],
        ],
        [
            'wrote its row',
            true,
            () => [stores.fsEntry, 'batchCreateEntries', 'after'],
        ],
        [
            'updated its session',
            true,
            () => [stores.fsEntry, 'completePendingEntry', 'after'],
        ],
        ['answered', true, () => [stores.linkUpload, 'settle', 'before']],
    ];
    it.each(DEATHS)(
        'settles an upload whose server died once it %s',
        async (_when, arrived, step) => {
            keepVersions();
            const { folder, uid, token } = await setUp();
            const upload = await begin(token, 'a.txt', 'hello');
            const [target, method, when] = step();
            // The rest of that request never runs.
            await new Promise<void>((died) => {
                const on = target as Record<
                    string,
                    (...args: unknown[]) => Promise<unknown>
                >;
                const run = on[method]!.bind(target);
                const spy = vi
                    .spyOn(on, method)
                    .mockImplementationOnce(async (...args) => {
                        if (when === 'after') await run(...args);
                        spy.mockRestore();
                        died();
                        return new Promise(() => {});
                    });
                void services.uploadLink.complete(
                    token,
                    upload.uploadId,
                    upload.parts,
                );
            });
            const expectAnswers = async (status: number, code?: string) => {
                const again = await finish(token, upload);
                expect([again.status, again.body.code]).toEqual([status, code]);
            };
            const giveUp = () =>
                visit('DELETE', `${token}/uploads/${upload.uploadId}`);
            const counted = { files: 1, bytes: 5 };
            await (arrived
                ? expectAnswers(200)
                : expectAnswers(409, 'conflict'));
            expect((await giveUp()).status).toBe(arrived ? 200 : 409);
            expect(await received(uid)).toEqual(counted);

            await runDropTasks();
            expect(await stores.linkUpload.get(upload.uploadId)).toBeNull();
            expect(await namesIn(folder)).toEqual(arrived ? ['a.txt'] : []);
            expect(await storedOf(upload)).toHaveLength(arrived ? 1 : 0);
            expect(await received(uid)).toEqual(
                arrived ? counted : { files: 0, bytes: 0 },
            );
            await (arrived
                ? expectAnswers(200)
                : expectAnswers(409, 'upload_failed'));
            expect((await giveUp()).status).toBe(200);
        },
    );

    it('keeps count of a file that its owner deletes before all is settled', async () => {
        const { owner, folder, uid, token } = await setUp();
        const recover = failOnce(stores.linkUpload, 'settle');
        expect((await send(token, 'a.txt', 'hello')).status).toBe(200);
        recover();
        const [file] = await childrenOf(folder);
        await services.fs.remove(owner.id, { entry: file! } as never);
        await runDropTasks();
        expect(await childrenOf(folder)).toEqual([]);
        expect(await received(uid)).toEqual({ files: 1, bytes: 5 });
    });

    it('finishes an upload once when two servers are asked to', async () => {
        const other = await setupTestServer(config);
        const clients = other.clients as unknown as Record<string, unknown>;
        const own = { ...clients };
        // One database and one storage; Redis is each region's own.
        const { db, dynamo, s3 } = env.server.clients;
        Object.assign(clients, { db, dynamo, s3 });
        clients.redis = new MockRedis({ host: 'elsewhere' });
        const plans = usePlans(other);
        const elsewhere = other.services.uploadLink;
        try {
            const { folder, uid, token } = await setUp();
            const upload = await begin(token, 'a.txt', 'hello');
            const args = [token, upload.uploadId, upload.parts] as const;
            const conflict = expect.objectContaining({
                legacyCode: 'conflict',
            });
            // The first is held up in storage while the second one asks.
            const { s3Object } = stores;
            const put = s3Object.completeMultipartUpload.bind(s3Object);
            const spy = vi
                .spyOn(s3Object, 'completeMultipartUpload')
                .mockImplementationOnce(async (...input) => {
                    spy.mockRestore();
                    await expect(elsewhere.complete(...args)).rejects.toEqual(
                        conflict,
                    );
                    await expect(
                        elsewhere.abort(token, upload.uploadId),
                    ).rejects.toEqual(conflict);
                    return put(...input);
                });
            expect((await finish(token, upload)).status).toBe(200);
            expect(await elsewhere.complete(...args)).toBeNull();
            await elsewhere.abort(token, upload.uploadId);

            const files = await childrenOf(folder);
            expect(files).toHaveLength(1);
            expect(await contentOf(files[0]!)).toBe('hello');
            expect(await received(uid)).toEqual({ files: 1, bytes: 5 });
        } finally {
            plans.mockRestore();
            Object.assign(clients, own);
            await other.shutdown();
        }
    }, 60_000);

    /** The queue goes by the database's clock, which no test moves. */
    async function runDropTasks() {
        await env.server.clients.db.write(
            'UPDATE `background_tasks` SET `next_attempt_at` = 0 WHERE `kind` = ?',
            ['share.dropUpload'],
        );
        await services.backgroundTasks.sweep('share.dropUpload');
    }

    // -- When a link takes nothing ------------------------------------

    type Setup = Awaited<ReturnType<typeof setUp>>;
    const library = () => configOf().fileLibrary;
    const makeSite = (owner: Owner, dir: FSEntry) =>
        stores.subdomain.create({
            userId: owner.id,
            subdomain: `site-${Math.random().toString(36).slice(2, 10)}`,
            rootDirId: dir.id,
        } as never);
    const moveInto = async ({ owner, folder }: Setup, path: string) => {
        const parent = await makeFolder(owner, path);
        await services.fs.move(owner.id, {
            source: folder,
            destinationParent: parent,
        });
        return parent;
    };
    const ENDINGS: [string, (link: Setup) => Promise<unknown> | void][] = [
        [
            'is taken back',
            ({ folder }) =>
                stores.share.deleteUploadLink(folder.id, folder.uuid),
        ],
        [
            'expires',
            ({ owner, folder }) =>
                makeUploadLink(owner, folder, { expiresAt: Date.now() }),
        ],
        [
            'has its folder trashed',
            async ({ owner, folder }) =>
                services.fs.move(owner.id, {
                    source: folder,
                    destinationParent: await entryAt(
                        `/${owner.username}/Trash`,
                    ),
                    newName: folder.uuid,
                }),
        ],
        [
            'has its folder deleted',
            ({ owner, folder }) =>
                services.fs.remove(owner.id, {
                    entry: folder,
                    recursive: true,
                }),
        ],
        [
            'has its folder handed to someone else',
            async ({ folder }) => {
                const other = await makeUser();
                await env.server.clients.db.write(
                    'UPDATE `fsentries` SET `user_id` = ? WHERE `uuid` = ?',
                    [other.id, folder.uuid],
                );
            },
        ],
        [
            'belongs to a suspended account',
            ({ owner }) =>
                env.server.clients.db.write(
                    'UPDATE `user` SET `suspended` = TRUE WHERE `id` = ?',
                    [owner.id],
                ),
        ],
        [
            'belongs to an account whose plan lapsed',
            ({ owner }) => void paid.delete(owner.username),
        ],
        [
            "is against the policy of the owner's team",
            ({ owner }) =>
                void installSeatStub(env.server as never, [owner.id], {
                    policy: { publicLinks: false },
                }),
        ],
    ];
    const EXPOSURES: [string, string, (link: Setup) => Promise<unknown>][] = [
        [
            'is published',
            'publishedSite',
            ({ owner, folder }) => makeSite(owner, folder),
        ],
        [
            'lies below a published folder',
            'publishedSite',
            async (link) =>
                makeSite(link.owner, await moveInto(link, 'outer/site')),
        ],
        [
            'lies in Public',
            'publicFolder',
            (link) => moveInto(link, 'Public/box'),
        ],
        [
            'can be opened without an account',
            'sharedWithAnyone',
            ({ owner, folder }) => makeViewingLink(owner, folder),
        ],
        [
            'can be opened by any account',
            'sharedWithAnyone',
            ({ owner, folder }) => makeViewingLink(owner, folder, false),
        ],
        [
            'lies below a folder that can be opened without an account',
            'sharedWithAnyone',
            async (link) =>
                makeViewingLink(link.owner, await moveInto(link, 'album/2026')),
        ],
    ];
    const pausedBecause = async (folder: FSEntry) =>
        (await services.uploadLink.pausedBecause([await fresh(folder)])).get(
            folder.uuid,
        );
    const fresh = async (entry: FSEntry) =>
        (await stores.fsEntry.getEntryByUuidFromPrimary(entry.uuid))!;

    const expectClosed = async (
        link: Setup,
        upload: Awaited<ReturnType<typeof begin>>,
        received = 0,
    ) => {
        const before = await namesIn(link.folder);
        const answers = [
            await finish(link.token, upload),
            await visit('GET', link.token),
            await start(link.token, 'more.txt', 1),
        ];
        for (const { status, body, headers } of answers) {
            expect([status, body]).toEqual([404, DEAD]);
            expect(headers.get('cache-control')).toBe('private, no-store');
        }
        expect(await namesIn(link.folder)).toEqual(before);
        const row = await stores.share.getUploadLink(link.uid);
        expect(row?.upload.files ?? 0).toBe(received);
    };
    const expectPartsGone = async (
        upload: Awaited<ReturnType<typeof begin>>,
    ) => {
        const late = await fetch(upload.url, {
            method: 'PUT',
            body: upload.content,
        });
        await late.arrayBuffer();
        expect(late.status).toBe(404);
    };

    it.each(ENDINGS)(
        'takes nothing once it %s, begun or not',
        async (_when, change) => {
            const link = await setUp();
            const upload = await begin(link.token, 'a.txt', 'hello');
            await change(link);
            await expectClosed(link, upload);
            await expectPartsGone(upload);
        },
    );

    it.each(EXPOSURES)(
        'takes nothing while its folder %s, begun or not',
        async (_when, why, change) => {
            const link = await setUp();
            expect(await pausedBecause(link.folder)).toBeUndefined();
            const upload = await begin(link.token, 'a.txt', 'hello');
            await change(link);
            await expectClosed(link, upload);
            await expectPartsGone(upload);
            expect(await pausedBecause(link.folder)).toBe(why);
        },
    );

    /** The places it held are free, its parts are gone, and it can't go on. */
    const expectEnded = async (
        token: string,
        upload: Awaited<ReturnType<typeof begin>>,
    ) => {
        await vi.waitFor(async () => {
            const session = await stores.fsEntry.getPendingEntryBySessionId(
                upload.uploadId,
            );
            expect(session?.status).toBe('aborted');
        });
        await expectPartsGone(upload);
        expect(await stores.linkUpload.get(upload.uploadId)).toBeNull();
        const { status, body } = await finish(token, upload);
        expect([status, body.code]).toEqual([409, 'upload_failed']);
    };

    it('starts afresh at a new address, but for what is being finished', async () => {
        const { owner, folder, uid, token } = await setUp({ maxFiles: 3 });
        const open = [
            await begin(token, 'a.txt', 'hello'),
            await begin(token, 'b.txt', 'hello'),
        ];
        const claimed = await begin(token, 'c.txt', 'hello');
        let renewed: string;
        const complete = services.fs.completeUrlWrite.bind(services.fs);
        const finishing = vi
            .spyOn(services.fs, 'completeUrlWrite')
            .mockImplementationOnce(async (...args) => {
                renewed = await renew(owner, folder);
                return complete(...args);
            });
        const { status } = await finish(token, claimed);
        finishing.mockRestore();
        expect(status).toBe(200);
        // With nobody back at the old address.
        for (const upload of open) await expectEnded(token, upload);
        for (const name of ['d.txt', 'e.txt']) {
            expect((await start(renewed!, name, 1)).status).toBe(200);
        }
        for (const old of [
            await visit('GET', token),
            await start(token, 'x', 1),
        ])
            expect([old.status, old.body]).toEqual([404, DEAD]);
        expect(await namesIn(folder)).toEqual(['c.txt']);
        expect(await received(uid)).toEqual({ files: 1, bytes: 5 });
    });

    it("gives back the owner's storage at a new address, and leaves what fails to its task", async () => {
        const { owner, folder, token } = await setUp();
        await env.server.clients.db.write(
            'UPDATE `user` SET `free_storage` = 100 WHERE `id` = ?',
            [owner.id],
        );
        await stores.user.invalidateById(owner.id);
        const large = await begin(token, 'a.txt', 'x'.repeat(80));
        expect((await startOwn(owner, 80)).status).toBe(413);
        await renew(owner, folder);
        await expectEnded(token, large);
        const own = await vi.waitFor(async () => {
            const started = await startOwn(owner, 80);
            expect(started.status).toBe(200);
            return started;
        });
        await ask(owner, '/fs/abortWrite', { uploadId: own.body.sessionId });

        const renewed = await renew(owner, folder);
        const left = await begin(renewed, 'b.txt', 'hello');
        const ended = await begin(renewed, 'c.txt', 'hello');
        const drop = stores.linkUpload.drop.bind(stores.linkUpload);
        const dropping = vi
            .spyOn(stores.linkUpload, 'drop')
            .mockImplementation(async (id) => {
                if (id === left.uploadId) throw new Error('no database');
                return drop(id);
            });
        await renew(owner, folder);
        await expectEnded(renewed, ended);
        dropping.mockRestore();
        expect(await stores.linkUpload.get(left.uploadId)).not.toBeNull();
        later(16 * 60_000);
        await runDropTasks();
        await expectPartsGone(left);
    });

    const HICCUPS: [string, (link: Setup) => () => unknown][] = [
        ['link', () => failOnce(stores.share, 'getUploadLink')],
        ['folder', () => failOnce(stores.fsEntry, 'getAncestorsFromPrimary')],
        ['place', () => failOnce(stores.linkUpload, 'claim')],
        ['names', () => failOnce(stores.fsEntry, 'getEntriesByPathsForUser')],
        [
            "owner's plan",
            ({ owner }) => {
                paid.delete(owner.username);
                const plan = vi
                    .spyOn(services.metering, 'getActorSubscriptionStatus')
                    .mockResolvedValueOnce({ provisional: true } as never);
                return () => {
                    plan.mockRestore();
                    paid.add(owner.username);
                };
            },
        ],
        [
            "policy of the owner's team",
            ({ owner }) => {
                const restore = installSeatStub(
                    env.server as never,
                    [owner.id],
                    { policy: {} },
                );
                failOnce(stores.teamPolicies!, 'effectiveFor');
                return restore;
            },
        ],
    ];
    it.each(HICCUPS)(
        "keeps an upload while the %s can't be read, for another try",
        async (_what, fail) => {
            const link = await setUp();
            const upload = await begin(link.token, 'kept.txt', 'hello');
            const recover = fail(link);
            const failed = await finish(link.token, upload);
            await recover();
            expect(failed.status).toBeGreaterThanOrEqual(500);
            expect(await received(link.uid)).toEqual({ files: 0, bytes: 0 });

            expect((await finish(link.token, upload)).status).toBe(200);
            const [file, ...rest] = await childrenOf(link.folder);
            expect(rest).toEqual([]);
            expect(await contentOf(file!)).toBe('hello');
            expect(await received(link.uid)).toEqual({ files: 1, bytes: 5 });
        },
    );

    it('needs to read an upload only once to finish it', async () => {
        const { folder, token } = await setUp();
        const upload = await begin(token, 'a.txt', 'hello');
        const { fsEntry } = stores;
        const read = fsEntry.getPendingEntryBySessionId.bind(fsEntry);
        const reading = vi
            .spyOn(fsEntry, 'getPendingEntryBySessionId')
            .mockImplementationOnce(read)
            .mockRejectedValue(new Error('unavailable'));
        const { status } = await finish(token, upload);
        reading.mockRestore();
        expect(status).toBe(200);
        expect(await namesIn(folder)).toEqual(['a.txt']);
    });

    it('takes nothing when it ends right after it was checked', async () => {
        const { folder, token } = await setUp();
        const upload = await begin(token, 'a.txt', 'hello');
        const claim = stores.linkUpload.claim.bind(stores.linkUpload);
        const claimed = vi
            .spyOn(stores.linkUpload, 'claim')
            .mockImplementationOnce(async (input) => {
                await stores.share.deleteUploadLink(folder.id, folder.uuid);
                return claim(input);
            });
        const res = await finish(token, upload);
        claimed.mockRestore();
        expect(res.status).toBe(409);
        expect(await namesIn(folder)).toEqual([]);
    });

    it('works again once strangers can no longer see the folder', async () => {
        const { owner, folder, token } = await setUp();
        const outer = await makeFolder(owner, 'shown');
        const viewing = await makeViewingLink(owner, folder);
        // One beside the folder doesn't matter.
        await makeViewingLink(owner, outer);
        expect((await visit('GET', viewing)).body).toMatchObject({
            uid: folder.uuid,
        });
        expect((await visit('GET', token)).body).toEqual(DEAD);
        await stores.share.deleteAnyone(folder.id, folder.uuid);
        expect((await send(token, 'a.txt')).status).toBe(200);
    });

    it('is a dead link while the switch is off, for all or for the owner', async () => {
        const link = await setUp();
        const upload = await begin(link.token, 'a.txt', 'hello');
        const before = { ...library() };
        try {
            library().userIds = [link.owner.id + 1];
            expect((await visit('GET', link.token)).body).toEqual(DEAD);
            library().userIds = [link.owner.id];
            expect((await visit('GET', link.token)).status).toBe(200);
            library().uploadLinks = false;
            await expectDead('GET', link.token);
            await expectDead('POST', `${link.token}/uploads`, {
                name: 'a',
                size: 1,
            });
            await expectDead(
                'POST',
                `${link.token}/uploads/${upload.uploadId}/complete`,
                { parts: upload.parts },
            );
        } finally {
            delete library().userIds;
            Object.assign(library(), before);
        }
        expect((await finish(link.token, upload)).status).toBe(200);
    });

    // -- The page ------------------------------------------------------

    it('lets its page send files to storage, only while the switch is on', async () => {
        const { token } = await setUp();
        const page = async () => {
            const res = await fetch(`${env.origin}/s/${token}`);
            const headers = Object.fromEntries(res.headers);
            const policy = headers['content-security-policy']!;
            const connect = policy.match(/connect-src ([^;]*)/)![1]!.split(' ');
            for (const own of ['date', 'etag', 'content-security-policy']) {
                delete headers[own];
            }
            return {
                connect,
                rest: policy.replace(/connect-src [^;]*/, ''),
                headers,
                status: res.status,
                html: await res.text(),
            };
        };
        const { parts } = (await start(token, 'a.txt', 5)).body as {
            parts: { url: string }[];
        };
        const on = await page();
        expect(on.connect).toEqual([env.apiOrigin, expect.any(String)]);
        expect(parts[0]!.url.startsWith(on.connect[1]!)).toBe(true);
        // Only that bucket, on a host that has others too.
        expect(new URL(on.connect[1]!).pathname).toMatch(/^\/[^/]+\/$/);

        library().uploadLinks = false;
        try {
            const off = await page();
            expect(off).toEqual({ ...on, connect: [env.apiOrigin] });
        } finally {
            library().uploadLinks = true;
        }
    });

    // -- Tokens and uploads that belong elsewhere ---------------------

    const expectDead = async (method: string, path: string, body?: unknown) => {
        const res = await visit(method, path, body);
        expect([res.status, res.body], path).toEqual([404, DEAD]);
    };

    it('answers every wrong token alike', async () => {
        const { uid, token } = await setUp();
        const { token: other } = await setUp();
        for (const wrong of [
            `${uid}.${other.split('.')[1]}`,
            `${uid}.${'A'.repeat(43)}`,
            `${crypto.randomUUID()}.${token.split('.')[1]}`,
            'nonsense',
        ]) {
            await expectDead('GET', wrong);
            await expectDead('POST', `${wrong}/uploads`, {
                name: 'a',
                size: 1,
            });
        }
        await expectDead('DELETE', 'nonsense/uploads/x');
    });

    it('shows nothing of the folder, and a viewing link takes nothing', async () => {
        const { owner, folder, token } = await setUp();
        await send(token, 'secret.txt');
        const [file] = await childrenOf(folder);
        for (const path of [
            'items',
            `items?folder=${folder.uuid}`,
            `file/${file!.uuid}`,
            `preview/${file!.uuid}`,
        ]) {
            await expectDead('GET', `${token}/${path}`);
        }
        const about = await visit('GET', token);
        for (const secret of [folder.uuid, folder.name, file!.uuid, 'secret']) {
            expect(about.text).not.toContain(secret);
        }

        const shown = await makeFolder(owner, 'shown');
        const viewing = await makeViewingLink(owner, shown);
        await expectDead('POST', `${viewing}/uploads`, { name: 'a', size: 1 });
        const upload = await begin(token, 'a.txt', 'hello');
        expect((await finish(viewing, upload)).status).toBe(404);
        expect(await namesIn(shown)).toEqual([]);
    });

    it('finishes an upload only through the link that began it', async () => {
        const { owner, folder, token } = await setUp();
        const other = await makeUploadLink(owner, await makeFolder(owner, 'b'));
        const upload = await begin(token, 'a.txt', 'hello');
        const elsewhere = await finish(other.token, upload);
        expect([elsewhere.status, elsewhere.body.code]).toEqual([
            404,
            'not_found',
        ]);
        const aborted = await visit(
            'DELETE',
            `${other.token}/uploads/${upload.uploadId}`,
        );
        expect(aborted.status).toBe(404);

        // Not as the owner's own either.
        const asOwner = async (path: string, body: unknown) => {
            const res = await fetch(new URL(`/fs/${path}`, env.apiOrigin), {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    authorization: `Bearer ${owner.token}`,
                },
                body: JSON.stringify(body),
            });
            return [res.status, await res.json()] as const;
        };
        const mine = { uploadId: upload.uploadId, parts: upload.parts };
        for (const [path, body] of [
            ['completeWrite', mine],
            ['completeBatchWrite', [mine]],
            ['signMultipartParts', { ...mine, partNumbers: [1] }],
        ] as const) {
            expect((await asOwner(path, body))[0], path).toBe(404);
        }
        await asOwner('abortWrite', { uploadId: upload.uploadId });
        expect(await namesIn(folder)).toEqual([]);

        // Nor one of the owner's through the link.
        const [, own] = await asOwner('startWrite', {
            fileMetadata: { path: `/${owner.username}/own.bin`, size: 5 },
            uploadMode: 'multipart',
        });
        expect(
            (await finish(token, { uploadId: own.sessionId, parts: [] }))
                .status,
        ).toBe(404);
        expect((await finish(token, upload)).status).toBe(200);
        expect(await namesIn(folder)).toEqual(['a.txt']);
    });

    // -- What it costs the owner --------------------------------------

    it('costs the owner what an arrived file took, and nothing else', async () => {
        const { owner, folder, token } = await setUp();
        const billed = async ({ username }: Owner) => {
            await services.metering.flushBufferedUsages();
            const user = (await stores.user.getByUsername(username))!;
            const { usage } =
                await services.metering.getActorCurrentMonthUsageDetails({
                    user,
                } as Actor);
            return usage;
        };
        const cancel = ({ uploadId }: { uploadId: string }) =>
            visit('DELETE', `${token}/uploads/${uploadId}`);

        expect((await visit('GET', token)).status).toBe(200);
        for (let i = 0; i < 40; i++) {
            const { body } = await start(token, 'a.txt', 5);
            expect((await cancel(body)).status).toBe(200);
        }
        const refused = await begin(token, 'a.txt', 'hello');
        const wrong = [{ partNumber: 1, etag: '"0"' }];
        for (let i = 0; i < 10; i++) {
            const parts = i % 2 ? wrong : [];
            const { status } = await finish(token, { ...refused, parts });
            expect(status).toBeGreaterThanOrEqual(400);
        }
        for (let i = 0; i < 10; i++) {
            const upload = await begin(token, 'a.txt', 'hello');
            const place = failOnce(stores.fsEntry, 'completePendingEntry');
            expect((await finish(token, upload)).status).toBe(500);
            place();
        }
        await begin(token, 'late.txt', 'hello');
        later(16 * 60_000);
        await runDropTasks();
        // Storage has a clock of its own.
        later(-16 * 60_000);
        expect(await namesIn(folder)).toEqual([]);
        expect((await billed(owner)).total).toBe(0);

        const upload = await begin(token, 'a.txt', 'hello');
        for (let i = 0; i < 2; i++) {
            expect((await finish(token, upload)).status).toBe(200);
        }

        // As many requests to storage as for the same file from an account,
        // which pays for its traffic as well.
        const other = await makeUser();
        const { body: own } = await startOwn(other, 5);
        const { url } = own.multipartPartUrls[0];
        const etag =
            (await versioned?.putPresigned(url, 'hello')) ??
            (await fetch(url, { method: 'PUT', body: 'hello' })).headers.get(
                'etag',
            );
        const done = await ask(other, '/fs/completeWrite', {
            uploadId: own.sessionId,
            parts: [{ partNumber: 1, etag }],
        });
        expect(done.status).toBe(200);

        const writes = { units: 3, cost: 3 * STORAGE_OP_COSTS[WRITES] };
        await vi.waitFor(async () =>
            expect(await billed(other)).toMatchObject({
                [WRITES]: writes,
                'egress:bytes': expect.anything(),
                'request:count': expect.anything(),
            }),
        );
        const record = await billed(owner);
        expect(record).toMatchObject({ [WRITES]: writes });
        expect(record.total).toBe(writes.cost);
    }, 60_000);

    it("doesn't have the owner's credit refilled for a file to come", async () => {
        const { token } = await setUp();
        const credit = vi
            .spyOn(services.metering, 'creditStateCached')
            .mockResolvedValue({ hasCredits: false, hasStorageReserve: false });
        const asked = vi.spyOn(env.server.clients.event, 'emitAndWait');
        try {
            expect((await start(token, 'a.txt', 5)).body).toEqual(FULL);
            expect(asked.mock.calls.map(([key]) => key)).not.toContain(
                'metering.out-of-credits',
            );
        } finally {
            credit.mockRestore();
            asked.mockRestore();
        }
    });
});
