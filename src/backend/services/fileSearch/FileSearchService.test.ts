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

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { setupTestServer } from '../../testUtil.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import type { IConfig } from '../../types.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';
import {
    databaseNow,
    passTaskTime,
} from '../backgroundTasks/backgroundTasksTestUtil.js';
import type { EmbeddedMetadata } from '../fileMetadata/FileMetadataService.js';
import { parseMetadataChanges } from '../fileMetadata/metadataRules.js';
import {
    FILE_METADATA_SCAN_TASK,
    type FileMetadataScanPayload,
} from '../fileMetadata/scanTask.js';
import { FileSearchService } from './FileSearchService.js';

let server: PuterServer;

beforeAll(async () => {
    server = await setupTestServer({
        fileLibrary: { metadata: true },
    } as IConfig);
});
afterAll(async () => {
    await server?.shutdown();
});
afterEach(() => {
    vi.restoreAllMocks();
    onlyFor(undefined);
});

/** Turns metadata on for these accounts only, or for everyone again. */
const onlyFor = (userIds: number[] | undefined): void => {
    const { config } = server.services.fileSearch as unknown as {
        config: IConfig;
    };
    config.fileLibrary!.userIds = userIds;
};

interface TestUser {
    id: number;
    home: string;
}

const makeUser = async (on = server): Promise<TestUser> => {
    const username = `idx-${randomUUID().slice(0, 8)}`;
    const created = await on.stores.user.create({
        username,
        uuid: randomUUID(),
        password: null,
        email: `${username}@test.local`,
        free_storage: 100 * 1024 * 1024,
        requires_email_confirmation: false,
    });
    await generateDefaultFsentries(on.clients.db, on.stores.user, created);
    return { id: created.id, home: `/${username}` };
};

const write = async (
    user: TestUser,
    path: string,
    content = 'x',
    on = server,
): Promise<FSEntry> => {
    const { fsEntry } = await on.services.fs.write(user.id, {
        fileMetadata: {
            path,
            size: Buffer.byteLength(content),
            overwrite: true,
            createMissingParents: true,
        },
        fileContent: content,
    });
    return fsEntry;
};

const entryAt = async (path: string, on = server): Promise<FSEntry> =>
    (await on.stores.fsEntry.getEntryByPath(path))!;

const set = (entry: FSEntry, changes: Record<string, unknown>) =>
    server.services.fileMetadata.set(
        [entry],
        parseMetadataChanges(changes),
        entry.userId,
    );

/** Stores `embedded` as read from the bytes `entry` holds now. */
const embed = async (
    entry: FSEntry,
    embedded: EmbeddedMetadata,
): Promise<void> => {
    const { s3Object } = server.stores;
    const etag = await s3Object.headObjectETag(
        s3Object.resolveBucket(entry.bucket),
        entry.uuid,
        s3Object.resolveRegion(entry.bucketRegion),
    );
    await server.services.fileMetadata.setEmbedded(entry, embedded, etag!);
};

const runTasks = (on = server) => on.services.backgroundTasks.sweep();

/** Waits for work done after the response; an emulated Postgres takes seconds. */
const eventually = (check: () => Promise<void>) =>
    vi.waitFor(check, { timeout: 15_000 });

/** A user whose files are indexed. */
const makeLibrary = async (): Promise<TestUser> => {
    const user = await makeUser();
    await server.services.fileSearch.ensureLibrary(user.id);
    await runTasks();
    return user;
};

/** Names of what the user's index holds under a word, or a field's value. */
const find = async (
    user: TestUser,
    value: string,
    field?: string,
    on = server,
): Promise<string[]> => {
    const rows = await on.clients.db.read(
        field === undefined
            ? 'SELECT e.`name` FROM `fsentry_search_docs` d ' +
                  'INNER JOIN `fsentries` e ON e.`id` = d.`fsentry_id` ' +
                  'WHERE d.`user_id` = ? AND d.`words` LIKE ? ORDER BY e.`name`'
            : 'SELECT e.`name` FROM `fsentry_search_terms` t ' +
                  'INNER JOIN `fsentries` e ON e.`id` = t.`fsentry_id` ' +
                  'WHERE t.`user_id` = ? AND t.`field` = ? AND t.`value` = ? ORDER BY e.`name`',
        field === undefined
            ? [user.id, `% ${value} %`]
            : [user.id, field, value],
    );
    return rows.map((row) => String(row.name));
};

const finds = (
    user: TestUser,
    value: string,
    names: string[],
    field?: string,
) =>
    eventually(async () =>
        expect(await find(user, value, field)).toEqual(names),
    );

const docOf = async (entry: FSEntry) =>
    (
        await server.clients.db.read(
            'SELECT * FROM `fsentry_search_docs` WHERE `fsentry_id` = ?',
            [entry.id],
        )
    )[0];

/** Checks of the user's library waiting to run. */
const checksQueued = async (user: TestUser, on = server): Promise<number> => {
    const [row] = await on.clients.db.read(
        'SELECT COUNT(*) AS n FROM `background_tasks` ' +
            'WHERE `kind` = ? AND (`subject` = ? OR `subject` LIKE ?)',
        ['fileSearch.library', String(user.id), `${user.id}.%`],
    );
    return Number(row!.n);
};

/** Has the user's library look last checked at `at`. */
const setChecked = (user: TestUser, at: number, on = server) =>
    on.clients.db.write(
        'UPDATE `fsentry_search_libraries` SET `checked_at` = ? WHERE `user_id` = ?',
        [at, user.id],
    );

/** Runs what is queued, including tasks that would wait a while first. */
const runDelayedTasks = async (): Promise<void> => {
    await passTaskTime(server);
    await runTasks();
};

