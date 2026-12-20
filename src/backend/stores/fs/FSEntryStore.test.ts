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

import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
    AbstractDatabaseClient,
    type WriteResult,
} from '../../clients/database/DatabaseClient.js';
import { HttpError } from '../../core/http/HttpError.js';
import { configContainer } from '../../exports.js';
import { PuterServer } from '../../server.js';
import { setupTestServer } from '../../testUtil.js';
import type { IConfig } from '../../types';
import { decodeCursor, encodeCursor } from '../../util/pagination.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';
import type { FSEntry, FSEntryCreateInput } from './FSEntry.js';
import { ENTRY_BROADCAST_CAP, FSEntryStore } from './FSEntryStore.js';
import {
    toPendingUploadSession,
    PENDING_UPLOAD_SESSION_RETENTION_SECONDS,
    toPendingUploadSessionRecordExpirySeconds,
    toPendingUploadSessionKey,
    toPendingUploadSessionPartition,
} from './pendingUploadSessionHelpers.js';

describe('FSEntryStore', () => {
    it('quotes camelCase storage allowance aliases for Postgres', async () => {
        const queries: string[] = [];
        const config: IConfig = {
            port: 0,
            extensions: [],
            is_storage_limited: true,
            storage_capacity: 1000,
        };
        const clients = {
            db: {
                quoteIdentifier: (identifier: string) => `"${identifier}"`,
                read: async (query: string) => {
                    queries.push(query);
                    return query.includes('SUM(size)')
                        ? [{ totalUsage: 321 }]
                        : [];
                },
            },
            event: {
                emitAndWaitConcurrently: async () => undefined,
            },
        };
        const stores = {
            user: {
                getById: async () => ({ id: 42, uuid: 'u', free_storage: 654 }),
            },
        };
        const store = new FSEntryStore(
            config,
            clients as ConstructorParameters<typeof FSEntryStore>[1],
            stores as unknown as ConstructorParameters<typeof FSEntryStore>[2],
        );

        await expect(store.getUserStorageAllowance(42)).resolves.toEqual({
            curr: 321,
            max: 654,
        });
        expect(queries).toEqual([
            `SELECT COALESCE(SUM(size), 0) AS "totalUsage" FROM fsentries WHERE user_id = ? AND (path IS NULL OR path NOT LIKE ? ESCAPE '!')`,
        ]);
    });
});

// ── Integration harness ─────────────────────────────────────────────
//
// The store's interesting behaviour is SQL-shaped: keyset pagination,
// LIKE escaping, INSERT IGNORE recovery, prefix rewrites and the legacy
// NULL-path lineage heal. All of it runs against the real in-memory
// database booted by `setupTestServer()`; fixtures are inserted as rows,
// never by stubbing the store's own methods.

let server: PuterServer;
let store: FSEntryStore;

beforeAll(async () => {
    server = await setupTestServer();
    store = server.stores.fsEntry as FSEntryStore;
});

afterAll(async () => {
    await server?.shutdown();
});

interface StoreUser {
    userId: number;
    username: string;
    home: string;
}

const makeUser = async (): Promise<StoreUser> => {
    const username = `fse-${Math.random().toString(36).slice(2, 10)}`;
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
    return { userId: created.id, username, home: `/${username}` };
};

const createFile = async (
    user: StoreUser,
    path: string,
    over: Partial<FSEntryCreateInput> = {},
): Promise<FSEntry> =>
    store.createEntry({
        userId: user.userId,
        uuid: uuidv4(),
        path,
        size: 1,
        contentType: 'text/plain',
        bucket: 'puter-local',
        bucketRegion: 'us-west-2',
        ...over,
    });

