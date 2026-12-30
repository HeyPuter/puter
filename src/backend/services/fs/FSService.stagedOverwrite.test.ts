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
import type { PuterServer } from '../../server.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import {
    toPendingUploadSessionKey,
    toPendingUploadSessionPartition,
} from '../../stores/fs/pendingUploadSessionHelpers.js';
import { VersionedS3 } from '../../stores/fs/versionedS3TestUtil.js';
import { setupTestServer } from '../../testUtil.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';
import type { FSService } from './FSService.js';

// An overwrite uploads under a key of its own and moves onto the file's key.
// Whatever a bucket does with versions, none of the first key's bytes may stay
// behind, and none of the second key's history may go.

let server: PuterServer;
let fs: FSService;
let bucket: VersionedS3;
let userId: number;
let docs: string;

beforeAll(async () => {
    server = await setupTestServer();
    bucket = new VersionedS3().install(server);
    fs = server.services.fs as unknown as FSService;
    const username = `fso-${Math.random().toString(36).slice(2, 10)}`;
    const created = await server.stores.user.create({
        username,
        uuid: uuidv4(),
        password: null,
        email: `${username}@test.local`,
        free_storage: 100 * 1024 * 1024,
        requires_email_confirmation: false,
    });
    await generateDefaultFsentries(
        server.clients.db,
        server.stores.user,
        created,
    );
    userId = created.id;
    docs = `/${username}/Documents`;
});

afterAll(async () => {
    bucket?.uninstall();
    await server?.shutdown();
});

beforeEach(() => {
    bucket.versioning = 'Enabled';
    bucket.objects.clear();
});

afterEach(() => {
    bucket.onSend = undefined;
    vi.restoreAllMocks();
});

const newPath = () => `${docs}/${uuidv4()}.txt`;

const overwriteOf = (path: string, content: string) => ({
    fileMetadata: { path, size: content.length, overwrite: true },
});

const write = async (path: string, content: string): Promise<FSEntry> =>
    (
        await fs.write(userId, {
            ...overwriteOf(path, content),
            fileContent: content,
        })
    ).fsEntry;

/** Signs an overwrite of `path` and uploads `content` to it. */
const stage = async (path: string, content: string) => {
    const session = await fs.startUrlWrite(userId, overwriteOf(path, content));
    await bucket.putPresigned(session.url!, content);
    return session;
};

const readBack = async (entry: FSEntry): Promise<string> => {
    const { body } = await fs.readContent(entry);
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString();
};

/** What is kept under a key, newest first; null is a delete marker. */
const kept = (key: string) =>
    bucket.versionsOf(key).map(({ body }) => body?.toString() ?? null);

/** Asserts the bucket holds these files' objects and nothing else. */
const expectOnly = (...files: FSEntry[]) =>
    expect([...bucket.objects.keys()].sort()).toEqual(
        files.map((file) => file.uuid).sort(),
    );

const moveAway = async (entry: FSEntry) =>
    fs.move(userId, {
        source: entry,
        destinationParent: (await server.stores.fsEntry.getEntryByPath(docs))!,
        newName: `${uuidv4()}.txt`,
    });

const refuseVersionDeletes = () => {
    bucket.onSend = (name, input) => {
        if (name === 'DeleteObjectCommand' && input.VersionId) {
            throw Object.assign(new Error('Access Denied'), {
                name: 'AccessDenied',
            });
        }
    };
    return vi.spyOn(console, 'warn').mockImplementation(() => {});
};

