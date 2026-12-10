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

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { PuterServer } from '../../server.js';
import { setupTestServer } from '../../testUtil.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';
import {
    WORKER_SUBDOMAIN_PREFIX,
    type SubdomainStore,
} from './SubdomainStore.js';

// ── Test harness ────────────────────────────────────────────────────
//
// Boots one PuterServer (in-memory sqlite + mock redis) and drives the
// live SubdomainStore. These cases are about the read/write cache
// interleaving specifically — the driver-level behaviour is covered by
// SubdomainDriver.test.ts.

let server: PuterServer;
let store: SubdomainStore;

beforeAll(async () => {
    server = await setupTestServer();
    store = server.stores.subdomain as unknown as SubdomainStore;
});

afterAll(async () => {
    await server?.shutdown();
});

const makeUser = async (): Promise<number> => {
    const username = `sds-${Math.random().toString(36).slice(2, 10)}`;
    const created = await server.stores.user.create({
        username,
        uuid: uuidv4(),
        password: null,
        email: `${username}@test.local`,
        free_storage: 100 * 1024 * 1024,
        requires_email_confirmation: false,
    });
    return created.id;
};

/** Mirrors `SubdomainStore.#cacheKey` — the read path keys rows by name. */
const cacheKey = (subdomain: string) => `subdomains:name:${subdomain}`;

describe('SubdomainStore cache coherency', () => {
    it('a cache-miss read cannot resurrect a pre-update row', async () => {
        const userId = await makeUser();
        const subdomain = `sds-clobber-${Math.random().toString(36).slice(2, 8)}`;

        const row = await store.create({ userId, subdomain, rootDirId: 111 });

        // Force the next lookup down the cache-miss path, which is where the
        // read populates the cache. Past the create's change window, so the
        // read takes the replica path.
        await server.clients.redis.del(cacheKey(subdomain));
        await server.clients.redis.del(`${cacheKey(subdomain)}:deleted`);

        // Stall just the read path's own `set`. The update path writes
        // through `pipeline()`, so this leaves it untouched and lets the
        // read's write land *after* the update's — the ordering a real
        // Redis round-trip can produce under load.
        let releaseReadWrite: (() => void) | undefined;
        const stalled = new Promise<void>((resolve) => {
            releaseReadWrite = resolve;
        });
        const realSet = server.clients.redis.set.bind(server.clients.redis);
        const setSpy = vi
            .spyOn(server.clients.redis, 'set')
            .mockImplementationOnce(async (...args: unknown[]) => {
                await stalled;
                return realSet(...(args as Parameters<typeof realSet>));
            });

        try {
            // Read observes root_dir_id 111 and queues a cache write for it.
            const readBack = await store.getBySubdomain(subdomain);
            expect(readBack?.root_dir_id).toBe(111);

            // Update lands (and refreshes the cache) while that write is
            // still in flight.
            await store.update(row.uuid, { root_dir_id: 222 }, { userId });

            // Now let the stale write through.
            releaseReadWrite!();
            await vi.waitFor(() => expect(setSpy).toHaveBeenCalledTimes(1));
            // Drain the mocked write's continuation.
            await new Promise((r) => setImmediate(r));

            const after = await store.getBySubdomain(subdomain);
            expect(after?.root_dir_id).toBe(222);
        } finally {
            releaseReadWrite!();
            setSpy.mockRestore();
        }
    });

    it('update is visible to the next cache-backed read', async () => {
        const userId = await makeUser();
        const subdomain = `sds-update-${Math.random().toString(36).slice(2, 8)}`;
        const row = await store.create({ userId, subdomain, rootDirId: 1 });

        await store.getBySubdomain(subdomain);
        await store.update(row.uuid, { root_dir_id: 2 }, { userId });

        const after = await store.getBySubdomain(subdomain);
        expect(after?.root_dir_id).toBe(2);
    });

    it('update returns and caches the new row before the replica has it', async () => {
        const userId = await makeUser();
        const subdomain = `sds-lag-${Math.random().toString(36).slice(2, 8)}`;
        const row = await store.create({ userId, subdomain, rootDirId: 1 });

        // sqlite's pread delegates to read, so the primary is pinned to the
        // real one while replica reads of `subdomains` come back empty.
        const db = server.clients.db;
        const realRead = db.read.bind(db);
        const pread = vi.spyOn(db, 'pread').mockImplementation(realRead);
        const read = vi
            .spyOn(db, 'read')
            .mockImplementation(async (q, p) =>
                /FROM `subdomains`/u.test(q) ? [] : realRead(q, p),
            );
        let updated;
        try {
            updated = await store.update(
                row.uuid,
                { root_dir_id: 2 },
                { userId },
            );
        } finally {
            read.mockRestore();
            pread.mockRestore();
        }

        expect(updated?.root_dir_id).toBe(2);
        expect((await store.getBySubdomain(subdomain))?.root_dir_id).toBe(2);
    });

    it('update caches a value another writer committed after it, not its own patch', async () => {
        const userId = await makeUser();
        const subdomain = `sds-race-${Math.random().toString(36).slice(2, 8)}`;
        const row = await store.create({ userId, subdomain, rootDirId: 1 });

        // Another writer's update commits between this update and its readback.
        const db = server.clients.db;
        const realWrite = db.write.bind(db);
        const write = vi
            .spyOn(db, 'write')
            .mockImplementationOnce(async (q, p) => {
                const result = await realWrite(q, p);
                await realWrite(
                    'UPDATE `subdomains` SET `root_dir_id` = ? WHERE `uuid` = ?',
                    [3, row.uuid],
                );
                return result;
            });
        try {
            await store.update(row.uuid, { root_dir_id: 2 }, { userId });
        } finally {
            write.mockRestore();
        }

        expect(
            JSON.parse((await server.clients.redis.get(cacheKey(subdomain)))!)
                .root_dir_id,
        ).toBe(3);
        expect((await store.getBySubdomain(subdomain))?.root_dir_id).toBe(3);
    });

    it('delete leaves a negative marker rather than a stale row', async () => {
        const userId = await makeUser();
        const subdomain = `sds-delete-${Math.random().toString(36).slice(2, 8)}`;
        const row = await store.create({ userId, subdomain, rootDirId: 3 });

        await store.getBySubdomain(subdomain);
        await store.deleteByUuid(row.uuid, { userId });

        expect(await store.getBySubdomain(subdomain)).toBeNull();
    });

    it('a delete clears the row for every spelling of the name', async () => {
        const userId = await makeUser();
        const subdomain = `sds-case-${Math.random().toString(36).slice(2, 8)}`;
        const spelled = ` ${subdomain.toUpperCase()} `;
        const row = await store.create({ userId, subdomain, rootDirId: 4 });

        expect((await store.getBySubdomain(spelled))?.uuid).toBe(row.uuid);
        expect(
            (await store.getBySubdomains([spelled, subdomain])).get(spelled)
                ?.uuid,
        ).toBe(row.uuid);
        await store.deleteByUuid(row.uuid, { userId });

        expect(await store.getBySubdomain(spelled)).toBeNull();
        expect((await store.getBySubdomains([spelled])).size).toBe(0);
    });

    it('stores a name the way lookups ask for it', async () => {
        const userId = await makeUser();
        const subdomain = `sds-stored-${Math.random().toString(36).slice(2, 8)}`;
        const row = await store.create({
            userId,
            subdomain: ` ${subdomain.toUpperCase()} `,
            rootDirId: 6,
        });
        expect(row.subdomain).toBe(subdomain);

        // From the database, not the row `create` cached.
        const read = await store.getBySubdomain(subdomain, { primary: true });
        expect(read?.uuid).toBe(row.uuid);
        expect(read?.subdomain).toBe(subdomain);
    });

    it('a create clears a miss cached under another spelling', async () => {
        const userId = await makeUser();
        const subdomain = `sds-miss-${Math.random().toString(36).slice(2, 8)}`;
        const spelled = subdomain.toUpperCase();

        expect(await store.getBySubdomain(spelled)).toBeNull();
        // The miss is cached in the background; it comes back under the
        // caller's spelling.
        await vi.waitFor(async () => {
            const cachedMisses = new Set<string>();
            await store.getBySubdomains([spelled], { cachedMisses });
            expect([...cachedMisses]).toEqual([spelled]);
        });

        const row = await store.create({ userId, subdomain, rootDirId: 5 });
        expect((await store.getBySubdomain(spelled))?.uuid).toBe(row.uuid);
    });
});