const caught = async (run: () => Promise<unknown>): Promise<HttpError> => {
    const error = await run().then(
        () => null,
        (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(HttpError);
    return error as HttpError;
};

/** Drop the `path` column, the legacy state the lineage heal exists for. */
const blankPath = async (uuid: string): Promise<void> => {
    await server.clients.db.write(
        'UPDATE fsentries SET path = NULL WHERE uuid = ?',
        [uuid],
    );
    await store.invalidateEntryCacheByUuid(uuid);
    await server.clients.redis.flushall?.();
};

const pathOf = async (uuid: string): Promise<string | null> => {
    const rows = (await server.clients.db.read(
        'SELECT path FROM fsentries WHERE uuid = ?',
        [uuid],
    )) as Array<{ path: string | null }>;
    return rows[0]?.path ?? null;
};

type CacheUpdate = { cacheKey: string[]; data?: unknown };

/** The `outer.cacheUpdate` payloads emitted, for peer regions, during `run`. */
const captureCacheUpdates = async (
    run: () => Promise<unknown>,
): Promise<CacheUpdate[]> => {
    const seen: CacheUpdate[] = [];
    const listener = (_key: string, data: CacheUpdate) => {
        seen.push(data);
    };
    server.clients.event.on('outer.cacheUpdate', listener);
    try {
        await run();
    } finally {
        server.clients.event.off('outer.cacheUpdate', listener);
    }
    return seen;
};

const entryCacheKeys = (entry: FSEntry): string[] => [
    `prodfsv2:fsentry:id:${entry.id}`,
    `prodfsv2:fsentry:uuid:${entry.uuid}`,
    `prodfsv2:fsentry:path:any:${entry.path}`,
];

describe('FSEntryStore path normalization', () => {
    it('rejects an empty or traversing path everywhere it normalizes', async () => {
        const user = await makeUser();

        for (const path of ['   ', '/a/../b']) {
            const error = await caught(() => store.getEntryByPath(path));
            expect(error.statusCode).toBe(400);
        }

        await expect(
            store.getEntryByPath(`${user.home}/`),
        ).resolves.toMatchObject({ path: user.home });
    });
});

describe('FSEntryStore subdomain aggregation', () => {
    it('splits hosting subdomains from worker subdomains and builds addresses', async () => {
        const user = await makeUser();
        const dir = await store.createNonFileEntry({
            userId: user.userId,
            parent: (await store.getEntryByPath(user.home))!,
            name: 'site',
            kind: 'directory',
        });

        for (const subdomain of ['my-site', 'workers.puter.my-worker']) {
            await server.clients.db.write(
                'INSERT INTO subdomains (uuid, subdomain, user_id, root_dir_id) VALUES (?, ?, ?, ?)',
                [uuidv4(), subdomain, user.userId, dir.id],
            );
        }
        await store.invalidateEntryCacheByUuid(dir.uuid);

        const protocol = configContainer.protocol ?? 'https';
        const siteDomain =
            configContainer.static_hosting_domain ?? 'puter.site';

        const refreshed = (await store.getEntryByUuid(dir.uuid))!;
        expect(refreshed.subdomains).toEqual([
            {
                uuid: expect.any(String),
                subdomain: 'my-site',
                address: `${protocol}://my-site.${siteDomain}`,
            },
        ]);
        // Worker rows keep their `workers.puter.` prefix in the row but are
        // advertised on the worker domain under the bare name.
        expect(refreshed.workers).toEqual([
            {
                uuid: expect.any(String),
                subdomain: 'workers.puter.my-worker',
                address: `${protocol}://my-worker.puter.work`,
            },
        ]);
        expect(refreshed.hasWebsite).toBe(true);
    });

    it('reports no website for an entry with no subdomain rows', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/plain.txt`);
        expect(file.subdomains).toEqual([]);
        expect(file.workers).toEqual([]);
        expect(file.hasWebsite).toBe(false);
    });
});

describe('FSEntryStore cache invalidation', () => {
    it('invalidates every key of an entry addressed by uuid or id', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/cache.txt`);
        const keys = [
            `prodfsv2:fsentry:id:${file.id}`,
            `prodfsv2:fsentry:uuid:${file.uuid}`,
            `prodfsv2:fsentry:path:any:${file.path}`,
        ];

        for (const [label, invalidate] of [
            ['uuid', () => store.invalidateEntryCacheByUuid(file.uuid)],
            ['id', () => store.invalidateEntryCacheById(file.id)],
        ] as Array<[string, () => Promise<void>]>) {
            // Warm the cache, then invalidate through this addressing mode.
            await store.getEntryByUuid(file.uuid);
            await invalidate();
            const remaining = await Promise.all(
                keys.map((key) => server.clients.redis.get(key)),
            );
            expect(remaining, label).toEqual([null, null, null]);
        }
    });

    it('drops the old path key of an entry cached before a move', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/moved.txt`);
        await store.getEntryByUuid(file.uuid);
        await server.clients.db.write(
            'UPDATE fsentries SET path = ?, name = ? WHERE id = ?',
            [`${user.home}/Documents/renamed.txt`, 'renamed.txt', file.id],
        );

        await store.invalidateEntryCacheById(file.id);

        await expect(
            server.clients.redis.get(`prodfsv2:fsentry:path:any:${file.path}`),
        ).resolves.toBeNull();
    });

    it('falls back to the cached copy to find the keys of a deleted entry', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/gone.txt`);
        await store.getEntryByUuid(file.uuid);
        await server.clients.db.write('DELETE FROM fsentries WHERE id = ?', [
            file.id,
        ]);

        await store.invalidateEntryCacheByUuid(file.uuid);
        await expect(
            server.clients.redis.get(`prodfsv2:fsentry:path:any:${file.path}`),
        ).resolves.toBeNull();

        // Same for the id-addressed variant, from a re-warmed cache.
        await server.clients.redis.setex(
            `prodfsv2:fsentry:id:${file.id}`,
            60,
            JSON.stringify(file),
        );
        await store.invalidateEntryCacheById(file.id);
        await expect(
            server.clients.redis.get(`prodfsv2:fsentry:id:${file.id}`),
        ).resolves.toBeNull();
    });

    it('ignores invalidation calls with no usable identifier', async () => {
        await expect(
            store.invalidateEntryCacheByUuid(''),
        ).resolves.toBeUndefined();
        await expect(
            store.invalidateEntryCacheByUuid(null as unknown as string),
        ).resolves.toBeUndefined();
        await expect(
            store.invalidateEntryCacheById(Number.NaN),
        ).resolves.toBeUndefined();
        await expect(
            store.invalidateEntryCacheById('7' as unknown as number),
        ).resolves.toBeUndefined();
    });

    it('clears the uuid key for an entry that was never cached or stored', async () => {
        const uuid = uuidv4();
        await expect(
            store.invalidateEntryCacheByUuid(uuid),
        ).resolves.toBeUndefined();
        await expect(
            store.invalidateEntryCacheById(-1),
        ).resolves.toBeUndefined();
    });

    it('tells peer regions to drop a deleted entry', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/pd.txt`);

        const updates = await captureCacheUpdates(() =>
            store.deleteEntry(file),
        );

        expect(updates.flatMap((u) => u.cacheKey)).toEqual(
            expect.arrayContaining(entryCacheKeys(file)),
        );
    });

    it('tells peer regions to drop both paths of a moved entry', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/pm.txt`);
        const newPath = `${user.home}/Documents/pm-moved.txt`;

        const updates = await captureCacheUpdates(() =>
            store.updateEntry(file.uuid, {
                name: 'pm-moved.txt',
                path: newPath,
            }),
        );

        expect(updates.flatMap((u) => u.cacheKey)).toEqual(
            expect.arrayContaining([
                ...entryCacheKeys(file),
                `prodfsv2:fsentry:path:any:${newPath}`,
            ]),
        );
    });

    it('drops every key of each descendant a prefix rewrite moves, here and in peer regions', async () => {
        const user = await makeUser();
        const oldDir = `${user.home}/Documents/pr-old`;
        const newDir = `${user.home}/Documents/pr-new`;
        await store.ensureDirectoriesForUserWithCreated(user.userId, [
            { path: `${oldDir}/inner`, createPaths: true },
        ]);
        const dir = (await store.getEntryByPath(oldDir))!;
        const inner = (await store.getEntryByPath(`${oldDir}/inner`))!;
        const file = await createFile(user, `${oldDir}/inner/f.txt`);
        await store.getEntryByUuid(file.uuid);

        // The order FSService renames in: the directory, then what's below.
        await store.updateEntry(dir.uuid, { name: 'pr-new', path: newDir });
        const updates = await captureCacheUpdates(() =>
            store.updatePathPrefixForUser(user.userId, oldDir, newDir),
        );

        expect(updates.flatMap((u) => u.cacheKey)).toEqual(
            expect.arrayContaining([
                ...entryCacheKeys(inner),
                ...entryCacheKeys(file),
            ]),
        );
        await expect(store.getEntryByPath(file.path)).resolves.toBeNull();
        await expect(
            store.getEntryByPath(`${oldDir}/inner`),
        ).resolves.toBeNull();
        expect((await store.getEntryByUuid(file.uuid))?.path).toBe(
            `${newDir}/inner/f.txt`,
        );
        expect((await store.getEntryById(inner.id))?.path).toBe(
            `${newDir}/inner`,
        );
    });

    it('drops the old keys of the descendants of a renamed home', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/hr.txt`);
        await store.getEntryByUuid(file.uuid);
        const newName = `${user.username}-hr`;

        await store.renameUserHome(user.userId, newName);

        await expect(store.getEntryByPath(file.path)).resolves.toBeNull();
        expect((await store.getEntryByUuid(file.uuid))?.path).toBe(
            `/${newName}/Documents/hr.txt`,
        );
    });

    it('tells peer regions to drop an overwritten file', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/po.txt`);

        const updates = await captureCacheUpdates(() =>
            store.batchCreateEntries([
                {
                    userId: user.userId,
                    uuid: file.uuid,
                    path: file.path,
                    size: 7,
                    overwrite: true,
                    bucket: 'puter-local',
                    bucketRegion: 'us-west-2',
                },
            ]),
        );

        expect(updates.flatMap((u) => u.cacheKey)).toEqual(
            expect.arrayContaining(entryCacheKeys(file)),
        );
    });

    it('sends a batch delete to peers as one update, not one per entry', async () => {
        const user = await makeUser();
        const entries = [
            await createFile(user, `${user.home}/Documents/pb1.txt`),
            await createFile(user, `${user.home}/Documents/pb2.txt`),
            await createFile(user, `${user.home}/Documents/pb3.txt`),
        ];

        const updates = await captureCacheUpdates(() =>
            store.deleteEntries(entries),
        );

        expect(updates).toHaveLength(1);
        expect(updates[0]!.cacheKey).toEqual(
            expect.arrayContaining(entries.flatMap(entryCacheKeys)),
        );
    });

    it('stops a peer serving its copy once it applies the broadcast', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/pa.txt`);
        const cached = await store.getEntryByUuid(file.uuid);

        const updates = await captureCacheUpdates(() =>
            store.deleteEntry(file),
        );

        // Stand in for the peer: its Redis still holds what it cached before
        // the delete, so its reads keep finding the entry.
        for (const key of entryCacheKeys(file)) {
            await server.clients.redis.setex(key, 60, JSON.stringify(cached));
        }
        await expect(store.getEntryByPath(file.path)).resolves.not.toBeNull();

        for (const update of updates) {
            await server.clients.event.emitAndWait(
                'outer.cacheUpdate',
                update,
                { from_outside: true },
            );
        }

        await expect(store.getEntryByPath(file.path)).resolves.toBeNull();
        await expect(store.getEntryByUuid(file.uuid)).resolves.toBeNull();
        await expect(store.getEntryById(file.id)).resolves.toBeNull();
    });
});

describe('FSEntryStore broadcast budget', () => {
    // Its own store, so spending the budget can't starve the shared store's
    // broadcasts that other tests assert on.
    const budgetedStore = (outboundFlushMs?: number): FSEntryStore =>
        new FSEntryStore(
            {
                ...(configContainer as IConfig),
                broadcast: { outbound_flush_ms: outboundFlushMs },
            },
            server.clients as ConstructorParameters<typeof FSEntryStore>[1],
            server.stores as ConstructorParameters<typeof FSEntryStore>[2],
        );

    /** `count` files in a fresh directory, each cached under all its keys. */
    const cachedFiles = async (count: number): Promise<FSEntry[]> => {
        const user = await makeUser();
        const dir = `${user.home}/bulk-${uuidv4()}`;
        const entries = await store.batchCreateEntries(
            Array.from({ length: count }, (_, i) => ({
                userId: user.userId,
                uuid: uuidv4(),
                path: `${dir}/f${i}`,
                size: 1,
                bucket: 'puter-local',
                bucketRegion: 'us-west-2',
            })),
        );
        await store.getEntriesByIds(entries.map((entry) => entry.id));
        return entries;
    };

    const cachedKeyCount = async (entries: FSEntry[]): Promise<number> => {
        const values = await server.clients.redis.mget(
            entries.flatMap(entryCacheKeys),
        );
        return values.filter((value) => value !== null).length;
    };

    const broadcastEntryCount = (updates: CacheUpdate[]): number =>
        updates
            .flatMap((update) => update.cacheKey)
            .filter((key) => key.startsWith('prodfsv2:fsentry:uuid:')).length;

    it('broadcasts at most the cap in one window and invalidates the rest locally', async () => {
        const entries = await cachedFiles(ENTRY_BROADCAST_CAP + 50);
        expect(await cachedKeyCount(entries)).toBe(entries.length * 3);
        const budgeted = budgetedStore();

        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            const updates = await captureCacheUpdates(() =>
                budgeted.deleteEntries(entries),
            );
            expect(broadcastEntryCount(updates)).toBe(ENTRY_BROADCAST_CAP);
        } finally {
            vi.useRealTimers();
        }
        expect(await cachedKeyCount(entries)).toBe(0);
    });

    it('caps a delete that arrives page by page, warning once', async () => {
        const entries = await cachedFiles(ENTRY_BROADCAST_CAP + 50);
        const budgeted = budgetedStore();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            const updates = await captureCacheUpdates(async () => {
                for (let i = 0; i < entries.length; i += 150) {
                    await budgeted.deleteEntries(entries.slice(i, i + 150));
                }
            });
            expect(broadcastEntryCount(updates)).toBe(ENTRY_BROADCAST_CAP);
            const capWarnings = warn.mock.calls.filter(([message]) =>
                String(message).startsWith('[FSEntryStore]'),
            );
            expect(capWarnings).toHaveLength(1);
        } finally {
            vi.useRealTimers();
            warn.mockRestore();
        }
        expect(await cachedKeyCount(entries)).toBe(0);
    });

    it('starts a fresh budget once the configured flush window passes', async () => {
        const entries = await cachedFiles(ENTRY_BROADCAST_CAP + 6);
        const spend = entries.slice(0, ENTRY_BROADCAST_CAP);
        const late = entries.slice(ENTRY_BROADCAST_CAP, -3);
        const next = entries.slice(-3);
        const budgeted = budgetedStore(5_000);

        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            const start = Date.now();
            const spent = await captureCacheUpdates(() =>
                budgeted.deleteEntries(spend),
            );
            expect(broadcastEntryCount(spent)).toBe(ENTRY_BROADCAST_CAP);

            vi.setSystemTime(start + 4_999);
            const capped = await captureCacheUpdates(() =>
                budgeted.deleteEntries(late),
            );
            expect(broadcastEntryCount(capped)).toBe(0);
            expect(await cachedKeyCount(late)).toBe(0);

            vi.setSystemTime(start + 5_000);
            const fresh = await captureCacheUpdates(() =>
                budgeted.deleteEntries(next),
            );
            expect(fresh.flatMap((update) => update.cacheKey)).toEqual(
                expect.arrayContaining(next.flatMap(entryCacheKeys)),
            );
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('FSEntryStore legacy NULL-path healing', () => {
    it('resolves and backfills a path-less row looked up by path', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/heal.txt`);
        await blankPath(file.uuid);

        const resolved = await store.getEntryByPath(
            `${user.home}/Documents/heal.txt`,
        );

        expect(resolved?.uuid).toBe(file.uuid);
        expect(resolved?.path).toBe(`${user.home}/Documents/heal.txt`);
        await expect(pathOf(file.uuid)).resolves.toBe(
            `${user.home}/Documents/heal.txt`,
        );
    });

    /**
     * Holds each path-lineage read for a tick so overlapping lookups show up,
     * and fails the ones `failures` names (by last segment) after their delay.
     */
    const watchLineageReads = (
        failures: Record<string, { error: Error; delayMs: number }> = {},
    ) => {
        const db = server.clients.db;
        const originalRead = (Object.getPrototypeOf(db) as typeof db).read;
        const stats = { inFlight: 0, peak: 0, calls: 0 };
        const spy = vi
            .spyOn(db, 'read')
            .mockImplementation(async (sql: string, params?: unknown[]) => {
                if (!sql.includes('segments(depth, name)')) {
                    return originalRead.call(db, sql, params);
                }
                stats.calls++;
                stats.inFlight++;
                stats.peak = Math.max(stats.peak, stats.inFlight);
                const failure = failures[String((params ?? []).at(-1))];
                try {
                    await new Promise((resolve) =>
                        setTimeout(resolve, failure?.delayMs ?? 5),
                    );
                    if (failure) throw failure.error;
                    return await originalRead.call(db, sql, params);
                } finally {
                    stats.inFlight--;
                }
            });
        return { stats, spy };
    };

    it('runs the lineage lookups of a batch concurrently, resolving each path', async () => {
        const user = await makeUser();
        const healed = await Promise.all(
            [1, 2, 3].map((i) =>
                createFile(user, `${user.home}/Documents/lineage-${i}.txt`),
            ),
        );
        for (const file of healed) await blankPath(file.uuid);
        const absent = [1, 2, 3].map(
            (i) => `${user.home}/Documents/fresh-${i}.txt`,
        );
        const paths = [...healed.map((file) => file.path), ...absent];

        const { stats, spy } = watchLineageReads();
        let entries: (FSEntry | null)[];
        try {
            entries = await store.getEntriesByPathsForUser(user.userId, paths, {
                skipCache: true,
            });
        } finally {
            spy.mockRestore();
        }

        expect(stats.calls).toBe(paths.length);
        expect(stats.peak).toBeGreaterThan(1);
        expect(entries.map((entry) => entry?.uuid ?? null)).toEqual([
            ...healed.map((file) => file.uuid),
            null,
            null,
            null,
        ]);
        for (const file of healed) {
            await expect(pathOf(file.uuid)).resolves.toBe(file.path);
        }
    });

    it('surfaces the failure of the earliest path, whichever fails first', async () => {
        const user = await makeUser();
        const paths = ['a', 'b', 'c', 'd'].map(
            (name) => `${user.home}/Documents/${name}.txt`,
        );
        const { spy } = watchLineageReads({
            'b.txt': { error: new Error('b failed'), delayMs: 30 },
            'd.txt': { error: new Error('d failed'), delayMs: 1 },
        });
        try {
            await expect(
                store.getEntriesByPathsForUser(user.userId, paths, {
                    skipCache: true,
                }),
            ).rejects.toThrow('b failed');
        } finally {
            spy.mockRestore();
        }
    });

    it('skips the lineage walk when asked to', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/nolin.txt`);
        await blankPath(file.uuid);

        const { stats, spy } = watchLineageReads();
        try {
            await expect(
                store.getEntryByPath(file.path, { lineage: false }),
            ).resolves.toBeNull();
            await expect(
                store.getEntryByPath(file.path, {
                    lineage: false,
                    useTryHardRead: true,
                }),
            ).resolves.toBeNull();
        } finally {
            spy.mockRestore();
        }
        expect(stats.calls).toBe(0);
        await expect(pathOf(file.uuid)).resolves.toBeNull();

        // A row that stores its path is found either way.
        const stored = await createFile(user, `${user.home}/Documents/lin.txt`);
        await expect(
            store.getEntryByPath(stored.path, { lineage: false }),
        ).resolves.toMatchObject({ uuid: stored.uuid });
    });

    it('walks the lineage up to 500 segments and skips it past that', async () => {
        const user = await makeUser();
        const depthOfHome = user.home.split('/').filter(Boolean).length;
        const pathWithSegments = (segments: number) =>
            `${user.home}${'/d'.repeat(segments - depthOfHome)}`;

        const { stats, spy } = watchLineageReads();
        try {
            await expect(store.getEntryByPath(pathWithSegments(500))).resolves.toBeNull();
            expect(stats.calls).toBe(1);
            await expect(store.getEntryByPath(pathWithSegments(501))).resolves.toBeNull();
            expect(stats.calls).toBe(1);
        } finally {
            spy.mockRestore();
        }
    });

    it('returns null when a path segment cannot be resolved', async () => {
        const user = await makeUser();
        await expect(
            store.getEntryByPath(`${user.home}/Documents/nowhere/deep.txt`),
        ).resolves.toBeNull();
    });

    it('heals upward from a uuid or id lookup', async () => {
        const user = await makeUser();
        const byUuid = await createFile(user, `${user.home}/Documents/up1.txt`);
        const byId = await createFile(user, `${user.home}/Documents/up2.txt`);
        await blankPath(byUuid.uuid);
        await blankPath(byId.uuid);

        await expect(store.getEntryByUuid(byUuid.uuid)).resolves.toMatchObject({
            path: `${user.home}/Documents/up1.txt`,
        });
        await expect(store.getEntryById(byId.id)).resolves.toMatchObject({
            path: `${user.home}/Documents/up2.txt`,
        });
    });

    /** Serves `uuid`'s row from before the backfill to every replica read. */
    const lagReplicaFor = async (uuid: string) => {
        const db = server.clients.db;
        const originalRead = (Object.getPrototypeOf(db) as typeof db).read;
        const primary = vi
            .spyOn(db, 'pread')
            .mockImplementation(async (sql: string, params?: unknown[]) =>
                originalRead.call(db, sql, params),
            );
        const [stale] = (await originalRead.call(
            db,
            `SELECT * FROM fsentries WHERE uuid = ?`,
            [uuid],
        )) as Array<Record<string, unknown>>;
        const replica = vi
            .spyOn(db, 'read')
            .mockImplementation(async (sql: string, params?: unknown[]) => {
                const rows = (await originalRead.call(db, sql, params)) as
                    unknown[] | undefined;
                if (!Array.isArray(rows)) return rows;
                return rows.map((row) => {
                    const r = row as Record<string, unknown>;
                    if (r.uuid !== uuid) return row;
                    const lagged = { ...r };
                    for (const key of Object.keys(r)) {
                        if (key in stale) lagged[key] = stale[key];
                    }
                    return lagged;
                });
            });
        return {
            mockRestore: () => {
                replica.mockRestore();
                primary.mockRestore();
            },
        };
    };

    it.each([
        ['path', (folder: FSEntry) => store.getEntryByPath(folder.path)],
        ['uuid', (folder: FSEntry) => store.getEntryByUuid(folder.uuid)],
    ])(
        'gives an entry healed by %s its written path while the replica lags',
        async (_route, lookup) => {
            const user = await makeUser();
            await createFile(user, `${user.home}/Documents/lagged/keep.txt`);
            const folder = (await store.getEntryByPath(
                `${user.home}/Documents/lagged`,
            ))!;
            await blankPath(folder.uuid);

            const spy = await lagReplicaFor(folder.uuid);
            await server.clients.db.write(
                'UPDATE fsentries SET layout = ? WHERE uuid = ?',
                ['list', folder.uuid],
            );
            try {
                await expect(lookup(folder)).resolves.toMatchObject({
                    uuid: folder.uuid,
                    path: folder.path,
                    layout: 'list',
                });
            } finally {
                spy.mockRestore();
            }
            await expect(pathOf(folder.uuid)).resolves.toBe(folder.path);
        },
    );

    it('misses a path whose row has moved by the time it is healed', async () => {
        const user = await makeUser();
        await createFile(user, `${user.home}/Documents/gone/keep.txt`);
        const folder = (await store.getEntryByPath(
            `${user.home}/Documents/gone`,
        ))!;
        const desktop = (await store.getEntryByPath(`${user.home}/Desktop`))!;
        await blankPath(folder.uuid);

        const moved = `${user.home}/Desktop/gone`;
        const db = server.clients.db;
        const originalRead = (Object.getPrototypeOf(db) as typeof db).read;
        const spy = vi
            .spyOn(db, 'read')
            .mockImplementation(async (sql: string, params?: unknown[]) => {
                const rows = await originalRead.call(db, sql, params);
                if (sql.includes('segments(depth, name)')) {
                    await db.write(
                        'UPDATE fsentries SET path = ?, parent_uid = ?, parent_id = ? WHERE uuid = ?',
                        [moved, desktop.uuid, desktop.id, folder.uuid],
                    );
                }
                return rows;
            });
        try {
            await expect(
                store.getEntryByPath(`${user.home}/Documents/gone`),
            ).resolves.toBeNull();
        } finally {
            spy.mockRestore();
        }
        await expect(pathOf(folder.uuid)).resolves.toBe(moved);
        await expect(
            server.clients.redis.get(`prodfsv2:fsentry:uuid:${folder.uuid}`),
        ).resolves.toBeNull();
    });

    it('heals a stored path the parent chain no longer spells, from the primary', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/kept.txt`);
        await blankPath(file.uuid);

        // The replica still has no path; the primary has one its names don't spell.
        const lag = await lagReplicaFor(file.uuid);
        const stale = `${user.home}/Documents/other.txt`;
        await server.clients.db.write(
            'UPDATE fsentries SET path = ? WHERE uuid = ?',
            [stale, file.uuid],
        );
        try {
            await expect(
                store.getEntryByPath(file.path),
            ).resolves.toMatchObject({ uuid: file.uuid, path: file.path });
        } finally {
            lag.mockRestore();
        }
        await expect(pathOf(file.uuid)).resolves.toBe(file.path);
        await expect(store.getEntryByPath(stale)).resolves.toBeNull();
    });

    it('heals the path-less children of a listing a few at a time', async () => {
        const user = await makeUser();
        const dir = `${user.home}/Documents/many`;
        for (let i = 0; i < 25; i++) {
            await createFile(user, `${dir}/f-${i}.txt`);
        }
        const folder = (await store.getEntryByPath(dir))!;
        await server.clients.db.write(
            'UPDATE fsentries SET path = NULL WHERE parent_uid = ?',
            [folder.uuid],
        );
        await server.clients.redis.flushall?.();

        const db = server.clients.db;
        const originalPread = (Object.getPrototypeOf(db) as typeof db).pread;
        const stats = { inFlight: 0, peak: 0 };
        const spy = vi
            .spyOn(db, 'pread')
            .mockImplementation(async (sql: string, params?: unknown[]) => {
                if (!sql.includes('ancestors(')) {
                    return originalPread.call(db, sql, params);
                }
                stats.inFlight++;
                stats.peak = Math.max(stats.peak, stats.inFlight);
                try {
                    await new Promise((resolve) => setTimeout(resolve, 5));
                    return await originalPread.call(db, sql, params);
                } finally {
                    stats.inFlight--;
                }
            });
        let children: FSEntry[];
        try {
            children = await store.listChildren(folder.uuid);
        } finally {
            spy.mockRestore();
        }
        expect(children.map((child) => child.path).sort()).toEqual(
            Array.from({ length: 25 }, (_, i) => `${dir}/f-${i}.txt`).sort(),
        );
        expect(stats.peak).toBeGreaterThan(1);
        expect(stats.peak).toBeLessThanOrEqual(10);
    });

    it('invalidates only the rows a heal fills, under the path it wrote', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/fill.txt`);
        await blankPath(file.uuid);

        const lag = await lagReplicaFor(file.uuid);
        const publish = vi.spyOn(
            store as unknown as {
                publishCacheKeys: (p: { keys: string[] }) => Promise<void>;
            },
            'publishCacheKeys',
        );
        try {
            await store.getEntryByPath(file.path);
            expect(
                publish.mock.calls.flatMap(([params]) => params.keys),
            ).toEqual(entryCacheKeys(file));
        } finally {
            publish.mockRestore();
            lag.mockRestore();
        }
    });

    it('updates only the rows whose path is empty', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/one.txt`);
        await blankPath(file.uuid);

        const write = vi.spyOn(server.clients.db, 'write');
        try {
            await expect(
                store.getEntryByUuid(file.uuid),
            ).resolves.toMatchObject({ path: file.path });
            expect(
                write.mock.calls.filter(([sql]) =>
                    String(sql).includes('UPDATE fsentries SET path'),
                ),
            ).toHaveLength(1);
        } finally {
            write.mockRestore();
        }
    });

    it('stops walking a parent chain that loops back on itself', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/loop.txt`);
        await server.clients.db.write(
            'UPDATE fsentries SET path = NULL, parent_uid = uuid WHERE uuid = ?',
            [file.uuid],
        );
        await server.clients.redis.flushall?.();

        // A cap well past the store's own keeps an unbounded walk from hanging the run.
        const db = server.clients.db;
        const originalPread = (Object.getPrototypeOf(db) as typeof db).pread;
        const walked: number[] = [];
        const spy = vi
            .spyOn(db, 'pread')
            .mockImplementation(async (sql: string, params?: unknown[]) => {
                if (!sql.includes('ancestors(')) {
                    return originalPread.call(db, sql, params);
                }
                const rows = await originalPread.call(
                    db,
                    sql.replace(
                        'ON f.uuid = a.parent_uid',
                        'ON f.uuid = a.parent_uid AND a.depth < 10000',
                    ),
                    params,
                );
                walked.push(rows.length);
                return rows;
            });
        try {
            await expect(
                store.getEntryByUuid(file.uuid),
            ).resolves.toMatchObject({ uuid: file.uuid, path: null });
        } finally {
            spy.mockRestore();
        }
        expect(walked.length).toBeGreaterThan(0);
        expect(Math.max(...walked)).toBeLessThan(10000);
        await expect(pathOf(file.uuid)).resolves.toBeNull();
    });

    describe('when an ancestor is renamed while the heal runs', () => {
        const setup = async () => {
            const user = await makeUser();
            const file = await createFile(
                user,
                `${user.home}/Documents/old/x.txt`,
            );
            const folder = (await store.getEntryByPath(
                `${user.home}/Documents/old`,
            ))!;
            await blankPath(file.uuid);
            const rename = () =>
                server.clients.db.write(
                    'UPDATE fsentries SET name = ?, path = ? WHERE uuid = ?',
                    ['new', `${user.home}/Documents/new`, folder.uuid],
                );
            return { user, file, folder, rename };
        };

        it('misses the old path and writes nothing', async () => {
            const { user, file, rename } = await setup();
            const db = server.clients.db;
            const originalRead = (Object.getPrototypeOf(db) as typeof db).read;
            const spy = vi
                .spyOn(db, 'read')
                .mockImplementation(async (sql: string, params?: unknown[]) => {
                    const rows = await originalRead.call(db, sql, params);
                    if (sql.includes('segments(depth, name)')) {
                        await rename();
                    }
                    return rows;
                });
            try {
                await expect(
                    store.getEntryByPath(`${user.home}/Documents/old/x.txt`),
                ).resolves.toBeNull();
            } finally {
                spy.mockRestore();
            }
            await expect(pathOf(file.uuid)).resolves.toBeNull();
        });

        it('gives a row healed by uuid its current path', async () => {
            const { user, file, folder, rename } = await setup();
            const lag = await lagReplicaFor(folder.uuid);
            await rename();
            try {
                await expect(
                    store.getEntryByUuid(file.uuid),
                ).resolves.toMatchObject({
                    path: `${user.home}/Documents/new/x.txt`,
                });
            } finally {
                lag.mockRestore();
            }
            await expect(pathOf(file.uuid)).resolves.toBe(
                `${user.home}/Documents/new/x.txt`,
            );
        });
    });

    it('keeps a path written by a move that lands before the heal', async () => {
        const user = await makeUser();
        const file = await createFile(
            user,
            `${user.home}/Documents/before.txt`,
        );
        await blankPath(file.uuid);

        const spy = await lagReplicaFor(file.uuid);
        const moved = `${user.home}/Documents/after.txt`;
        await server.clients.db.write(
            'UPDATE fsentries SET path = ?, name = ? WHERE uuid = ?',
            [moved, 'after.txt', file.uuid],
        );
        try {
            await expect(
                store.getEntryByUuid(file.uuid),
            ).resolves.toMatchObject({ path: moved });
        } finally {
            spy.mockRestore();
        }
        await expect(pathOf(file.uuid)).resolves.toBe(moved);
    });

    it('heals a path in which each row is the parent of the next', async () => {
        const user = await makeUser();
        await createFile(user, `${user.home}/Notes/a.txt`);
        const file = await createFile(user, `${user.home}/notes/x.txt`);
        await blankPath(file.uuid);

        // Names match case-insensitively here, as under MySQL's collation.
        const db = server.clients.db;
        const originalRead = (Object.getPrototypeOf(db) as typeof db).read;
        const spy = vi
            .spyOn(db, 'read')
            .mockImplementation(async (sql: string, params?: unknown[]) =>
                originalRead.call(
                    db,
                    sql.includes('segments(depth, name)')
                        ? sql.replaceAll(
                              'f.name = s.name',
                              'f.name = s.name COLLATE NOCASE',
                          )
                        : sql,
                    params,
                ),
            );
        try {
            // The folder spelled as asked is the one walked, and it has no x.txt.
            await expect(
                store.getEntryByPath(`${user.home}/Notes/x.txt`),
            ).resolves.toBeNull();
            await expect(pathOf(file.uuid)).resolves.toBeNull();

            await expect(
                store.getEntryByPath(`${user.home}/notes/x.txt`),
            ).resolves.toMatchObject({
                uuid: file.uuid,
                path: `${user.home}/notes/x.txt`,
            });
        } finally {
            spy.mockRestore();
        }
        await expect(pathOf(file.uuid)).resolves.toBe(
            `${user.home}/notes/x.txt`,
        );
    });

    it('leaves an entry alone when its ancestor chain is broken', async () => {
        const user = await makeUser();
        const orphan = await createFile(
            user,
            `${user.home}/Documents/orphan.txt`,
        );
        await server.clients.db.write(
            'UPDATE fsentries SET path = NULL, parent_uid = ? WHERE uuid = ?',
            ['does-not-exist', orphan.uuid],
        );
        await server.clients.redis.flushall?.();

        await expect(store.getEntryByUuid(orphan.uuid)).resolves.toMatchObject({
            uuid: orphan.uuid,
            path: null,
        });
        await expect(
            server.clients.redis.get(`prodfsv2:fsentry:uuid:${orphan.uuid}`),
        ).resolves.toBeNull();

        const listed = await store.listChildren('does-not-exist');
        expect(
            listed.find((entry) => entry.uuid === orphan.uuid),
        ).toMatchObject({ path: null });
        await expect(
            server.clients.redis.get(`prodfsv2:fsentry:uuid:${orphan.uuid}`),
        ).resolves.toBeNull();

        await store.updateEntryThumbnailByUuid(orphan.uuid, 'thumb');
        await expect(
            server.clients.redis.get(`prodfsv2:fsentry:uuid:${orphan.uuid}`),
        ).resolves.toBeNull();
    });

    it('heals path-less rows surfaced by a batched id lookup and by search', async () => {
        const user = await makeUser();
        const file = await createFile(
            user,
            `${user.home}/Documents/batch-heal.txt`,
        );
        await blankPath(file.uuid);

        const byIds = await store.getEntriesByIds([file.id, file.id]);
        expect(byIds.get(file.id)?.path).toBe(
            `${user.home}/Documents/batch-heal.txt`,
        );

        await blankPath(file.uuid);
        const found = await store.searchByNameForUser(
            user.userId,
            'batch-heal',
        );
        expect(found[0]?.path).toBe(`${user.home}/Documents/batch-heal.txt`);
    });
});

describe('FSEntryStore batched lookups', () => {
    it('dedupes ids, drops non-numeric ones and omits misses', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/ids.txt`);

        await expect(store.getEntriesByIds([])).resolves.toEqual(new Map());
        await expect(
            store.getEntriesByIds(null as unknown as number[]),
        ).resolves.toEqual(new Map());
        await expect(
            store.getEntriesByIds(['x' as unknown as number]),
        ).resolves.toEqual(new Map());

        const result = await store.getEntriesByIds([
            file.id,
            file.id,
            9_999_999,
        ]);
        expect([...result.keys()]).toEqual([file.id]);

        // A second call is served from the warm cache.
        const cached = await store.getEntriesByIds([file.id]);
        expect(cached.get(file.id)?.uuid).toBe(file.uuid);
    });

    it('maps paths to entries and skips unknown ones', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/p1.txt`);

        await expect(store.getEntriesByPaths([])).resolves.toEqual(new Map());

        const result = await store.getEntriesByPaths([
            `${user.home}/Documents/p1.txt`,
            `${user.home}/Documents/p1.txt`,
            `${user.home}/Documents/absent.txt`,
        ]);
        expect([...result.keys()]).toEqual([`${user.home}/Documents/p1.txt`]);
        expect(result.get(`${user.home}/Documents/p1.txt`)?.uuid).toBe(
            file.uuid,
        );

        // Warm-cache path.
        const again = await store.getEntriesByPaths([
            `${user.home}/Documents/p1.txt`,
        ]);
        expect(again.size).toBe(1);
    });

    it('reads a warm batch from the cache in one round trip', async () => {
        const user = await makeUser();
        const files = await Promise.all(
            [1, 2, 3, 4].map((n) =>
                createFile(user, `${user.home}/Documents/warm-${n}.txt`),
            ),
        );
        await store.getEntriesByIds(files.map((f) => f.id));
        await store.getEntriesByPaths(files.map((f) => f.path));

        const redis = server.clients.redis;
        const get = vi.spyOn(redis, 'get');
        const pipeline = vi.spyOn(redis, 'pipeline');
        const read = vi.spyOn(server.clients.db, 'read');
        try {
            const byId = await store.getEntriesByIds(files.map((f) => f.id));
            const byPath = await store.getEntriesByPaths(
                files.map((f) => f.path),
            );
            expect(byId.size).toBe(files.length);
            expect(byPath.size).toBe(files.length);
            expect(get).not.toHaveBeenCalled();
            expect(pipeline).toHaveBeenCalledTimes(2);
            expect(read).not.toHaveBeenCalled();
        } finally {
            get.mockRestore();
            pipeline.mockRestore();
            read.mockRestore();
        }
    });

    it('hides entries outside the caller namespace unless crossNamespace is set', async () => {
        const owner = await makeUser();
        const other = await makeUser();
        const file = await createFile(owner, `${owner.home}/Documents/ns.txt`);

        const [ownView] = await store.getEntriesByPathsForUser(owner.userId, [
            file.path,
        ]);
        expect(ownView?.uuid).toBe(file.uuid);

        const [foreignView] = await store.getEntriesByPathsForUser(
            other.userId,
            [file.path],
        );
        expect(foreignView).toBeNull();

        const [crossView] = await store.getEntriesByPathsForUser(
            other.userId,
            [file.path],
            { crossNamespace: true },
        );
        expect(crossView?.uuid).toBe(file.uuid);
    });

    it('returns null for every path when the caller user does not exist', async () => {
        const owner = await makeUser();
        const file = await createFile(owner, `${owner.home}/Documents/nx.txt`);

        const [view] = await store.getEntriesByPathsForUser(9_999_999, [
            file.path,
        ]);
        expect(view).toBeNull();
    });
});

describe('FSEntryStore directory resolution', () => {
    it('creates a missing chain only when asked, and reports what it created', async () => {
        const user = await makeUser();

        const missing = await caught(() =>
            store.resolveParentDirectory(
                user.userId,
                `${user.home}/Documents/a/b`,
                false,
            ),
        );
        expect(missing.statusCode).toBe(404);

        const created = await store.resolveParentDirectory(
            user.userId,
            `${user.home}/Documents/a/b`,
            true,
        );
        expect(created.path).toBe(`${user.home}/Documents/a/b`);
        expect(created.isDir).toBe(true);

        // Second call resolves the existing directory instead of creating it.
        const resolved = await store.resolveParentDirectory(
            user.userId,
            `${user.home}/Documents/a/b`,
            true,
        );
        expect(resolved.uuid).toBe(created.uuid);
    });

    it('refuses to treat a file as a directory', async () => {
        const user = await makeUser();
        await createFile(user, `${user.home}/Documents/afile`);

        const direct = await caught(() =>
            store.resolveParentDirectory(
                user.userId,
                `${user.home}/Documents/afile`,
                true,
            ),
        );
        expect(direct.statusCode).toBe(409);
        expect(direct.message).toContain('Path is not a directory');

        const nested = await caught(() =>
            store.resolveParentDirectory(
                user.userId,
                `${user.home}/Documents/afile/deeper`,
                true,
            ),
        );
        expect(nested.statusCode).toBe(409);
    });

    it('reports the directories a batch had to create, once each', async () => {
        const user = await makeUser();

        const { parentEntries, createdDirectoryEntries } =
            await store.resolveParentDirectoriesBatchWithCreated(user.userId, [
                {
                    parentPath: `${user.home}/Documents/x/y`,
                    createPaths: true,
                },
                {
                    parentPath: `${user.home}/Documents/x/z`,
                    createPaths: true,
                },
            ]);

        expect(parentEntries.map((entry) => entry.path)).toEqual([
            `${user.home}/Documents/x/y`,
            `${user.home}/Documents/x/z`,
        ]);
        expect(
            createdDirectoryEntries.map((entry) => entry.path).sort(),
        ).toEqual([
            `${user.home}/Documents/x`,
            `${user.home}/Documents/x/y`,
            `${user.home}/Documents/x/z`,
        ]);
    });

    it('returns nothing for an empty batch', async () => {
        await expect(
            store.resolveParentDirectoriesBatch(1, []),
        ).resolves.toEqual([]);
        await expect(
            store.ensureDirectoriesForUserWithCreated(1, []),
        ).resolves.toEqual({ entries: [], createdDirectoryEntries: [] });
        await expect(
            store.resolveParentDirectoriesBatchWithCreated(1, []),
        ).resolves.toEqual({ parentEntries: [], createdDirectoryEntries: [] });
    });

    it('fails the batch when a requested parent is absent or is a file', async () => {
        const user = await makeUser();
        await createFile(user, `${user.home}/Documents/blocker`);

        const absent = await caught(() =>
            store.resolveParentDirectoriesBatch(user.userId, [
                {
                    parentPath: `${user.home}/Documents/absent`,
                    createPaths: false,
                },
            ]),
        );
        expect(absent.statusCode).toBe(404);

        const notADir = await caught(() =>
            store.resolveParentDirectoriesBatch(user.userId, [
                {
                    parentPath: `${user.home}/Documents/blocker`,
                    createPaths: false,
                },
            ]),
        );
        expect(notADir.statusCode).toBe(409);
    });

    it('ensures directories and refuses the root path', async () => {
        const user = await makeUser();

        const { entries } = await store.ensureDirectoriesForUserWithCreated(
            user.userId,
            [{ path: `${user.home}/Documents/ens/deep`, createPaths: true }],
        );
        expect(entries[0]?.path).toBe(`${user.home}/Documents/ens/deep`);

        const root = await caught(() =>
            store.ensureDirectoriesForUserWithCreated(user.userId, [
                { path: '/', createPaths: true },
            ]),
        );
        expect(root.statusCode).toBe(400);
        expect(root.message).toBe('Cannot create root directory');
    });

    it('fails when an ensured directory is missing or occupied by a file', async () => {
        const user = await makeUser();
        await createFile(user, `${user.home}/Documents/occupier`);

        const missing = await caught(() =>
            store.ensureDirectoriesForUserWithCreated(user.userId, [
                {
                    path: `${user.home}/Documents/never`,
                    createPaths: false,
                },
            ]),
        );
        expect(missing.statusCode).toBe(404);
        expect(missing.message).toContain('Directory path does not exist');

        const occupied = await caught(() =>
            store.ensureDirectoriesForUserWithCreated(user.userId, [
                {
                    path: `${user.home}/Documents/occupier`,
                    createPaths: false,
                },
            ]),
        );
        expect(occupied.statusCode).toBe(409);
    });
});

describe('FSEntryStore entry creation', () => {
    it('rejects writes at or directly under the root path', async () => {
        const user = await makeUser();

        const root = await caught(() => createFile(user, '/'));
        expect(root.legacyCode).toBe('cannot_write_to_root');

        const topLevel = await caught(() => createFile(user, '/toplevel.txt'));
        expect(topLevel.statusCode).toBe(400);
        expect(topLevel.message).toBe('Cannot write directly under root path');
    });

    it('rejects a negative size', async () => {
        const user = await makeUser();
        const error = await caught(() =>
            createFile(user, `${user.home}/Documents/neg.txt`, { size: -1 }),
        );
        expect(error.statusCode).toBe(400);
        expect(error.message).toContain('Invalid size');
    });

    it('returns nothing for an empty batch', async () => {
        await expect(store.batchCreateEntries([])).resolves.toEqual([]);
    });

    it('rejects a batch that names the same target twice for one user', async () => {
        const user = await makeUser();
        const input = (): FSEntryCreateInput => ({
            userId: user.userId,
            uuid: uuidv4(),
            path: `${user.home}/Documents/twice.txt`,
            size: 1,
            bucket: 'puter-local',
            bucketRegion: 'us-west-2',
        });

        const error = await caught(() =>
            store.batchCreateEntries([input(), input()]),
        );
        expect(error.statusCode).toBe(409);
        expect(error.message).toContain('duplicate target path');
    });

    it('creates entries for several users in one batch', async () => {
        const first = await makeUser();
        const second = await makeUser();

        const entries = await store.batchCreateEntries([
            {
                userId: first.userId,
                uuid: uuidv4(),
                path: `${first.home}/Documents/multi.txt`,
                size: 2,
                bucket: 'puter-local',
                bucketRegion: 'us-west-2',
            },
            {
                userId: second.userId,
                uuid: uuidv4(),
                path: `${second.home}/Documents/multi.txt`,
                size: 3,
                bucket: 'puter-local',
                bucketRegion: 'us-west-2',
            },
        ]);

        expect(entries.map((entry) => entry.userId)).toEqual([
            first.userId,
            second.userId,
        ]);
        expect(entries.map((entry) => entry.size)).toEqual([2, 3]);
    });

    it('overwrites an existing file in place, keeping its row id', async () => {
        const user = await makeUser();
        const original = await createFile(
            user,
            `${user.home}/Documents/ow.txt`,
            { size: 1 },
        );

        const [updated] = await store.batchCreateEntries([
            {
                userId: user.userId,
                uuid: original.uuid,
                path: `${user.home}/Documents/ow.txt`,
                size: 42,
                overwrite: true,
                isPublic: true,
                immutable: true,
                thumbnail: 'data:image/png;base64,AA',
                bucket: 'puter-local',
                bucketRegion: 'us-west-2',
            },
        ]);

        expect(updated?.id).toBe(original.id);
        expect(updated?.size).toBe(42);
        expect(updated?.isPublic).toBe(true);
        expect(updated?.immutable).toBe(true);
        expect(updated?.thumbnail).toBe('data:image/png;base64,AA');
    });

    it('announces the thumbnail an overwrite drops', async () => {
        const user = await makeUser();
        const path = `${user.home}/Documents/ow-thumb.txt`;
        const original = await createFile(user, path, {
            thumbnail: 's3://puter-local/thumbnails/old',
        });
        const kept = await createFile(
            user,
            `${user.home}/Documents/ow-kept.txt`,
            { thumbnail: 's3://puter-local/thumbnails/kept' },
        );
        const bare = await createFile(user, `${user.home}/Documents/ow-bare.txt`);

        const discarded: Array<{ uuid: string; url: string }> = [];
        const listener = (_key: string, data: { uuid: string; url: string }) => {
            discarded.push(data);
        };
        server.clients.event.on('thumbnail.discarded', listener);
        try {
            await store.batchCreateEntries(
                [
                    { entry: original, thumbnail: undefined },
                    { entry: kept, thumbnail: kept.thumbnail! },
                    { entry: bare, thumbnail: undefined },
                ].map(({ entry, thumbnail }) => ({
                    userId: user.userId,
                    uuid: entry.uuid,
                    path: entry.path,
                    size: 2,
                    overwrite: true,
                    thumbnail,
                    bucket: 'puter-local',
                    bucketRegion: 'us-west-2',
                })),
            );
        } finally {
            server.clients.event.off('thumbnail.discarded', listener);
        }

        expect(discarded).toEqual([
            { uuid: original.uuid, url: 's3://puter-local/thumbnails/old' },
        ]);
        await expect(store.getEntryByUuidFromPrimary(original.uuid)).resolves
            .toMatchObject({ thumbnail: null });
    });

    it('leaves the row alone when an overwrite brings a different object key', async () => {
        const user = await makeUser();
        const original = await createFile(
            user,
            `${user.home}/Documents/otherkey.txt`,
            { size: 1 },
        );

        // The bytes for this write sit under a key the row doesn't name, so
        // repointing bucket or size would describe an object that isn't there.
        const returned = await createFile(user, original.path, {
            size: 42,
            overwrite: true,
            bucket: 'elsewhere',
            bucketRegion: 'eu-central-1',
        });

        expect(returned.uuid).toBe(original.uuid);
        await expect(
            store.getEntryByPath(original.path),
        ).resolves.toMatchObject({
            uuid: original.uuid,
            size: 1,
            bucket: 'puter-local',
        });
    });

    it('refuses to clobber an existing entry without overwrite, or a directory with it', async () => {
        const user = await makeUser();
        await createFile(user, `${user.home}/Documents/keep.txt`);
        await store.ensureDirectoriesForUserWithCreated(user.userId, [
            { path: `${user.home}/Documents/keepdir`, createPaths: true },
        ]);

        const noOverwrite = await caught(() =>
            createFile(user, `${user.home}/Documents/keep.txt`),
        );
        expect(noOverwrite.statusCode).toBe(409);
        expect(noOverwrite.legacyCode).toBe('conflict');

        const overDir = await caught(() =>
            createFile(user, `${user.home}/Documents/keepdir`, {
                overwrite: true,
            }),
        );
        expect(overDir.legacyCode).toBe('cannot_overwrite_a_directory');
    });

    it('propagates the underlying failure when an overwrite update fails', async () => {
        const user = await makeUser();
        const existing = await createFile(
            user,
            `${user.home}/Documents/upfail.txt`,
        );

        const db = server.clients.db;
        const originalWrite = (Object.getPrototypeOf(db) as typeof db).write;
        const writeSpy = vi
            .spyOn(db, 'write')
            .mockImplementation(async (sql: string, params?: unknown[]) => {
                if (sql.includes('UPDATE fsentries')) {
                    throw new Error('update rejected');
                }
                return originalWrite.call(db, sql, params);
            });

        await expect(
            createFile(user, `${user.home}/Documents/upfail.txt`, {
                overwrite: true,
                uuid: existing.uuid,
            }),
        ).rejects.toThrow('update rejected');

        writeSpy.mockRestore();
    });

    it('creates a directory, shortcut, symlink and empty file', async () => {
        const user = await makeUser();
        const parent = (await store.getEntryByPath(`${user.home}/Documents`))!;
        const target = await createFile(user, `${user.home}/Documents/t.txt`);

        const directory = await store.createNonFileEntry({
            userId: user.userId,
            parent,
            name: 'nfe-dir',
            kind: 'directory',
            isPublic: false,
            metadata: '{"a":1}',
        });
        expect(directory).toMatchObject({
            isDir: true,
            isPublic: false,
            metadata: '{"a":1}',
            size: 0,
        });

        const shortcut = await store.createNonFileEntry({
            userId: user.userId,
            parent,
            name: 'nfe-shortcut',
            kind: 'shortcut',
            shortcutTo: target.id,
        });
        expect(shortcut).toMatchObject({
            isShortcut: true,
            shortcutTo: target.id,
            isPublic: null,
        });

        const symlink = await store.createNonFileEntry({
            userId: user.userId,
            parent,
            name: 'nfe-symlink',
            kind: 'symlink',
            symlinkPath: target.path,
            immutable: true,
        });
        expect(symlink).toMatchObject({
            isSymlink: true,
            symlinkPath: target.path,
            immutable: true,
        });

        const empty = await store.createNonFileEntry({
            userId: user.userId,
            parent,
            name: 'nfe-empty',
            kind: 'empty-file',
        });
        expect(empty).toMatchObject({
            isDir: false,
            bucket: null,
            size: 0,
        });
    });

    it('places a child of the root parent without doubling the slash', async () => {
        const user = await makeUser();
        const home = (await store.getEntryByPath(user.home))!;
        const child = await store.createNonFileEntry({
            userId: user.userId,
            parent: { ...home, path: '/' },
            name: `root-child-${user.username}`,
            kind: 'directory',
        });
        expect(child.path).toBe(`/root-child-${user.username}`);
    });
});

describe('FSEntryStore.createNonFileEntries', () => {
    it('creates a chain whose parents are earlier inputs with no id yet', async () => {
        const user = await makeUser();
        const home = (await store.getEntryByPath(user.home))!;
        const a = { uuid: uuidv4(), path: `${user.home}/a`, userId: user.userId };
        const b = { uuid: uuidv4(), path: `${user.home}/a/b`, userId: user.userId };

        const created = await store.createNonFileEntries([
            { uuid: a.uuid, parent: home, name: 'a', kind: 'directory' },
            { uuid: b.uuid, parent: a, name: 'b', kind: 'directory' },
            { parent: b, name: 'link', kind: 'shortcut', shortcutTo: home.id },
            { parent: a, name: 'empty.txt', kind: 'empty-file' },
        ]);

        expect(created.map((entry) => entry.path)).toEqual([
            `${user.home}/a`,
            `${user.home}/a/b`,
            `${user.home}/a/b/link`,
            `${user.home}/a/empty.txt`,
        ]);
        const [madeA, madeB, link, empty] = created;
        expect(madeA!.parentId).toBe(home.id);
        expect(madeB!.parentId).toBe(madeA!.id);
        expect(link).toMatchObject({ parentId: madeB!.id, isShortcut: true });
        expect(empty).toMatchObject({ parentId: madeA!.id, isDir: false });
        const stored = await store.getEntriesByUuidsFromPrimary([
            link!.uuid,
        ]);
        expect(stored[0]!.parentId).toBe(madeB!.id);
        const cached = await server.clients.redis.get(
            `prodfsv2:fsentry:path:any:${user.home}/a/b/link`,
        );
        expect(JSON.parse(cached!)).toMatchObject({
            uuid: link!.uuid,
            parentId: madeB!.id,
        });
    });

    it('refuses an input whose parent is neither stored nor in the batch', async () => {
        const user = await makeUser();
        const home = (await store.getEntryByPath(user.home))!;
        const nowhere = {
            uuid: uuidv4(),
            path: `${user.home}/nowhere`,
            userId: user.userId,
        };

        const refused = await caught(() =>
            store.createNonFileEntries([
                { parent: home, name: 'kept-out', kind: 'directory' },
                { parent: nowhere, name: 'orphan', kind: 'directory' },
            ]),
        );

        expect(refused.statusCode).toBe(500);
        expect(await store.getEntryByPath(`${user.home}/kept-out`)).toBeNull();
        expect(
            await server.clients.db.pread(
                'SELECT id FROM fsentries WHERE name = ? AND user_id = ?',
                ['orphan', user.userId],
            ),
        ).toEqual([]);
    });

    it('refuses a child past the path cap and writes none of the batch', async () => {
        const user = await makeUser();
        const home = (await store.getEntryByPath(user.home))!;

        const refused = await caught(() =>
            store.createNonFileEntries([
                { parent: home, name: 'kept-out', kind: 'directory' },
                { parent: home, name: 'x'.repeat(4096), kind: 'directory' },
            ]),
        );

        expect(refused.statusCode).toBe(400);
        expect(await store.getEntryByPath(`${user.home}/kept-out`)).toBeNull();
    });
});

describe('FSEntryStore timestamps and updates', () => {
    it('touches only the requested timestamps, and all three by default', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/ts.txt`);
        await server.clients.db.write(
            'UPDATE fsentries SET accessed = 0, modified = 0, created = 0 WHERE uuid = ?',
            [file.uuid],
        );
        await store.invalidateEntryCacheByUuid(file.uuid);

        const partial = await store.touchEntryTimestamps(file.uuid, {
            setAccessed: true,
        });
        expect(partial.accessed).toBeGreaterThan(0);
        expect(partial.modified).toBe(0);
        expect(partial.created).toBe(0);

        // The previous touch left a warm cache entry; the returned row must
        // still reflect the new timestamps rather than that cached copy.
        const all = await store.touchEntryTimestamps(file.uuid, {});
        expect(all.modified).toBeGreaterThan(0);
        expect(all.created).toBeGreaterThan(0);
        await expect(store.getEntryByUuid(file.uuid)).resolves.toMatchObject({
            modified: all.modified,
            created: all.created,
        });
    });

    it('reports a missing entry after a touch that matched nothing', async () => {
        const error = await caught(() =>
            store.touchEntryTimestamps(uuidv4(), { setModified: true }),
        );
        expect(error.statusCode).toBe(404);
        expect(error.message).toBe('Entry not found after touch');
    });

    it('patches every supported column', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/patch.txt`);

        const updated = await store.updateEntry(file.uuid, {
            name: 'patched.txt',
            path: `${user.home}/Documents/patched.txt`,
            thumbnail: 'thumb',
            metadata: '{"m":1}',
            isPublic: true,
            immutable: true,
            layout: 'list',
            sortBy: 'size',
            sortOrder: 'desc',
            size: 99,
            accessed: 1234,
            modified: 5678,
        });

        expect(updated).toMatchObject({
            name: 'patched.txt',
            path: `${user.home}/Documents/patched.txt`,
            thumbnail: 'thumb',
            metadata: '{"m":1}',
            isPublic: true,
            immutable: true,
            layout: 'list',
            sortBy: 'size',
            sortOrder: 'desc',
            size: 99,
            accessed: 1234,
            modified: 5678,
        });
    });

    it('clears a nullable column when the patch sets it to null', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/nul.txt`, {
            isPublic: true,
        });

        const updated = await store.updateEntry(file.uuid, {
            isPublic: null,
            metadata: null,
            thumbnail: null,
            associatedAppId: null,
            parentId: file.parentId,
            parentUid: file.parentUid,
        });
        expect(updated.isPublic).toBeNull();
        expect(updated.metadata).toBeNull();
    });

    it('reports a missing entry after an update that matched nothing', async () => {
        const error = await caught(() =>
            store.updateEntry(uuidv4(), { name: 'x' }),
        );
        expect(error.statusCode).toBe(404);
        expect(error.message).toBe('Entry not found after update');
    });

    it('updates a thumbnail only for the owning user', async () => {
        const owner = await makeUser();
        const other = await makeUser();
        const file = await createFile(owner, `${owner.home}/Documents/th.txt`);

        const updated = await store.updateEntryThumbnailByUuidForUser(
            owner.userId,
            file.uuid,
            'data:image/png;base64,BB',
        );
        expect(updated.thumbnail).toBe('data:image/png;base64,BB');

        const foreign = await caught(() =>
            store.updateEntryThumbnailByUuidForUser(
                other.userId,
                file.uuid,
                'hijacked',
            ),
        );
        expect(foreign.statusCode).toBe(404);
        // The owner's thumbnail is untouched.
        await expect(store.getEntryByUuid(file.uuid)).resolves.toMatchObject({
            thumbnail: 'data:image/png;base64,BB',
        });
    });

    /** Every thumbnail UPDATE sent during `run`. */
    const captureThumbnailUpdates = async (
        run: () => Promise<unknown>,
        failBatch = false,
    ) => {
        const db = server.clients.db;
        const originalWrite = (Object.getPrototypeOf(db) as typeof db).write;
        const statements: unknown[][] = [];
        const spy = vi
            .spyOn(db, 'write')
            .mockImplementation(async (sql: string, params?: unknown[]) => {
                if (sql.includes('SET thumbnail = CASE')) {
                    statements.push(params ?? []);
                    // A batch of more than one uuid: (2n + 3) params + n.
                    if (failBatch && (params ?? []).length > 6) {
                        throw new Error('batch rejected');
                    }
                }
                return originalWrite.call(db, sql, params);
            });
        try {
            await run();
        } finally {
            spy.mockRestore();
        }
        return statements;
    };

    it("updates a batch of the owner's thumbnails in one statement", async () => {
        const user = await makeUser();
        const files = await Promise.all(
            ['b1', 'b2', 'b3'].map((name) =>
                createFile(user, `${user.home}/Documents/${name}.png`),
            ),
        );

        let results!: PromiseSettledResult<FSEntry>[];
        const statements = await captureThumbnailUpdates(async () => {
            results = await store.updateEntryThumbnailsByUuidForUser(
                user.userId,
                files.map((file, i) => ({
                    uuid: file.uuid,
                    thumbnail: `thumb-${i}`,
                })),
            );
        });

        expect(statements).toHaveLength(1);
        results.forEach((result, i) => {
            expect(result).toMatchObject({
                status: 'fulfilled',
                value: { uuid: files[i]!.uuid, thumbnail: `thumb-${i}` },
            });
        });
        for (const [i, file] of files.entries()) {
            const stored = await store.getEntryByUuidFromPrimary(file.uuid);
            expect(stored?.thumbnail).toBe(`thumb-${i}`);
            const fulfilled = results[i] as PromiseFulfilledResult<FSEntry>;
            expect(stored?.modified).toBe(fulfilled.value.modified);
            expect(stored?.accessed).toBe(fulfilled.value.accessed);
            await expect(store.getEntryByUuid(file.uuid)).resolves.toEqual(
                fulfilled.value,
            );
        }
    });

    it('closes a batch early once its thumbnails reach the size budget', async () => {
        const user = await makeUser();
        const files = await Promise.all(
            ['s1', 's2', 's3', 's4'].map((name) =>
                createFile(user, `${user.home}/Documents/${name}.png`),
            ),
        );
        // Inline data URLs: 1.5M + 1.5M fit one batch, a third would not, and
        // one past the budget goes alone.
        const inline = (chars: number, i: number) =>
            `data:image/png;base64,${String(i).repeat(chars)}`;
        const thumbnails = [
            inline(1_500_000, 0),
            inline(1_500_000, 1),
            inline(1_500_000, 2),
            inline(5_000_000, 3),
        ];

        let results!: PromiseSettledResult<FSEntry>[];
        const statements = await captureThumbnailUpdates(async () => {
            results = await store.updateEntryThumbnailsByUuidForUser(
                user.userId,
                files.map((file, i) => ({
                    uuid: file.uuid,
                    thumbnail: thumbnails[i]!,
                })),
            );
        });

        // Params per batch of n: 2n (CASE) + 3 + n (IN).
        expect(statements.map((params) => (params.length - 3) / 3)).toEqual([
            2, 1, 1,
        ]);
        expect(results.map((result) => result.status)).toEqual([
            'fulfilled',
            'fulfilled',
            'fulfilled',
            'fulfilled',
        ]);
        for (const [i, file] of files.entries()) {
            const stored = await store.getEntryByUuidFromPrimary(file.uuid);
            expect(stored?.thumbnail).toBe(thumbnails[i]);
        }
    });

    it('settles each entry alone when the batch matches only some', async () => {
        const owner = await makeUser();
        const other = await makeUser();
        const mine = await createFile(owner, `${owner.home}/Documents/m.png`);
        const theirs = await createFile(other, `${other.home}/Documents/t.png`);

        let results!: PromiseSettledResult<FSEntry>[];
        const statements = await captureThumbnailUpdates(async () => {
            results = await store.updateEntryThumbnailsByUuidForUser(
                owner.userId,
                [
                    { uuid: theirs.uuid, thumbnail: 'hijacked' },
                    { uuid: mine.uuid, thumbnail: 'mine' },
                ],
            );
        });

        // The batch, then one statement per entry.
        expect(statements).toHaveLength(3);
        expect(results[0]).toMatchObject({
            status: 'rejected',
            reason: { statusCode: 404 },
        });
        expect(results[1]).toMatchObject({
            status: 'fulfilled',
            value: { thumbnail: 'mine' },
        });
        await expect(
            store.getEntryByUuidFromPrimary(theirs.uuid),
        ).resolves.toMatchObject({ thumbnail: null });
    });

    it('settles each entry alone when the batch statement fails', async () => {
        const user = await makeUser();
        const files = await Promise.all(
            ['f1', 'f2'].map((name) =>
                createFile(user, `${user.home}/Documents/${name}.png`),
            ),
        );

        let results!: PromiseSettledResult<FSEntry>[];
        const statements = await captureThumbnailUpdates(async () => {
            results = await store.updateEntryThumbnailsByUuidForUser(
                user.userId,
                files.map((file) => ({ uuid: file.uuid, thumbnail: 'x' })),
            );
        }, true);

        expect(statements).toHaveLength(3);
        expect(results.map((result) => result.status)).toEqual([
            'fulfilled',
            'fulfilled',
        ]);
    });

    it('updates a thumbnail by uuid and refreshes every cached key', async () => {
        const user = await makeUser();
        const file = await createFile(
            user,
            `${user.home}/Documents/th-any.txt`,
        );
        await store.getEntryByUuid(file.uuid);

        await expect(
            store.updateEntryThumbnailByUuid(
                file.uuid,
                'data:image/png;base64,CC',
            ),
        ).resolves.toBe(true);

        await expect(store.getEntryByUuid(file.uuid)).resolves.toMatchObject({
            modified: file.modified,
        });
        for (const cached of [
            await store.getEntryByUuid(file.uuid),
            await store.getEntryById(file.id),
            await store.getEntryByPath(file.path),
        ]) {
            expect(cached?.thumbnail).toBe('data:image/png;base64,CC');
        }
    });

    it('updates a thumbnail by uuid only while it holds the expected one', async () => {
        const user = await makeUser();
        const file = await createFile(
            user,
            `${user.home}/Documents/th-cas.txt`,
            { thumbnail: 'data:image/png;base64,OLD' },
        );

        await expect(
            store.updateEntryThumbnailByUuid(
                file.uuid,
                's3://puter-local/x',
                { thumbnail: 'data:image/png;base64,OTHER' },
            ),
        ).resolves.toBe(false);
        expect(
            (await store.getEntryByUuidFromPrimary(file.uuid))?.thumbnail,
        ).toBe('data:image/png;base64,OLD');

        await expect(
            store.updateEntryThumbnailByUuid(
                file.uuid,
                's3://puter-local/x',
                { thumbnail: 'data:image/png;base64,OLD' },
            ),
        ).resolves.toBe(true);
        expect(
            (await store.getEntryByUuidFromPrimary(file.uuid))?.thumbnail,
        ).toBe('s3://puter-local/x');
    });

    it('updates a thumbnail by uuid only while the row has the expected modified time', async () => {
        const user = await makeUser();
        const file = await createFile(
            user,
            `${user.home}/Documents/th-modified.txt`,
        );

        await expect(
            store.updateEntryThumbnailByUuid(file.uuid, 'data:image/png;base64,AA', {
                modified: file.modified - 1,
            }),
        ).resolves.toBe(false);
        expect(
            (await store.getEntryByUuidFromPrimary(file.uuid))?.thumbnail,
        ).toBeNull();

        await expect(
            store.updateEntryThumbnailByUuid(file.uuid, 'data:image/png;base64,AA', {
                modified: file.modified,
            }),
        ).resolves.toBe(true);
        expect(
            (await store.getEntryByUuidFromPrimary(file.uuid))?.thumbnail,
        ).toBe('data:image/png;base64,AA');
    });

    it('reports a thumbnail update even when the replica has not seen the row', async () => {
        const user = await makeUser();
        const file = await createFile(
            user,
            `${user.home}/Documents/th-lag.txt`,
            { thumbnail: 'data:image/png;base64,OLD' },
        );
        await store.invalidateEntryCacheByUuid(file.uuid);

        const db = server.clients.db;
        const originalRead = (Object.getPrototypeOf(db) as typeof db).read;
        const readSpy = vi
            .spyOn(db, 'read')
            .mockImplementation(
                async (query: string, params: unknown[] = []) =>
                    query.includes('WHERE uuid = ? LIMIT 1') &&
                    params[0] === file.uuid
                        ? []
                        : originalRead.call(db, query, params),
            );
        try {
            await expect(
                store.updateEntryThumbnailByUuid(
                    file.uuid,
                    's3://puter-local/lag',
                    { thumbnail: 'data:image/png;base64,OLD' },
                ),
            ).resolves.toBe(true);
        } finally {
            readSpy.mockRestore();
        }
        expect(
            (await store.getEntryByUuidFromPrimary(file.uuid))?.thumbnail,
        ).toBe('s3://puter-local/lag');
    });

    it('updates no thumbnail for an unknown uuid', async () => {
        await expect(
            store.updateEntryThumbnailByUuid(uuidv4(), 'data:x'),
        ).resolves.toBe(false);
    });

    it('updateEntry returns and caches the primary row when the replica lags', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/stale.txt`);

        // Pre-update row, captured before the patch — stands in for what a
        // lagging replica would still be serving.
        const staleRows = (await server.clients.db.read(
            'SELECT * FROM fsentries WHERE uuid = ?',
            [file.uuid],
        )) as Array<Record<string, unknown>>;
        for (const row of staleRows) row.subdomains_agg = null;

        const db = server.clients.db;
        const originalTryHardRead = (Object.getPrototypeOf(db) as typeof db)
            .tryHardRead;
        const tryHardReadSpy = vi
            .spyOn(db, 'tryHardRead')
            .mockImplementation(async (query: string, params: unknown[] = []) => {
                if (
                    query.includes('WHERE uuid = ? LIMIT 1') &&
                    params[0] === file.uuid
                ) {
                    return staleRows;
                }
                return originalTryHardRead.call(db, query, params);
            });
        try {

            const newPath = `${user.home}/Documents/renamed.txt`;
            const updated = await store.updateEntry(file.uuid, {
                name: 'renamed.txt',
                path: newPath,
            });

            expect(updated.name).toBe('renamed.txt');
            expect(updated.path).toBe(newPath);
            await expect(store.getEntryByUuid(file.uuid)).resolves.toMatchObject({
                path: newPath,
            });
            expect(tryHardReadSpy).not.toHaveBeenCalled();

        } finally {
            tryHardReadSpy.mockRestore();
        }
    });

    it('updateEntryThumbnailByUuidForUser returns the primary thumbnail when the replica lags', async () => {
        const owner = await makeUser();
        const file = await createFile(
            owner,
            `${owner.home}/Documents/stale-thumb.txt`,
        );

        const staleRows = (await server.clients.db.read(
            'SELECT * FROM fsentries WHERE uuid = ?',
            [file.uuid],
        )) as Array<Record<string, unknown>>;
        for (const row of staleRows) row.subdomains_agg = null;

        const db = server.clients.db;
        const originalTryHardRead = (Object.getPrototypeOf(db) as typeof db)
            .tryHardRead;
        const tryHardReadSpy = vi
            .spyOn(db, 'tryHardRead')
            .mockImplementation(async (query: string, params: unknown[] = []) => {
                if (
                    query.includes('AND user_id = ?') &&
                    params[0] === file.uuid
                ) {
                    return staleRows;
                }
                return originalTryHardRead.call(db, query, params);
            });
        try {

            const updated = await store.updateEntryThumbnailByUuidForUser(
                owner.userId,
                file.uuid,
                'data:image/png;base64,NEW',
            );

            expect(updated.thumbnail).toBe('data:image/png;base64,NEW');
            expect(tryHardReadSpy).not.toHaveBeenCalled();

        } finally {
            tryHardReadSpy.mockRestore();
        }
    });
});

describe('FSEntryStore read-path cache backfill', () => {
    const cached = async (key: string) =>
        (await server.clients.redis.get(key)) as string | null;

    /** True while `promise` is still unsettled after a short wait. */
    const stillPending = async (promise: Promise<unknown>) => {
        const waiting = Symbol('waiting');
        const first = await Promise.race([
            promise,
            new Promise((resolve) => setTimeout(() => resolve(waiting), 20)),
        ]);
        return first === waiting;
    };

    /**
     * Holds every pipeline built until released, counting the SETEXs queued on
     * it and any sent one at a time.
     */
    const holdPipelines = () => {
        const redis = server.clients.redis;
        const realPipeline = redis.pipeline.bind(redis);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const queued: string[][] = [];
        const pipelineSpy = vi
            .spyOn(redis, 'pipeline')
            .mockImplementation(
                (...args: Parameters<typeof redis.pipeline>) => {
                    const pipeline = realPipeline(...args);
                    const keys: string[] = [];
                    queued.push(keys);
                    const setex = pipeline.setex.bind(pipeline);
                    pipeline.setex = ((key: string, ...rest: never[]) => {
                        keys.push(key);
                        return setex(key, ...rest);
                    }) as typeof pipeline.setex;
                    const exec = pipeline.exec.bind(pipeline);
                    pipeline.exec = (async () => {
                        if (keys.length > 0) await gate;
                        return exec();
                    }) as typeof pipeline.exec;
                    return pipeline;
                },
            );
        const setexSpy = vi.spyOn(redis, 'setex');
        return {
            queued,
            setexSpy,
            release: () => {
                release();
                pipelineSpy.mockRestore();
                setexSpy.mockRestore();
            },
        };
    };

    it('lists children once the backfill lands, all keys in one pipeline', async () => {
        const user = await makeUser();
        const dir = await store.createNonFileEntry({
            parent: (await store.getEntryByPath(`${user.home}/Documents`))!,
            name: 'backfill',
            kind: 'directory',
        });
        const files = await Promise.all(
            ['x.txt', 'y.txt', 'z.txt'].map((name) =>
                createFile(user, `${dir.path}/${name}`),
            ),
        );
        await server.clients.redis.flushall?.();

        const held = holdPipelines();
        let listing!: Promise<FSEntry[]>;
        try {
            listing = store.listChildren(dir.uuid);
            expect(await stillPending(listing)).toBe(true);
            expect(held.setexSpy).not.toHaveBeenCalled();
        } finally {
            held.release();
        }
        const listed = await listing;

        expect(listed.map((entry) => entry.uuid).sort()).toEqual(
            files.map((file) => file.uuid).sort(),
        );
        expect(held.queued).toEqual([
            listed.flatMap((entry) => entryCacheKeys(entry)),
        ]);
        for (const entry of listed) {
            for (const key of entryCacheKeys(entry)) {
                expect(JSON.parse((await cached(key))!)).toEqual(entry);
            }
        }
    });

    it('lets a later invalidation from this process win over a read backfill', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/order.txt`);
        await server.clients.redis.flushall?.();

        const byPath = await store.getEntryByPath(file.path);
        await store.invalidateEntryCacheByUuid(file.uuid);
        for (const key of entryCacheKeys(byPath!)) {
            await expect(cached(key)).resolves.toBeNull();
        }

        const [listed] = await store.listChildren(byPath!.parentUid!);
        await store.invalidateEntryCacheByUuid(listed!.uuid);
        for (const key of entryCacheKeys(listed!)) {
            await expect(cached(key)).resolves.toBeNull();
        }
    });

    it('answers a single-entry read once its backfill lands', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/one.txt`);
        const reads = [
            () => store.getEntryByPath(file.path),
            () => store.getEntryById(file.id),
            () => store.getRootEntryForUser(user.userId),
            async () =>
                (await store.getEntriesByPaths([file.path])).get(file.path),
            async () => (await store.getEntriesByIds([file.id])).get(file.id),
        ];

        for (const read of reads) {
            await server.clients.redis.flushall?.();
            const held = holdPipelines();
            let reading!: Promise<FSEntry | null | undefined>;
            try {
                reading = read();
                expect(await stillPending(reading)).toBe(true);
                expect(held.queued.some((keys) => keys.length > 0)).toBe(true);
            } finally {
                held.release();
            }
            const entry = (await reading)!;
            for (const key of entryCacheKeys(entry)) {
                expect(JSON.parse((await cached(key))!)).toEqual(entry);
            }
        }
    });

    it('still answers a read whose backfill fails', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/down.txt`);
        await server.clients.redis.flushall?.();

        const redis = server.clients.redis;
        const realPipeline = redis.pipeline.bind(redis);
        const pipelineSpy = vi
            .spyOn(redis, 'pipeline')
            .mockImplementation(
                (...args: Parameters<typeof redis.pipeline>) => {
                    const pipeline = realPipeline(...args);
                    pipeline.exec = (async () => {
                        throw new Error('cache down');
                    }) as typeof pipeline.exec;
                    return pipeline;
                },
            );
        try {
            await expect(
                store.getEntryByPath(file.path),
            ).resolves.toMatchObject({ uuid: file.uuid });
            await expect(store.listChildren(file.parentUid!)).resolves.toEqual([
                expect.objectContaining({ uuid: file.uuid }),
            ]);
            expect(pipelineSpy).toHaveBeenCalled();
        } finally {
            pipelineSpy.mockRestore();
        }
    });
});