describe.each([
    ['keeps versions', 'Enabled', ['new', 'old']],
    ['stopped keeping versions', 'Suspended', ['new']],
    ['never kept versions', undefined, ['new']],
] as const)('an overwrite in a bucket that %s', (_, versioning, history) => {
    beforeEach(() => {
        bucket.versioning = versioning;
    });

    it('leaves nothing of a signed upload under its own key', async () => {
        const path = newPath();
        const file = await write(path, 'old');
        const session = await stage(path, 'new');
        expect(session.objectKey).not.toBe(file.uuid);

        const { fsEntry } = await fs.completeUrlWrite(userId, {
            uploadId: session.sessionId,
        });

        expect(fsEntry.uuid).toBe(file.uuid);
        expect(await readBack(fsEntry)).toBe('new');
        expectOnly(file);
        expect(kept(file.uuid)).toEqual(history);
    });

    it('leaves nothing of a batch of signed uploads', async () => {
        const paths = [newPath(), newPath()];
        const files = [
            await write(paths[0]!, 'old'),
            await write(paths[1]!, 'old'),
        ];
        const sessions = await fs.batchStartUrlWrites(
            userId,
            paths.map((path) => overwriteOf(path, 'new')),
        );
        for (const session of sessions) {
            await bucket.putPresigned(session.url!, 'new');
        }

        await fs.batchCompleteUrlWrite(
            userId,
            sessions.map(({ sessionId }) => ({ uploadId: sessionId })),
        );

        expectOnly(...files);
        for (const file of files) expect(kept(file.uuid)).toEqual(history);
    });

    it('leaves nothing of a signed multipart upload, on its own or in a batch', async () => {
        const path = newPath();
        const file = await write(path, 'old');
        const request = {
            ...overwriteOf(path, 'new'),
            uploadMode: 'multipart' as const,
        };
        const upload = async (
            session: Awaited<ReturnType<FSService['startUrlWrite']>>,
        ) => {
            const [part] = session.multipartPartUrls!;
            const etag = await bucket.putPresigned(part!.url, 'new');
            return {
                uploadId: session.sessionId,
                parts: [{ partNumber: 1, etag }],
            };
        };

        const single = await fs.startUrlWrite(userId, request);
        await fs.completeUrlWrite(userId, await upload(single));
        expectOnly(file);

        const [batched] = await fs.batchStartUrlWrites(userId, [request]);
        await fs.batchCompleteUrlWrite(userId, [await upload(batched!)]);
        expectOnly(file);
        expect(await readBack(file)).toBe('new');
    });

    it('leaves nothing of uploads sent through the server', async () => {
        const paths = [newPath(), newPath()];
        const files = [
            await write(paths[0]!, 'old'),
            await write(paths[1]!, 'old'),
        ];

        await write(paths[0]!, 'new');
        await fs.batchWrites(userId, [
            { ...overwriteOf(paths[1]!, 'new'), fileContent: 'new' },
        ]);

        expectOnly(...files);
        for (const file of files) expect(kept(file.uuid)).toEqual(history);
    });

    it('leaves nothing of an upload that is aborted or expires', async () => {
        const path = newPath();
        const file = await write(path, 'old');

        const unsent = await fs.startUrlWrite(userId, overwriteOf(path, 'new'));
        await fs.abortUrlWrite(userId, unsent.sessionId);
        expectOnly(file);

        const aborted = await stage(path, 'new');
        await fs.abortUrlWrite(userId, aborted.sessionId);
        expectOnly(file);

        const expired = await stage(path, 'new');
        const kvOpts = {
            systemPartition: toPendingUploadSessionPartition(expired.sessionId),
        };
        const key = toPendingUploadSessionKey(expired.sessionId);
        const { res } = await server.stores.kv.get({ key }, kvOpts);
        await server.stores.kv.set(
            {
                key,
                value: { ...(res as object), expiresAt: Date.now() - 1000 },
            },
            kvOpts,
        );
        await expect(
            fs.completeUrlWrite(userId, { uploadId: expired.sessionId }),
        ).rejects.toMatchObject({ legacyCode: 'session_required' });

        expectOnly(file);
        expect(kept(file.uuid)).toEqual(['old']);
    });

    it('leaves nothing of an upload whose write is refused after the copy', async () => {
        const path = newPath();
        const file = await write(path, 'old');
        const store = server.stores.s3Object;
        const copy = store.copyObjectOfAnySize.bind(store);
        vi.spyOn(store, 'copyObjectOfAnySize').mockImplementationOnce(
            async (...args) => {
                await moveAway(file);
                return copy(...args);
            },
        );

        await expect(write(path, 'new')).rejects.toMatchObject({
            statusCode: 409,
        });

        expectOnly(file);
        expect(kept(file.uuid)).toEqual(history);
    });

    it('leaves nothing of an upload whose copy fails', async () => {
        const paths = [newPath(), newPath()];
        const files = [
            await write(paths[0]!, 'old'),
            await write(paths[1]!, 'old'),
        ];
        bucket.onSend = (name) => {
            if (name === 'CopyObjectCommand') throw new Error('copy failed');
        };

        await expect(write(paths[0]!, 'new')).rejects.toThrow('copy failed');
        await expect(
            fs.batchWrites(userId, [
                { ...overwriteOf(paths[1]!, 'new'), fileContent: 'new' },
            ]),
        ).rejects.toThrow('copy failed');

        expectOnly(...files);
        for (const file of files) expect(kept(file.uuid)).toEqual(['old']);
    });

    it('leaves nothing of the upload that lost a race to create the file', async () => {
        const path = newPath();
        const [first, second] = await Promise.all([
            write(path, 'one'),
            write(path, 'two'),
        ]);

        expect(first.uuid).toBe(second.uuid);
        expectOnly(first);
    });
});