describe('SubdomainStore in a peer region behind a lagging replica', () => {
    const newName = (tag: string) =>
        `sds-peer-${tag}-${Math.random().toString(36).slice(2, 8)}`;

    /**
     * Run `write`, then replay its broadcasts as a peer region that held
     * `cached` under `name` and has none of this node's cache writes.
     */
    const applyOnPeer = async (
        name: string,
        cached: unknown,
        write: () => Promise<unknown>,
    ) => {
        const updates: unknown[] = [];
        const listener = (_key: string, data: unknown) => {
            updates.push(data);
        };
        server.clients.event.on('outer.cacheUpdate', listener);
        try {
            await write();
        } finally {
            server.clients.event.off('outer.cacheUpdate', listener);
        }

        const redis = server.clients.redis;
        await redis.del(`${cacheKey(name)}:deleted`);
        await redis.set(cacheKey(name), JSON.stringify(cached), 'EX', 3600);
        for (const update of updates) {
            await server.clients.event.emitAndWait(
                'outer.cacheUpdate',
                update as never,
                { from_outside: true } as never,
            );
        }
        await vi.waitFor(async () =>
            expect(await redis.get(cacheKey(name))).toBeNull(),
        );
    };

    /** Replica reads of `subdomains` return `staleRows`; the primary is real. */
    const withLaggingReplica = async <T>(
        staleRows: unknown[],
        fn: () => Promise<T>,
    ): Promise<T> => {
        const db = server.clients.db;
        const realRead = db.read.bind(db);
        const pread = vi.spyOn(db, 'pread').mockImplementation(realRead);
        const read = vi
            .spyOn(db, 'read')
            .mockImplementation(async (q, p) =>
                /FROM `subdomains`/u.test(q) ? staleRows : realRead(q, p),
            );
        try {
            return await fn();
        } finally {
            read.mockRestore();
            pread.mockRestore();
        }
    };

    /** The value the read path settles on in the cache for `name`. */
    const settledCache = async (name: string) => {
        let raw: string | null = null;
        await vi.waitFor(async () => {
            raw = await server.clients.redis.get(cacheKey(name));
            expect(raw).not.toBeNull();
        });
        return raw;
    };

    it('does not cache a deleted site back from the replica', async () => {
        const userId = await makeUser();
        const name = newName('delete');
        const row = await store.create({
            userId,
            subdomain: name,
            rootDirId: 1,
        });
        const before = await store.getBySubdomain(name, { primary: true });

        await applyOnPeer(name, before, () =>
            store.deleteByUuid(row.uuid, { userId }),
        );

        const found = await withLaggingReplica([before], () =>
            store.getBySubdomain(name),
        );
        expect(found).toBeNull();
        expect(await settledCache(name)).toBe('__none__');
    });

    it('serves the new root after an update, not the replica copy', async () => {
        const userId = await makeUser();
        const name = newName('update');
        const row = await store.create({
            userId,
            subdomain: name,
            rootDirId: 1,
        });
        const before = await store.getBySubdomain(name, { primary: true });

        await applyOnPeer(name, before, () =>
            store.update(row.uuid, { root_dir_id: 2 }, { userId }),
        );

        const found = await withLaggingReplica([before], () =>
            store.getBySubdomain(name),
        );
        expect(found?.root_dir_id).toBe(2);
        expect(JSON.parse((await settledCache(name))!).root_dir_id).toBe(2);
    });

    it('serves the new holder after a reclaim, not the replica copy', async () => {
        const firstUser = await makeUser();
        const nextUser = await makeUser();
        const name = newName('reclaim');
        const row = await store.create({
            userId: firstUser,
            subdomain: name,
            rootDirId: 1,
        });
        const before = await store.getBySubdomain(name, { primary: true });

        await applyOnPeer(name, before, () =>
            store.reclaimByUuid(row.uuid, { userId: nextUser, rootDirId: 2 }),
        );

        const found = await withLaggingReplica([before], () =>
            store.getBySubdomain(name),
        );
        expect(found?.user_id).toBe(nextUser);
        expect(found?.root_dir_id).toBe(2);
    });

    it('resolves a site re-created right after its delete', async () => {
        const userId = await makeUser();
        const name = newName('recreate');
        const row = await store.create({
            userId,
            subdomain: name,
            rootDirId: 1,
        });
        const before = await store.getBySubdomain(name, { primary: true });

        await applyOnPeer(name, before, async () => {
            await store.deleteByUuid(row.uuid, { userId });
            await store.create({ userId, subdomain: name, rootDirId: 2 });
        });

        // The replica has applied neither the delete nor the re-create.
        const found = await withLaggingReplica([before], () =>
            store.getBySubdomain(name),
        );
        expect(found?.uuid).not.toBe(row.uuid);
        expect(found?.root_dir_id).toBe(2);
    });

    it('finds a just-created site, and caches no miss, behind a lagging replica', async () => {
        const userId = await makeUser();
        const name = newName('create');
        const other = newName('create-batch');

        await applyOnPeer(name, null, async () => {
            await store.create({ userId, subdomain: name, rootDirId: 1 });
            await store.create({ userId, subdomain: other, rootDirId: 2 });
        });
        await server.clients.redis.del(cacheKey(other));

        const [found, batch] = await withLaggingReplica([], async () => [
            await store.getBySubdomain(name),
            await store.getBySubdomains([other]),
        ]);
        expect(found?.root_dir_id).toBe(1);
        expect(batch.get(other)?.root_dir_id).toBe(2);
        expect(await settledCache(name)).not.toBe('__none__');
        expect(await settledCache(other)).not.toBe('__none__');
    });

    it('sends a recently changed name in a batch to the primary', async () => {
        const userId = await makeUser();
        const name = newName('batch');
        const other = newName('batch-other');
        const row = await store.create({
            userId,
            subdomain: name,
            rootDirId: 1,
        });
        await store.create({ userId, subdomain: other, rootDirId: 5 });
        await server.clients.redis.del(cacheKey(other));
        const before = await store.getBySubdomain(name, { primary: true });

        await applyOnPeer(name, before, () =>
            store.update(row.uuid, { root_dir_id: 2 }, { userId }),
        );

        const otherRow = await store.getBySubdomain(other, { primary: true });
        await server.clients.redis.del(cacheKey(other));
        const found = await withLaggingReplica([before, otherRow], () =>
            store.getBySubdomains([name, other]),
        );
        expect(found.get(name)?.root_dir_id).toBe(2);
        expect(found.get(other)?.root_dir_id).toBe(5);
    });

    it('caches a row read inside the change window only for the window', async () => {
        const userId = await makeUser();
        const name = newName('window');
        const row = await store.create({
            userId,
            subdomain: name,
            rootDirId: 1,
        });
        const before = await store.getBySubdomain(name, { primary: true });

        await applyOnPeer(name, before, () =>
            store.update(row.uuid, { root_dir_id: 2 }, { userId }),
        );

        const redis = server.clients.redis;
        const expectWindowTtl = async () => {
            await settledCache(name);
            const ttl = await redis.ttl(cacheKey(name));
            expect(ttl).toBeGreaterThan(0);
            expect(ttl).toBeLessThanOrEqual(60);
        };
        await withLaggingReplica([before], () => store.getBySubdomain(name));
        await expectWindowTtl();

        await redis.del(cacheKey(name));
        await withLaggingReplica([before], () => store.getBySubdomains([name]));
        await expectWindowTtl();
    });

    it('drops a site deleted before the replica has seen it', async () => {
        const userId = await makeUser();
        const name = newName('unseen');
        const row = await store.create({
            userId,
            subdomain: name,
            rootDirId: 1,
        });

        await withLaggingReplica([], () =>
            store.deleteByUuid(row.uuid, { userId }),
        );

        expect(await store.getBySubdomain(name)).toBeNull();
    });

    it('serves a cache hit without checking for a recent change', async () => {
        const userId = await makeUser();
        const name = newName('hit');
        await store.create({ userId, subdomain: name, rootDirId: 1 });

        const pipeline = vi.spyOn(server.clients.redis, 'pipeline');
        try {
            expect((await store.getBySubdomain(name))?.root_dir_id).toBe(1);
            expect(pipeline).not.toHaveBeenCalled();
        } finally {
            pipeline.mockRestore();
        }
    });
});