// First, so that nothing earlier tests left running adds to the count.
describe('writes that need no index', () => {
    const exercise = async (user: TestUser, on: PuterServer) => {
        const { fs } = on.services;
        const documents = await entryAt(`${user.home}/Documents`, on);
        const pictures = await entryAt(`${user.home}/Pictures`, on);
        const path = `${user.home}/Documents/a.txt`;
        await write(user, path, 'x', on);
        const entry = await write(user, path, 'xy', on);
        const renamed = await fs.rename(user.id, entry, 'b.txt');
        const copy = await fs.copy(user.id, {
            source: renamed,
            destinationParent: pictures,
        });
        const folder = await fs.mkdir(user.id, {
            path: `${user.home}/Documents/dir`,
        });
        const moved = await fs.move(user.id, {
            source: folder,
            destinationParent: pictures,
        });
        await fs.move(user.id, {
            source: copy,
            destinationParent: documents,
            newName: 'c.txt',
        });
        await fs.remove(user.id, { entry: moved, recursive: true });
        // Whatever was started without being waited for.
        await new Promise((resolve) => setTimeout(resolve, 150));
    };

    /**
     * The calls that `run` makes for the library alone, and how many it makes
     * for the files' own rows.
     */
    const callsDuring = async (
        on: PuterServer,
        run: () => Promise<void>,
    ): Promise<{ library: string[]; files: number }> => {
        const library: string[] = [];
        let files = 0;
        const db = on.clients.db as unknown as Record<
            string,
            (...args: unknown[]) => unknown
        >;
        const spies = ['read', 'pread', 'write', 'batchWrite'].map((name) => {
            const original = db[name]!.bind(db);
            return vi.spyOn(db, name).mockImplementation((...args) => {
                const text = JSON.stringify(args[0]);
                if (/\bfsentries\b/.test(text)) files++;
                else if (
                    /fsentry_(search|metadata)|background_tasks/.test(text)
                ) {
                    library.push(text);
                }
                return original(...args);
            });
        });
        try {
            await run();
        } finally {
            for (const spy of spies) spy.mockRestore();
        }
        return { library, files };
    };

    it('look for a library once, and make no other call', async () => {
        const off = await setupTestServer();
        try {
            const [user, offUser] = [await makeUser(), await makeUser(off)];
            const without = await callsDuring(off, () =>
                exercise(offUser, off),
            );
            expect(without.library).toEqual([]);

            const calls = await callsDuring(server, () =>
                exercise(user, server),
            );
            expect(calls.files).toBe(without.files);
            // Provisioning the account may have looked already.
            expect(calls.library.length).toBeLessThanOrEqual(1);
            expect(
                calls.library.every((sql) => sql.includes('search_libraries')),
            ).toBe(true);
        } finally {
            await off.shutdown();
        }
    });

    it('make no call at all for an owner off the list', async () => {
        const user = await makeLibrary();
        onlyFor([]);
        const { library } = await callsDuring(server, () =>
            exercise(user, server),
        );
        expect(library).toEqual([]);
    });
});

describe('a library', () => {
    it('is built from the files already there', async () => {
        const user = await makeUser();
        const entry = await write(user, `${user.home}/Documents/Old/Beach.jpg`);
        await write(user, `${user.home}/Trash/gone.txt`);
        const { fileSearch } = server.services;
        expect(await fileSearch.hasLibrary(user.id)).toBe(false);
        expect(await fileSearch.prepareSearch([user.id])).toEqual({
            indexing: true,
        });
        await runTasks();
        expect(await fileSearch.prepareSearch([user.id])).toEqual({
            indexing: false,
        });
        expect(await find(user, 'beach')).toEqual(['Beach.jpg']);
        expect(await find(user, 'image', 'kind')).toEqual(['Beach.jpg']);
        expect(await find(user, 'gone')).toEqual([]);
        const folder = await entryAt(`${user.home}/Documents/Old`);
        expect(await docOf(entry)).toMatchObject({
            user_id: user.id,
            parent_id: folder.id,
            name_key: 'beach.jpg',
            words: ' beach jpg ',
        });
    });

    it('is built across pages', async () => {
        const user = await makeUser();
        for (let i = 0; i < 5; i++) {
            await write(user, `${user.home}/Documents/page${i}.txt`);
        }
        const pageSize = FileSearchService.COMPARE_PAGE;
        FileSearchService.COMPARE_PAGE = 2;
        try {
            await server.services.fileSearch.ensureLibrary(user.id);
            await runTasks();
        } finally {
            FileSearchService.COMPARE_PAGE = pageSize;
        }
        expect(await find(user, 'page')).toHaveLength(5);
    });

    it('gives entries without a stored path one', async () => {
        const user = await makeUser();
        const folder = `${user.home}/Documents/early`;
        const entry = await write(user, `${folder}/first.txt`);
        const ids = [entry.id, (await entryAt(folder)).id];
        await server.clients.db.write(
            'UPDATE `fsentries` SET `path` = NULL WHERE `id` IN (?, ?)',
            ids,
        );
        const { fsEntry } = server.stores;
        await fsEntry.invalidateEntryCacheByUuid(entry.uuid);
        await server.services.fileSearch.ensureLibrary(user.id);
        await runTasks();
        const rows = await server.clients.db.read(
            'SELECT `path` FROM `fsentries` WHERE `id` IN (?, ?) ORDER BY `path`',
            ids,
        );
        expect(rows).toEqual([
            { path: folder },
            { path: `${folder}/first.txt` },
        ]);
    });

    it('gives those a path too that a folder run indexed first', async () => {
        const user = await makeUser();
        const folder = `${user.home}/Documents/first`;
        const entry = await write(user, `${folder}/old.txt`);
        await server.clients.db.write(
            'UPDATE `fsentries` SET `path` = NULL WHERE `id` = ?',
            [entry.id],
        );
        await server.stores.fsEntry.invalidateEntryCacheByUuid(entry.uuid);
        const { fileSearch } = server.services;
        await fileSearch.ensureLibrary(user.id);
        await fileSearch.queueSubtree(await entryAt(folder));
        await server.services.backgroundTasks.sweep('fileSearch.subtree');
        expect(await docOf(entry)).toBeDefined();
        await runTasks();
        const rows = await server.clients.db.read(
            'SELECT `path` FROM `fsentries` WHERE `id` = ?',
            [entry.id],
        );
        expect(rows).toEqual([{ path: `${folder}/old.txt` }]);
    });
});