describe('FSEntryStore listing and pagination', () => {
    let user: StoreUser;
    let parent: FSEntry;

    beforeAll(async () => {
        user = await makeUser();
        parent = await store.createNonFileEntry({
            userId: user.userId,
            parent: (await store.getEntryByPath(`${user.home}/Documents`))!,
            name: 'listing',
            kind: 'directory',
        });
        await createFile(user, `${parent.path}/a.txt`, { size: 30 });
        await createFile(user, `${parent.path}/b.txt`, { size: 20 });
        await createFile(user, `${parent.path}/c.txt`, { size: 10 });
        await store.createNonFileEntry({
            userId: user.userId,
            parent,
            name: 'sub',
            kind: 'directory',
        });
        await createFile(user, `${parent.path}/sub/deep.txt`, { size: 5 });
    });

    it('sorts children by each supported column', async () => {
        const byName = await store.listChildren(parent.uuid, {
            sortBy: 'name',
        });
        expect(byName.map((entry) => entry.name)).toEqual([
            'a.txt',
            'b.txt',
            'c.txt',
            'sub',
        ]);

        const bySize = await store.listChildren(parent.uuid, {
            sortBy: 'size',
            sortOrder: 'desc',
        });
        expect(bySize[0]?.name).toBe('a.txt');

        const byType = await store.listChildren(parent.uuid, {
            sortBy: 'type',
            sortOrder: 'desc',
        });
        expect(byType[0]?.isDir).toBe(true);

        const byModified = await store.listChildren(parent.uuid, {
            sortBy: 'modified',
        });
        expect(byModified).toHaveLength(4);
    });

    it('applies limit and offset', async () => {
        const page = await store.listChildren(parent.uuid, {
            limit: 2,
            offset: 1,
            sortBy: 'name',
        });
        expect(page.map((entry) => entry.name)).toEqual(['b.txt', 'c.txt']);

        // A zero limit clamps to one row, a negative offset clamps to zero.
        const clamped = await store.listChildren(parent.uuid, {
            limit: 0,
            offset: -5,
            sortBy: 'name',
        });
        expect(clamped.map((entry) => entry.name)).toEqual(['a.txt']);
    });

    it('walks children with a keyset cursor', async () => {
        const first = await store.listChildrenPage(parent.uuid, { limit: 2 });
        expect(first.entries.map((entry) => entry.name)).toEqual([
            'a.txt',
            'b.txt',
        ]);
        expect(first.cursor).toBeTruthy();
        // Sealed: it reads as nothing but a cursor.
        expect(() => decodeCursor(first.cursor)).toThrow();

        const second = await store.listChildrenPage(parent.uuid, {
            limit: 2,
            cursor: first.cursor,
        });
        expect(second.entries.map((entry) => entry.name)).toEqual([
            'c.txt',
            'sub',
        ]);
        expect(second.cursor).toBeUndefined();
    });

    it('rejects a fractional limit below one with 400', async () => {
        const err = await caught(() =>
            store.listChildrenPage(parent.uuid, { limit: 0.5 }),
        );
        expect(err.statusCode).toBe(400);
        expect(err.message).toBe('limit must be a positive number');
    });

    it('paginates each nullable sort column without dropping rows', async () => {
        for (const sortBy of ['size', 'modified', 'type'] as const) {
            const page = await store.listChildrenPage(parent.uuid, {
                limit: 2,
                sortBy,
                sortOrder: 'desc',
            });
            const rest = await store.listChildrenPage(parent.uuid, {
                limit: 2,
                sortBy,
                sortOrder: 'desc',
                cursor: page.cursor,
            });
            expect(page.entries.length + rest.entries.length, sortBy).toBe(4);
        }
    });

    it('rejects a cursor that was minted for a different sort', async () => {
        const first = await store.listChildrenPage(parent.uuid, {
            limit: 1,
            sortBy: 'name',
            sortOrder: 'asc',
        });

        const wrongField = await caught(() =>
            store.listChildrenPage(parent.uuid, {
                limit: 1,
                sortBy: 'size',
                cursor: first.cursor,
            }),
        );
        expect(wrongField.statusCode).toBe(400);
        expect(wrongField.message).toBe('cursor does not match requested sort');

        const wrongOrder = await caught(() =>
            store.listChildrenPage(parent.uuid, {
                limit: 1,
                sortOrder: 'desc',
                cursor: first.cursor,
            }),
        );
        expect(wrongOrder.statusCode).toBe(400);
    });

    it('counts direct children', async () => {
        await expect(store.countChildren(parent.uuid)).resolves.toBe(4);
        await expect(store.countChildren(uuidv4())).resolves.toBe(0);
    });

    it('reports children exactly when a one-row listing finds one', async () => {
        const sub = (await store.getEntryByPath(`${parent.path}/sub`))!;
        const leaf = (await store.getEntryByPath(`${parent.path}/a.txt`))!;
        for (const uid of [parent.uuid, sub.uuid, leaf.uuid, uuidv4()]) {
            const listed = await store.listChildren(uid, { limit: 1 });
            await expect(store.hasChildrenByParentUid(uid)).resolves.toBe(
                listed.length > 0,
            );
        }
        await expect(store.hasChildrenByParentUid(leaf.uuid)).resolves.toBe(
            false,
        );
        await expect(store.hasChildrenByParentUid(parent.uuid)).resolves.toBe(
            true,
        );
    });

    it('lists and counts descendants, refusing to walk from root', async () => {
        const descendants = await store.listDescendantsByPath(parent.path);
        expect(descendants.map((entry) => entry.name).sort()).toEqual([
            'a.txt',
            'b.txt',
            'c.txt',
            'deep.txt',
            'sub',
        ]);
        await expect(
            store.countDescendantsByPath(user.userId, parent.path),
        ).resolves.toBe(5);

        const rootList = await caught(() => store.listDescendantsByPath('/'));
        expect(rootList.statusCode).toBe(400);
        await expect(
            store.countDescendantsByPath(user.userId, '/'),
        ).resolves.toBe(0);
    });

    it('limits a descendant page by depth and pages it by path', async () => {
        const shallow = await store.listDescendantsPage(
            user.userId,
            parent.path,
            { maxDepth: 1 },
        );
        expect(shallow.entries.map((entry) => entry.name).sort()).toEqual([
            'a.txt',
            'b.txt',
            'c.txt',
            'sub',
        ]);

        const firstPage = await store.listDescendantsPage(
            user.userId,
            parent.path,
            { maxDepth: 5, limit: 2 },
        );
        expect(firstPage.entries).toHaveLength(2);
        const nextPage = await store.listDescendantsPage(
            user.userId,
            parent.path,
            { maxDepth: 5, limit: 10, cursor: firstPage.cursor },
        );
        expect(nextPage.entries).toHaveLength(3);
        expect(nextPage.cursor).toBeUndefined();

        const rootPage = await caught(() =>
            store.listDescendantsPage(user.userId, '/', { maxDepth: 1 }),
        );
        expect(rootPage.statusCode).toBe(400);
    });

    it('sorts a descendant page by the requested field', async () => {
        // Sizes: a=30, b=20, c=10, sub=null (a directory), sub/deep=5. The
        // sort spans the whole subtree, so a nested entry sorts among the
        // entries above it.
        const bySize = await store.listDescendantsPage(
            user.userId,
            parent.path,
            { maxDepth: 5, sortBy: 'size', sortOrder: 'desc' },
        );
        expect(bySize.entries.map((entry) => entry.name)).toEqual([
            'a.txt',
            'b.txt',
            'c.txt',
            'deep.txt',
            'sub',
        ]);

        // A name sort is path order: names alone would interleave depths.
        const byName = await store.listDescendantsPage(
            user.userId,
            parent.path,
            { maxDepth: 5, sortBy: 'name' },
        );
        expect(byName.entries.map((entry) => entry.name)).toEqual([
            'a.txt',
            'b.txt',
            'c.txt',
            'sub',
            'deep.txt',
        ]);
    });

    it('pages a sorted descendant listing without dupes or gaps', async () => {
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
            const page = await store.listDescendantsPage(
                user.userId,
                parent.path,
                {
                    maxDepth: 5,
                    limit: 2,
                    sortBy: 'size',
                    sortOrder: 'desc',
                    cursor,
                },
            );
            seen.push(...page.entries.map((entry) => entry.name));
            cursor = page.cursor;
            if (cursor) expect(() => decodeCursor(cursor)).toThrow();
        } while (cursor);
        expect(seen).toEqual(['a.txt', 'b.txt', 'c.txt', 'deep.txt', 'sub']);
    });

    it('pins the sort to the descendant cursor', async () => {
        const first = await store.listDescendantsPage(
            user.userId,
            parent.path,
            { maxDepth: 5, limit: 1, sortBy: 'size' },
        );
        const mismatch = await caught(() =>
            store.listDescendantsPage(user.userId, parent.path, {
                maxDepth: 5,
                limit: 1,
                sortBy: 'modified',
                cursor: first.cursor,
            }),
        );
        expect(mismatch.statusCode).toBe(400);
        expect(mismatch.message).toBe('cursor does not match requested sort');

        // Cursors minted before the sort was honored carried only a path.
        const legacy = await store.listDescendantsPage(
            user.userId,
            parent.path,
            {
                maxDepth: 5,
                cursor: encodeCursor({ p: `${parent.path}/b.txt` }),
            },
        );
        expect(legacy.entries.map((entry) => entry.name)).toEqual([
            'c.txt',
            'sub',
            'deep.txt',
        ]);
    });

    it('counts descendants to a depth', async () => {
        await expect(
            store.countDescendantsToDepth(user.userId, parent.path, 1),
        ).resolves.toBe(4);
        await expect(
            store.countDescendantsToDepth(user.userId, parent.path, 5),
        ).resolves.toBe(5);
        await expect(
            store.countDescendantsToDepth(user.userId, '/', 1),
        ).resolves.toBe(0);
    });

    it('sums the subtree size, including from the root prefix', async () => {
        await expect(
            store.getSubtreeSize(user.userId, parent.path),
        ).resolves.toBe(65);
        await expect(
            store.getSubtreeSize(user.userId, '/'),
        ).resolves.toBeGreaterThanOrEqual(65);
    });
});