describe('SubdomainStore app_owner filtering', () => {
    const makeApp = async (ownerUserId: number) => {
        const name = `sds-app-${Math.random().toString(36).slice(2, 10)}`;
        return await server.stores.app.create(
            {
                name,
                title: name,
                index_url: `https://${name}.example.com/`,
            },
            { ownerUserId },
        );
    };

    const seed = async (
        userId: number,
        prefix: string,
        appOwner: number | null,
    ) => {
        const subdomain = `${prefix}${Math.random().toString(36).slice(2, 8)}`;
        await store.create({ userId, subdomain, rootDirId: null, appOwner });
        return subdomain;
    };

    it('reassignAppOwner moves only the source app rows and refreshes their cache', async () => {
        const userId = await makeUser();
        const prefix = `sds-move-${Math.random().toString(36).slice(2, 6)}.`;
        const from = await makeApp(userId);
        const to = await makeApp(userId);
        const other = await makeApp(userId);

        const moved = await seed(userId, prefix, from.id);
        const kept = await seed(userId, prefix, other.id);

        const rows = await store.reassignAppOwner(from.id, to.id);
        expect(rows.map((r) => r.subdomain)).toEqual([moved]);

        // The by-name read must not serve the pre-move owner from cache.
        expect(Number((await store.getBySubdomain(moved))!.app_owner)).toBe(
            to.id,
        );
        expect(Number((await store.getBySubdomain(kept))!.app_owner)).toBe(
            other.id,
        );
        expect((await store.listAll({ appOwner: from.id })).length).toBe(0);
    });

    it('matches rows owned by any app in `appIds`', async () => {
        const userId = await makeUser();
        const prefix = `sds-multi-${Math.random().toString(36).slice(2, 6)}.`;
        const appA = await makeApp(userId);
        const appB = await makeApp(userId);
        const appC = await makeApp(userId);

        const a = await seed(userId, prefix, appA.id);
        const b = await seed(userId, prefix, appB.id);
        const c = await seed(userId, prefix, appC.id);
        const unowned = await seed(userId, prefix, null);

        const rows = await store.listByUserIdAndPrefix(userId, prefix, {
            appIds: [appA.id, appB.id],
        });
        const names = rows.map((r) => r.subdomain);
        expect(names).toContain(a);
        expect(names).toContain(b);
        expect(names).not.toContain(c);
        expect(names).not.toContain(unowned);

        const count = await store.countByUserIdAndPrefix(userId, prefix, {
            appIds: [appA.id, appB.id],
        });
        expect(count).toBe(2);
    });

    // An empty allow-list means "no app may own these rows". Degrading to an
    // unfiltered query here would hand a caller every worker the user has.
    it('matches nothing for an empty `appIds`', async () => {
        const userId = await makeUser();
        const prefix = `sds-empty-${Math.random().toString(36).slice(2, 6)}.`;
        const app = await makeApp(userId);
        await seed(userId, prefix, app.id);
        await seed(userId, prefix, null);

        expect(
            await store.listByUserIdAndPrefix(userId, prefix, { appIds: [] }),
        ).toEqual([]);
        expect(
            await store.countByUserIdAndPrefix(userId, prefix, { appIds: [] }),
        ).toBe(0);
    });

    it('lists the rows an app delete cascades to, by app or by app owner', async () => {
        const developer = await makeUser();
        const siteOwner = await makeUser();
        const app = await makeApp(developer);
        const sibling = await makeApp(developer);
        const unrelated = await makeApp(siteOwner);
        const name = (tag: string) =>
            `sds-cascade-${tag}-${Math.random().toString(36).slice(2, 8)}`;

        const owned = await store.create({
            userId: siteOwner,
            subdomain: name('owned'),
            appOwner: app.id,
        });
        const associated = await store.create({
            userId: siteOwner,
            subdomain: name('associated'),
            rootDirId: 7,
            associatedAppId: app.id,
        });
        const siblings = await store.create({
            userId: siteOwner,
            subdomain: name('sibling'),
            appOwner: sibling.id,
        });
        await store.create({
            userId: siteOwner,
            subdomain: name('unrelated'),
            appOwner: unrelated.id,
        });
        await store.create({ userId: siteOwner, subdomain: name('none') });

        const names = (rows: Array<{ subdomain: string }>) =>
            rows.map((row) => row.subdomain).sort();
        expect(await store.listAppCascade({ appId: app.id })).toEqual(
            expect.arrayContaining([
                {
                    uuid: owned.uuid,
                    subdomain: owned.subdomain,
                    root_dir_id: null,
                    user_id: siteOwner,
                },
                {
                    uuid: associated.uuid,
                    subdomain: associated.subdomain,
                    root_dir_id: 7,
                    user_id: siteOwner,
                },
            ]),
        );
        expect(names(await store.listAppCascade({ appId: app.id }))).toEqual(
            names([owned, associated]),
        );
        expect(
            names(await store.listAppCascade({ ownerUserId: developer })),
        ).toEqual(names([owned, associated, siblings]));
    });

    it('emits subdomain.delete for each row an app delete cascades to', async () => {
        const developer = await makeUser();
        const siteOwner = await makeUser();
        const app = await makeApp(developer);
        const name = (tag: string) =>
            `sds-cascade-ev-${tag}-${Math.random().toString(36).slice(2, 8)}`;
        const owned = await store.create({
            userId: siteOwner,
            subdomain: name('owned'),
            appOwner: app.id,
        });
        const associated = await store.create({
            userId: siteOwner,
            subdomain: name('associated'),
            associatedAppId: app.id,
        });

        const events: Array<{ subdomain: string; uid?: string }> = [];
        const listener = (
            _key: string,
            data: { subdomain: string; uid?: string },
        ) => {
            events.push(data);
        };
        server.clients.event.on('subdomain.delete', listener);
        try {
            expect(await server.stores.app.delete(app.id)).toBe(true);
            await vi.waitFor(() => expect(events).toHaveLength(2));
        } finally {
            server.clients.event.off('subdomain.delete', listener);
        }

        expect(events).toEqual(
            expect.arrayContaining([
                {
                    subdomain: owned.subdomain,
                    uid: owned.uuid,
                    userId: siteOwner,
                },
                {
                    subdomain: associated.subdomain,
                    uid: associated.uuid,
                    userId: siteOwner,
                },
            ]),
        );
        // SQLite reuses the deleted app's id; drop anything it left behind.
        await server.clients.db.write(
            'DELETE FROM `subdomains` WHERE `uuid` IN (?, ?)',
            [owned.uuid, associated.uuid],
        );
    });

    it('announces no delete for a name another site has taken since', async () => {
        const first = await makeUser();
        const second = await makeUser();
        const name = `sds-retaken-${Math.random().toString(36).slice(2, 8)}`;
        const gone = await store.create({ userId: first, subdomain: name });
        const stillGone = await store.create({
            userId: first,
            subdomain: `${name}-b`,
        });
        await server.clients.db.write(
            'DELETE FROM `subdomains` WHERE `uuid` IN (?, ?)',
            [gone.uuid, stillGone.uuid],
        );
        const retaken = await store.create({ userId: second, subdomain: name });

        const events: Array<{ subdomain: string }> = [];
        const listener = (_key: string, data: { subdomain: string }) => {
            events.push(data);
        };
        server.clients.event.on('subdomain.delete', listener);
        try {
            // As a teardown replayed long after the rows cascaded away.
            await store.forgetCascadeDeleted(
                [gone, stillGone].map((row) => ({
                    uuid: row.uuid,
                    subdomain: row.subdomain,
                    root_dir_id: null,
                    user_id: first,
                })),
            );
        } finally {
            server.clients.event.off('subdomain.delete', listener);
        }

        expect(events.map((event) => event.subdomain)).toEqual([
            stillGone.subdomain,
        ]);
        expect((await store.getBySubdomain(name))?.uuid).toBe(retaken.uuid);
    });

    it('lists an app cascade past one page', async () => {
        const userId = await makeUser();
        const app = await makeApp(userId);
        const tag = Math.random().toString(36).slice(2, 8);
        const total = 201;
        const values = Array.from({ length: total }, (_, i) => [
            uuidv4(),
            `sds-page-${tag}-${i}`,
            userId,
            app.id,
        ]);
        await server.clients.db.write(
            `INSERT INTO \`subdomains\` (\`uuid\`, \`subdomain\`, \`user_id\`, \`app_owner\`) VALUES ${values
                .map(() => '(?, ?, ?, ?)')
                .join(', ')}`,
            values.flat(),
        );

        const rows = await store.listAppCascade({ appId: app.id });
        expect(new Set(rows.map((row) => row.subdomain)).size).toBe(total);
    });

    it('counts only rows older than `createdBefore`', async () => {
        const userId = await makeUser();
        const prefix = `sds-aged-${Math.random().toString(36).slice(2, 6)}.`;
        const old = await seed(userId, prefix, null);
        await seed(userId, prefix, null);

        // `ts` defaults to now for both, so one is backdated to put the two
        // on opposite sides of the cutoff.
        await server.clients.db.write(
            'UPDATE `subdomains` SET `ts` = ? WHERE `subdomain` = ?',
            ['2020-01-15 12:00:00', old],
        );

        expect(
            await store.countByUserIdAndPrefix(userId, prefix, {
                createdBefore: '2020-02-01 00:00:00',
            }),
        ).toBe(1);
        // Older than everything, including the backdated row.
        expect(
            await store.countByUserIdAndPrefix(userId, prefix, {
                createdBefore: '2019-01-01 00:00:00',
            }),
        ).toBe(0);
        // Omitting it stays unfiltered.
        expect(await store.countByUserIdAndPrefix(userId, prefix)).toBe(2);
    });
});