describe('changes', () => {
    it('to a file are indexed', async () => {
        const user = await makeLibrary();
        const path = `${user.home}/Documents/notes.txt`;
        await write(user, path);
        await finds(user, 'notes', ['notes.txt']);

        const entry = await write(user, path, 'longer');
        await eventually(async () =>
            expect((await docOf(entry))?.size).toBe(6),
        );

        const renamed = await server.services.fs.rename(
            user.id,
            entry,
            'Café.txt',
        );
        await finds(user, 'cafe', ['Café.txt']);
        expect(await find(user, 'notes')).toEqual([]);

        await set(renamed, { title: 'Menu', rating: 5, tags: ['Blue Sky'] });
        expect(await find(user, 'menu')).toEqual(['Café.txt']);
        expect(await find(user, 'sky')).toEqual(['Café.txt']);
        expect(await find(user, 'blue sky', 'tags')).toEqual(['Café.txt']);
        await set(renamed, { tags: null });
        expect(await find(user, 'sky')).toEqual([]);

        await server.services.fs.remove(user.id, { entry: renamed });
        expect(await docOf(renamed)).toBeUndefined();
        expect(await find(user, 'menu')).toEqual([]);
    });

    it("index a file's own fields under their names", async () => {
        const user = await makeLibrary();
        const entry = await write(user, `${user.home}/Documents/own.jpg`);
        await embed(entry, { fields: { department: 'Marine Biology' } });
        await finds(user, 'marine', ['own.jpg']);
        expect(await find(user, 'marine biology', 'department')).toEqual([
            'own.jpg',
        ]);
    });

    it('never index a position', async () => {
        const user = await makeLibrary();
        const entry = await write(user, `${user.home}/Documents/gps.jpg`);
        await embed(entry, {
            fields: { city: 'Oslo' },
            gps: { latitude: 59.9, longitude: 10.7 },
        });
        await finds(user, 'oslo', ['gps.jpg']);
        expect(String((await docOf(entry))!.words)).toBe(' gps jpg oslo ');
    });

    it('to a trashed folder take its contents out, and back', async () => {
        const user = await makeLibrary();
        await write(user, `${user.home}/Documents/trip/deep/Fjord.jpg`);
        await finds(user, 'fjord', ['Fjord.jpg']);
        const trash = await entryAt(`${user.home}/Trash`);
        const trashed = await server.services.fs.move(user.id, {
            source: await entryAt(`${user.home}/Documents/trip`),
            destinationParent: trash,
        });
        await eventually(async () => {
            await runTasks();
            expect(await find(user, 'fjord')).toEqual([]);
        });
        expect(await find(user, 'trip')).toEqual([]);

        await server.services.fs.move(user.id, {
            source: trashed,
            destinationParent: await entryAt(`${user.home}/Documents`),
        });
        await eventually(async () => {
            await runDelayedTasks();
            expect(await find(user, 'fjord')).toEqual(['Fjord.jpg']);
        });
    });

    it('to a folder again and again share a run that starts after them', async () => {
        const user = await makeLibrary();
        const { fileSearch, fs } = server.services;
        await write(user, `${user.home}/Documents/busy/inside.txt`);
        await finds(user, 'inside', ['inside.txt']);
        const queue = vi.spyOn(fileSearch, 'queueSubtree');
        const queued = async (count: number) => {
            await eventually(async () =>
                expect(queue).toHaveBeenCalledTimes(count),
            );
            await Promise.all(queue.mock.results.map(({ value }) => value));
        };
        const walkSubtree = fs.walkSubtree.bind(fs);
        const walked = Promise.withResolvers<void>();
        const released = Promise.withResolvers<void>();
        const walks = vi
            .spyOn(fs, 'walkSubtree')
            .mockImplementationOnce(async (...args) => {
                await walkSubtree(...args);
                walked.resolve();
                await released.promise;
            });
        let folder = await entryAt(`${user.home}/Documents/busy`);
        folder = await fs.rename(user.id, folder, 'busy 0');
        await queued(1);
        const first = runTasks();
        await walked.promise;
        for (let i = 1; i <= 5; i++) {
            folder = await fs.rename(user.id, folder, `busy ${i}`);
        }
        await fs.move(user.id, {
            source: folder,
            destinationParent: await entryAt(`${user.home}/Trash`),
        });
        await queued(7);
        released.resolve();
        await first;
        expect(walks).toHaveBeenCalledTimes(1);
        expect(await find(user, 'inside')).toEqual(['inside.txt']);

        await runDelayedTasks();
        expect(await find(user, 'inside')).toEqual([]);
        // One more if a minute ended in between.
        expect(walks.mock.calls.length).toBeLessThanOrEqual(3);
    });

    it('to a folder only bring the dates of its contents along', async () => {
        const user = await makeLibrary();
        const folder = `${user.home}/Documents/plain`;
        const file = await write(user, `${folder}/a.jpg`);
        await finds(user, 'plain', ['plain']);
        const back = Math.floor(Date.now() / 1000) - 1000;
        const backdate = async () => {
            await server.clients.db.write(
                'UPDATE `fsentries` SET `modified` = ? WHERE `id` = ?',
                [back, file.id],
            );
            await server.services.fileSearch.reindex([file.id]);
            expect((await docOf(file))!.modified).toBe(back);
        };
        const rewritten = vi.spyOn(server.stores.fileSearch, 'replaceDocs');
        const expectDateOnly = async () => {
            await eventually(async () => {
                await runDelayedTasks();
                expect((await docOf(file))!.modified).toBeGreaterThan(back);
            });
            const ids = rewritten.mock.calls.flatMap(([docs]) =>
                docs.map((doc) => doc.entryId),
            );
            expect(ids).not.toContain(file.id);
        };

        await backdate();
        const renamed = await server.services.fs.rename(
            user.id,
            await entryAt(folder),
            'renamed',
        );
        await expectDateOnly();
        expect(await find(user, 'renamed')).toEqual(['renamed']);

        await backdate();
        const pictures = await entryAt(`${user.home}/Pictures`);
        await server.services.fs.move(user.id, {
            source: renamed,
            destinationParent: pictures,
        });
        await expectDateOnly();
        expect((await docOf(renamed))!.parent_id).toBe(pictures.id);
    });

    it('to the owner move the whole folder to their index', async () => {
        const [from, to] = [await makeLibrary(), await makeUser()];
        await write(from, `${from.home}/Documents/gift/Card.txt`);
        await finds(from, 'card', ['Card.txt']);
        const gift = await entryAt(`${from.home}/Documents/gift`);
        const received = await server.services.fs.move(from.id, {
            source: gift,
            destinationParent: await entryAt(`${to.home}/Documents`),
        });
        expect(received.userId).toBe(to.id);
        await eventually(async () => {
            await runTasks();
            expect(await find(from, 'card')).toEqual([]);
        });
        // Theirs to index once they have a library.
        expect(await find(to, 'card')).toEqual([]);
        await server.services.fileSearch.ensureLibrary(to.id);
        await runTasks();
        expect(await find(to, 'card')).toEqual(['Card.txt']);
    });

    it('to an owner off the list only take the folder out', async () => {
        const [from, to] = [await makeLibrary(), await makeLibrary()];
        await write(from, `${from.home}/Documents/gift/Card.txt`);
        await finds(from, 'card', ['Card.txt']);
        onlyFor([from.id]);
        await server.services.fs.move(from.id, {
            source: await entryAt(`${from.home}/Documents/gift`),
            destinationParent: await entryAt(`${to.home}/Documents`),
        });
        await eventually(async () => {
            await runTasks();
            expect(await find(from, 'card')).toEqual([]);
        });
        expect(await find(to, 'card')).toEqual([]);
    });

    it('wait for an owner off the list, whose index stays as it was', async () => {
        const user = await makeLibrary();
        const before = await write(user, `${user.home}/Documents/Before.txt`);
        await finds(user, 'before', ['Before.txt']);

        onlyFor([]);
        await write(user, `${user.home}/Documents/After.txt`);
        const { fileSearch } = server.services;
        await fileSearch.ensureLibrary(user.id);
        // Work queued earlier that only gets its turn now.
        await fileSearch.queueSubtree(await entryAt(user.home));
        await server.services.backgroundTasks.invoke(
            'fileSearch.library',
            String(user.id),
            { userId: user.id },
        );
        const compare = vi.spyOn(server.stores.fileSearch, 'compareOwned');
        await runTasks();
        expect(compare).not.toHaveBeenCalled();
        expect(await docOf(before)).toBeDefined();
        expect(await find(user, 'after')).toEqual([]);

        onlyFor([user.id]);
        await setChecked(user, 0);
        await fileSearch.prepareSearch([user.id]);
        await runTasks();
        await finds(user, 'after', ['After.txt']);
    });

    describe('taken up where their owner is off the list', () => {
        /** The tasks waiting, with the time until their next run. */
        const waiting = async () => {
            const now = await databaseNow(server);
            return (
                await server.clients.db.read(
                    'SELECT * FROM `background_tasks` WHERE `kind` LIKE ? ORDER BY `kind`',
                    ['fileSearch.%'],
                )
            ).map((row) => ({
                kind: String(row.kind),
                attempts: Number(row.attempts),
                isPutOff: Boolean(JSON.parse(String(row.state))?.putOffSince),
                waitMs: Number(row.next_attempt_at) - now,
            }));
        };
        /** A folder moved without its contents being indexed, and a check due. */
        const leaveWork = async (user: TestUser) => {
            await write(user, `${user.home}/Documents/kept/Note.txt`);
            await finds(user, 'note', ['Note.txt']);
            await server.clients.db.write(
                'DELETE FROM `fsentry_search_docs` WHERE `user_id` = ?',
                [user.id],
            );
            onlyFor([]);
            await server.services.fileSearch.queueSubtree(
                await entryAt(`${user.home}/Documents/kept`),
            );
            await server.services.backgroundTasks.invoke(
                'fileSearch.library',
                String(user.id),
                { userId: user.id },
            );
        };

        beforeEach(async () => {
            vi.spyOn(console, 'warn').mockReturnValue();
            await runDelayedTasks();
        });

        it('wait for a server where the owner is on it', async () => {
            const user = await makeLibrary();
            await leaveWork(user);
            await runTasks();
            const once = await waiting();
            expect(once).toMatchObject([
                { kind: 'fileSearch.library', isPutOff: true, attempts: 0 },
                { kind: 'fileSearch.subtree', isPutOff: true, attempts: 0 },
            ]);
            await runDelayedTasks();
            const twice = await waiting();
            expect(twice).toHaveLength(2);
            expect(twice[0]!.waitMs).toBeGreaterThan(1.5 * once[0]!.waitMs);

            onlyFor([user.id]);
            const compare = vi.spyOn(server.stores.fileSearch, 'compareOwned');
            await server.services.backgroundTasks.cancel(
                'fileSearch.library',
                String(user.id),
            );
            await runDelayedTasks();
            expect(compare).not.toHaveBeenCalled();
            expect(await find(user, 'note')).toEqual(['Note.txt']);
            expect(await waiting()).toEqual([]);
        });

        it('are moved up by a search where the owner is on it', async () => {
            const user = await makeLibrary();
            await leaveWork(user);
            await runTasks();
            onlyFor([user.id]);
            await setChecked(user, 0);
            await server.services.fileSearch.prepareSearch([user.id]);
            const before = Date.now();
            await runTasks();
            expect(await find(user, 'note')).toEqual(['Note.txt']);
            const [row] = await server.clients.db.read(
                'SELECT `checked_at` FROM `fsentry_search_libraries` WHERE `user_id` = ?',
                [user.id],
            );
            expect(Number(row!.checked_at)).toBeGreaterThanOrEqual(before);
        });

        it('end when the owner stays off it', async () => {
            const user = await makeLibrary();
            await leaveWork(user);
            await runTasks();
            const walk = vi.spyOn(server.services.fs, 'walkSubtree');
            const dayMs = 24 * 60 * 60_000;
            await passTaskTime(server, { ms: 6 * dayMs });
            await runTasks();
            expect(await waiting()).toHaveLength(2);
            await passTaskTime(server, { ms: dayMs });
            await runTasks();
            expect(await waiting()).toEqual([]);
            expect(walk).not.toHaveBeenCalled();
        });

        it('end at once when the owner never had a library', async () => {
            const user = await makeUser();
            onlyFor([]);
            await server.services.fileSearch.queueSubtree(
                await entryAt(`${user.home}/Documents`),
            );
            await runTasks();
            expect(await waiting()).toEqual([]);
        });
    });

    it('by a copy carry the metadata over', async () => {
        const user = await makeLibrary();
        const source = await write(user, `${user.home}/Documents/set/One.jpg`);
        await set(source, { creator: 'Ann Lee' });
        await server.services.fs.copy(user.id, {
            source: await entryAt(`${user.home}/Documents/set`),
            destinationParent: await entryAt(`${user.home}/Pictures`),
        });
        await finds(user, 'ann lee', ['One.jpg', 'One.jpg'], 'creator');
    });

    it('by a copy make its owner a library if there is metadata', async () => {
        const [user, other] = [await makeLibrary(), await makeUser()];
        const source = await write(user, `${user.home}/Documents/plain.jpg`);
        // Read, and nothing found.
        await embed(source, { fields: {} });
        const copy = async (newName: string) =>
            server.services.fs.copy(other.id, {
                source,
                destinationParent: await entryAt(`${other.home}/Pictures`),
                newName,
            });
        const isLibrary = async () =>
            (
                await server.stores.fileSearch.getLibraries([other.id], {
                    primary: true,
                })
            ).has(other.id);
        const looked = vi.spyOn(server.stores.fileMetadata, 'holdsAny');
        await copy('one.jpg');
        await eventually(async () => expect(looked).toHaveBeenCalled());
        expect(await looked.mock.results[0]!.value).toBe(false);
        expect(await isLibrary()).toBe(false);

        await set(source, { creator: 'Ann Lee' });
        await copy('two.jpg');
        await eventually(async () => expect(await isLibrary()).toBe(true));
    });
});