describe('FSEntryStore search', () => {
    it('returns nothing for a blank query', async () => {
        const user = await makeUser();
        await expect(
            store.searchByNameForUser(user.userId, '   '),
        ).resolves.toEqual([]);
    });

    it('treats LIKE wildcards in the query as literal characters', async () => {
        const user = await makeUser();
        await createFile(user, `${user.home}/Documents/100%.txt`);
        await createFile(user, `${user.home}/Documents/decoy.txt`);

        const found = await store.searchByNameForUser(user.userId, '100%');
        expect(found.map((entry) => entry.name)).toEqual(['100%.txt']);
    });

    it('restricts results to a path scope and caps the limit', async () => {
        const user = await makeUser();
        await store.ensureDirectoriesForUserWithCreated(user.userId, [
            { path: `${user.home}/Documents/scope`, createPaths: true },
        ]);
        await createFile(user, `${user.home}/Documents/scope/inside.txt`);
        await createFile(user, `${user.home}/Desktop/inside.txt`);

        const scoped = await store.searchByNameForUser(
            user.userId,
            'inside',
            5000,
            `${user.home}/Documents/scope`,
        );
        expect(scoped.map((entry) => entry.path)).toEqual([
            `${user.home}/Documents/scope/inside.txt`,
        ]);

        const unscoped = await store.searchByNameForUser(user.userId, 'inside');
        expect(unscoped).toHaveLength(2);
    });

    it('does not return another user’s files', async () => {
        const owner = await makeUser();
        const other = await makeUser();
        await createFile(owner, `${owner.home}/Documents/secret-doc.txt`);

        await expect(
            store.searchByNameForUser(other.userId, 'secret-doc'),
        ).resolves.toEqual([]);
    });
});