// ── Listing, counting and scoping ───────────────────────────────────

describe('SubdomainStore listing and counting', () => {
    const prefix = () => `pfx${Math.random().toString(36).slice(2, 8)}-`;

    const createFor = async (
        userId: number,
        subdomain: string,
        extra: Record<string, unknown> = {},
    ) => store.create({ userId, subdomain, ...extra } as never);

    // `app_owner` is a FK onto `apps`, so the owning app has to exist.
    const makeApp = async (ownerUserId: number): Promise<number> => {
        const name = `sd-app-${Math.random().toString(36).slice(2, 10)}`;
        const app = await server.stores.app.create(
            { name, title: name, index_url: `https://${name}.example.com/` },
            { ownerUserId },
        );
        return app.id as number;
    };

    it('reads when a user last created a subdomain', async () => {
        const mine = await makeUser();
        expect(await store.getLatestCreatedTs(mine)).toBeNull();
        const before = Math.floor(Date.now() / 1000);
        await createFor(mine, `${prefix()}a`);

        const latest = await store.getLatestCreatedTs(mine);
        expect(latest).toBeGreaterThanOrEqual(before - 1);
        expect(latest).toBeLessThanOrEqual(before + 10);
    });

    it('lists a user own subdomains, ordered by id, and never another user rows', async () => {
        const mine = await makeUser();
        const theirs = await makeUser();
        const p = prefix();
        const a = await createFor(mine, `${p}a`);
        const b = await createFor(mine, `${p}b`);
        await createFor(theirs, `${p}c`);

        const rows = await store.listByUserId(mine);
        expect(rows.map((r) => r.subdomain)).toEqual([
            a.subdomain,
            b.subdomain,
        ]);
        expect(await store.count({ userId: mine })).toBe(2);
    });

    it('paginates with limit, offset and afterId', async () => {
        const userId = await makeUser();
        const p = prefix();
        const created = [];
        for (const suffix of ['a', 'b', 'c', 'd']) {
            created.push(await createFor(userId, `${p}${suffix}`));
        }
        const all = await store.listByUserId(userId);
        const ids = all.map((r) => r.id);

        expect(
            (await store.listByUserId(userId, { limit: 2 })).map((r) => r.id),
        ).toEqual(ids.slice(0, 2));
        expect(
            (await store.listByUserId(userId, { limit: 2, offset: 2 })).map(
                (r) => r.id,
            ),
        ).toEqual(ids.slice(2));
        expect(
            (await store.listByUserId(userId, { afterId: ids[1] })).map(
                (r) => r.id,
            ),
        ).toEqual(ids.slice(2));
        // `offset: 0` must not append an OFFSET clause.
        expect(
            (await store.listByUserId(userId, { limit: 4, offset: 0 })).length,
        ).toBe(4);
    });

    it('filters by app owner and excludes a prefix', async () => {
        const userId = await makeUser();
        const p = prefix();
        const appId = await makeApp(userId);
        await createFor(userId, `${p}plain`);
        await createFor(userId, `${WORKER_SUBDOMAIN_PREFIX}${p}worker`);
        await createFor(userId, `${p}owned`, { appOwner: appId });

        const excluded = await store.listByUserId(userId, {
            excludePrefix: WORKER_SUBDOMAIN_PREFIX,
        });
        expect(
            excluded.every(
                (r) => !r.subdomain.startsWith(WORKER_SUBDOMAIN_PREFIX),
            ),
        ).toBe(true);
        expect(
            await store.count({
                userId,
                excludePrefix: WORKER_SUBDOMAIN_PREFIX,
            }),
        ).toBe(2);

        const owned = await store.listByUserId(userId, { appOwner: appId });
        expect(owned.map((r) => r.subdomain)).toEqual([`${p}owned`]);
        expect(await store.count({ userId, appOwner: appId })).toBe(1);
        // `appOwner: null` is "no filter", not "app_owner IS NULL".
        expect(await store.count({ userId, appOwner: null })).toBe(3);
    });

    it('listAll spans every user and counts with no filters at all', async () => {
        const a = await makeUser();
        const b = await makeUser();
        const p = prefix();
        await createFor(a, `${p}one`);
        await createFor(b, `${p}two`);

        const rows = await store.listAll({ limit: 5000 });
        const names = rows.map((r) => r.subdomain);
        expect(names).toContain(`${p}one`);
        expect(names).toContain(`${p}two`);
        expect(await store.count()).toBeGreaterThanOrEqual(2);
    });

    it('count and existsBySubdomain answer the quota checks', async () => {
        const userId = await makeUser();
        const p = prefix();
        await createFor(userId, `${p}x`);

        expect(await store.count({ userId })).toBe(1);
        expect(await store.existsBySubdomain(`${p}x`)).toBe(true);
        expect(await store.existsBySubdomain(`${p}missing`)).toBe(false);
    });

    it('lists and counts by prefix, scoped to the owner', async () => {
        const userId = await makeUser();
        const other = await makeUser();
        const p = prefix();
        await createFor(userId, `${p}one`);
        await createFor(userId, `${p}two`);
        await createFor(other, `${p}three`);

        expect(
            (await store.listByUserIdAndPrefix(userId, p)).map(
                (r) => r.subdomain,
            ),
        ).toEqual([`${p}one`, `${p}two`]);
        expect(await store.countByUserIdAndPrefix(userId, p)).toBe(2);

        // Missing user or prefix short-circuits to an empty result.
        expect(await store.listByUserIdAndPrefix(0, p)).toEqual([]);
        expect(
            await store.listByUserIdAndPrefix(
                userId,
                null as unknown as string,
            ),
        ).toEqual([]);
        expect(await store.countByUserIdAndPrefix(0, p)).toBe(0);
        expect(
            await store.countByUserIdAndPrefix(
                userId,
                null as unknown as string,
            ),
        ).toBe(0);
    });

    it('matches a prefix literally, not as a LIKE pattern', async () => {
        const userId = await makeUser();
        const p = prefix();
        await createFor(userId, `${p}a_b`);
        await createFor(userId, `${p}axb`);

        expect(
            (await store.listByUserIdAndPrefix(userId, `${p}a_`)).map(
                (r) => r.subdomain,
            ),
        ).toEqual([`${p}a_b`]);
        expect(await store.countByUserIdAndPrefix(userId, `${p}a_`)).toBe(1);
        expect(
            (await store.listByUserId(userId, { excludePrefix: `${p}a_` })).map(
                (r) => r.subdomain,
            ),
        ).toEqual([`${p}axb`]);
        expect(await store.count({ userId, excludePrefix: `${p}a_` })).toBe(1);
    });

    it('narrows a prefix listing by a single app id and paginates it', async () => {
        const userId = await makeUser();
        const p = prefix();
        const ownerAppId = await makeApp(userId);
        const otherAppId = await makeApp(userId);
        await createFor(userId, `${p}a`, { appOwner: ownerAppId });
        await createFor(userId, `${p}b`, { appOwner: ownerAppId });
        await createFor(userId, `${p}c`, { appOwner: otherAppId });

        expect(
            (
                await store.listByUserIdAndPrefix(userId, p, {
                    appId: ownerAppId,
                })
            ).map((r) => r.subdomain),
        ).toEqual([`${p}a`, `${p}b`]);
        expect(
            await store.countByUserIdAndPrefix(userId, p, {
                appId: ownerAppId,
            }),
        ).toBe(2);

        const page = await store.listByUserIdAndPrefix(userId, p, {
            limit: 1,
            offset: 1,
        });
        expect(page.map((r) => r.subdomain)).toEqual([`${p}b`]);

        const all = await store.listByUserIdAndPrefix(userId, p);
        const afterFirst = await store.listByUserIdAndPrefix(userId, p, {
            afterId: all[0].id,
        });
        expect(afterFirst.map((r) => r.subdomain)).toEqual([`${p}b`, `${p}c`]);
    });
});