describe('an overwrite whose upload cannot be deleted by version', () => {
    it('lands all the same and hides the upload, for one file and for a batch', async () => {
        const paths = [newPath(), newPath(), newPath()];
        const files: FSEntry[] = [];
        for (const path of paths) files.push(await write(path, 'old'));
        const sessions = [
            await stage(paths[0]!, 'new'),
            await stage(paths[1]!, 'new'),
            await stage(paths[2]!, 'new'),
        ];
        const warned = refuseVersionDeletes();

        await fs.completeUrlWrite(userId, { uploadId: sessions[0]!.sessionId });
        await fs.batchCompleteUrlWrite(
            userId,
            sessions.slice(1).map(({ sessionId }) => ({ uploadId: sessionId })),
        );

        for (const file of files) {
            expect(await readBack(file)).toBe('new');
            expect(kept(file.uuid)).toEqual(['new', 'old']);
        }
        for (const { objectKey } of sessions) {
            expect(kept(objectKey)).toEqual([null, 'new']);
        }
        expect(warned).toHaveBeenCalledTimes(3);
    });

    it('hides an aborted upload', async () => {
        const path = newPath();
        const file = await write(path, 'old');
        const session = await stage(path, 'new');
        refuseVersionDeletes();

        await fs.abortUrlWrite(userId, session.sessionId);

        expect(kept(session.objectKey)).toEqual([null, 'new']);
        expect(kept(file.uuid)).toEqual(['old']);
    });

    it('lands when the upload cannot be deleted at all', async () => {
        const path = newPath();
        const file = await write(path, 'old');
        const session = await stage(path, 'new');
        bucket.onSend = (name) => {
            if (name === 'DeleteObjectCommand') throw new Error('store down');
        };
        vi.spyOn(console, 'warn').mockImplementation(() => {});

        const { fsEntry } = await fs.completeUrlWrite(userId, {
            uploadId: session.sessionId,
        });

        expect(fsEntry).toMatchObject({ uuid: file.uuid, size: 3 });
        expect(await readBack(fsEntry)).toBe('new');
        expect(kept(session.objectKey)).toEqual(['new']);
    });
});

describe('a key that is or may become a file', () => {
    it('keeps its versions when the file is deleted', async () => {
        const file = await write(newPath(), 'old');
        await write(file.path, 'new');

        await fs.remove(userId, { entry: file });

        expect(kept(file.uuid)).toEqual([null, 'new', 'old']);
    });

    it('keeps the version of an abandoned upload of a new file', async () => {
        const session = await stage(newPath(), 'new');

        await fs.abortUrlWrite(userId, session.sessionId);

        expect(kept(session.objectKey)).toEqual([null, 'new']);
    });

    it('keeps its versions when the file is deleted while an overwrite lands', async () => {
        const path = newPath();
        const file = await write(path, 'old');
        const session = await stage(path, 'new');
        const store = server.stores.s3Object;
        const copy = store.copyObjectOfAnySize.bind(store);
        vi.spyOn(store, 'copyObjectOfAnySize').mockImplementationOnce(
            async (...args) => {
                await fs.remove(userId, { entry: file });
                return copy(...args);
            },
        );

        await expect(
            fs.completeUrlWrite(userId, { uploadId: session.sessionId }),
        ).rejects.toMatchObject({ statusCode: 409 });

        expectOnly(file);
        expect(kept(file.uuid)).toEqual([null, 'new', null, 'old']);
    });
});