describe('a search', () => {
    it('reads all libraries at once, and starts each missing one once', async () => {
        const users = [await makeLibrary(), await makeUser(), await makeUser()];
        const owners = users.map((user) => user.id);
        const { backgroundTasks, fileSearch } = server.services;
        const reads = vi.spyOn(server.stores.fileSearch, 'getLibraries');
        const invoke = vi.spyOn(backgroundTasks, 'invoke').mockResolvedValue();
        for (let i = 1; i <= 2; i++) {
            expect(await fileSearch.prepareSearch(owners)).toEqual({
                indexing: true,
            });
            expect(reads).toHaveBeenCalledTimes(i);
        }
        expect(invoke.mock.calls.map(([, subject]) => subject).sort()).toEqual(
            owners.slice(1).map(String).sort(),
        );
    });

    it('leaves owners off the list alone', async () => {
        const user = await makeUser();
        onlyFor([]);
        const { fileSearch } = server.services;
        expect(await fileSearch.prepareSearch([user.id])).toEqual({
            indexing: false,
        });
        expect(await checksQueued(user)).toBe(0);
        expect(
            await server.stores.fileSearch.getLibraries([user.id], {
                primary: true,
            }),
        ).toEqual(new Map());
    });
});

describe('the check', () => {
    it('leaves alone what is in Trash and not indexed', async () => {
        const user = await makeLibrary();
        const { fileSearch, fs } = server.services;
        const box = await write(user, `${user.home}/Documents/box/in.txt`);
        await finds(user, 'in', ['in.txt']);
        const trash = await entryAt(`${user.home}/Trash`);
        const gone = await write(user, `${user.home}/Documents/gone.txt`);
        await fs.move(user.id, { source: gone, destinationParent: trash });
        await finds(user, 'gone', []);
        await runTasks();

        const reindex = vi.spyOn(fileSearch, 'reindex');
        const check = async () => {
            reindex.mockClear();
            await setChecked(user, 0);
            await server.services.backgroundTasks.invoke(
                'fileSearch.library',
                randomUUID(),
                { userId: user.id },
            );
            await runTasks();
            return reindex.mock.calls.flatMap(([ids]) => ids);
        };
        expect(await check()).toEqual([]);

        // One that is still indexed there is taken out.
        const missed = vi.spyOn(fileSearch, 'noteMoved').mockReturnValue();
        await fs.move(user.id, { source: box, destinationParent: trash });
        missed.mockRestore();
        expect(await find(user, 'in')).toEqual(['in.txt']);
        expect(await check()).toEqual([box.id]);
        expect(await find(user, 'in')).toEqual([]);
        expect(await check()).toEqual([]);
    });

    it('heals what upkeep missed', async () => {
        const user = await makeLibrary();
        const { fileSearch, fs } = server.services;
        await write(user, `${user.home}/Documents/box/stale.txt`);
        const kept = await write(user, `${user.home}/Documents/kept.txt`);
        await finds(user, 'stale', ['stale.txt']);
        await finds(user, 'kept', ['kept.txt']);

        const missed = [
            vi.spyOn(fileSearch, 'noteChanged').mockReturnValue(),
            vi.spyOn(fileSearch, 'noteMoved').mockReturnValue(),
        ];
        await write(user, `${user.home}/Documents/unseen.txt`);
        await fs.rename(user.id, kept, 'other.txt');
        await fs.move(user.id, {
            source: await entryAt(`${user.home}/Documents/box`),
            destinationParent: await entryAt(`${user.home}/Trash`),
        });
        for (const spy of missed) spy.mockRestore();
        expect(await find(user, 'unseen')).toEqual([]);

        // Not due yet.
        await fileSearch.prepareSearch([user.id]);
        expect(await checksQueued(user)).toBe(0);
        await setChecked(user, Date.now() - 2 * 60 * 60_000);
        expect(await fileSearch.prepareSearch([user.id])).toEqual({
            indexing: false,
        });
        await runTasks();
        await runTasks();
        expect(await find(user, 'unseen')).toEqual(['unseen.txt']);
        expect(await find(user, 'other')).toEqual(['other.txt']);
        expect(await find(user, 'kept')).toEqual([]);
        expect(await find(user, 'stale')).toEqual([]);
    });

    it('takes out what went to someone else, going on where it stopped', async () => {
        const [from, to] = [await makeLibrary(), await makeUser()];
        const store = server.stores.fileSearch;
        for (let i = 0; i < 16; i++) {
            await write(from, `${from.home}/Documents/gift/card${i}.txt`);
        }
        await eventually(async () =>
            expect(await find(from, 'card')).toHaveLength(16),
        );
        const upkeep = vi
            .spyOn(server.services.fileSearch, 'noteMoved')
            .mockReturnValue();
        await server.services.fs.move(from.id, {
            source: await entryAt(`${from.home}/Documents/gift`),
            destinationParent: await entryAt(`${to.home}/Documents`),
        });
        upkeep.mockRestore();

        vi.spyOn(console, 'error').mockReturnValue();
        const compared = vi.spyOn(store, 'compareOwned');
        const listIndexed = store.listIndexed.bind(store);
        const listed = vi
            .spyOn(store, 'listIndexed')
            .mockImplementation(async (...args) => {
                if (listed.mock.calls.length === 13) throw new Error('down');
                return listIndexed(...args);
            });
        const afterIds = (spy: { mock: { calls: unknown[][] } }) =>
            spy.mock.calls.map(
                ([, page]) => (page as { afterId: number }).afterId,
            );
        const pageSize = FileSearchService.COMPARE_PAGE;
        FileSearchService.COMPARE_PAGE = 1;
        try {
            await setChecked(from, 0);
            await server.services.fileSearch.prepareSearch([from.id]);
            await runTasks();
            expect(listed).toHaveBeenCalledTimes(13);
            expect(await find(from, 'card')).not.toEqual([]);
            const before = {
                compared: afterIds(compared),
                listed: afterIds(listed),
            };
            compared.mockClear();
            await runDelayedTasks();
            // What was compared is not gone through again.
            expect(afterIds(compared)).toEqual([before.compared.at(-1)]);
            // Saved every ten pages.
            expect(afterIds(listed)[13]).toBe(before.listed[10]);
        } finally {
            FileSearchService.COMPARE_PAGE = pageSize;
        }
        expect(await find(from, 'card')).toEqual([]);
        expect(await checksQueued(from)).toBe(0);
    });

    it('takes over when a file never settles', async () => {
        const user = await makeLibrary();
        vi.spyOn(console, 'warn').mockReturnValue();
        vi.spyOn(server.stores.fileSearch, 'replaceDocs').mockResolvedValue();
        await write(user, `${user.home}/Documents/busy.txt`);
        await eventually(async () => expect(await checksQueued(user)).toBe(1));
    });

    it('takes over when taking a file out never settles', async () => {
        const user = await makeLibrary();
        const source = await write(user, `${user.home}/Documents/leaving.txt`);
        await finds(user, 'leaving', ['leaving.txt']);
        vi.spyOn(console, 'warn').mockReturnValue();
        vi.spyOn(server.stores.fileSearch, 'replaceDocs').mockResolvedValue();
        await server.services.fs.move(user.id, {
            source,
            destinationParent: await entryAt(`${user.home}/Trash`),
        });
        await eventually(async () => expect(await checksQueued(user)).toBe(1));
    });

    it('takes over when indexing a change keeps failing', async () => {
        const user = await makeLibrary();
        vi.spyOn(console, 'warn').mockReturnValue();
        const replace = vi
            .spyOn(server.stores.fileSearch, 'replaceDocs')
            .mockRejectedValue(new Error('down'));
        await write(user, `${user.home}/Documents/late.txt`);
        await eventually(async () => expect(await checksQueued(user)).toBe(1));
        expect(replace).toHaveBeenCalledTimes(3);
    });

    it.each(['noteChanged', 'indexNow'] as const)(
        'is not needed when %s fails once',
        async (index) => {
            const user = await makeLibrary();
            const { fileSearch } = server.services;
            vi.spyOn(console, 'warn').mockReturnValue();
            const missed = vi
                .spyOn(fileSearch, 'noteChanged')
                .mockReturnValue();
            const entry = await write(user, `${user.home}/Documents/late.txt`);
            missed.mockRestore();
            vi.spyOn(
                server.stores.fileSearch,
                'replaceDocs',
            ).mockRejectedValueOnce(new Error('down'));
            if (index === 'indexNow') await fileSearch.indexNow([entry]);
            else fileSearch.noteChanged(user.id, [entry]);
            await finds(user, 'late', ['late.txt']);
            expect(await checksQueued(user)).toBe(0);
        },
    );

    it('is queued for several owners at a time, but not for all', async () => {
        const user = await makeLibrary();
        const { backgroundTasks, fileSearch } = server.services;
        const entry = await entryAt(`${user.home}/Documents`);
        vi.spyOn(console, 'warn').mockReturnValue();
        vi.spyOn(fileSearch, 'reindex').mockRejectedValue(new Error('down'));
        let [active, most] = [0, 0];
        const invoke = vi
            .spyOn(backgroundTasks, 'invoke')
            .mockImplementation(async () => {
                most = Math.max(most, ++active);
                await new Promise((resolve) => setTimeout(resolve, 5));
                active--;
            });
        // Owners that don't exist, so nothing else is queued for them.
        fileSearch.noteChanged(
            user.id,
            Array.from({ length: 30 }, (_, i) => ({
                ...entry,
                id: 1e9 + i,
                userId: 1e9 + i,
            })),
        );
        await eventually(async () => expect(invoke).toHaveBeenCalledTimes(30));
        expect(most).toBe(8);
    });

    it('is made again for what fails while one is running', async () => {
        const user = await makeLibrary();
        const { fileSearch } = server.services;
        const store = server.stores.fileSearch;
        vi.spyOn(console, 'warn').mockReturnValue();
        const compareOwned = store.compareOwned.bind(store);
        vi.spyOn(store, 'compareOwned').mockImplementationOnce(
            async (...args) => {
                const page = await compareOwned(...args);
                const upkeep = vi
                    .spyOn(fileSearch, 'noteChanged')
                    .mockReturnValue();
                const entry = await write(
                    user,
                    `${user.home}/Documents/during.txt`,
                );
                const replace = vi
                    .spyOn(store, 'replaceDocs')
                    .mockRejectedValue(new Error('down'));
                await fileSearch.indexNow([entry]);
                // The one running, and the one asked for.
                await eventually(async () =>
                    expect(await checksQueued(user)).toBe(2),
                );
                replace.mockRestore();
                upkeep.mockRestore();
                return page;
            },
        );
        await setChecked(user, 0);
        await fileSearch.prepareSearch([user.id]);
        await runTasks();
        expect(await find(user, 'during')).toEqual([]);
        await runDelayedTasks();
        expect(await find(user, 'during')).toEqual(['during.txt']);
        expect(await checksQueued(user)).toBe(0);
    });

    it.each([
        ['words', 'x'.repeat(15_000), 0],
        ['labels', '', 15],
    ])(
        'writes much text in %s in several transactions',
        async (_what, words, labels) => {
            const user = await makeLibrary();
            const entry = await write(user, `${user.home}/Documents/long.txt`);
            await finds(user, 'long', ['long.txt']);
            const written: number[] = [];
            const batchWrite = vi
                .spyOn(server.clients.db, 'batchWrite')
                .mockImplementation(async (entries) => {
                    const text = JSON.stringify(entries);
                    if (text.includes('INSERT INTO `fsentry_search_docs`')) {
                        written.push(text.length);
                    }
                    return [];
                });
            try {
                await server.stores.fileSearch.replaceDocs(
                    Array.from({ length: 60 }, (_, i) => ({
                        entryId: entry.id + i,
                        userId: user.id,
                        parentId: entry.id,
                        isDir: false,
                        modified: 1,
                        size: 1,
                        nameKey: 'long.txt',
                        words,
                        revision: 0,
                        digest: '',
                        terms: Array.from({ length: labels }, (_, term) => ({
                            field: 'note',
                            value: String(term),
                            label: 'X'.repeat(1000),
                        })),
                    })),
                    [],
                );
            } finally {
                batchWrite.mockRestore();
            }
            expect(written).toHaveLength(2);
            expect(Math.max(...written)).toBeLessThan(550_000);
        },
    );

    it('leaves a later one standing when it ends after it', async () => {
        const user = await makeLibrary();
        const { backgroundTasks } = server.services;
        const store = server.stores.fileSearch;
        const queue = (name: string) =>
            backgroundTasks.invoke('fileSearch.library', `${user.id}.${name}`, {
                userId: user.id,
            });
        const checkedAt = async () =>
            (await store.getLibraries([user.id], { primary: true })).get(
                user.id,
            )!.checkedAt!;
        const started = Promise.withResolvers<void>();
        const released = Promise.withResolvers<void>();
        const compareOwned = store.compareOwned.bind(store);
        vi.spyOn(store, 'compareOwned').mockImplementationOnce(
            async (...args) => {
                started.resolve();
                await released.promise;
                return compareOwned(...args);
            },
        );
        await queue('earlier');
        // Ends without waiting for the check it started.
        await backgroundTasks.sweep('fileSearch.library', { budgetMs: 20 });
        await started.promise;
        await new Promise((resolve) => setTimeout(resolve, 5));
        const between = Date.now();
        await queue('later');
        const rest = runTasks();
        await eventually(async () =>
            expect(await checkedAt()).toBeGreaterThanOrEqual(between),
        );
        const later = await checkedAt();
        released.resolve();
        await rest;
        expect(await checksQueued(user)).toBe(0);
        expect(await checkedAt()).toBe(later);
    });
});