// ── Reads, writes and scoping guards ────────────────────────────────

describe('SubdomainStore reads and writes', () => {
    it('getByUuid honours the owner scope', async () => {
        const owner = await makeUser();
        const other = await makeUser();
        const row = await store.create({
            userId: owner,
            subdomain: `sc${Math.random().toString(36).slice(2, 8)}`,
        } as never);

        expect((await store.getByUuid(row.uuid))?.uuid).toBe(row.uuid);
        expect((await store.getByUuid(row.uuid, { userId: owner }))?.uuid).toBe(
            row.uuid,
        );
        expect(await store.getByUuid(row.uuid, { userId: other })).toBeNull();
        expect(await store.getByUuid('no-such-uuid')).toBeNull();
    });

    it('getByUuid can bypass the replica on a read-after-write', async () => {
        const owner = await makeUser();
        const row = await store.create({
            userId: owner,
            subdomain: `pr${Math.random().toString(36).slice(2, 8)}`,
        } as never);
        const pread = vi.spyOn(server.clients.db, 'pread');
        try {
            expect(
                (await store.getByUuid(row.uuid, { primary: true }))?.uuid,
            ).toBe(row.uuid);
            expect(pread).toHaveBeenCalledWith(
                expect.stringContaining('FROM `subdomains`'),
                [row.uuid],
            );
        } finally {
            pread.mockRestore();
        }
    });

    it('getBySubdomain rejects an empty name and heals a stale negative marker', async () => {
        expect(await store.getBySubdomain('')).toBeNull();

        const owner = await makeUser();
        const name = `heal${Math.random().toString(36).slice(2, 8)}`;
        // Poison the cache with a negative marker, then create the row.
        expect(await store.getBySubdomain(name)).toBeNull();
        await store.create({ userId: owner, subdomain: name } as never);

        // A `primary` read skips the cache and repairs it.
        expect(
            (await store.getBySubdomain(name, { primary: true }))?.subdomain,
        ).toBe(name);
        expect((await store.getBySubdomain(name))?.subdomain).toBe(name);
    });

    it('requires a user and a name to create', async () => {
        await expect(store.create({ subdomain: 'x' } as never)).rejects.toThrow(
            'userId and subdomain are required',
        );
        await expect(store.create({ userId: 1 } as never)).rejects.toThrow(
            'userId and subdomain are required',
        );
    });

    it('short-circuits an update whose patch is entirely read-only', async () => {
        const owner = await makeUser();
        const name = `ro${Math.random().toString(36).slice(2, 8)}`;
        const row = await store.create({
            userId: owner,
            subdomain: name,
        } as never);

        const result = await store.update(row.uuid, {
            uuid: 'forged',
            user_id: 999,
        });
        expect(result?.uuid).toBe(row.uuid);
        expect(result?.user_id).toBe(owner);
    });

    it('will not let another user update or delete a subdomain', async () => {
        const owner = await makeUser();
        const attacker = await makeUser();
        const name = `own${Math.random().toString(36).slice(2, 8)}`;
        const row = await store.create({
            userId: owner,
            subdomain: name,
        } as never);

        expect(
            await store.update(
                row.uuid,
                { root_dir_id: 1234 },
                { userId: attacker },
            ),
        ).toBeNull();
        expect(
            (await store.getByUuid(row.uuid))?.root_dir_id ?? null,
        ).toBeNull();

        await store.deleteByUuid(row.uuid, { userId: attacker });
        expect(await store.getByUuid(row.uuid)).not.toBeNull();

        await store.deleteByUuid(row.uuid, { userId: owner });
        expect(await store.getByUuid(row.uuid)).toBeNull();
    });

    it('deleting an unknown uuid is a no-op', async () => {
        await expect(
            store.deleteByUuid('no-such-uuid'),
        ).resolves.toBeUndefined();
    });

    it('writes without scanning any set of cached keys', async () => {
        const userId = await makeUser();
        const smembers = vi.spyOn(server.clients.redis, 'smembers');
        try {
            const row = await store.create({
                userId,
                subdomain: `sds-scan-${Math.random().toString(36).slice(2, 8)}`,
            });
            await store.update(row.uuid, { domain: 'scan.example' });
            await store.deleteByUuid(row.uuid);
            expect(smembers).not.toHaveBeenCalled();
        } finally {
            smembers.mockRestore();
        }
    });
});