describe('FSEntryStore home and prefix rewrites', () => {
    it('finds the home row by parentage, not by path', async () => {
        const user = await makeUser();
        const root = await store.getRootEntryForUser(user.userId);
        expect(root?.path).toBe(user.home);
        await expect(store.getRootEntryForUser(9_999_999)).resolves.toBeNull();
    });

    it('renames the home row and cascades to descendants', async () => {
        const user = await makeUser();
        await createFile(user, `${user.home}/Documents/moved.txt`);
        const newName = `${user.username}-renamed`;

        const renamed = await store.renameUserHome(user.userId, newName);

        expect(renamed?.path).toBe(`/${newName}`);
        expect(renamed?.name).toBe(newName);
        const descendant = await store.getEntryByPath(
            `/${newName}/Documents/moved.txt`,
        );
        expect(descendant).not.toBeNull();
    });

    it("finishes a home rename that stopped partway, moving only the owner's rows", async () => {
        const user = await makeUser();
        const other = await makeUser();
        const kept = await createFile(user, `${user.home}/Documents/kept.txt`);
        // Resolve once so the old paths are cached.
        expect(await store.getEntryByPath(kept.path)).not.toBeNull();
        // A row another account owns under this home, as legacy writes left them.
        const stray = await createFile(user, `${user.home}/Public/stray.txt`);
        await server.clients.db.write(
            'UPDATE fsentries SET user_id = ? WHERE id = ?',
            [other.userId, stray.id],
        );
        const root = await store.getRootEntryForUser(user.userId);
        const newPath = `/${user.username}-healed`;
        // The rename wrote the home row, then the cascade stopped.
        await server.clients.db.write(
            'UPDATE fsentries SET name = ?, path = ? WHERE id = ?',
            [newPath.slice(1), newPath, root!.id],
        );
        expect(
            await store.countUserSubtree(user.userId, user.home),
        ).toBeGreaterThan(0);

        const moved = await store.rebaseUserSubtree(
            user.userId,
            user.home,
            newPath,
        );

        expect(moved).toBeGreaterThan(0);
        expect(
            await store.countUserSubtree(user.userId, user.home, newPath),
        ).toBe(0);
        expect(await store.countUserSubtree(user.userId, newPath)).toBe(moved);
        expect(
            (await store.getEntryByPath(`${newPath}/Documents/kept.txt`))?.id,
        ).toBe(kept.id);
        expect(await store.getEntryByPath(kept.path)).toBeNull();
        expect((await store.getEntryById(stray.id))?.path).toBe(stray.path);
        await expect(
            store.rebaseUserSubtree(user.userId, '/', newPath),
        ).rejects.toThrow(HttpError);
        expect(
            await store.rebaseUserSubtree(user.userId, newPath, newPath),
        ).toBe(0);
    });

    it('drops cached copies of the rows a finishing rebase moved, and only those', async () => {
        const user = await makeUser();
        const left = await createFile(user, `${user.home}/Documents/left.txt`);
        const settled = await createFile(user, `${user.home}/Desktop/a.txt`);
        const root = await store.getRootEntryForUser(user.userId);
        const newPath = `/${user.username}-healed`;
        // The home row and Desktop made it across before the cascade stopped.
        await server.clients.db.write(
            'UPDATE fsentries SET name = ?, path = ? WHERE id = ?',
            [newPath.slice(1), newPath, root!.id],
        );
        await server.clients.db.write(
            'UPDATE fsentries SET path = ? WHERE user_id = ? AND path = ?',
            [`${newPath}/Desktop`, user.userId, `${user.home}/Desktop`],
        );
        await server.clients.db.write(
            'UPDATE fsentries SET path = ? WHERE id = ?',
            [`${newPath}/Desktop/a.txt`, settled.id],
        );
        await store.invalidateEntryCacheByUuid(settled.uuid);
        expect((await store.getEntryById(settled.id))?.path).toBe(
            `${newPath}/Desktop/a.txt`,
        );
        expect((await store.getEntryById(left.id))?.path).toBe(left.path);
        const cached = (id: number) =>
            server.clients.redis.get(`prodfsv2:fsentry:id:${id}`);
        expect(await cached(settled.id)).not.toBeNull();
        expect(await cached(left.id)).not.toBeNull();

        await store.rebaseUserSubtree(user.userId, user.home, newPath);

        expect(await cached(left.id)).toBeNull();
        expect(await cached(settled.id)).not.toBeNull();
        expect((await store.getEntryById(left.id))?.path).toBe(
            `${newPath}/Documents/left.txt`,
        );
    });

    it('is a no-op when the home row already matches, and null for an unknown user', async () => {
        const user = await makeUser();
        const first = await store.renameUserHome(user.userId, user.username);
        expect(first?.path).toBe(user.home);
        await expect(
            store.renameUserHome(9_999_999, 'nobody'),
        ).resolves.toBeNull();
    });

    it('refuses to heal a home onto a path another user holds', async () => {
        const occupant = await makeUser();
        const mover = await makeUser();

        const conflict = await caught(() =>
            store.renameUserHome(mover.userId, occupant.username),
        );
        expect(conflict.statusCode).toBe(409);

        // The mover's home is untouched — no second row at that path.
        const root = await store.getRootEntryForUser(mover.userId);
        expect(root?.path).toBe(mover.home);
    });

    it('reports a home path conflict only for a foreign owner', async () => {
        const owner = await makeUser();

        const foreign = await store.findHomePathConflict(owner.username);
        expect(foreign?.userId).toBe(owner.userId);

        await expect(
            store.findHomePathConflict(owner.username, owner.userId),
        ).resolves.toBeNull();
        await expect(
            store.findHomePathConflict('nobody-has-this-name'),
        ).resolves.toBeNull();
    });

    it('reports a descendant conflict only when opted in, and escapes LIKE wildcards', async () => {
        const owner = await makeUser();
        const freeName = `free_${Math.random().toString(36).slice(2, 8)}`;
        // A row left dangling under a name nobody owns — the shape a partial
        // cascade or a user-scoped cleanup leaves behind.
        const docs = (await store.getEntryByPath(`${owner.home}/Documents`))!;
        await server.clients.db.write(
            'UPDATE fsentries SET path = ? WHERE id = ?',
            [`/${freeName}/Documents`, docs.id],
        );
        await store.invalidateEntryCacheByUuid(docs.uuid);

        await expect(
            store.findHomePathConflict(freeName, undefined, {
                includeDescendants: true,
            }),
        ).resolves.toBe(true);

        // The name's own owner is excluded, same as the exact-path check.
        await expect(
            store.findHomePathConflict(freeName, owner.userId, {
                includeDescendants: true,
            }),
        ).resolves.toBe(false);

        // Without the flag, a descendant-only conflict is invisible — the
        // exact-path check this call used to be stays unchanged.
        await expect(
            store.findHomePathConflict(freeName),
        ).resolves.toBeNull();

        // `_` in a username is a LIKE wildcard; an unescaped pattern for
        // `free_abc` would also match `/freexabc/...`.
        const decoy = await makeUser();
        const decoyDocs = (await store.getEntryByPath(
            `${decoy.home}/Documents`,
        ))!;
        await server.clients.db.write(
            'UPDATE fsentries SET path = ? WHERE id = ?',
            ['/freexabc/Documents', decoyDocs.id],
        );
        await store.invalidateEntryCacheByUuid(decoyDocs.uuid);
        await expect(
            store.findHomePathConflict('free_abc', undefined, {
                includeDescendants: true,
            }),
        ).resolves.toBe(false);
    });

    it('holds a vacated home against every claimant but the account that left it', async () => {
        const leaver = await makeUser();
        const other = await makeUser();
        await store.renameUserHome(leaver.userId, `${leaver.username}-moved`);

        // No row sits under the old home any more; only the hold remains.
        await expect(
            store.findHomePathConflict(leaver.username, other.userId, {
                includeDescendants: true,
            }),
        ).resolves.toBe(true);
        await expect(
            store.findHomePathConflict(
                leaver.username.toUpperCase(),
                undefined,
                { includeDescendants: true },
            ),
        ).resolves.toBe(true);
        await expect(
            store.findHomePathConflict(leaver.username, leaver.userId, {
                includeDescendants: true,
            }),
        ).resolves.toBe(false);
        // Exact-path callers (heal, provisioning backstop) see rows only.
        await expect(
            store.findHomePathConflict(leaver.username, other.userId),
        ).resolves.toBeNull();
    });

    it('heals a home onto its own username even when a foreign row sits underneath', async () => {
        const mover = await makeUser();
        const root = (await store.getRootEntryForUser(mover.userId))!;
        const drifted = `${mover.username}-drift`;
        await server.clients.db.write(
            'UPDATE fsentries SET path = ?, name = ? WHERE id = ?',
            [`/${drifted}`, drifted, root.id],
        );
        await store.invalidateEntryCacheByUuid(root.uuid);

        // A stranger's row left dangling right where the heal needs to land —
        // renameUserHome's own check must stay exact-path, or the healed
        // account could never reclaim its own name.
        const stranger = await makeUser();
        const leftover = await createFile(
            stranger,
            `${stranger.home}/Documents/leftover.txt`,
        );
        await server.clients.db.write(
            'UPDATE fsentries SET path = ? WHERE id = ?',
            [`/${mover.username}/Documents/leftover.txt`, leftover.id],
        );
        await store.invalidateEntryCacheByUuid(leftover.uuid);

        const healed = await store.renameUserHome(mover.userId, mover.username);
        expect(healed?.path).toBe(`/${mover.username}`);
    });

    it('rewrites a path prefix and reports how many rows moved', async () => {
        const user = await makeUser();
        await store.ensureDirectoriesForUserWithCreated(user.userId, [
            { path: `${user.home}/Documents/old/inner`, createPaths: true },
        ]);
        await createFile(user, `${user.home}/Documents/old/inner/f.txt`);

        const affected = await store.updatePathPrefixForUser(
            user.userId,
            `${user.home}/Documents/old`,
            `${user.home}/Documents/new`,
        );

        expect(affected).toBe(2);
        expect(
            await store.getEntryByPath(
                `${user.home}/Documents/new/inner/f.txt`,
            ),
        ).not.toBeNull();
    });

    it('refuses a prefix rewrite involving root and no-ops on an unchanged prefix', async () => {
        const user = await makeUser();

        const fromRoot = await caught(() =>
            store.updatePathPrefixForUser(user.userId, '/', user.home),
        );
        expect(fromRoot.statusCode).toBe(400);

        const toRoot = await caught(() =>
            store.updatePathPrefixForUser(user.userId, user.home, '/'),
        );
        expect(toRoot.statusCode).toBe(400);

        await expect(
            store.updatePathPrefixForUser(user.userId, user.home, user.home),
        ).resolves.toBe(0);
    });
});