describe('a server started later', () => {
    let dir: string;
    const servers: PuterServer[] = [];
    const boot = async (metadata: boolean): Promise<PuterServer> => {
        const started = await setupTestServer({
            database: {
                engine: 'sqlite',
                inMemory: false,
                path: join(dir, 'puter.sqlite'),
            },
            fileLibrary: { metadata },
        } as IConfig);
        servers.push(started);
        return started;
    };
    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'puter-file-search-'));
    });
    afterAll(async () => {
        for (const started of servers) await started.shutdown();
        rmSync(dir, { recursive: true, force: true });
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('finds what changed while metadata was off', async () => {
        const earlier = await boot(true);
        const user = await makeUser(earlier);
        const docs = `${user.home}/Documents`;
        const kept = await write(user, `${docs}/kept.txt`, 'x', earlier);
        const search = async (on: PuterServer) => {
            const answer = await on.services.fileSearch.prepareSearch([
                user.id,
            ]);
            const checks = await checksQueued(user, on);
            await runTasks(on);
            return { ...answer, checks };
        };
        expect(await search(earlier)).toEqual({ indexing: true, checks: 1 });
        expect(await search(earlier)).toEqual({ indexing: false, checks: 0 });

        const off = await boot(false);
        await write(user, `${docs}/added.txt`, 'x', off);
        await off.services.fs.rename(user.id, kept, 'renamed.txt');
        const later = await boot(true);
        const found = async (name: string) =>
            (await find(user, name, undefined, later)).length;
        expect(await found('added')).toBe(0);

        // The first search after it checks once, for every server.
        expect(await search(later)).toEqual({ indexing: false, checks: 1 });
        expect(await found('added')).toBe(1);
        expect(await found('renamed')).toBe(1);
        expect(await found('kept')).toBe(0);
        expect(await search(earlier)).toEqual({ indexing: false, checks: 0 });

        // What a server from before still took is found once they are all gone.
        await write(user, `${docs}/meanwhile.txt`, 'x', off);
        const pass = (minutes: number) =>
            vi.useFakeTimers({
                toFake: ['Date'],
                now: Date.now() + minutes * 60_000,
            });
        pass(5);
        expect(await search(later)).toEqual({ indexing: false, checks: 0 });
        pass(6);
        expect(await search(later)).toEqual({ indexing: false, checks: 1 });
        expect(await found('meanwhile')).toBe(1);
        expect(await search(later)).toEqual({ indexing: false, checks: 0 });

        // Long enough without a check to say that some may be missing.
        pass(25 * 60);
        expect(await search(later)).toEqual({ indexing: true, checks: 1 });
        expect(await search(later)).toEqual({ indexing: false, checks: 0 });
    }, 60_000);
});

