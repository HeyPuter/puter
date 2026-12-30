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

import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Actor, makeActor } from '../../core/actor.js';
import { runWithContext } from '../../core/context.js';
import type { PuterServer } from '../../server.js';
import { setupTestServer } from '../../testUtil.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import type { IConfig } from '../../types.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';

let server: PuterServer;

beforeAll(async () => {
    server = await setupTestServer({
        fileLibrary: { metadata: true },
    } as IConfig);
});
afterAll(async () => {
    await server?.shutdown();
});

interface TestUser {
    actor: Actor;
    id: number;
    home: string;
}

const makeUser = async (): Promise<TestUser> => {
    const username = `meta-${randomUUID().slice(0, 8)}`;
    const created = await server.stores.user.create({
        username,
        uuid: randomUUID(),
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
    return {
        id: created.id,
        home: `/${username}`,
        actor: makeActor({
            user: {
                id: created.id,
                uuid: created.uuid,
                username,
                email: created.email,
                email_confirmed: true,
            } as Actor['user'],
        }),
    };
};

const write = async (
    user: TestUser,
    path: string,
    content = 'x',
): Promise<FSEntry> => {
    const { fsEntry } = await server.services.fs.write(user.id, {
        fileMetadata: {
            path,
            size: Buffer.byteLength(content),
            contentType: 'image/jpeg',
            overwrite: true,
            createMissingParents: true,
        },
        fileContent: content,
    });
    return fsEntry;
};

type Body = Record<string, any>;

/** Runs a handler as the router would, and returns what it answered. */
const call = async (
    actor: Actor,
    handler: string,
    body: Body,
    controller: 'fileMetadata' | 'fs' = 'fileMetadata',
): Promise<any> => {
    const answer = vi.fn();
    const target = server.controllers[controller] as unknown as Record<
        string,
        (req: Request, res: Response) => Promise<void>
    >;
    await runWithContext({ actor }, () =>
        target[handler]!(
            { actor, body, query: {}, headers: {} } as unknown as Request,
            { json: answer } as unknown as Response,
        ),
    );
    return answer.mock.calls[0]?.[0];
};

const refusal = async (promise: Promise<unknown>) => {
    try {
        await promise;
    } catch (err) {
        const { statusCode, legacyCode } = err as {
            statusCode: number;
            legacyCode: string;
        };
        return `${statusCode} ${legacyCode}`;
    }
    return 'allowed';
};

const get = (user: TestUser, path: string) =>
    call(user.actor, 'getMetadata', { path });
const set = async (user: TestUser, path: string, changes: Body) =>
    (await call(user.actor, 'setMetadata', { paths: [path], changes }))
        .items[0];

const share = (
    owner: TestUser,
    holder: TestUser,
    path: string,
    mode: 'see' | 'list' | 'read' | 'write' | 'manage',
) =>
    server.services.acl.setUserUser(
        owner.actor,
        holder.actor,
        server.services.acl.fsDescriptor(path),
        mode,
    );

const embed = async (
    entry: FSEntry,
    embedded: Parameters<typeof server.services.fileMetadata.setEmbedded>[1],
) => {
    const { s3Object } = server.stores;
    const etag = await s3Object.headObjectETag(
        s3Object.resolveBucket(entry.bucket),
        entry.uuid,
        s3Object.resolveRegion(entry.bucketRegion),
    );
    return server.services.fileMetadata.setEmbedded(entry, embedded, etag!);
};

describe('values', () => {
    it('are set, cleared and read back', async () => {
        const user = await makeUser();
        const path = `${user.home}/Documents/a.jpg`;
        const entry = await write(user, path);
        expect(await set(user, path, { title: 'One', rating: 3 })).toEqual({
            path,
            uid: entry.uuid,
            values: { title: 'One', rating: 3 },
        });
        await set(user, path, { title: null });
        expect(await get(user, path)).toEqual({
            values: { rating: 3 },
            embedded: [],
        });
    });

    it('put what people set ahead of what the file carries', async () => {
        const user = await makeUser();
        const path = `${user.home}/Documents/b.jpg`;
        const entry = await write(user, path);
        await embed(entry, { fields: { title: 'From file', city: 'Oslo' } });
        expect((await get(user, path)).embedded).toEqual(['title', 'city']);

        await set(user, path, { title: null, city: 'Bergen' });
        expect((await get(user, path)).values).toEqual({ city: 'Bergen' });
        // Reading the file again changes neither.
        await embed(entry, { fields: { title: 'Again', city: 'Oslo' } });
        expect((await get(user, path)).values).toEqual({ city: 'Bergen' });
    });

    it('can be cleared and set again without running out of fields', async () => {
        const user = await makeUser();
        const path = `${user.home}/Documents/full.txt`;
        const entry = await write(user, path);
        const fields = (value: string | null) =>
            Object.fromEntries(
                Array.from({ length: 100 }, (_, i) => [`f${i}`, value]),
            );
        await set(user, path, fields('x'));
        await set(user, path, fields(null));
        const rows = await server.stores.fileMetadata.getRows([entry.id]);
        expect(rows.get(entry.id)!.custom).toEqual({});
        expect((await set(user, path, { another: 'x' })).values).toEqual({
            another: 'x',
        });
    });

    it('stay cleared when their photo is read only after that', async () => {
        const user = await makeUser();
        const path = `${user.home}/Documents/pending.jpg`;
        const entry = await write(user, path);
        const customOf = async () => {
            const rows = await server.stores.fileMetadata.getRows([entry.id]);
            return rows.get(entry.id)!.custom;
        };
        const setAndClear = async (field: string) => {
            await set(user, path, { [field]: 'Mine', note: 'x' });
            await set(user, path, { [field]: null, note: null });
        };
        await setAndClear('title');
        await embed(entry, { fields: { title: 'Theirs', city: 'Oslo' } });
        expect((await get(user, path)).values).toEqual({ city: 'Oslo' });
        // The photo has no `note` to hide.
        expect(await customOf()).toEqual({ title: null });

        await setAndClear('creator');
        expect(await customOf()).toEqual({ title: null });

        await write(user, path, 'other contents');
        await setAndClear('creator');
        await embed(entry, { fields: { creator: 'Theirs', city: 'Rome' } });
        expect((await get(user, path)).values).toEqual({ city: 'Rome' });
        expect(await customOf()).toEqual({ creator: null });
    });

    it('hide nothing of a later photo after storage failed to answer', async () => {
        const user = await makeUser();
        const path = `${user.home}/Documents/unsure.jpg`;
        const entry = await write(user, path);
        const embedded = { fields: { city: 'Oslo' } };
        await embed(entry, embedded);
        await set(user, path, { title: 'Mine' });
        const head = vi
            .spyOn(server.stores.s3Object, 'headObjectETag')
            .mockRejectedValue(new Error('no answer'));
        try {
            await set(user, path, { title: null });
        } finally {
            head.mockRestore();
        }
        await embed(entry, embedded);
        await write(user, path, 'a new title');
        await embed(entry, { fields: { title: 'Theirs' } });
        expect((await get(user, path)).values).toEqual({ title: 'Theirs' });
    });

    it('show again once the file no longer said what was hidden', async () => {
        const user = await makeUser();
        const path = `${user.home}/Documents/hidden.jpg`;
        const entry = await write(user, path);
        await embed(entry, { fields: { title: 'One', city: 'Oslo' } });
        await set(user, path, { title: null });
        await write(user, path, 'no title');
        await embed(entry, { fields: { city: 'Oslo' } });
        await write(user, path, 'a new title');
        await embed(entry, { fields: { title: 'Two' } });
        expect((await get(user, path)).values).toEqual({ title: 'Two' });
    });

    it('come from the file by any name it uses', async () => {
        const user = await makeUser();
        const path = `${user.home}/Documents/own.jpg`;
        const entry = await write(user, path);
        await embed(entry, {
            fields: { title: 'T', department: 'Biology', assetId: 4711 },
        });
        await set(user, path, { department: 'Physics', room: 12 });
        const item = await get(user, path);
        expect(item.values).toEqual({
            title: 'T',
            department: 'Physics',
            assetId: 4711,
            room: 12,
        });
        expect(item.embedded).toEqual(['title', 'assetId']);
    });

    it('edit tags from the ones the file carries', async () => {
        const user = await makeUser();
        const path = `${user.home}/Documents/c.jpg`;
        const entry = await write(user, path);
        await embed(entry, { fields: { tags: ['sea', 'sky'] } });
        const item = await set(user, path, {
            tags: { add: ['boat'], remove: ['sky'] },
        });
        expect(item.values.tags).toEqual(['sea', 'boat']);
    });

    it('never land on a file that was given the id of a deleted one', async () => {
        const user = await makeUser();
        const { fileMetadata, fsEntry } = server.stores;
        const { db } = server.clients;
        /** Deletes a file, and has another take its id, while `change` waits. */
        const replaceDuring = async (
            step: 'getLiveRows' | 'writeRows',
            setBefore: boolean,
        ) => {
            const name = `${step}-${setBefore}`;
            const old = await write(user, `${user.home}/Documents/${name}.jpg`);
            if (setBefore) await set(user, old.path, { title: 'Old' });
            const other = await write(
                user,
                `${user.home}/Pictures/${name}.jpg`,
            );
            const real = fileMetadata[step].bind(fileMetadata) as (
                ...args: unknown[]
            ) => Promise<never>;
            const spy = vi
                .spyOn(fileMetadata, step)
                .mockImplementationOnce(async (...args: unknown[]) => {
                    await db.write('DELETE FROM `fsentries` WHERE `id` = ?', [
                        old.id,
                    ]);
                    await db.write(
                        'UPDATE `fsentries` SET `id` = ? WHERE `uuid` = ?',
                        [old.id, other.uuid],
                    );
                    if (setBefore) {
                        const replacement =
                            await fsEntry.getEntryByUuidFromPrimary(other.uuid);
                        await server.services.fileMetadata.set(
                            [replacement!],
                            new Map([['title', { value: 'Other' }]]),
                            user.id,
                        );
                    }
                    return real(...args);
                });
            const [result] = await server.services.fileMetadata.set(
                [old],
                new Map([['title', { value: 'New' }]]),
                user.id,
            );
            spy.mockRestore();
            const rows = await fileMetadata.getRows([old.id]);
            return {
                error: (result as { error?: { statusCode: number } }).error
                    ?.statusCode,
                title: rows.get(old.id)?.custom.title,
            };
        };
        for (const step of ['getLiveRows', 'writeRows'] as const) {
            expect(await replaceDuring(step, false)).toEqual({ error: 404 });
            expect(await replaceDuring(step, true)).toEqual({
                error: 404,
                title: 'Other',
            });
        }
    });

    it('answer per item', async () => {
        const [user, other] = [await makeUser(), await makeUser()];
        const good = `${user.home}/Documents/d.jpg`;
        const foreign = `${other.home}/Documents/secret.jpg`;
        await write(user, good);
        await write(other, foreign);
        const missing = randomUUID();
        const { items } = await call(user.actor, 'setMetadata', {
            paths: [good, foreign, good],
            uids: [missing],
            changes: { title: 'T' },
        });
        expect(items.map((item: Body) => item.error?.code ?? 'ok')).toEqual([
            'ok',
            expect.any(String),
            'ok',
            'subject_does_not_exist',
        ]);
        // Nothing the caller didn't already say.
        expect(items[1]).toEqual({ path: foreign, error: expect.anything() });
        expect(items[3]).toEqual({ uid: missing, error: expect.anything() });
    });

    it('are refused as a whole when they are too much for one call', async () => {
        const user = await makeUser();
        const list = (items: number) =>
            Array.from({ length: items }, (_, i) => `v${i}`);
        // Before any item is looked for: none of these exists.
        const paths = Array.from(
            { length: 500 },
            (_, i) => `${user.home}/Documents/none-${i}`,
        );
        const setAll = (changes: Body) =>
            refusal(call(user.actor, 'setMetadata', { paths, changes }));
        expect(await setAll({ tags: list(51) })).toBe('400 metadata_too_large');
        expect(await setAll({ tags: { add: list(51) } })).toBe(
            '400 metadata_too_large',
        );
        const text = Object.fromEntries(
            list(5).map((field) => [field, 'x'.repeat(2000)]),
        );
        expect(await setAll(text)).toBe('400 metadata_too_large');
        expect(await setAll({ tags: list(50) })).toBe('allowed');
        // Clearing leaves an item with less.
        const cleared = list(51).map((field) => [field, null]);
        expect(await setAll(Object.fromEntries(cleared))).toBe('allowed');
    });

    it('count what the items hold already as part of one call', async () => {
        const user = await makeUser();
        const files = await Promise.all(
            Array.from({ length: 86 }, (_, i) =>
                write(user, `${user.home}/held-${i}.txt`),
            ),
        );
        const held = {
            tags: Array.from({ length: 200 }, (_, i) => `t${i}`),
            people: Array.from({ length: 90 }, (_, i) => `p${i}`),
        };
        const { fileMetadata } = server.stores;
        await fileMetadata.writeRows(
            files.map((file) => ({
                entryId: file.id,
                entryUuid: file.uuid,
                revision: null,
                custom: held,
                embedded: null,
                contentKey: null,
            })),
        );
        const setNote = (uids: string[]) =>
            call(user.actor, 'setMetadata', { uids, changes: { note: 'n' } });
        const uids = files.map((file) => file.uuid);
        expect(await refusal(setNote(uids))).toBe('400 metadata_too_large');
        const rows = await fileMetadata.getRows(files.map((file) => file.id));
        expect([...rows.values()].some((row) => row.custom.note)).toBe(false);

        // One that is named again is in the answer again.
        const again = files.map(() => files[0]!.uuid);
        expect(await refusal(setNote(again))).toBe('400 metadata_too_large');

        const { items } = await setNote(uids.slice(0, 80));
        expect(items.every((item: Body) => item.values.note === 'n')).toBe(
            true,
        );
    });

    it('keep every one of many concurrent edits', async () => {
        const user = await makeUser();
        const path = `${user.home}/Documents/e.jpg`;
        await write(user, path);
        const tags = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
        const items = await Promise.all(
            tags.map((tag) => set(user, path, { tags: { add: [tag] } })),
        );
        expect(items.every((item) => !item.error)).toBe(true);
        const { values } = await get(user, path);
        expect([...values.tags].sort()).toEqual(tags);
    });

    it('follow a move, a copy and an overwrite', async () => {
        const user = await makeUser();
        const { fs } = server.services;
        const path = `${user.home}/Documents/f.jpg`;
        const source = await write(user, path);
        await set(user, path, { title: 'Kept' });
        const pictures = (await server.stores.fsEntry.getEntryByPath(
            `${user.home}/Pictures`,
        ))!;
        const copy = await fs.copy(user.id, {
            source,
            destinationParent: pictures,
        });
        await set(user, copy.path, { title: 'Copy' });
        const moved = await fs.move(user.id, {
            source,
            destinationParent: pictures,
            newName: 'moved.jpg',
        });
        await write(user, moved.path, 'new bytes');
        expect((await get(user, moved.path)).values).toEqual({ title: 'Kept' });
        expect((await get(user, copy.path)).values).toEqual({ title: 'Copy' });
    });
});

describe('a copy', () => {
    /** Has `look` see each entry a copy makes before the copy goes on. */
    const watchCopies = (look: (entry: FSEntry) => Promise<unknown>) => {
        const { fsEntry } = server.stores;
        const createFiles = fsEntry.batchCreateEntries.bind(fsEntry);
        const createOther = fsEntry.createNonFileEntry.bind(fsEntry);
        const spies = [
            vi
                .spyOn(fsEntry, 'batchCreateEntries')
                .mockImplementation(async (...args) => {
                    const created = await createFiles(...args);
                    for (const entry of created) await look(entry);
                    return created;
                }),
            vi
                .spyOn(fsEntry, 'createNonFileEntry')
                .mockImplementation(async (...args) => {
                    const created = await createOther(...args);
                    await look(created);
                    return created;
                }),
        ];
        return () => spies.forEach((spy) => spy.mockRestore());
    };
    const copyToPictures = async (user: TestUser, path: string) => {
        const { fsEntry } = server.stores;
        return server.services.fs.copy(user.id, {
            source: (await fsEntry.getEntryByPath(path))!,
            destinationParent: (await fsEntry.getEntryByPath(
                `${user.home}/Pictures`,
            ))!,
        });
    };

    it('has the metadata from the moment it exists', async () => {
        const user = await makeUser();
        const folder = `${user.home}/Documents/whole`;
        await write(user, `${folder}/a.jpg`);
        await write(user, `${folder}/empty.jpg`, '');
        await set(user, folder, { title: 'Folder' });
        await set(user, `${folder}/a.jpg`, { title: 'Photo' });
        await set(user, `${folder}/empty.jpg`, { title: 'Empty' });

        const held: Record<string, unknown> = {};
        const unwatch = watchCopies(async (entry) => {
            const rows = await server.stores.fileMetadata.getLiveRows([entry]);
            held[entry.name] = rows.get(entry.id)?.custom;
        });
        try {
            await copyToPictures(user, folder);
        } finally {
            unwatch();
        }
        expect(held).toEqual({
            whole: { title: 'Folder' },
            'a.jpg': { title: 'Photo' },
            'empty.jpg': { title: 'Empty' },
        });
    });

    it('keeps the metadata when edited before the copy is done', async () => {
        const user = await makeUser();
        const source = `${user.home}/Documents/s.jpg`;
        await write(user, source);
        await set(user, source, { title: 'Kept', creator: 'Ann' });
        const unwatch = watchCopies((entry) =>
            set(user, entry.path, { creator: 'Bo' }),
        );
        let copy: FSEntry;
        try {
            copy = await copyToPictures(user, source);
        } finally {
            unwatch();
        }
        expect((await get(user, copy.path)).values).toEqual({
            title: 'Kept',
            creator: 'Bo',
        });
    });

    it('has the metadata of a file deleted while it was copied', async () => {
        const user = await makeUser();
        const path = `${user.home}/Documents/going.jpg`;
        const source = await write(user, path);
        await embed(source, { fields: { city: 'Oslo' } });
        await set(user, path, { title: 'Kept' });
        const { s3Object } = server.stores;
        const copyObject = s3Object.copyObject.bind(s3Object);
        const spy = vi
            .spyOn(s3Object, 'copyObject')
            .mockImplementation(async (...args) => {
                const copied = await copyObject(...args);
                await server.services.fs.remove(user.id, { entry: source });
                return copied;
            });
        let copy: FSEntry;
        try {
            copy = await copyToPictures(user, path);
        } finally {
            spy.mockRestore();
        }
        expect((await get(user, copy.path)).values).toEqual({
            title: 'Kept',
            city: 'Oslo',
        });
    });
});

describe('setEmbedded', () => {
    it('refuses what was read from replaced bytes', async () => {
        const user = await makeUser();
        const path = `${user.home}/Documents/g.jpg`;
        const before = await write(user, path, 'first');
        const { s3Object } = server.stores;
        const etag = (await s3Object.headObjectETag(
            s3Object.resolveBucket(before.bucket),
            before.uuid,
            s3Object.resolveRegion(before.bucketRegion),
        ))!;
        await write(user, path, 'second');
        expect(
            await server.services.fileMetadata.setEmbedded(
                before,
                { fields: { title: 'Old' } },
                etag,
            ),
        ).toBe(false);
        expect((await get(user, path)).values).toEqual({});
    });

    it('remembers that a file said nothing, which shows nowhere', async () => {
        const user = await makeUser();
        const folder = `${user.home}/Documents/plain`;
        const path = `${folder}/i.jpg`;
        const entry = await write(user, path, 'not a picture');
        const { fileMetadata } = server.services;
        const isUnread = async () => {
            const rows = await server.stores.fileMetadata.getRows([entry.id]);
            const contentKey = rows.get(entry.id)?.contentKey ?? null;
            return fileMetadata.isUnread({ ...entry, contentKey });
        };
        expect(await isUnread()).toBe(true);
        const emit = vi.spyOn(server.clients.event, 'emit');
        expect(await embed(entry, { fields: {} })).toBe(true);
        expect(emit.mock.calls.map(([name]) => name)).not.toContain(
            'fs.metadata.updated',
        );
        emit.mockRestore();
        expect(await isUnread()).toBe(false);

        expect(await get(user, path)).toEqual({
            values: {},
            embedded: [],
        });
        const listed = await call(
            user.actor,
            'readdirEntries',
            { path: folder, customMetadata: true, cursor: null },
            'fs',
        );
        expect(listed.items[0].customMetadata).toEqual({});
        await server.services.fileSearch.indexNow([entry]);
        expect(
            await call(user.actor, 'countSearch', { path: folder }, 'fs'),
        ).toMatchObject({ total: 1, fields: [{ name: 'kind' }] });

        await write(user, path, 'something else');
        expect(await isUnread()).toBe(true);
    });
});

it("a folder's values are its own", async () => {
    const user = await makeUser();
    const folder = `${user.home}/Documents/press`;
    const path = `${folder}/h.jpg`;
    await write(user, path);
    await set(user, folder, { department: 'Biology', year: 2026 });
    await set(user, path, { client: 'Acme' });
    expect((await get(user, folder)).values).toEqual({
        department: 'Biology',
        year: 2026,
    });
    expect((await get(user, path)).values).toEqual({ client: 'Acme' });
});

describe('access', () => {
    it('follows the item: read to see, write to set', async () => {
        const [owner, guest] = [await makeUser(), await makeUser()];
        const folder = `${owner.home}/Documents/shared`;
        const path = `${folder}/k.jpg`;
        await write(owner, path);
        for (const item of [path, folder]) {
            await set(owner, item, { title: 'T' });
            const attempts = async () => ({
                get: await refusal(get(guest, item)),
                set:
                    (await set(guest, item, { title: 'U' })).error === undefined
                        ? 'allowed'
                        : 'refused',
            });
            expect(await attempts()).toEqual({
                get: expect.stringMatching(/^40[34] /),
                set: 'refused',
            });
            await share(owner, guest, item, 'read');
            expect(await attempts()).toEqual({
                get: 'allowed',
                set: 'refused',
            });
            await share(owner, guest, item, 'write');
            expect(await attempts()).toEqual({
                get: 'allowed',
                set: 'allowed',
            });
        }
    });

    it('ends with the share', async () => {
        const [owner, guest] = [await makeUser(), await makeUser()];
        const path = `${owner.home}/Documents/l.jpg`;
        const entry = await write(owner, path);
        await share(owner, guest, path, 'read');
        expect(await refusal(get(guest, path))).toBe('allowed');
        await server.services.permission.revokeUserUserPermission(
            owner.actor,
            guest.actor.user.username!,
            `fs:${entry.uuid}:read`,
        );
        expect(await refusal(get(guest, path))).toMatch(/^40[34] /);
    });

    it('keeps an app to its own files', async () => {
        const user = await makeUser();
        const app = `app-${randomUUID()}`;
        const appActor = makeActor({
            user: user.actor.user,
            app: { uid: app },
        } as Actor);
        const own = `${user.home}/AppData/${app}/m.jpg`;
        const other = `${user.home}/Documents/m.jpg`;
        await write(user, own);
        await write(user, other);
        const { items } = await call(appActor, 'setMetadata', {
            paths: [own, other],
            changes: { title: 'T' },
        });
        expect(items[0].values).toEqual({ title: 'T' });
        expect(items[1].error).toBeDefined();
        expect(
            await refusal(call(appActor, 'getMetadata', { path: other })),
        ).toMatch(/^40[34] /);
    });
});

describe('customMetadata on listings', () => {
    it('is added only when asked for', async () => {
        const user = await makeUser();
        const folder = `${user.home}/Documents/list`;
        const path = `${folder}/n.jpg`;
        await write(user, path);
        await write(user, `${folder}/bare.jpg`);
        await set(user, path, { title: 'T' });
        const list = (body: Body) =>
            call(user.actor, 'readdirEntries', { path: folder, ...body }, 'fs');
        const values = (items: Body[]) =>
            Object.fromEntries(
                items.map((item) => [item.name, item.customMetadata]),
            );
        const expected = { 'n.jpg': { title: 'T' }, 'bare.jpg': {} };

        expect(
            (await list({})).some((item: Body) => 'customMetadata' in item),
        ).toBe(false);
        for (const extra of [
            { cursor: null },
            { includeTotal: true },
            { recursive: true },
        ]) {
            const page = await list({ customMetadata: true, ...extra });
            expect(values(page.items)).toEqual(expected);
        }
        const stat = (body: Body) =>
            call(user.actor, 'statEntry', { path, ...body }, 'fs');
        expect(await stat({})).not.toHaveProperty('customMetadata');
        expect((await stat({ customMetadata: true })).customMetadata).toEqual({
            title: 'T',
        });
    });

    it('is left out of items the caller can only list', async () => {
        const [owner, guest] = [await makeUser(), await makeUser()];
        const folder = `${owner.home}/Documents/partly`;
        await write(owner, `${folder}/open.jpg`);
        await write(owner, `${folder}/closed.jpg`);
        for (const name of ['open', 'closed']) {
            await set(owner, `${folder}/${name}.jpg`, { title: name });
        }
        await share(owner, guest, folder, 'list');
        await share(owner, guest, `${folder}/open.jpg`, 'read');
        const { items }: { items: Body[] } = await call(
            guest.actor,
            'readdirEntries',
            { path: folder, customMetadata: true, cursor: null },
            'fs',
        );
        const byName = new Map(items.map((item) => [item.name, item]));
        expect(byName.get('open.jpg')!.customMetadata).toEqual({
            title: 'open',
        });
        expect(byName.get('closed.jpg')).not.toHaveProperty('customMetadata');
        const stat = await call(
            guest.actor,
            'statEntry',
            { path: `${folder}/closed.jpg`, customMetadata: true },
            'fs',
        );
        expect(stat).not.toHaveProperty('customMetadata');
    });
});

describe('a page of files with a lot of metadata', () => {
    const FILES = 110;
    let user: TestUser;
    let folder: string;
    let names: string[];

    beforeAll(async () => {
        user = await makeUser();
        folder = `${user.home}/Documents/heavy`;
        const [first, ...rest] = Array.from(
            { length: FILES },
            (_, i) => `${folder}/${String(i).padStart(3, '0')}.txt`,
        );
        const files = [
            await write(user, first!),
            ...(await Promise.all(rest.map((path) => write(user, path)))),
        ];
        names = files.map((file) => file.name);
        await server.stores.fileMetadata.writeRows(
            files.map((file) => ({
                entryId: file.id,
                entryUuid: file.uuid,
                revision: null,
                custom: { note: 'x'.repeat(60_000) },
                embedded: null,
                contentKey: null,
            })),
        );
        await server.services.fileSearch.indexNow(files);
    });

    /** Every page of `handler`, by the names on it. */
    const pagesOf = async (handler: string, body: Body) => {
        const pages: string[][] = [];
        let cursor: string | null = null;
        do {
            const page: Body = await call(
                user.actor,
                handler,
                { path: folder, customMetadata: true, ...body, cursor },
                'fs',
            );
            for (const item of page.items) {
                expect(item.customMetadata.note).toHaveLength(60_000);
            }
            pages.push(page.items.map((item: Body) => item.name));
            cursor = page.cursor ?? null;
        } while (cursor);
        return pages;
    };

    it.each([
        { handler: 'readdirEntries' },
        { handler: 'readdirEntries', limit: 100 },
        { handler: 'readdirEntries', sortBy: 'modified', sortOrder: 'desc' },
        { handler: 'readdirEntries', recursive: true },
        { handler: 'readdirEntries', recursive: true, sortBy: 'size' },
        { handler: 'searchFiles', limit: 200 },
        { handler: 'searchFiles', limit: 100, sortBy: 'name' },
    ])('ends early, and the next goes on from there: %j', async (request) => {
        const { handler, ...body } = request;
        const pages = await pagesOf(handler, body);
        expect(pages.flat().sort()).toEqual(names);
        // 4 MB, at 60 KB each.
        expect(pages[0]).toHaveLength(69);
        expect(pages).toHaveLength(2);
    });

    it('is the only way to list with metadata', async () => {
        const list = (body: Body) =>
            refusal(
                call(
                    user.actor,
                    'readdirEntries',
                    { path: folder, customMetadata: true, ...body },
                    'fs',
                ),
            );
        for (const body of [{}, { limit: 10 }, { path: '/' }]) {
            expect(await list(body)).toBe('400 bad_request');
        }
        expect(await list({ path: '/', cursor: null })).toBe('allowed');
        expect(await list({ customMetadata: false })).toBe('allowed');
    });
});

it('answers as missing while switched off', async () => {
    const user = await makeUser();
    const { config } = server.controllers.fileMetadata as unknown as {
        config: IConfig;
    };
    const before = config.fileLibrary;
    config.fileLibrary = {};
    try {
        for (const handler of ['getMetadata', 'setMetadata', 'scan']) {
            expect(
                await refusal(call(user.actor, handler, { path: user.home })),
            ).toBe('404 not_enabled');
        }
    } finally {
        config.fileLibrary = before;
    }
});