describe('FSEntryStore subtrees under names starting with a supplementary character', () => {
    // `🔥 a/🔥 b/c.txt` under a fresh directory.
    const seed = async (user: StoreUser, parent: string) => {
        let dir = (await store.getEntryByPath(`${user.home}/Documents`))!;
        for (const name of [parent.split('/').pop()!, '🔥 a', '🔥 b']) {
            dir = await store.createNonFileEntry({
                parent: dir,
                name,
                kind: 'directory',
            });
        }
        return createFile(user, `${parent}/🔥 a/🔥 b/c.txt`);
    };

    it('lists, counts, sizes and searches the whole subtree', async () => {
        const user = await makeUser();
        const parent = `${user.home}/Documents/emoji-list`;
        await seed(user, parent);
        const expected = [
            `${parent}/🔥 a`,
            `${parent}/🔥 a/🔥 b`,
            `${parent}/🔥 a/🔥 b/c.txt`,
        ];

        const listed = await store.listDescendantsByPath(parent);
        expect(listed.map((entry) => entry.path).sort()).toEqual(expected);
        const page = await store.listDescendantsPage(user.userId, parent, {
            maxDepth: 5,
        });
        expect(page.entries.map((entry) => entry.path).sort()).toEqual(
            expected,
        );
        await expect(
            store.countDescendantsByPath(user.userId, parent),
        ).resolves.toBe(3);
        await expect(
            store.countDescendantsToDepth(user.userId, parent, 5),
        ).resolves.toBe(3);
        await expect(store.getSubtreeSize(user.userId, parent)).resolves.toBe(
            1,
        );
        const found = await store.searchByNameForUser(
            user.userId,
            'c.txt',
            10,
            parent,
        );
        expect(found.map((entry) => entry.path)).toEqual([expected[2]]);
    });

    it('rewrites every path under a prefix that holds one', async () => {
        const user = await makeUser();
        const parent = `${user.home}/Documents/emoji-rewrite`;
        const file = await seed(user, parent);

        const affected = await store.updatePathPrefixForUser(
            user.userId,
            `${parent}/🔥 a`,
            `${parent}/🔥 z`,
        );

        expect(affected).toBe(2);
        expect(await pathOf(file.uuid)).toBe(`${parent}/🔥 z/🔥 b/c.txt`);
    });
});

describe('FSEntryStore subtree patterns on MySQL', () => {
    interface FixtureRow {
        id: number;
        uuid: string;
        parent_uid: string | null;
        name: string;
        path: string;
        is_dir: number;
    }

    /**
     * MySQL's `path LIKE 'p/%'` index range stops short of names that start
     * with a supplementary character. This client answers the store's lookup
     * for those children from fixture rows and records every other statement.
     */
    class FixtureClient extends AbstractDatabaseClient {
        readonly statements: {
            method: string;
            query: string;
            params: unknown[];
        }[] = [];
        readonly lookups: { method: string; params: unknown[] }[] = [];

        constructor(
            private readonly rows: FixtureRow[],
            override readonly engineName: string = 'mysql',
        ) {
            super({ port: 0, extensions: [] } as IConfig);
        }

        override async read(query: string, params: unknown[] = []) {
            return this.#answer('read', query, params);
        }

        override async pread(query: string, params: unknown[] = []) {
            return this.#answer('pread', query, params);
        }

        override async write(
            query: string,
            params: unknown[] = [],
        ): Promise<WriteResult> {
            this.statements.push({ method: 'write', query, params });
            return { insertId: 0, affectedRows: 0, anyRowsAffected: false };
        }

        #answer(method: string, query: string, params: unknown[]) {
            if (!query.includes('COLLATE utf8mb4_unicode_ci')) {
                this.statements.push({ method, query, params });
                return [];
            }
            this.lookups.push({ method, params });
            const keys = params.slice(0, -1);
            const limit = Number(params[params.length - 1]);
            const parentUids = query.includes('WHERE path IN')
                ? this.rows
                      .filter((row) => keys.includes(row.path))
                      .map((row) => row.uuid)
                : keys;
            return this.rows
                .filter(
                    (row) =>
                        row.parent_uid !== null &&
                        parentUids.includes(row.parent_uid) &&
                        row.name.codePointAt(0)! > 0xffff,
                )
                .slice(0, limit)
                .map(({ uuid, parent_uid, name, is_dir }) => ({
                    uuid,
                    parent_uid,
                    name,
                    is_dir,
                }));
        }
    }

    const row = (
        id: number,
        parentId: number | null,
        path: string,
        isDir = true,
    ): FixtureRow => ({
        id,
        uuid: `uuid-${id}`,
        parent_uid: parentId === null ? null : `uuid-${parentId}`,
        name: path.slice(path.lastIndexOf('/') + 1),
        path,
        is_dir: isDir ? 1 : 0,
    });

    const tree = [
        row(1, null, '/u/tree'),
        row(2, 1, '/u/tree/🔥 a'),
        row(3, 2, '/u/tree/🔥 a/🔥 b'),
        row(4, 3, '/u/tree/🔥 a/🔥 b/c.txt', false),
        row(5, 1, '/u/tree/plain'),
        // Under a name the range does cover: no pattern of its own.
        row(6, 5, '/u/tree/plain/😀 deep'),
        row(7, 1, '/u/tree/😀 50%_off!.png', false),
    ];

    const storeOver = (rows: FixtureRow[], engineName = 'mysql') => {
        const db = new FixtureClient(rows, engineName);
        const fixtureStore = new FSEntryStore(
            { port: 0, extensions: [] } as IConfig,
            { db } as unknown as ConstructorParameters<typeof FSEntryStore>[1],
            {} as ConstructorParameters<typeof FSEntryStore>[2],
        );
        return { db, store: fixtureStore };
    };

    it('answers no entry for a uid the latin1 uuid column cannot hold, without querying', async () => {
        const { db, store: mysqlStore } = storeOver([]);

        for (const uid of ['\uff41lice', '\u200b', 'e\u0301', '\ufeffa', '\u{1f525}']) {
            expect(await mysqlStore.getEntryByUuid(uid)).toBeNull();
            expect(await mysqlStore.getEntryByUuidFromPrimary(uid)).toBeNull();
        }
        expect(db.statements).toEqual([]);

        expect(
            await mysqlStore.getEntryByUuidFromPrimary('caf\u00e9'),
        ).toBeNull();
        expect(db.statements).toHaveLength(1);
    });

    it('ORs a pattern for each missed child onto the prefix, recursing into directories', async () => {
        const { db, store: mysqlStore } = storeOver(tree);

        await mysqlStore.listDescendantsByPath('/u/tree');

        expect(db.statements).toHaveLength(1);
        expect(db.statements[0]!.query).toContain(
            "(path LIKE ? ESCAPE '!' OR path LIKE ? ESCAPE '!' OR path LIKE ? ESCAPE '!' OR path LIKE ? ESCAPE '!')",
        );
        expect(db.statements[0]!.params).toEqual([
            '/u/tree/%',
            '/u/tree/🔥 a%',
            '/u/tree/😀 50!%!_off!!.png%',
            '/u/tree/🔥 a/🔥 b%',
        ]);
        // The root by path, then the one missed directory below it, then the
        // one below that.
        expect(db.lookups.map((lookup) => lookup.params.slice(0, -1))).toEqual([
            ['/u/tree'],
            ['uuid-2'],
            ['uuid-3'],
        ]);
    });

    it('looks for the moved root at both paths and reads the primary when rewriting', async () => {
        const moved = tree.map((fixture) =>
            fixture.id === 1 ? { ...fixture, path: '/u/renamed' } : fixture,
        );
        const { db, store: mysqlStore } = storeOver(moved);

        await mysqlStore.updatePathPrefixForUser(1, '/u/tree', '/u/renamed');

        expect(db.lookups[0]).toEqual({
            method: 'pread',
            params: ['/u/tree', '/u/renamed', expect.any(Number)],
        });
        expect(db.statements).toHaveLength(2);
        expect(db.statements[0]!.params.slice(-4)).toEqual([
            '/u/tree/%',
            '/u/tree/🔥 a%',
            '/u/tree/😀 50!%!_off!!.png%',
            '/u/tree/🔥 a/🔥 b%',
        ]);
        // Then the moved rows, for their cache keys, by the same patterns
        // under the new prefix.
        expect(db.statements[1]!.method).toBe('pread');
        expect(db.statements[1]!.params.slice(0, -1)).toEqual([
            '/u/renamed/%',
            '/u/renamed/🔥 a%',
            '/u/renamed/😀 50!%!_off!!.png%',
            '/u/renamed/🔥 a/🔥 b%',
        ]);
    });

    it('splits a rewrite across statements once the patterns outgrow one, and caps single statements', async () => {
        const crowded = [
            row(1, null, '/u/tree'),
            ...Array.from({ length: 1200 }, (_, i) =>
                row(i + 2, 1, `/u/tree/🔥${i}`, false),
            ),
        ];
        const { db, store: mysqlStore } = storeOver(crowded);

        await mysqlStore.updatePathPrefixForUser(1, '/u/tree', '/u/renamed');

        const patternsPer = db.statements
            .filter((statement) => statement.method === 'write')
            .map(
                (statement) =>
                    statement.params.filter(
                        (param) =>
                            typeof param === 'string' &&
                            param.startsWith('/u/tree/'),
                    ).length,
            );
        expect(patternsPer).toEqual([500, 500, 201]);

        db.statements.length = 0;
        await mysqlStore.countDescendantsToDepth(1, '/u/tree', 3);
        expect(db.statements).toHaveLength(1);
        expect(
            db.statements[0]!.params.filter(
                (param) =>
                    typeof param === 'string' && param.startsWith('/u/tree/'),
            ),
        ).toHaveLength(500);
    });

    it('scopes a finishing rebase and its count to the owner, with every pattern', async () => {
        const moved = tree.map((fixture) =>
            fixture.id === 1 ? { ...fixture, path: '/u/renamed' } : fixture,
        );
        const { db, store: mysqlStore } = storeOver(moved);
        const all = [
            '/u/tree/%',
            '/u/tree/🔥 a%',
            '/u/tree/😀 50!%!_off!!.png%',
            '/u/tree/🔥 a/🔥 b%',
        ];

        await mysqlStore.rebaseUserSubtree(7, '/u/tree', '/u/renamed');

        const write = db.statements.find((st) => st.method === 'write');
        expect(write!.query).toContain('WHERE user_id = ?');
        expect(write!.params.slice(-5)).toEqual([7, ...all]);

        db.statements.length = 0;
        await mysqlStore.countUserSubtree(7, '/u/tree', '/u/renamed');
        expect(db.statements).toEqual([
            expect.objectContaining({ method: 'pread', params: [7, ...all] }),
        ]);
    });

    it('adds nothing on other engines', async () => {
        const { db, store: sqliteStore } = storeOver(tree, 'sqlite');

        await sqliteStore.listDescendantsByPath('/u/tree');

        expect(db.lookups).toHaveLength(0);
        expect(db.statements[0]!.params).toEqual(['/u/tree/%']);
    });
});