describe('the check for unread photos', () => {
    const scanned: string[] = [];
    beforeAll(() => {
        server.services.backgroundTasks.register(FILE_METADATA_SCAN_TASK, {
            run: async (payload) => {
                scanned.push((payload as FileMetadataScanPayload).rootUid);
            },
        });
    });

    const HOUR_S = 60 * 60;
    const lastModified = (entry: FSEntry, secondsAgo: number) =>
        server.clients.db.write(
            'UPDATE `fsentries` SET `modified` = ? WHERE `id` = ?',
            [Math.floor(Date.now() / 1000) - secondsAgo, entry.id],
        );
    /** What a check asks to be read when the last one was two hours ago. */
    const check = async (user: TestUser): Promise<string[]> => {
        // The scan its first build asked for.
        await runTasks();
        scanned.length = 0;
        await setChecked(user, Date.now() - 2 * HOUR_S * 1000);
        await server.services.fileSearch.prepareSearch([user.id]);
        await runTasks();
        await runTasks();
        return scanned.toSorted();
    };

    it('asks for those whose bytes changed since the last check', async () => {
        const user = await makeLibrary();
        const at = (name: string) => `${user.home}/Documents/${name}`;
        const read = { fields: { width: 1 } };
        const current = await write(user, at('current.jpg'));
        await embed(current, read);
        const moved = await write(user, at('moved.jpg'));
        await embed(moved, read);
        await server.services.fs.rename(user.id, moved, 'renamed.jpg');
        const replaced = await write(user, at('replaced.jpg'));
        await embed(replaced, read);
        await write(user, at('replaced.jpg'), 'other bytes');
        await set(replaced, { title: 'Set later' });
        const unread = await write(user, at('unread.PNG'));
        const other = await write(user, at('notes.txt'));
        const failing = await write(user, at('failing.jpg'));
        await embed(failing, read);
        const changed = [current, moved, replaced, unread, other, failing];
        for (const entry of changed) await lastModified(entry, HOUR_S);
        const before = await write(user, at('before.jpg'));
        await lastModified(before, 3 * HOUR_S);
        // Whatever reads new files may be about to.
        await write(user, at('just-now.jpg'));

        const { s3Object } = server.stores;
        const headETag = s3Object.headObjectETag.bind(s3Object);
        vi.spyOn(s3Object, 'headObjectETag').mockImplementation(
            async (bucket, key, region) => {
                if (key === failing.uuid) throw new Error('down');
                return headETag(bucket, key, region);
            },
        );
        expect(await check(user)).toEqual(
            [replaced.uuid, unread.uuid, failing.uuid].sort(),
        );
        scanned.length = 0;
        await server.services.backgroundTasks.invoke(
            'fileSearch.library',
            String(user.id),
            { userId: user.id },
        );
        await runTasks();
        await runTasks();
        expect(scanned).toEqual([]);
    });
});