// -- getBySubdomains (batched) --

describe('SubdomainStore.getBySubdomains', () => {
    it('is keyed by the requested names and omits names with no row', async () => {
        const owner = await makeUser();
        const a = `gbs-a-${Math.random().toString(36).slice(2, 8)}`;
        const b = `gbs-b-${Math.random().toString(36).slice(2, 8)}`;
        const missing = `gbs-missing-${Math.random().toString(36).slice(2, 8)}`;
        await store.create({ userId: owner, subdomain: a } as never);
        await store.create({ userId: owner, subdomain: b } as never);

        const found = await store.getBySubdomains([a, b, missing]);

        expect(found.size).toBe(2);
        expect(found.get(a)?.subdomain).toBe(a);
        expect(found.get(b)?.subdomain).toBe(b);
        expect(found.has(missing)).toBe(false);
    });

    it('serves a cache hit with no DB read', async () => {
        const owner = await makeUser();
        const name = `gbs-cached-${Math.random().toString(36).slice(2, 8)}`;
        // `create` writes through the cache, so the row is already warm.
        await store.create({ userId: owner, subdomain: name } as never);

        const read = vi.spyOn(server.clients.db, 'read');
        const pread = vi.spyOn(server.clients.db, 'pread');
        try {
            const found = await store.getBySubdomains([name]);
            expect(found.get(name)?.subdomain).toBe(name);
            expect(read).not.toHaveBeenCalled();
            expect(pread).not.toHaveBeenCalled();
        } finally {
            read.mockRestore();
            pread.mockRestore();
        }
    });

    it('a cached negative marker is absent from the result with no DB read', async () => {
        const name = `gbs-neg-${Math.random().toString(36).slice(2, 8)}`;
        // Poison the negative-cache marker first.
        expect(await store.getBySubdomains([name])).toEqual(new Map());
        await vi.waitFor(async () =>
            expect(await server.clients.redis.get(cacheKey(name))).toBe(
                '__none__',
            ),
        );

        const read = vi.spyOn(server.clients.db, 'read');
        try {
            const found = await store.getBySubdomains([name]);
            expect(found.has(name)).toBe(false);
            expect(read).not.toHaveBeenCalled();
        } finally {
            read.mockRestore();
        }
    });

    it('reports negative-cache hits, and only those, in `cachedMisses`', async () => {
        const userId = await makeUser();
        const cachedGone = `gbs-cm-${Math.random().toString(36).slice(2, 8)}`;
        const uncachedGone = `gbs-cm-${Math.random().toString(36).slice(2, 8)}`;
        const live = `gbs-cm-${Math.random().toString(36).slice(2, 8)}`;
        await store.create({ userId, subdomain: live });
        await server.clients.redis.set(cacheKey(cachedGone), '__none__');

        const batchMisses = new Set<string>();
        const found = await store.getBySubdomains(
            [cachedGone, uncachedGone, live],
            { cachedMisses: batchMisses },
        );
        expect([...found.keys()]).toEqual([live]);
        expect([...batchMisses]).toEqual([cachedGone]);

        const singleMisses = new Set<string>();
        expect(
            await store.getBySubdomain(cachedGone, {
                cachedMisses: singleMisses,
            }),
        ).toBeNull();
        await server.clients.redis.del(cacheKey(uncachedGone));
        expect(
            await store.getBySubdomain(uncachedGone, {
                cachedMisses: singleMisses,
            }),
        ).toBeNull();
        expect([...singleMisses]).toEqual([cachedGone]);
    });

    it('treats a cached JSON null as a miss and reads the DB, like getBySubdomain', async () => {
        const owner = await makeUser();
        const name = `gbs-null-${Math.random().toString(36).slice(2, 8)}`;
        await store.create({ userId: owner, subdomain: name } as never);
        await server.clients.redis.set(cacheKey(name), 'null');

        const found = await store.getBySubdomains([name]);
        expect(found.get(name)?.subdomain).toBe(name);
    });

    it('a primary read uses pread and writes through, healing a stale negative marker', async () => {
        const owner = await makeUser();
        const name = `gbs-heal-${Math.random().toString(36).slice(2, 8)}`;
        // Poison the cache with a negative marker, then create the row.
        expect(await store.getBySubdomains([name])).toEqual(new Map());
        await store.create({ userId: owner, subdomain: name } as never);

        const pread = vi.spyOn(server.clients.db, 'pread');
        try {
            const primaryFound = await store.getBySubdomains([name], {
                primary: true,
            });
            expect(primaryFound.get(name)?.subdomain).toBe(name);
            expect(pread).toHaveBeenCalled();
        } finally {
            pread.mockRestore();
        }

        // The write-through heals the replica-path cache too.
        const healedFound = await store.getBySubdomains([name]);
        expect(healedFound.get(name)?.subdomain).toBe(name);
    });
});