describe('FSEntryStore deletion', () => {
    it('deletes one entry and clears its cache keys', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/del.txt`);
        await store.getEntryByUuid(file.uuid);

        await store.deleteEntry(file);

        await expect(store.getEntryByUuid(file.uuid)).resolves.toBeNull();
        await expect(
            server.clients.redis.get(`prodfsv2:fsentry:uuid:${file.uuid}`),
        ).resolves.toBeNull();
    });

    it('deletes a batch and no-ops on an empty one', async () => {
        const user = await makeUser();
        const entries = [
            await createFile(user, `${user.home}/Documents/d1.txt`),
            await createFile(user, `${user.home}/Documents/d2.txt`),
        ];

        await store.deleteEntries([]);
        await store.deleteEntries(entries);

        for (const entry of entries) {
            await expect(store.getEntryByUuid(entry.uuid)).resolves.toBeNull();
        }
    });
});

describe('FSEntryStore pending upload sessions', () => {
    const makeSession = (
        user: StoreUser,
        over: Record<string, unknown> = {},
    ) => ({
        sessionId: uuidv4(),
        userId: user.userId,
        appId: null,
        parentUid: 'parent-uid',
        parentPath: `${user.home}/Documents`,
        targetName: 'p.txt',
        targetPath: `${user.home}/Documents/p.txt`,
        overwriteTargetUid: null,
        contentType: 'text/plain',
        size: 4,
        checksumSha256: null,
        uploadMode: 'single' as const,
        multipartUploadId: null,
        multipartPartSize: null,
        multipartPartCount: null,
        storageProvider: 's3',
        bucket: 'puter-local',
        bucketRegion: 'us-west-2',
        objectKey: uuidv4(),
        metadataJson: '{}',
        expiresAt: Date.now() + 60_000,
        ...over,
    });

    it('creates a session and reads it back by id', async () => {
        const user = await makeUser();
        const input = makeSession(user);

        const created = await store.createPendingEntry(input);
        expect(created).toMatchObject({
            sessionId: input.sessionId,
            status: 'pending',
            objectKey: input.objectKey,
        });

        await expect(
            store.getPendingEntryBySessionId(input.sessionId),
        ).resolves.toMatchObject({ sessionId: input.sessionId });
        await expect(
            store.getPendingEntryBySessionId(uuidv4()),
        ).resolves.toBeNull();
    });

    it('returns an ordered array for a batch read, with holes for misses', async () => {
        const user = await makeUser();
        const first = makeSession(user);
        const second = makeSession(user, {
            targetPath: `${user.home}/Documents/p2.txt`,
        });
        await store.batchCreatePendingEntries([first, second]);
        await expect(store.batchCreatePendingEntries([])).resolves.toEqual([]);

        const read = await store.getPendingEntriesBySessionIds([
            second.sessionId,
            'missing',
            first.sessionId,
        ]);
        expect(read.map((session) => session?.sessionId ?? null)).toEqual([
            second.sessionId,
            null,
            first.sessionId,
        ]);
        await expect(store.getPendingEntriesBySessionIds([])).resolves.toEqual(
            [],
        );
    });

    it('records failed and aborted transitions', async () => {
        const user = await makeUser();
        const failed = makeSession(user);
        const aborted = makeSession(user);
        await store.batchCreatePendingEntries([failed, aborted]);

        await expect(
            store.markPendingEntriesFailed([failed.sessionId], 'upload broke'),
        ).resolves.toEqual(new Set([failed.sessionId]));
        await expect(
            store.abortPendingEntry(aborted.sessionId, 'caller aborted'),
        ).resolves.toBe(true);

        await expect(
            store.getPendingEntryBySessionId(failed.sessionId),
        ).resolves.toMatchObject({
            status: 'failed',
            failureReason: 'upload broke',
        });
        await expect(
            store.getPendingEntryBySessionId(aborted.sessionId),
        ).resolves.toMatchObject({
            status: 'aborted',
            failureReason: 'caller aborted',
        });
    });

    it('ignores status transitions for unknown or empty session lists', async () => {
        await expect(
            store.markPendingEntriesFailed([], 'x'),
        ).resolves.toEqual(new Set());
        await expect(
            store.markPendingEntriesFailed([uuidv4()], 'x'),
        ).resolves.toEqual(new Set());
    });

    it('leaves a completed session completed and reports only what it marked', async () => {
        const user = await makeUser();
        const completed = await store.createPendingEntry(makeSession(user));
        const pending = await store.createPendingEntry(makeSession(user));
        await store.completePendingEntry(completed, {
            userId: user.userId,
            uuid: completed.objectKey,
            path: completed.targetPath,
            size: 4,
            bucket: 'puter-local',
            bucketRegion: 'us-west-2',
        });

        await expect(
            store.abortPendingEntry(completed.sessionId, 'caller aborted'),
        ).resolves.toBe(false);
        await expect(
            store.markPendingEntriesFailed(
                [completed.sessionId, pending.sessionId],
                'broke',
            ),
        ).resolves.toEqual(new Set([pending.sessionId]));
        await expect(
            store.getPendingEntryBySessionId(completed.sessionId),
        ).resolves.toMatchObject({ status: 'completed' });
        await expect(
            store.getPendingEntryBySessionId(pending.sessionId),
        ).resolves.toMatchObject({ status: 'failed' });
    });

    it('creates the real entry when a session completes', async () => {
        const user = await makeUser();
        const session = await store.createPendingEntry(makeSession(user));

        const entry = await store.completePendingEntry(session, {
            userId: user.userId,
            uuid: session.objectKey,
            path: session.targetPath,
            size: 4,
            bucket: 'puter-local',
            bucketRegion: 'us-west-2',
        });

        expect(entry).toMatchObject({
            uuid: session.objectKey,
            path: session.targetPath,
            size: 4,
        });
        await expect(
            store.getPendingEntryBySessionId(session.sessionId),
        ).resolves.toMatchObject({ status: 'completed' });
    });

    it('completes a batch of sessions in one pass', async () => {
        const user = await makeUser();
        const first = makeSession(user, {
            targetPath: `${user.home}/Documents/bp1.txt`,
        });
        const second = makeSession(user, {
            targetPath: `${user.home}/Documents/bp2.txt`,
        });
        const [firstSession, secondSession] =
            await store.batchCreatePendingEntries([first, second]);

        await expect(store.batchCompletePendingEntries([])).resolves.toEqual(
            [],
        );
        const entries = await store.batchCompletePendingEntries([
            {
                session: firstSession!,
                finalData: {
                    userId: user.userId,
                    uuid: first.objectKey,
                    path: first.targetPath,
                    size: 1,
                    bucket: 'puter-local',
                    bucketRegion: 'us-west-2',
                },
            },
            {
                session: secondSession!,
                finalData: {
                    userId: user.userId,
                    uuid: second.objectKey,
                    path: second.targetPath,
                    size: 2,
                    bucket: 'puter-local',
                    bucketRegion: 'us-west-2',
                },
            },
        ]);

        expect(entries.map((entry) => entry.path)).toEqual([
            first.targetPath,
            second.targetPath,
        ]);
        for (const session of [first, second]) {
            await expect(
                store.getPendingEntryBySessionId(session.sessionId),
            ).resolves.toMatchObject({ status: 'completed' });
        }
    });

    const finalDataFor = (
        user: StoreUser,
        session: { objectKey: string; targetPath: string },
    ): FSEntryCreateInput => ({
        userId: user.userId,
        uuid: session.objectKey,
        path: session.targetPath,
        size: 4,
        bucket: 'puter-local',
        bucketRegion: 'us-west-2',
    });

    it('completes from the caller’s copy without reading the session back', async () => {
        const user = await makeUser();
        const session = await store.createPendingEntry(
            makeSession(user, {
                targetPath: `${user.home}/Documents/in-hand.txt`,
            }),
        );
        // Written in between: the completion still rewrites every field a
        // status change touches.
        await store.markPendingEntriesFailed([session.sessionId], 'flaky');

        const get = vi.spyOn(server.stores.kv, 'get');
        try {
            await store.completePendingEntry(
                session,
                finalDataFor(user, session),
            );
            expect(get).not.toHaveBeenCalled();
        } finally {
            get.mockRestore();
        }

        const stored = (await store.getPendingEntryBySessionId(
            session.sessionId,
        ))!;
        expect(stored).toEqual({
            ...session,
            status: 'completed',
            failureReason: null,
            updatedAt: stored.completedAt,
            consumedAt: stored.completedAt,
            completedAt: expect.any(Number),
        });
    });

    it('does not rewrite a session whose record is already gone', async () => {
        const user = await makeUser();
        const session = await store.createPendingEntry(
            makeSession(user, {
                targetPath: `${user.home}/Documents/lapsed.txt`,
                expiresAt:
                    Date.now() -
                    PENDING_UPLOAD_SESSION_RETENTION_SECONDS * 1000 -
                    1_000,
            }),
        );
        await expect(
            store.getPendingEntryBySessionId(session.sessionId),
        ).resolves.toBeNull();

        const put = vi.spyOn(server.stores.kv, 'batchPut');
        try {
            const entry = await store.completePendingEntry(
                session,
                finalDataFor(user, session),
            );
            expect(entry.path).toBe(session.targetPath);
            expect(put).not.toHaveBeenCalled();
        } finally {
            put.mockRestore();
        }
    });

    describe('partitioning', () => {
        const readStored = async (sessionId: string, partitioned: boolean) => {
            const { res } = await server.stores.kv.get(
                { key: toPendingUploadSessionKey(sessionId) },
                partitioned
                    ? {
                          systemPartition:
                              toPendingUploadSessionPartition(sessionId),
                      }
                    : undefined,
            );
            return res;
        };

        /** Write a session where it lived before sessions were partitioned. */
        const seedUnpartitioned = async (
            input: ReturnType<typeof makeSession>,
        ) => {
            await server.stores.kv.batchPut({
                items: [
                    {
                        key: toPendingUploadSessionKey(input.sessionId),
                        value: toPendingUploadSession(input, Date.now()),
                        expireAt: toPendingUploadSessionRecordExpirySeconds(
                            input.expiresAt,
                        ),
                    },
                ],
            });
        };

        it('writes each session to its own partition, not the shared system namespace', async () => {
            const user = await makeUser();
            const sessions = Array.from({ length: 40 }, () =>
                makeSession(user),
            );
            await store.batchCreatePendingEntries(sessions);

            const partitions = new Set(
                sessions.map((session) =>
                    toPendingUploadSessionPartition(session.sessionId),
                ),
            );
            expect(partitions.size).toBeGreaterThan(1);
            for (const session of sessions) {
                await expect(
                    readStored(session.sessionId, true),
                ).resolves.toMatchObject({ sessionId: session.sessionId });
                await expect(
                    readStored(session.sessionId, false),
                ).resolves.toBeNull();
            }
        });

        it('writes status changes to the partition the session was created in', async () => {
            const user = await makeUser();
            const session = makeSession(user);
            await store.createPendingEntry(session);

            await store.markPendingEntriesFailed([session.sessionId], 'broke');

            await expect(
                readStored(session.sessionId, true),
            ).resolves.toMatchObject({
                status: 'failed',
                failureReason: 'broke',
            });
            await expect(
                readStored(session.sessionId, false),
            ).resolves.toBeNull();
        });

        it('still reads a session written before partitioning', async () => {
            const user = await makeUser();
            const legacy = makeSession(user);
            const current = makeSession(user);
            await seedUnpartitioned(legacy);
            await store.createPendingEntry(current);

            await expect(
                store.getPendingEntryBySessionId(legacy.sessionId),
            ).resolves.toMatchObject({
                sessionId: legacy.sessionId,
                status: 'pending',
            });
            const read = await store.getPendingEntriesBySessionIds([
                legacy.sessionId,
                'missing',
                current.sessionId,
            ]);
            expect(read.map((session) => session?.sessionId ?? null)).toEqual([
                legacy.sessionId,
                null,
                current.sessionId,
            ]);
        });

        it('moves an unpartitioned session to its partition on its next update', async () => {
            const user = await makeUser();
            const legacy = makeSession(user);
            await seedUnpartitioned(legacy);

            await store.markPendingEntriesFailed([legacy.sessionId], 'broke');

            await expect(
                readStored(legacy.sessionId, true),
            ).resolves.toMatchObject({ status: 'failed' });
            // The partition wins over the stale copy left behind.
            await expect(
                readStored(legacy.sessionId, false),
            ).resolves.toMatchObject({ status: 'pending' });
            await expect(
                store.getPendingEntryBySessionId(legacy.sessionId),
            ).resolves.toMatchObject({ status: 'failed' });
        });
    });
});

describe('FSEntryStore storage allowance', () => {
    it('adds a bonus contributed by a storage.quota.bonus listener', async () => {
        const user = await makeUser();
        await createFile(user, `${user.home}/Documents/q.txt`, { size: 7 });

        const bonus = (
            _key: string,
            event: { userId: number; extra: number },
        ) => {
            if (event.userId === user.userId) event.extra = 500;
        };
        server.clients.event.on('storage.quota.bonus', bonus);

        const allowance = await store.getUserStorageAllowance(user.userId);
        expect(allowance.curr).toBe(7);
        expect(allowance.max).toBeGreaterThan(500);

        server.clients.event.off?.('storage.quota.bonus', bonus);
    });

    it('runs bonus listeners together, each adding its share, and names the user by uuid', async () => {
        const user = await makeUser();
        const { uuid } = (await server.stores.user.getById(user.userId))!;
        let inFlight = 0;
        let peak = 0;
        const seen: unknown[] = [];
        const share =
            (bytes: number) =>
            async (
                _key: string,
                event: { userId: number; userUuid?: string; extra: number },
            ) => {
                if (event.userId !== user.userId) return;
                seen.push(event.userUuid);
                inFlight++;
                peak = Math.max(peak, inFlight);
                const granted = await new Promise<number>((resolve) =>
                    setTimeout(() => resolve(bytes), 10),
                );
                inFlight--;
                event.extra += granted;
            };
        const listeners = [share(100), share(1000)];
        for (const listener of listeners) {
            server.clients.event.on('storage.quota.bonus', listener);
        }
        // The shared server doesn't limit storage, so `max` would ignore the
        // bonus; same clients, limited config.
        const limited = new FSEntryStore(
            { port: 0, extensions: [], is_storage_limited: true },
            server.clients as ConstructorParameters<typeof FSEntryStore>[1],
            server.stores as ConstructorParameters<typeof FSEntryStore>[2],
        );
        try {
            for (const consistentRead of [false, true]) {
                await expect(
                    limited.getUserStorageAllowance(user.userId, {
                        consistentRead,
                    }),
                ).resolves.toEqual({ curr: 0, max: 100 * 1024 * 1024 + 1100 });
            }
        } finally {
            for (const listener of listeners) {
                server.clients.event.off('storage.quota.bonus', listener);
            }
        }
        expect(peak).toBe(2);
        expect(seen).toEqual([uuid, uuid, uuid, uuid]);
    });

    it('raises the whole allowance to what a listener guarantees, never lowers it', async () => {
        const user = await makeUser();
        let atLeast = 1024 ** 4;
        const listener = (
            _key: string,
            event: { userId: number; extra: number; atLeast?: number },
        ) => {
            if (event.userId !== user.userId) return;
            event.extra += 100;
            event.atLeast = atLeast;
        };
        server.clients.event.on('storage.quota.bonus', listener);
        const limited = new FSEntryStore(
            { port: 0, extensions: [], is_storage_limited: true },
            server.clients as ConstructorParameters<typeof FSEntryStore>[1],
            server.stores as ConstructorParameters<typeof FSEntryStore>[2],
        );
        const max = async () =>
            (await limited.getUserStorageAllowance(user.userId)).max;
        try {
            expect(await max()).toBe(1024 ** 4);
            atLeast = 1;
            expect(await max()).toBe(100 * 1024 * 1024 + 100);
        } finally {
            server.clients.event.off('storage.quota.bonus', listener);
        }
    });

    it('surfaces a failed allowance read and never asks the listeners without the user row', async () => {
        const user = await makeUser();
        const db = server.clients.db;
        const originalRead = (Object.getPrototypeOf(db) as typeof db).read;
        const asked: unknown[] = [];
        let firstAsked!: () => void;
        const askedOnce = new Promise<void>((resolve) => {
            firstAsked = resolve;
        });
        const listener = (_key: string, event: { userId: number }) => {
            if (event.userId !== user.userId) return;
            asked.push(event);
            firstAsked();
        };
        server.clients.event.on('storage.quota.bonus', listener);
        const failOn = (fragment: string) =>
            vi
                .spyOn(db, 'read')
                .mockImplementation(async (sql: string, params?: unknown[]) => {
                    if (sql.includes(fragment)) throw new Error(fragment);
                    return originalRead.call(db, sql, params);
                });
        try {
            // The listeners start off the user row, beside the usage read, so
            // a failed usage read still surfaces while they run.
            const usageSpy = failOn('SUM(size)');
            await expect(
                store.getUserStorageAllowance(user.userId),
            ).rejects.toThrow('SUM(size)');
            usageSpy.mockRestore();
            await askedOnce;

            const userSpy = vi
                .spyOn(server.stores.user, 'getById')
                .mockRejectedValue(new Error('user row'));
            await expect(
                store.getUserStorageAllowance(user.userId),
            ).rejects.toThrow('user row');
            userSpy.mockRestore();
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(asked).toHaveLength(1);
        } finally {
            server.clients.event.off('storage.quota.bonus', listener);
        }
    });
});

describe('FSEntryStore created-file row', () => {
    /** Primary reads of rows just inserted, during `run`. */
    const countReadBacks = async (run: () => Promise<unknown>) => {
        const spy = vi.spyOn(server.clients.db, 'pread');
        try {
            await run();
            return spy.mock.calls.filter(([sql]) =>
                String(sql).includes('WHERE uuid IN'),
            ).length;
        } finally {
            spy.mockRestore();
        }
    };

    /** Mapped and serialized, the entry must match the stored row exactly. */
    const expectStored = async (entry: FSEntry) => {
        const stored = await store.getEntryByUuidFromPrimary(entry.uuid);
        expect(entry).toStrictEqual(stored);
        expect(JSON.stringify(entry)).toBe(JSON.stringify(stored));
        return stored!;
    };

    /** Runs `run` with fsentries inserts reporting `warningStatus`. */
    const withInsertWarnings = async <T>(
        warningStatus: number,
        run: () => Promise<T>,
    ): Promise<T> => {
        const db = server.clients.db;
        const originalWrite = (Object.getPrototypeOf(db) as typeof db).write;
        const spy = vi
            .spyOn(db, 'write')
            .mockImplementation(async (sql: string, params?: unknown[]) => {
                const result = await originalWrite.call(db, sql, params);
                return /INTO\s+`?fsentries`?/i.test(sql)
                    ? { ...result, warningStatus }
                    : result;
            });
        try {
            return await run();
        } finally {
            spy.mockRestore();
        }
    };

    // SQLite never vouches for an insert, so its schema is checked against
    // the built row with the clean result MySQL reports.
    const vouchedOnSqlite = <T>(run: () => Promise<T>): Promise<T> =>
        server.clients.db.engineName === 'sqlite'
            ? withInsertWarnings(0, run)
            : run();

    it('returns what the database stored, field for field, without reading it back', async () => {
        const user = await makeUser();
        const app = (await server.stores.app.create(
            {
                name: `row-${uuidv4()}`,
                title: 'Created row test',
                index_url: 'https://created-row.test/',
            },
            { ownerUserId: user.userId },
        )) as { id: number };
        const cases: Array<[string, Partial<FSEntryCreateInput>]> = [
            ['plain.txt', {}],
            [
                'every-column.png',
                {
                    size: 2 ** 40,
                    isPublic: true,
                    immutable: true,
                    thumbnail: 'data:image/png;base64,AAAA',
                    associatedAppId: app.id,
                    metadata: { note: 'é €', nested: { n: 1 } },
                    contentType: 'image/png',
                    checksumSha256: 'abc123',
                },
            ],
            [
                'raw-metadata.bin',
                { size: 0, isPublic: false, metadata: '{"b":2, "a":1}' },
            ],
            ['nullish.txt', { isPublic: null, metadata: null }],
            ['ünïcödé 🔥 名前 trailing .txt', { thumbnail: 'café' }],
        ];

        for (const [name, over] of cases) {
            let entry!: FSEntry;
            const readBacks = await countReadBacks(() =>
                vouchedOnSqlite(async () => {
                    entry = await createFile(
                        user,
                        `${user.home}/Documents/${name}`,
                        over,
                    );
                }),
            );
            // Postgres reports no insert id for this statement.
            expect(readBacks).toBe(
                server.clients.db.engineName === 'postgres' ? 1 : 0,
            );
            await expectStored(entry);
            await expect(
                store.getEntryByPath(`${user.home}/Documents/${name}`),
            ).resolves.toStrictEqual(entry);
        }
    });

    it('reads the row back when a value may not be stored as sent', async () => {
        const user = await makeUser();
        const cases: Array<[string, Partial<FSEntryCreateInput>]> = [
            // A lone surrogate reaches the database as U+FFFD.
            ['surrogate.txt', { metadata: 'bad \ud800 text' }],
        ];
        // MySQL rounds a fractional integer without a warning; Postgres
        // rejects it.
        if (server.clients.db.engineName !== 'postgres') {
            cases.push(['fraction.txt', { size: 1.5 }]);
        }
        for (const [name, over] of cases) {
            let entry!: FSEntry;
            const readBacks = await countReadBacks(() =>
                vouchedOnSqlite(async () => {
                    entry = await createFile(
                        user,
                        `${user.home}/Documents/${name}`,
                        over,
                    );
                }),
            );
            expect(readBacks).toBe(1);
            await expectStored(entry);
        }
    });

    it('reads the row back when the insert raised a warning', async () => {
        const user = await makeUser();
        let entry!: FSEntry;
        const readBacks = await countReadBacks(() =>
            withInsertWarnings(1, async () => {
                entry = await createFile(
                    user,
                    `${user.home}/Documents/warned.txt`,
                );
            }),
        );
        expect(readBacks).toBe(1);
        await expectStored(entry);
    });

    // SQLite hands a new row the rowid of a deleted last row, and nothing
    // clears a subdomain still naming that id, so only a read sees the join.
    it('returns the stored row when the new id once named a deleted row', async () => {
        const user = await makeUser();
        const hosted = await createFile(
            user,
            `${user.home}/Public/hosted.html`,
        );
        await server.stores.subdomain.create({
            userId: user.userId,
            subdomain: `reused-${Math.random().toString(36).slice(2, 10)}`,
            rootDirId: hosted.id,
        });
        await store.deleteEntry(hosted);

        const fresh = await createFile(
            user,
            `${user.home}/Documents/fresh.txt`,
        );
        await expectStored(fresh);
    });

    it('reads a multi-row insert back in one query', async () => {
        const user = await makeUser();
        let entries!: FSEntry[];
        const readBacks = await countReadBacks(async () => {
            entries = await store.batchCreateEntries(
                ['m1.txt', 'm2.txt', 'm3.txt'].map((name) => ({
                    userId: user.userId,
                    uuid: uuidv4(),
                    path: `${user.home}/Documents/${name}`,
                    size: 3,
                    bucket: 'puter-local',
                    bucketRegion: 'us-west-2',
                })),
            );
        });
        expect(readBacks).toBe(1);
        for (const entry of entries) await expectStored(entry);
    });
});

describe('FSEntryStore lost-insert recovery', () => {
    /**
     * Drop the batch INSERT carrying `uuid` and optionally let a competing
     * writer land its own row first: exactly the state INSERT IGNORE leaves
     * behind when two writers race for the same `(parent_id, name)`.
     */
    const loseInsertRace = (
        uuid: string,
        winnerWrites?: () => Promise<void>,
    ) => {
        const db = server.clients.db;
        const originalWrite = (Object.getPrototypeOf(db) as typeof db).write;
        return vi
            .spyOn(db, 'write')
            .mockImplementation(async (sql: string, params?: unknown[]) => {
                const carriesOurRow = (params ?? []).includes(uuid);
                if (/INTO\s+`?fsentries`?/i.test(sql) && carriesOurRow) {
                    await winnerWrites?.();
                    return { affectedRows: 0 };
                }
                return originalWrite.call(db, sql, params);
            });
    };

    const insertCompetitor = async (
        user: StoreUser,
        parentPath: string,
        name: string,
        isDir: boolean,
    ): Promise<void> => {
        const parent = (await store.getEntryByPath(parentPath))!;
        await server.clients.db.write(
            `INSERT INTO fsentries
             (uuid, user_id, parent_id, parent_uid, name, path, is_dir, created, modified, accessed, size)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                uuidv4(),
                user.userId,
                parent.id,
                parent.uuid,
                name,
                `${parentPath}/${name}`,
                server.clients.db.booleanValue(isDir),
                0,
                0,
                0,
                isDir ? 0 : 5,
            ],
        );
    };

    it('reports a conflict when the row vanished and nothing took its place', async () => {
        const user = await makeUser();
        const uuid = uuidv4();
        const spy = loseInsertRace(uuid);

        const error = await caught(() =>
            store.batchCreateEntries([
                {
                    userId: user.userId,
                    uuid,
                    path: `${user.home}/Documents/lost.txt`,
                    size: 1,
                    bucket: 'puter-local',
                    bucketRegion: 'us-west-2',
                },
            ]),
        );

        expect(error.statusCode).toBe(409);
        expect(error.message).toContain('already exists');
        spy.mockRestore();
    });

    it('reports a conflict when the race winner is a directory', async () => {
        const user = await makeUser();
        const uuid = uuidv4();
        const spy = loseInsertRace(uuid, () =>
            insertCompetitor(user, `${user.home}/Documents`, 'wonbydir', true),
        );

        const error = await caught(() =>
            store.batchCreateEntries([
                {
                    userId: user.userId,
                    uuid,
                    path: `${user.home}/Documents/wonbydir`,
                    size: 1,
                    overwrite: true,
                    bucket: 'puter-local',
                    bucketRegion: 'us-west-2',
                },
            ]),
        );

        expect(error.legacyCode).toBe('cannot_overwrite_a_directory');
        spy.mockRestore();
    });

    it('reports a conflict when the race winner is a file and overwrite was not asked for', async () => {
        const user = await makeUser();
        const uuid = uuidv4();
        const spy = loseInsertRace(uuid, () =>
            insertCompetitor(
                user,
                `${user.home}/Documents`,
                'wonbyfile.txt',
                false,
            ),
        );

        const error = await caught(() =>
            store.batchCreateEntries([
                {
                    userId: user.userId,
                    uuid,
                    path: `${user.home}/Documents/wonbyfile.txt`,
                    size: 1,
                    bucket: 'puter-local',
                    bucketRegion: 'us-west-2',
                },
            ]),
        );

        expect(error.statusCode).toBe(409);
        expect(error.legacyCode).toBe('conflict');
        spy.mockRestore();
    });

    it('hands back the race winner untouched when overwrite was requested', async () => {
        const user = await makeUser();
        const uuid = uuidv4();
        const spy = loseInsertRace(uuid, () =>
            insertCompetitor(
                user,
                `${user.home}/Documents`,
                'recovered.txt',
                false,
            ),
        );

        const [entry] = await store.batchCreateEntries([
            {
                userId: user.userId,
                uuid,
                path: `${user.home}/Documents/recovered.txt`,
                size: 77,
                overwrite: true,
                thumbnail: 'thumb',
                bucket: 'puter-local',
                bucketRegion: 'us-west-2',
            },
        ]);
        spy.mockRestore();

        // Our object is under `uuid`, not the winner's key, so the winner's
        // row is returned as it stands for the caller to move the bytes onto.
        expect(entry?.uuid).not.toBe(uuid);
        expect(entry?.size).not.toBe(77);
        expect(entry?.thumbnail).not.toBe('thumb');
        await expect(
            store.getEntryByPath(`${user.home}/Documents/recovered.txt`),
        ).resolves.toMatchObject({ size: entry?.size, uuid: entry?.uuid });
    });
});

describe('FSEntryStore replace-only writes', () => {
    const renameRow = async (uuid: string, path: string) => {
        await server.clients.db.write(
            'UPDATE fsentries SET name = ?, path = ? WHERE uuid = ?',
            [path.split('/').pop(), path, uuid],
        );
        await store.invalidateEntryCacheByUuid(uuid);
        await server.clients.redis.flushall?.();
    };

    const replace = (
        user: StoreUser,
        entry: FSEntry,
        size: number,
    ): FSEntryCreateInput => ({
        userId: user.userId,
        uuid: entry.uuid,
        path: entry.path,
        size,
        bucket: 'puter-local',
        bucketRegion: 'us-west-2',
        overwrite: true,
        replaceOnly: true,
    });

    /** Replica reads run `hide` over their rows; primary reads see them all. */
    const laggingReplica = (
        hide: (sql: string, row: Record<string, unknown>) => Promise<boolean>,
    ) => {
        const db = server.clients.db;
        const read = (Object.getPrototypeOf(db) as typeof db).read;
        const primary = vi
            .spyOn(db, 'pread')
            .mockImplementation((sql, params) => read.call(db, sql, params));
        const replica = vi
            .spyOn(db, 'read')
            .mockImplementation(async (sql, params) => {
                const rows = await read.call(db, sql, params);
                const kept: Record<string, unknown>[] = [];
                for (const row of rows) {
                    if (!(await hide(sql, row))) kept.push(row);
                }
                return kept;
            });
        return () => {
            primary.mockRestore();
            replica.mockRestore();
        };
    };

    it('writes nothing of a batch when one replace finds its row moved', async () => {
        const user = await makeUser();
        const kept = await createFile(user, `${user.home}/Documents/ro-a.txt`);
        const moved = await createFile(user, `${user.home}/Documents/ro-b.txt`);
        await renameRow(moved.uuid, `${user.home}/Documents/ro-b-away.txt`);

        const error = await caught(() =>
            store.batchCreateEntries(
                [replace(user, kept, 9), replace(user, moved, 9)],
                true,
            ),
        );

        expect(error.statusCode).toBe(409);
        expect((await store.getEntryByUuidFromPrimary(kept.uuid))?.size).toBe(
            1,
        );
    });

    it('leaves a row moved after it was read where it went', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/ro-c.txt`);
        await server.clients.redis.flushall?.();
        const awayPath = `${user.home}/Documents/ro-c-away.txt`;
        let moved = false;
        const restore = laggingReplica(async (sql, row) => {
            if (!moved && /path IN/.test(sql) && row.uuid === file.uuid) {
                moved = true;
                await renameRow(file.uuid, awayPath);
            }
            return false;
        });

        const error = await caught(() =>
            store.batchCreateEntries([replace(user, file, 9)], true),
        );
        restore();

        expect(error.statusCode).toBe(409);
        await expect(
            store.getEntryByUuidFromPrimary(file.uuid),
        ).resolves.toMatchObject({ path: awayPath, size: 1 });
    });

    it('replaces a legacy row with no parent id or stored path', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/ro-f.txt`);
        await server.clients.db.write(
            'UPDATE fsentries SET parent_id = NULL WHERE uuid = ?',
            [file.uuid],
        );
        await blankPath(file.uuid);

        const [entry] = await store.batchCreateEntries(
            [replace(user, file, 6)],
            true,
        );

        expect(entry).toMatchObject({ uuid: file.uuid, size: 6 });
        await expect(
            store.getEntryByUuidFromPrimary(file.uuid),
        ).resolves.toMatchObject({ path: file.path, size: 6 });
    });

    it('finds a row the replica has not seen yet on the primary', async () => {
        const user = await makeUser();
        const seen = await createFile(user, `${user.home}/Documents/ro-d.txt`);
        const fresh = await createFile(user, `${user.home}/Documents/ro-e.txt`);
        await server.clients.redis.flushall?.();
        const restore = laggingReplica(
            async (_sql, row) => row.uuid === fresh.uuid,
        );

        const entries = await store.batchCreateEntries(
            [replace(user, seen, 7), replace(user, fresh, 8)],
            true,
        );
        restore();

        expect(entries.map((entry) => [entry.uuid, entry.size])).toEqual([
            [seen.uuid, 7],
            [fresh.uuid, 8],
        ]);
    });
});

describe('FSEntryStore conditional size', () => {
    it('sets a size only while the row still has the one expected', async () => {
        const user = await makeUser();
        const file = await createFile(user, `${user.home}/Documents/cas.txt`, {
            size: 3,
        });

        await expect(store.setSizeIfUnchanged(file.uuid, 4, 9)).resolves.toBe(
            false,
        );
        await expect(store.setSizeIfUnchanged(file.uuid, 3, 9)).resolves.toBe(
            true,
        );
        expect((await store.getEntryByUuid(file.uuid))?.size).toBe(9);
    });
});

describe('FSEntryStore subtree walks', () => {
    let user: StoreUser;
    let root: FSEntry;
    let documents: FSEntry;

    beforeAll(async () => {
        user = await makeUser();
        documents = (await store.getEntryByPath(`${user.home}/Documents`))!;
        root = await store.createNonFileEntry({
            parent: documents,
            name: 'walk',
            kind: 'directory',
        });
        const sub = await store.createNonFileEntry({
            parent: root,
            name: 'sub',
            kind: 'directory',
        });
        await store.createNonFileEntry({
            parent: root,
            name: 'empty',
            kind: 'directory',
        });
        await createFile(user, `${root.path}/a.txt`);
        await createFile(user, `${root.path}/b.txt`);
        await createFile(user, `${sub.path}/c.txt`);
        await createFile(user, `${sub.path}/d.txt`);
        // Sorts after `sub/*` by path, so path order would interleave depths.
        await createFile(user, `${root.path}/z.txt`);
    });

    it('reads the chain above a path deepest first, skipping missing levels', async () => {
        const file = `${root.path}/sub/c.txt`;
        const ancestors = await store.getAncestors(file);
        expect(ancestors.map((e) => e.path)).toEqual([
            file,
            `${root.path}/sub`,
            root.path,
            documents.path,
            user.home,
        ]);
        await expect(store.getAncestorChain(file)).resolves.toEqual(
            ancestors.map((e) => ({ uid: e.uid, path: e.path })),
        );
        // A path that isn't there yet still reports what is above it.
        const missing = await store.getAncestorChain(`${root.path}/nope/x`);
        expect(missing[0]?.path).toBe(root.path);
        await expect(store.getAncestorChain('/')).resolves.toEqual([]);
    });

    it('probes for children without listing them', async () => {
        await expect(store.hasChildren(root)).resolves.toBe(true);
        const empty = await store.getEntryByPath(`${root.path}/empty`);
        await expect(store.hasChildren(empty!)).resolves.toBe(false);
    });

    it('sees a child whose name starts outside the BMP', async () => {
        const holder = await store.createNonFileEntry({
            parent: documents,
            name: 'emoji-only',
            kind: 'directory',
        });
        await createFile(user, `${holder.path}/🔥 notes.txt`);
        await expect(store.hasChildren(holder)).resolves.toBe(true);
    });

    /** Every entry under `top`, `limit` children at a time, a level per pass. */
    const walk = async (top: FSEntry, limit: number) => {
        const seen: FSEntry[] = [];
        for (let level = [top]; level.length > 0; ) {
            const next: FSEntry[] = [];
            let after: FSEntry | undefined;
            for (;;) {
                const page = await store.listChildrenOfParents(level, {
                    limit,
                    after,
                });
                seen.push(...page);
                next.push(...page.filter((entry) => entry.isDir));
                if (page.length < limit) break;
                after = page[page.length - 1];
            }
            level = next;
        }
        return seen;
    };

    it('pages the children of several directories, each once', async () => {
        const all = await store.listDescendantsByPath(root.path);
        const seen = await walk(root, 2);

        const paths = (entries: FSEntry[]) => entries.map((e) => e.path);
        expect([...paths(seen)].sort()).toEqual([...paths(all)].sort());
        expect(new Set(paths(seen)).size).toBe(all.length);
        // Each directory comes before everything under it.
        const position = new Map(seen.map((e, i) => [e.path, i]));
        for (const entry of seen) {
            const parent = position.get(entry.path.replace(/\/[^/]+$/, ''));
            if (parent !== undefined)
                expect(parent).toBeLessThan(position.get(entry.path)!);
        }
    });

    it('gives a child stored without a path the one its parent implies', async () => {
        const holder = await store.createNonFileEntry({
            parent: documents,
            name: 'walk-legacy',
            kind: 'directory',
        });
        const file = await createFile(user, `${holder.path}/old.txt`);
        await blankPath(file.uuid);

        const [child] = await store.listChildrenOfParents([holder], {
            limit: 10,
        });

        expect(child).toMatchObject({
            uuid: file.uuid,
            path: `${holder.path}/old.txt`,
        });
    });
});

describe('FSEntryStore lineage backfill under a lenient collation', () => {
    // MySQL's `name` collation matches some names the `path` collation
    // doesn't (`ß` = `s` by name, not by path). SQLite compares both
    // exactly, so the lineage read is handed the stored spelling instead.
    const matchNamesLeniently = (alias: string, stored: string) => {
        const db = server.clients.db;
        const originalRead = (Object.getPrototypeOf(db) as typeof db).read;
        return vi
            .spyOn(db, 'read')
            .mockImplementation(async (sql: string, params?: unknown[]) => {
                const lenient = sql.includes('segments(depth, name)')
                    ? params?.map((p) => (p === alias ? stored : p))
                    : params;
                return originalRead.call(db, sql, lenient);
            });
    };

    it('reads nothing at a name only the collation matches', async () => {
        const user = await makeUser();
        await store.getEntryByPath(`${user.home}/Desktop`);
        await server.clients.redis.flushall?.();

        const spy = matchNamesLeniently('Deßktop', 'Desktop');
        try {
            await expect(
                store.getEntryByPath(`${user.home}/Deßktop`),
            ).resolves.toBeNull();
        } finally {
            spy.mockRestore();
        }
    });

    it('writes the stored path, not the requested spelling', async () => {
        const user = await makeUser();
        const desktop = (await store.getEntryByPath(`${user.home}/Desktop`))!;
        await server.clients.redis.flushall?.();

        const spy = matchNamesLeniently('Deßktop', 'Desktop');
        try {
            const resolved = await store.getEntryByPath(
                `${user.home}/Deßktop`,
                { foldedNames: true },
            );
            expect(resolved?.uuid).toBe(desktop.uuid);
            expect(resolved?.path).toBe(`${user.home}/Desktop`);
        } finally {
            spy.mockRestore();
        }
        await expect(pathOf(desktop.uuid)).resolves.toBe(
            `${user.home}/Desktop`,
        );
    });

    it('heals a path-less row with its stored names', async () => {
        const user = await makeUser();
        const desktop = (await store.getEntryByPath(`${user.home}/Desktop`))!;
        await blankPath(desktop.uuid);

        const spy = matchNamesLeniently('Deßktop', 'Desktop');
        try {
            await store.getEntryByPath(`${user.home}/Deßktop`, {
                foldedNames: true,
            });
        } finally {
            spy.mockRestore();
        }
        await expect(pathOf(desktop.uuid)).resolves.toBe(
            `${user.home}/Desktop`,
        );
    });
});

describe('FSEntryStore lookups by a value that is not a string', () => {
    let lookupServer: PuterServer;

    beforeAll(async () => {
        lookupServer = await setupTestServer();
    });

    afterAll(async () => {
        await lookupServer?.shutdown();
    });

    it('match no row', async () => {
        const stores = lookupServer.stores;
        for (const value of [0, 1, true, ['x'], { uid: 'x' }]) {
            for (const row of [
                await stores.fsEntry.getEntryByUuid(value as never),
                await stores.fsEntry.getEntryByUuidFromPrimary(value as never),
            ])
                expect(row).toBeNull();
        }
    });
});

describe('FSEntryStore primary ancestor chain', () => {
    let user: StoreUser;
    beforeAll(async () => {
        user = await makeUser();
    });

    it('lists an entry and every folder above it, ending at the home folder', async () => {
        const leaf = await createFile(user, `${user.home}/Documents/leaf.txt`);
        const documents = (await store.getEntryByPath(
            `${user.home}/Documents`,
        ))!;
        const home = (await store.getEntryByPath(user.home))!;

        expect(await store.getAncestorUuidsFromPrimary(leaf.uuid)).toEqual({
            uuids: [leaf.uuid, documents.uuid, home.uuid],
            complete: true,
        });
    });

    it('reports a parent loop as an incomplete chain', async () => {
        const a = await createFile(user, `${user.home}/Documents/loop-a.txt`);
        const b = await createFile(user, `${user.home}/Documents/loop-b.txt`);
        for (const [child, parent] of [
            [a, b],
            [b, a],
        ] as const) {
            await server.clients.db.write(
                'UPDATE fsentries SET parent_uid = ?, parent_id = ? WHERE uuid = ?',
                [parent.uuid, parent.id, child.uuid],
            );
        }

        const chain = await store.getAncestorUuidsFromPrimary(a.uuid);

        expect(chain.complete).toBe(false);
        expect(new Set(chain.uuids)).toEqual(new Set([a.uuid, b.uuid]));
    });
});