describe('SubdomainStore.trashedRootDirIds', () => {
    it('names the root dirs that sit in their owner Trash', async () => {
        const fsEntry = server.stores.fsEntry;
        const spy = vi.spyOn(fsEntry, 'getEntriesByIds').mockResolvedValue(
            new Map([
                [1, { id: 1, path: '/alice/Trash/uid-1' }],
                [2, { id: 2, path: '/alice/Trash' }],
                [3, { id: 3, path: '/alice/Documents/Trash/site' }],
                [4, { id: 4, path: '/alice/Trashy' }],
                [5, { id: 5, path: '/alice/Public' }],
            ]) as never,
        );
        try {
            expect([
                ...(await store.trashedRootDirIds([1, 2, 3, 4, 5])),
            ]).toEqual([1, 2]);
            expect(await store.trashedRootDirIds([])).toEqual(new Set());
            expect(spy).toHaveBeenCalledTimes(1);
        } finally {
            spy.mockRestore();
        }
    });
});

describe('SubdomainStore.subdomainsRootedUnder', () => {
    it('names the sites rooted at a folder or below it', async () => {
        const userId = await makeUser();
        const user = (await server.stores.user.getById(userId))!;
        await generateDefaultFsentries(
            server.clients.db,
            server.stores.user,
            user,
        );
        // LIKE wildcards in the folder name must not widen the match.
        const base = `/${user.username}/100%_done`;
        const paths = [
            base,
            `${base}/app`,
            `/${user.username}/100abc_done/app`,
            `/${user.username}/elsewhere`,
        ];
        const names: string[] = [];
        for (const [i, path] of paths.entries()) {
            await server.services.fs.mkdir(userId, {
                path,
                createMissingParents: true,
            });
            const entry = await server.stores.fsEntry.getEntryByPath(path);
            const subdomain = `sru-${i}-${Math.random().toString(36).slice(2, 8)}`;
            await store.create({ userId, subdomain, rootDirId: entry!.id });
            names.push(subdomain);
        }

        expect(new Set(await store.subdomainsRootedUnder([base], 10))).toEqual(
            new Set([names[0], names[1]]),
        );
        expect(await store.subdomainsRootedUnder([], 10)).toEqual([]);

        // A page at a time, in name order, until a short page ends it.
        const [first, second] = [names[0], names[1]].sort();
        expect(await store.subdomainsRootedUnder([base], 1)).toEqual([first]);
        expect(await store.subdomainsRootedUnder([base], 1, first)).toEqual([
            second,
        ]);
        expect(await store.subdomainsRootedUnder([base], 1, second)).toEqual(
            [],
        );
    });
});

describe('SubdomainStore lookups by a value that is not a string', () => {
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
                await stores.subdomain.getByUuid(value as never),
            ])
                expect(row).toBeNull();
        }
    });
});
