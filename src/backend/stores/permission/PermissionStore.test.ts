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

import { readFileSync } from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
    AbstractDatabaseClient,
    type WriteResult,
} from '../../clients/database/DatabaseClient.ts';
import { PuterServer } from '../../server.ts';
import { PermissionUtil } from '../../services/permission/permissionUtil.ts';
import { lagReadReplica, setupTestServer } from '../../testUtil.ts';
import { decodeCursor } from '../../util/pagination.ts';
import type { IConfig } from '../../types';
import { CACHE_TOMBSTONE_SUFFIX } from '../types.ts';
import {
    FLAT_PERM_SCAN_CONCURRENCY,
    PermissionStore,
    U2U_CACHE_MAX_ROWS,
    U2U_EXACT_DELETE_CHUNK,
    U2U_PAIR_DELETE_MAX_BINDS,
} from './PermissionStore.ts';

describe('PermissionStore', () => {
    let server: PuterServer;
    let store: PuterServer['stores']['permission'];

    beforeAll(async () => {
        server = await setupTestServer();
        store = server.stores.permission;
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    const makeUser = async (): Promise<{ id: number; username: string }> => {
        const username = `pm-${Math.random().toString(36).slice(2, 10)}`;
        const created = (await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
        } as never)) as unknown as { id: number };
        return { id: created.id, username };
    };

    const makeApp = async (ownerUserId: number) => {
        const name = `pm-app-${Math.random().toString(36).slice(2, 10)}`;
        return server.stores.app.create(
            { name, title: name, index_url: `https://${name}.example.com/` },
            { ownerUserId },
        );
    };

    /** Replica reads of `table` see `stale`; the primary stays real. */
    const lagReplica = (
        table: string,
        stale: (sql: string) => Record<string, unknown>[],
    ) => {
        const db = server.clients.db;
        const primaryRead = db.read.bind(db);
        const pread = vi
            .spyOn(db, 'pread')
            .mockImplementation((sql, params) => primaryRead(sql, params));
        const read = vi
            .spyOn(db, 'read')
            .mockImplementation(async (sql, params) =>
                String(sql).includes(table)
                    ? stale(String(sql))
                    : primaryRead(sql, params),
            );
        return () => {
            read.mockRestore();
            pread.mockRestore();
        };
    };

    // -- Flat KV view --------------------------------------------------

    describe('flat user permissions (KV view)', () => {
        it('round-trips a value and drops it on delete', async () => {
            const holder = await makeUser();
            const perm = `fs:${uuidv4()}:read`;

            expect(await store.getFlatUserPerms(holder.id, [perm])).toEqual([]);

            await store.setFlatUserPerm(holder.id, perm, {
                permission: perm,
                issuer_user_id: 1,
            });
            expect(await store.getFlatUserPerms(holder.id, [perm])).toEqual([
                { permission: perm, issuer_user_id: 1 },
            ]);

            await store.delFlatUserPerm(holder.id, perm);
            expect(await store.getFlatUserPerms(holder.id, [perm])).toEqual([]);
        });

        const seedGrants = async (
            holderId: number,
            issuerId: number,
            count: number,
        ): Promise<string[]> => {
            const perms = Array.from(
                { length: count },
                () => `fs:${uuidv4()}:read`,
            );
            await server.clients.db.write(
                'INSERT INTO `user_to_user_permissions` (`holder_user_id`, `issuer_user_id`, `permission`, `extra`) VALUES ' +
                    perms.map(() => '(?, ?, ?, ?)').join(', '),
                perms.flatMap((perm) => [holderId, issuerId, perm, '{}']),
            );
            return perms;
        };
        const cachedRowSet = async (holderId: number) =>
            JSON.parse(
                (await server.clients.redis.get(
                    `perms:u2u:holder:${holderId}`,
                )) ?? 'null',
            );

        it('caches a small holder whole and reads it back from the cache', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const [perm] = await seedGrants(holder.id, issuer.id, 3);

            expect(
                await store.readLinkedUserUserPerms(holder.id, [perm]),
            ).toHaveLength(1);
            await vi.waitFor(async () =>
                expect(await cachedRowSet(holder.id)).toHaveLength(3),
            );
        });

        it('reads the table when the cached row set is unusable', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const [perm] = await seedGrants(holder.id, issuer.id, 1);

            // Truncated JSON, then JSON of the wrong shape.
            for (const cached of ['[{"permission":', '{"rows":[]}']) {
                await server.clients.redis.set(
                    `perms:u2u:holder:${holder.id}`,
                    cached,
                );
                const rows = await store.readLinkedUserUserPerms(holder.id, [
                    perm,
                ]);
                expect(rows.map((row) => row.permission)).toEqual([perm]);
            }
        });

        it('reads only the named permissions for a holder past the cache cap', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const perms = await seedGrants(
                holder.id,
                issuer.id,
                U2U_CACHE_MAX_ROWS + 1,
            );
            const reads = vi.spyOn(server.clients.db, 'read');
            try {
                const rows = await store.readLinkedUserUserPerms(holder.id, [
                    perms[7],
                    `fs:${uuidv4()}:read`,
                ]);
                expect(rows.map((row) => row.permission)).toEqual([perms[7]]);
                await vi.waitFor(async () =>
                    expect(await cachedRowSet(holder.id)).toBe('too-many'),
                );

                // Warm: the marker, then one read naming the permission.
                reads.mockClear();
                expect(
                    await store.readLinkedUserUserPerms(holder.id, [perms[9]]),
                ).toHaveLength(1);
                expect(reads).toHaveBeenCalledTimes(1);
                expect(reads.mock.calls[0][1]).toEqual([holder.id, perms[9]]);
            } finally {
                reads.mockRestore();
            }
        });

        it('reads a holder past the cache cap from the primary on the read-after-write path', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const perms = await seedGrants(
                holder.id,
                issuer.id,
                U2U_CACHE_MAX_ROWS + 1,
            );
            const preads = vi.spyOn(server.clients.db, 'pread');
            try {
                expect(
                    await store.readLinkedUserUserPermsFromPrimary(holder.id, [
                        perms[3],
                    ]),
                ).toHaveLength(1);
                expect(preads).toHaveBeenCalledTimes(2);
            } finally {
                preads.mockRestore();
            }
        });

        it('matches permissions exactly, whatever the column collation', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const uid = uuidv4();
            await store.upsertUserUserPerm(
                holder.id,
                issuer.id,
                `kv:${uid}:Docs`,
                {},
            );
            await seedGrants(holder.id, issuer.id, U2U_CACHE_MAX_ROWS);

            expect(
                await store.readLinkedUserUserPerms(holder.id, [
                    `kv:${uid}:docs`,
                ]),
            ).toEqual([]);
        });

        it('reads the named permissions off the holder-permission index', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const perms = await seedGrants(
                holder.id,
                issuer.id,
                U2U_CACHE_MAX_ROWS + 1,
            );
            const reads = vi.spyOn(server.clients.db, 'read');
            let statement: unknown[] = [];
            try {
                await store.readLinkedUserUserPerms(holder.id, [perms[0]]);
                statement = reads.mock.calls.find(([sql]) =>
                    /`permission` IN/.test(String(sql)),
                ) as unknown[];
            } finally {
                reads.mockRestore();
            }
            const plan = (await server.clients.db.read(
                `EXPLAIN QUERY PLAN ${statement[0]}`,
                statement[1] as unknown[],
            )) as Array<{ detail: string }>;
            expect(plan.map((step) => step.detail).join('; ')).toMatch(
                /idx_user_to_user_permissions_holder_permission/,
            );
        });

        it('returns nothing for an empty permission list', async () => {
            const holder = await makeUser();
            expect(await store.getFlatUserPerms(holder.id, [])).toEqual([]);
        });

        it('drops many flat entries in one batched KV delete', async () => {
            const holder = await makeUser();
            const perms = [1, 2, 3].map(() => `fs:${uuidv4()}:read`);
            for (const perm of perms) {
                await store.setFlatUserPerm(holder.id, perm, {
                    permission: perm,
                });
            }

            const kv = server.stores.kv;
            const del = vi.spyOn(kv, 'del');
            const batchDel = vi.spyOn(kv, 'batchDel');
            try {
                await store.delFlatUserPerms(
                    perms.map((permission) => ({
                        holderUserId: holder.id,
                        permission,
                    })),
                );
                expect(batchDel).toHaveBeenCalledTimes(1);
                expect(del).not.toHaveBeenCalled();
            } finally {
                del.mockRestore();
                batchDel.mockRestore();
            }
            expect(await store.getFlatUserPerms(holder.id, perms)).toEqual([]);
        });

        it('dedupes repeated permission strings and skips missing keys', async () => {
            const holder = await makeUser();
            const present = `fs:${uuidv4()}:read`;
            await store.setFlatUserPerm(holder.id, present, {
                permission: present,
            });

            const values = await store.getFlatUserPerms(holder.id, [
                present,
                present,
                `fs:${uuidv4()}:write`,
            ]);
            expect(values).toEqual([{ permission: present }]);
        });

        it("purges every one of a holder's entries across pages, and only theirs", async () => {
            const holder = await makeUser();
            const other = await makeUser();
            const perms = Array.from(
                { length: 520 },
                (_, i) => `fs:${uuidv4()}:p${i}:read`,
            );
            await server.stores.kv.batchPut({
                items: perms.map((permission) => ({
                    key: PermissionUtil.join(
                        'perm',
                        String(holder.id),
                        permission,
                    ),
                    value: { permission },
                })),
            });
            await store.setFlatUserPerm(other.id, perms[0], {
                permission: perms[0],
            });

            expect(await store.purgeFlatUserPermsHeldBy(holder.id)).toBe(520);
            expect(await store.getFlatUserPerms(holder.id, perms)).toEqual([]);
            expect(await store.getFlatUserPerms(other.id, [perms[0]])).toEqual([
                { permission: perms[0] },
            ]);
            expect(await store.purgeFlatUserPermsHeldBy(holder.id)).toBe(0);
        });

        it('scopes entries per holder', async () => {
            const a = await makeUser();
            const b = await makeUser();
            const perm = `fs:${uuidv4()}:read`;
            await store.setFlatUserPerm(a.id, perm, { permission: perm });

            expect(await store.getFlatUserPerms(b.id, [perm])).toEqual([]);
        });
    });

    // -- user → app ----------------------------------------------------

    describe('flat entries of a gone issuer', () => {
        const GONE_ISSUER_ID = 2_000_000_000;

        const flatEntry = async (
            holderId: number,
            permission: string,
            issuerId: unknown,
        ) => {
            await store.setFlatUserPerm(holderId, permission, {
                permission,
                deleted: false,
                issuer_user_id: issuerId,
            } as never);
            return { holderUserId: holderId, permission };
        };

        /** What the background delete removed, once its re-read settles. */
        const watchBackground = () => {
            const reads = vi.spyOn(store, 'getFlatUserPermsForRefs');
            const deletes = vi.spyOn(store, 'delFlatUserPerms');
            return {
                // Its continuation runs before ours, so any delete is issued by then.
                settled: async () => {
                    await vi.waitFor(() => expect(reads).toHaveBeenCalled());
                    await reads.mock.results[0]!.value;
                },
                deleted: () => deletes.mock.calls.flatMap(([refs]) => refs),
                restore: () => {
                    reads.mockRestore();
                    deletes.mockRestore();
                },
            };
        };

        it('keeps an issuer a lagging replica has not seen yet', async () => {
            const older = await makeUser();
            const newer = await makeUser();
            const holder = await makeUser();
            const refs = [
                await flatEntry(holder.id, `fs:${uuidv4()}:read`, older.id),
                await flatEntry(holder.id, `fs:${uuidv4()}:read`, newer.id),
            ];
            for (const id of [older.id, newer.id]) {
                await server.clients.redis.del(`users:id:${id}`);
            }
            const items = await store.getFlatUserPermsForRefs(refs);

            const db = server.clients.db;
            const primaryRead = db.read.bind(db);
            const pread = vi
                .spyOn(db, 'pread')
                .mockImplementation((sql, params) => primaryRead(sql, params));
            const read = vi
                .spyOn(db, 'read')
                .mockImplementation(async (sql, params) => {
                    const rows = await primaryRead(sql, params);
                    return String(sql).startsWith(
                        'SELECT * FROM `user` WHERE `id` IN',
                    )
                        ? rows.filter((row) => Number(row.id) !== newer.id)
                        : rows;
                });
            let kept;
            try {
                ({ kept } = await store.withoutOrphanedFlatPerms(items));
            } finally {
                read.mockRestore();
                pread.mockRestore();
            }

            // Nothing was dropped, so nothing runs in the background.
            expect(kept).toHaveLength(2);
            expect(await store.getFlatUserPermsForRefs(refs)).toHaveLength(2);
        });

        it('leaves an entry a live issuer rewrote after it was read', async () => {
            const live = await makeUser();
            const holder = await makeUser();
            const permission = `fs:${uuidv4()}:read`;
            const ref = await flatEntry(holder.id, permission, GONE_ISSUER_ID);
            const [read] = await store.getFlatUserPermsForRefs([ref]);
            await flatEntry(holder.id, permission, live.id);

            const background = watchBackground();
            let kept;
            try {
                ({ kept } = await store.withoutOrphanedFlatPerms([read!]));
                await background.settled();
                expect(background.deleted()).toEqual([]);
            } finally {
                background.restore();
            }

            expect(kept).toEqual([]);
            const [now] = await store.getFlatUserPermsForRefs([ref]);
            expect(now?.value.issuer_user_id).toBe(live.id);
        });

        it('reads only the issuers the caller has not already read', async () => {
            const known = await makeUser();
            const other = await makeUser();
            const holder = await makeUser();
            const refs = [
                await flatEntry(holder.id, `fs:${uuidv4()}:read`, known.id),
                await flatEntry(holder.id, `fs:${uuidv4()}:read`, other.id),
            ];
            const items = await store.getFlatUserPermsForRefs(refs);
            const knownUsers = await server.stores.user.getByIds([known.id]);

            const getByIds = vi.spyOn(server.stores.user, 'getByIds');
            let result;
            try {
                result = await store.withoutOrphanedFlatPerms(
                    items,
                    knownUsers,
                );
                expect(getByIds.mock.calls).toEqual([[[other.id]]]);
            } finally {
                getByIds.mockRestore();
            }

            expect(result.kept).toHaveLength(2);
            expect(new Set(result.issuers.keys())).toEqual(
                new Set([known.id, other.id]),
            );
        });

        it('keeps an entry that names no usable issuer', async () => {
            const holder = await makeUser();
            const refs = [
                await flatEntry(holder.id, `fs:${uuidv4()}:read`, 'legacy'),
                await flatEntry(
                    holder.id,
                    `fs:${uuidv4()}:read`,
                    GONE_ISSUER_ID,
                ),
            ];
            const items = await store.getFlatUserPermsForRefs(refs);

            const background = watchBackground();
            let kept;
            try {
                ({ kept } = await store.withoutOrphanedFlatPerms(items));
                await vi.waitFor(() =>
                    expect(background.deleted()).toEqual([refs[1]]),
                );
            } finally {
                background.restore();
            }

            expect(kept!.map(({ ref }) => ref)).toEqual([refs[0]]);
            expect(await store.getFlatUserPermsForRefs(refs)).toEqual([
                expect.objectContaining({ ref: refs[0] }),
            ]);
        });
    });

    describe('user-to-app permissions', () => {
        it('does not cache a read that raced a revoke', async () => {
            const user = await makeUser();
            const app = await makeApp(user.id);
            await store.upsertUserAppPerm(user.id, app.id, 'driver:kv', {});
            await server.clients.redis.del(
                `perms:u2a:${user.id}:${app.id}${CACHE_TOMBSTONE_SUFFIX}`,
            );
            let startLookup!: () => void;
            const started = new Promise<void>((resolve) => {
                startLookup = resolve;
            });
            let releaseLookup!: () => void;
            const gate = new Promise<void>((resolve) => {
                releaseLookup = resolve;
            });
            let held = false;
            const dbRead = server.clients.db.read.bind(server.clients.db);
            const spy = vi
                .spyOn(server.clients.db, 'read')
                .mockImplementation(async (query, params) => {
                    const rows = await dbRead(query, params);
                    if (
                        !held &&
                        query.includes('FROM `user_to_app_permissions`') &&
                        params?.[0] === user.id &&
                        params?.[1] === app.id
                    ) {
                        held = true;
                        startLookup();
                        await gate;
                    }
                    return rows;
                });
            try {
                const stale = store.hasUserAppPerm(
                    user.id,
                    app.id,
                    'driver:kv',
                );
                await started;
                await store.deleteUserAppPerm(user.id, app.id, 'driver:kv');
                releaseLookup();
                expect(await stale).toBe(true);
                await new Promise((resolve) => setTimeout(resolve, 20));
                // Removing the marker stands in for its expiry.
                await server.clients.redis.del(
                    `perms:u2a:${user.id}:${app.id}${CACHE_TOMBSTONE_SUFFIX}`,
                );
                expect(
                    await server.clients.redis.get(
                        `perms:u2a:${user.id}:${app.id}`,
                    ),
                ).toBeNull();
                expect(
                    await store.hasUserAppPerm(user.id, app.id, 'driver:kv'),
                ).toBe(false);
            } finally {
                releaseLookup();
                spy.mockRestore();
            }
        });

        it('does not re-read the primary on revoke', async () => {
            const user = await makeUser();
            const app = await makeApp(user.id);
            await store.upsertUserAppPerm(user.id, app.id, 'driver:kv', {});
            const pread = vi.spyOn(server.clients.db, 'pread');
            try {
                await store.deleteUserAppPerm(user.id, app.id, 'driver:kv');
                await store.deleteUserAppAll(user.id, app.id);
                expect(pread).not.toHaveBeenCalled();
            } finally {
                pread.mockRestore();
            }
        });

        it('upserts, reads back the decoded extra, and reports membership', async () => {
            const user = await makeUser();
            const app = await makeApp(user.id);

            await store.upsertUserAppPerm(user.id, app.id, 'driver:kv', {
                granted: true,
            });

            const rows = await store.readUserAppPerms(user.id, app.id, [
                'driver:kv',
                'driver:other',
            ]);
            expect(rows).toHaveLength(1);
            expect(rows[0].permission).toBe('driver:kv');
            expect(rows[0].extra).toEqual({ granted: true });
            expect(
                await store.hasUserAppPerm(user.id, app.id, 'driver:kv'),
            ).toBe(true);
            expect(
                await store.hasUserAppPerm(user.id, app.id, 'driver:nope'),
            ).toBe(false);
        });

        it('replaces `extra` on a repeat upsert instead of duplicating the row', async () => {
            const user = await makeUser();
            const app = await makeApp(user.id);

            await store.upsertUserAppPerm(user.id, app.id, 'driver:kv', {
                v: 1,
            });
            await store.upsertUserAppPerm(user.id, app.id, 'driver:kv', {
                v: 2,
            });

            const rows = await store.readUserAppPerms(user.id, app.id, [
                'driver:kv',
            ]);
            expect(rows).toHaveLength(1);
            expect(rows[0].extra).toEqual({ v: 2 });
        });

        it('reads the primary while a revoked grant is marked changed', async () => {
            const user = await makeUser();
            const app = await makeApp(user.id);
            await store.upsertUserAppPerm(user.id, app.id, 'driver:kv', {});
            // Warm it, so a revoke has something to leave behind.
            await store.hasUserAppPerm(user.id, app.id, 'driver:kv');

            const read = vi.spyOn(server.clients.db, 'pread');
            try {
                await store.deleteUserAppPerm(user.id, app.id, 'driver:kv');
                read.mockClear();
                // The replica may still carry the row that was removed.
                expect(
                    await store.hasUserAppPerm(user.id, app.id, 'driver:kv'),
                ).toBe(false);
                expect(read).toHaveBeenCalled();
            } finally {
                read.mockRestore();
            }
        });

        it('deletes a single grant and every grant for an app', async () => {
            const user = await makeUser();
            const app = await makeApp(user.id);
            await store.upsertUserAppPerm(user.id, app.id, 'driver:a', {});
            await store.upsertUserAppPerm(user.id, app.id, 'driver:b', {});

            await store.deleteUserAppPerm(user.id, app.id, 'driver:a');
            expect(
                (
                    await store.readUserAppPerms(user.id, app.id, [
                        'driver:a',
                        'driver:b',
                    ])
                ).map((r) => r.permission),
            ).toEqual(['driver:b']);

            await store.deleteUserAppAll(user.id, app.id);
            expect(
                await store.readUserAppPerms(user.id, app.id, [
                    'driver:a',
                    'driver:b',
                ]),
            ).toEqual([]);
        });

        it('lists every row for one user and app from the primary', async () => {
            const user = await makeUser();
            const app = await makeApp(user.id);
            const otherApp = await makeApp(user.id);
            await store.upsertUserAppPerm(user.id, app.id, 'driver:a', {
                v: 1,
            });
            await store.upsertUserAppPerm(user.id, app.id, 'driver:b', {});
            await store.upsertUserAppPerm(user.id, otherApp.id, 'driver:c', {});

            const rows = await store.listUserAppPermsFromPrimary(
                user.id,
                app.id,
            );
            expect(
                rows
                    .map((r) => ({ permission: r.permission, extra: r.extra }))
                    .sort((a, b) => a.permission.localeCompare(b.permission)),
            ).toEqual([
                { permission: 'driver:a', extra: { v: 1 } },
                { permission: 'driver:b', extra: {} },
            ]);
        });

        it('returns nothing for an empty permission list', async () => {
            const user = await makeUser();
            const app = await makeApp(user.id);
            expect(await store.readUserAppPerms(user.id, app.id, [])).toEqual(
                [],
            );
        });

        it('records a grant/revoke audit row', async () => {
            const user = await makeUser();
            const app = await makeApp(user.id);
            await store.auditUserAppPerm({
                user_id: user.id,
                app_id: app.id,
                permission: 'driver:kv',
                action: 'grant',
                reason: 'test',
            });

            const rows = await server.clients.db.read(
                'SELECT * FROM `audit_user_to_app_permissions` WHERE `user_id` = ?',
                [user.id],
            );
            expect(rows).toHaveLength(1);
            expect(rows[0].action).toBe('grant');
            expect(rows[0].reason).toBe('test');
        });
    });

    // -- prefix deletion -----------------------------------------------

    describe('deleteAppGrantsByPermissionPrefix', () => {
        it.each(['user_to_app_permissions', 'dev_to_app_permissions'])(
            'has an index leading with `permission` on %s',
            async (table) => {
                // Every other index on these tables leads with another column.
                const postgres = server.clients.db.engineName === 'postgres';
                const rows = (await server.clients.db.read(
                    postgres
                        ? 'SELECT indexname AS name FROM pg_indexes WHERE tablename = ?'
                        : "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?",
                    [table],
                )) as Array<{ name: string }>;
                expect(rows.map((r) => r.name)).toContain(
                    `idx_${table}_permission`,
                );
            },
        );

        it('removes the exact permission and its subtree, across both tables', async () => {
            const user = await makeUser();
            const app = await makeApp(user.id);

            await store.upsertUserAppPerm(user.id, app.id, 'app-data:x', {});
            await store.upsertUserAppPerm(
                user.id,
                app.id,
                'app-data:x:kv:get',
                {},
            );
            await store.upsertUserAppPerm(user.id, app.id, 'app-data:y', {});
            await store.upsertDevAppPerm(user.id, app.id, 'app-data:x:fs', {});

            const removed =
                await store.deleteAppGrantsByPermissionPrefix('app-data:x');

            expect(removed.map((r) => r.permission).sort()).toEqual([
                'app-data:x',
                'app-data:x:fs',
                'app-data:x:kv:get',
            ]);
            expect(
                await store.hasUserAppPerm(user.id, app.id, 'app-data:y'),
            ).toBe(true);
        });

        it('drops the cached grant of a row a lagging replica has not seen', async () => {
            const user = await makeUser();
            const app = await makeApp(user.id);
            await store.upsertUserAppPerm(user.id, app.id, 'app-data:lag', {});
            for (const key of await server.clients.redis.keys('*:deleted')) {
                await server.clients.redis.del(key);
            }
            expect(
                await store.hasUserAppPerm(user.id, app.id, 'app-data:lag'),
            ).toBe(true);
            await new Promise((r) => setTimeout(r, 20));

            const db = server.clients.db;
            const realRead = db.read.bind(db);
            // SQLite's `pread` goes through `read`; keep it on the real one.
            const preadSpy = vi.spyOn(db, 'pread').mockImplementation(realRead);
            const readSpy = vi
                .spyOn(db, 'read')
                .mockImplementation(async (sql: string, params?: unknown[]) =>
                    /FROM `(user|dev)_to_app_permissions`/.test(sql)
                        ? []
                        : realRead(sql, params),
                );
            let removed: Awaited<
                ReturnType<typeof store.deleteAppGrantsByPermissionPrefix>
            >;
            try {
                removed =
                    await store.deleteAppGrantsByPermissionPrefix(
                        'app-data:lag',
                    );
            } finally {
                readSpy.mockRestore();
                preadSpy.mockRestore();
            }
            expect(removed.map((r) => r.permission)).toEqual(['app-data:lag']);
            expect(
                await store.hasUserAppPerm(user.id, app.id, 'app-data:lag'),
            ).toBe(false);
        });

        it('treats LIKE wildcards in the permission as literal text', async () => {
            const user = await makeUser();
            const app = await makeApp(user.id);

            // `_` matches any single character unescaped, so an unescaped
            // pattern for `app-data:a_c` would also delete `app-data:abc`.
            await store.upsertUserAppPerm(
                user.id,
                app.id,
                'app-data:a_c:kv',
                {},
            );
            await store.upsertUserAppPerm(
                user.id,
                app.id,
                'app-data:abc:kv',
                {},
            );
            await store.upsertUserAppPerm(user.id, app.id, 'app-data:100%', {});
            await store.upsertUserAppPerm(
                user.id,
                app.id,
                'app-data:100pct',
                {},
            );

            const removed =
                await store.deleteAppGrantsByPermissionPrefix('app-data:a_c');
            expect(removed.map((r) => r.permission)).toEqual([
                'app-data:a_c:kv',
            ]);
            expect(
                await store.hasUserAppPerm(user.id, app.id, 'app-data:abc:kv'),
            ).toBe(true);

            await store.deleteAppGrantsByPermissionPrefix('app-data:100%');
            expect(
                await store.hasUserAppPerm(user.id, app.id, 'app-data:100pct'),
            ).toBe(true);
        });

        it('escapes the escape character itself', async () => {
            const user = await makeUser();
            const app = await makeApp(user.id);

            await store.upsertUserAppPerm(user.id, app.id, 'app-data:a!b', {});
            await store.upsertUserAppPerm(
                user.id,
                app.id,
                'app-data:a!b:kv',
                {},
            );

            const removed =
                await store.deleteAppGrantsByPermissionPrefix('app-data:a!b');
            expect(removed.map((r) => r.permission).sort()).toEqual([
                'app-data:a!b',
                'app-data:a!b:kv',
            ]);
        });

        it('does not use a backslash as the LIKE escape character', () => {
            // MySQL processes backslash escapes inside string literals, so the
            // `'\'` that a JS `'\\'` produces reads as an escaped quote and
            // leaves the literal unterminated. That is a parse error on MySQL
            // only — no SQLite or Postgres run, including this suite, would
            // ever surface it, so the SQL text itself is what gets pinned.
            const source = readFileSync(
                new URL('./PermissionStore.ts', import.meta.url),
                'utf8',
            );
            const escapeClauses = source
                .split('\n')
                .filter(
                    (line) =>
                        line.includes('LIKE ?') && line.includes('ESCAPE'),
                )
                .map((line) => line.trim());
            expect(escapeClauses.length).toBeGreaterThan(0);
            for (const clause of escapeClauses) {
                expect(clause).toContain("ESCAPE '!'");
            }
        });
    });

    // -- dev → app -----------------------------------------------------

    describe('dev-to-app permissions', () => {
        it('matches a grant stored in another case, as the column collation did', async () => {
            const dev = await makeUser();
            const app = await makeApp(dev.id);
            await store.upsertDevAppPerm(dev.id, app.id, 'Dev:Read', {});

            const rows = await store.readDevAppPerms(app.id, ['dev:read']);
            expect(rows.map((r) => r.permission)).toEqual(['Dev:Read']);
        });

        it('upserts, reads, and deletes the developer grants for an app', async () => {
            const dev = await makeUser();
            const app = await makeApp(dev.id);

            await store.upsertDevAppPerm(dev.id, app.id, 'dev:read', {
                scope: 'a',
            });
            await store.upsertDevAppPerm(dev.id, app.id, 'dev:write', {});

            const rows = await store.readDevAppPerms(app.id, [
                'dev:read',
                'dev:write',
            ]);
            expect(rows.map((r) => r.permission).sort()).toEqual([
                'dev:read',
                'dev:write',
            ]);
            expect(
                rows.find((r) => r.permission === 'dev:read')!.extra,
            ).toEqual({ scope: 'a' });

            await store.deleteDevAppPerm(dev.id, app.id, 'dev:read');
            expect(
                (await store.readDevAppPerms(app.id, ['dev:read'])).length,
            ).toBe(0);

            await store.deleteDevAppAll(dev.id, app.id);
            expect(
                await store.readDevAppPerms(app.id, ['dev:read', 'dev:write']),
            ).toEqual([]);
        });

        it('reads a single permission without wrapping the clause in parentheses', async () => {
            const dev = await makeUser();
            const app = await makeApp(dev.id);
            await store.upsertDevAppPerm(dev.id, app.id, 'dev:only', {});
            expect(
                (await store.readDevAppPerms(app.id, ['dev:only'])).length,
            ).toBe(1);
        });

        it('returns nothing for an empty permission list', async () => {
            const app = await makeApp((await makeUser()).id);
            expect(await store.readDevAppPerms(app.id, [])).toEqual([]);
        });

        const d2aKey = (appId: number) => `perms:d2a:${appId}`;
        const warmDevAppCache = async (appId: number, perms: string[]) => {
            await server.clients.redis.del(
                `${d2aKey(appId)}${CACHE_TOMBSTONE_SUFFIX}`,
            );
            await store.readDevAppPerms(appId, perms);
            await vi.waitFor(async () =>
                expect(
                    await server.clients.redis.get(d2aKey(appId)),
                ).not.toBeNull(),
            );
        };

        it('serves repeat reads for an app from the cache', async () => {
            const dev = await makeUser();
            const app = await makeApp(dev.id);
            await store.upsertDevAppPerm(dev.id, app.id, 'dev:cached', {
                scope: 'c',
            });
            await warmDevAppCache(app.id, ['dev:cached']);

            const spy = vi.spyOn(server.clients.db, 'read');
            try {
                const rows = await store.readDevAppPerms(app.id, [
                    'dev:cached',
                    'dev:other',
                ]);
                expect(rows.map((r) => [r.permission, r.extra])).toEqual([
                    ['dev:cached', { scope: 'c' }],
                ]);
                expect(
                    spy.mock.calls.filter(([q]) =>
                        String(q).includes('dev_to_app_permissions'),
                    ),
                ).toHaveLength(0);
            } finally {
                spy.mockRestore();
            }
        });

        it('every mutator drops the cached grants on this node and its peers', async () => {
            const dev = await makeUser();
            const app = await makeApp(dev.id);
            const emit = vi.spyOn(server.clients.event, 'emit');
            const broadcastD2a = () =>
                emit.mock.calls.some(
                    ([name, payload]) =>
                        name === 'outer.cacheUpdate' &&
                        (payload as { cacheKey: string[] }).cacheKey.includes(
                            d2aKey(app.id),
                        ),
                );
            try {
                await warmDevAppCache(app.id, ['dev:a']);
                emit.mockClear();
                await store.upsertDevAppPerm(dev.id, app.id, 'dev:a', {});
                expect(broadcastD2a()).toBe(true);
                expect(
                    (await store.readDevAppPerms(app.id, ['dev:a'])).length,
                ).toBe(1);

                await warmDevAppCache(app.id, ['dev:a']);
                emit.mockClear();
                await store.deleteDevAppPerm(dev.id, app.id, 'dev:a');
                expect(broadcastD2a()).toBe(true);
                expect(await store.readDevAppPerms(app.id, ['dev:a'])).toEqual(
                    [],
                );

                await store.upsertDevAppPerm(dev.id, app.id, 'dev:b', {});
                await warmDevAppCache(app.id, ['dev:b']);
                emit.mockClear();
                await store.deleteDevAppAll(dev.id, app.id);
                expect(broadcastD2a()).toBe(true);
                expect(await store.readDevAppPerms(app.id, ['dev:b'])).toEqual(
                    [],
                );

                const prefix = `app-data:${uuidv4()}`;
                await store.upsertDevAppPerm(
                    dev.id,
                    app.id,
                    `${prefix}:fs`,
                    {},
                );
                await warmDevAppCache(app.id, [`${prefix}:fs`]);
                emit.mockClear();
                await store.deleteAppGrantsByPermissionPrefix(prefix);
                expect(broadcastD2a()).toBe(true);
                expect(
                    await store.readDevAppPerms(app.id, [`${prefix}:fs`]),
                ).toEqual([]);
            } finally {
                emit.mockRestore();
            }
        });

        it('records a developer audit row', async () => {
            const dev = await makeUser();
            const app = await makeApp(dev.id);
            await store.auditDevAppPerm({
                user_id: dev.id,
                app_id: app.id,
                permission: 'dev:read',
                action: 'revoke',
                reason: 'cleanup',
            });
            const rows = await server.clients.db.read(
                'SELECT * FROM `audit_dev_to_app_permissions` WHERE `user_id` = ?',
                [dev.id],
            );
            expect(rows).toHaveLength(1);
            expect(rows[0].action).toBe('revoke');
        });
    });

    // -- user → group --------------------------------------------------

    // Read-only surface: group permissions are seeded by migration, so these
    // drive the rows in the same way one does.
    describe('user-to-group permissions', () => {
        const seedGroup = async (ownerUserId: number): Promise<number> => {
            const uid = uuidv4();
            await server.clients.db.write(
                'INSERT INTO `group` (`uid`, `owner_user_id`, `extra`, `metadata`) ' +
                    'VALUES (?, ?, ?, ?)',
                [uid, ownerUserId, '{}', '{}'],
            );
            const [group] = await server.clients.db.read(
                'SELECT `id` FROM `group` WHERE `uid` = ?',
                [uid],
            );
            return Number(group.id);
        };

        const seedGroupPerm = (
            userId: number,
            groupId: number,
            permission: string,
            extra: Record<string, unknown> = {},
        ): Promise<unknown> =>
            server.clients.db.write(
                'INSERT INTO `user_to_group_permissions` ' +
                    '(`user_id`, `group_id`, `permission`, `extra`) VALUES (?, ?, ?, ?)',
                [userId, groupId, permission, JSON.stringify(extra)],
            );

        it('only surfaces grants for groups the reader actually belongs to', async () => {
            const issuer = await makeUser();
            const member = await makeUser();
            const stranger = await makeUser();
            const groupId = await seedGroup(issuer.id);
            await server.clients.db.write(
                'INSERT INTO `jct_user_group` (`user_id`, `group_id`) VALUES (?, ?)',
                [member.id, groupId],
            );

            await seedGroupPerm(issuer.id, groupId, 'fs:shared:read', {
                note: 'team',
            });

            const memberRows = await store.readUserGroupPerms(member.id, [
                'fs:shared:read',
            ]);
            expect(memberRows).toHaveLength(1);
            expect(memberRows[0].group_id).toBe(groupId);
            expect(memberRows[0].extra).toEqual({ note: 'team' });

            // A non-member must not see the group grant.
            expect(
                await store.readUserGroupPerms(stranger.id, ['fs:shared:read']),
            ).toEqual([]);
        });

        it('drops the grant for every member once the row is deleted', async () => {
            const issuer = await makeUser();
            const member = await makeUser();
            const groupId = await seedGroup(issuer.id);
            await server.clients.db.write(
                'INSERT INTO `jct_user_group` (`user_id`, `group_id`) VALUES (?, ?)',
                [member.id, groupId],
            );
            await seedGroupPerm(issuer.id, groupId, 'fs:shared:write');

            await server.clients.db.write(
                'DELETE FROM `user_to_group_permissions` ' +
                    'WHERE `group_id` = ? AND `permission` = ?',
                [groupId, 'fs:shared:write'],
            );

            expect(
                await store.readUserGroupPerms(member.id, ['fs:shared:write']),
            ).toEqual([]);
        });

        it('returns nothing for an empty permission list', async () => {
            const user = await makeUser();
            expect(await store.readUserGroupPerms(user.id, [])).toEqual([]);
        });

        it('reads a grant whose `extra` is not JSON as having none', async () => {
            const issuer = await makeUser();
            const member = await makeUser();
            const groupId = await seedGroup(issuer.id);
            await server.clients.db.write(
                'INSERT INTO `jct_user_group` (`user_id`, `group_id`) VALUES (?, ?)',
                [member.id, groupId],
            );
            const permission = `fs:${uuidv4()}:read`;
            await server.clients.db.write(
                'INSERT INTO `user_to_group_permissions` ' +
                    '(`user_id`, `group_id`, `permission`, `extra`) VALUES (?, ?, ?, ?)',
                [issuer.id, groupId, permission, '{"note":'],
            );

            const rows = await store.readUserGroupPerms(member.id, [
                permission,
            ]);
            expect(rows).toHaveLength(1);
            expect(rows[0].extra).toEqual({});
        });

        it('resolves a group by uid, and nothing for an unknown one', async () => {
            const owner = await makeUser();
            const groupId = await seedGroup(owner.id);
            const [group] = await server.clients.db.read(
                'SELECT `uid` FROM `group` WHERE `id` = ?',
                [groupId],
            );

            expect(await store.resolveGroupId(String(group.uid))).toBe(groupId);
            expect(await store.resolveGroupId(uuidv4())).toBeNull();
        });

        it('lists the uuids of a group`s members, and none for an empty group', async () => {
            const owner = await makeUser();
            const members = [await makeUser(), await makeUser()];
            const groupId = await seedGroup(owner.id);
            const emptyGroupId = await seedGroup(owner.id);
            for (const member of members) {
                await server.clients.db.write(
                    'INSERT INTO `jct_user_group` (`user_id`, `group_id`) VALUES (?, ?)',
                    [member.id, groupId],
                );
            }
            const uuids = await Promise.all(
                members.map(
                    async (member) =>
                        (await server.stores.user.getById(member.id))!.uuid,
                ),
            );

            expect((await store.listGroupMemberUuids(groupId)).sort()).toEqual(
                [...uuids].sort(),
            );
            expect(await store.listGroupMemberUuids(emptyGroupId)).toEqual([]);
        });

        it('upserts a group grant, replacing `extra` on a repeat', async () => {
            const issuer = await makeUser();
            const member = await makeUser();
            const groupId = await seedGroup(issuer.id);
            await server.clients.db.write(
                'INSERT INTO `jct_user_group` (`user_id`, `group_id`) VALUES (?, ?)',
                [member.id, groupId],
            );
            const permission = `fs:${uuidv4()}:read`;

            await store.upsertUserGroupPerm(groupId, issuer.id, permission, {
                note: 'first',
            });
            await store.upsertUserGroupPerm(groupId, issuer.id, permission, {
                note: 'second',
            });

            const rows = await store.readUserGroupPerms(member.id, [
                permission,
            ]);
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({
                user_id: issuer.id,
                group_id: groupId,
                extra: { note: 'second' },
            });
        });

        it('records a group audit row, with and without `extra`', async () => {
            const issuer = await makeUser();
            const groupId = await seedGroup(issuer.id);
            const permission = `fs:${uuidv4()}:read`;

            await store.auditUserGroupPerm({
                group_id: groupId,
                issuer_user_id: issuer.id,
                permission,
                action: 'grant',
                reason: 'shared with the team',
                extra: { appUid: 'app-1' },
            });
            await store.auditUserGroupPerm({
                group_id: groupId,
                issuer_user_id: issuer.id,
                permission,
                action: 'revoke',
                reason: 'team disbanded',
            });

            const rows = await server.clients.db.read(
                'SELECT `user_id`, `user_id_keep`, `group_id`, `group_id_keep`, ' +
                    '`action`, `reason`, `extra` FROM `audit_user_to_group_permissions` ' +
                    'WHERE `permission` = ? ORDER BY `id`',
                [permission],
            );
            expect(
                rows.map((row) => ({
                    ...row,
                    extra:
                        typeof row.extra === 'string'
                            ? JSON.parse(row.extra)
                            : row.extra,
                })),
            ).toEqual([
                {
                    user_id: issuer.id,
                    user_id_keep: issuer.id,
                    group_id: groupId,
                    group_id_keep: groupId,
                    action: 'grant',
                    reason: 'shared with the team',
                    extra: { appUid: 'app-1' },
                },
                {
                    user_id: issuer.id,
                    user_id_keep: issuer.id,
                    group_id: groupId,
                    group_id_keep: groupId,
                    action: 'revoke',
                    reason: 'team disbanded',
                    extra: null,
                },
            ]);
        });

        it('does not read a revoked grant back from a lagging replica', async () => {
            const issuer = await makeUser();
            const member = await makeUser();
            const groupId = await seedGroup(issuer.id);
            await server.clients.db.write(
                'INSERT INTO `jct_user_group` (`user_id`, `group_id`) VALUES (?, ?)',
                [member.id, groupId],
            );
            await seedGroupPerm(issuer.id, groupId, 'fs:lag:read');
            const [stale] = await store.readUserGroupPerms(member.id, [
                'fs:lag:read',
            ]);
            const [staleForHolder] = await store.readUserGroupPermsForHolders(
                [member.id],
                ['fs:lag:read'],
            );

            await store.deleteUserGroupPerm(groupId, issuer.id, 'fs:lag:read');

            // The replica still has the row the primary just deleted.
            const restore = lagReplica('user_to_group_permissions', (sql) =>
                sql.includes('holder_user_id')
                    ? [staleForHolder]
                    : [{ ...stale, extra: '{}' }],
            );
            try {
                expect(
                    await store.readUserGroupPerms(member.id, ['fs:lag:read']),
                ).toEqual([]);
                expect(
                    await store.readUserGroupPermsForHolders(
                        [member.id],
                        ['fs:lag:read'],
                    ),
                ).toEqual([]);
            } finally {
                restore();
            }
        });

        it('does not read grants removed with their node back from a lagging replica', async () => {
            const issuer = await makeUser();
            const member = await makeUser();
            const groupId = await seedGroup(issuer.id);
            await server.clients.db.write(
                'INSERT INTO `jct_user_group` (`user_id`, `group_id`) VALUES (?, ?)',
                [member.id, groupId],
            );
            const node = uuidv4();
            await seedGroupPerm(issuer.id, groupId, `fs:${node}:read`);
            const [stale] = await store.readUserGroupPerms(member.id, [
                `fs:${node}:read`,
            ]);

            await store.deleteUserGroupPermsByPermissionPrefixes([
                `fs:${node}`,
            ]);

            const restore = lagReplica('user_to_group_permissions', () => [
                { ...stale, extra: '{}' },
            ]);
            try {
                expect(
                    await store.readUserGroupPerms(member.id, [
                        `fs:${node}:read`,
                    ]),
                ).toEqual([]);
            } finally {
                restore();
            }
        });

        it('removes a grant the replica has not seen yet with its node, when asked to read the primary', async () => {
            const issuer = await makeUser();
            const groupId = await seedGroup(issuer.id);
            const node = uuidv4();
            await seedGroupPerm(issuer.id, groupId, `fs:${node}:read`);

            const restore = lagReplica('user_to_group_permissions', () => []);
            let unasked;
            let removed;
            try {
                unasked = await store.deleteUserGroupPermsByPermissionPrefixes([
                    `fs:${node}`,
                ]);
                removed = await store.deleteUserGroupPermsByPermissionPrefixes(
                    [`fs:${node}`],
                    { primary: true },
                );
            } finally {
                restore();
            }
            // Unasked, the replica's answer stands and the primary is left alone.
            expect(unasked?.rows).toEqual([]);
            expect(removed?.rows).toEqual([
                { group_id: groupId, permission: `fs:${node}:read` },
            ]);
            expect(
                await store.queryIssuerGroupPermsByPrefixes(
                    [{ issuerUserId: issuer.id, groupId }],
                    [`fs:${node}`],
                ),
            ).toEqual([]);
        });

        it("with onlyRowsRead, leaves a group's grant the replica did not return for the primary sweep, and reports only the members it removed access from", async () => {
            const issuer = await makeUser();
            const seenMember = await makeUser();
            const unseenMember = await makeUser();
            const seenGroup = await seedGroup(issuer.id);
            const unseenGroup = await seedGroup(issuer.id);
            for (const [member, groupId] of [
                [seenMember, seenGroup],
                [unseenMember, unseenGroup],
            ] as const) {
                await server.clients.db.write(
                    'INSERT INTO `jct_user_group` (`user_id`, `group_id`) VALUES (?, ?)',
                    [member.id, groupId],
                );
            }
            const node = uuidv4();
            await seedGroupPerm(issuer.id, seenGroup, `fs:${node}:read`);
            await seedGroupPerm(issuer.id, unseenGroup, `fs:${node}:read`);

            const restore = lagReplica('user_to_group_permissions', () => [
                { group_id: seenGroup, permission: `fs:${node}:read` },
            ]);
            let first;
            try {
                first = await store.deleteUserGroupPermsByPermissionPrefixes(
                    [`fs:${node}`],
                    { onlyRowsRead: true },
                );
            } finally {
                restore();
            }
            expect(first?.members.map((m) => m.id)).toEqual([seenMember.id]);
            expect(
                await store.queryIssuerGroupPermsByPrefixes(
                    [{ issuerUserId: issuer.id, groupId: unseenGroup }],
                    [`fs:${node}`],
                ),
            ).toHaveLength(1);

            const second = await store.deleteUserGroupPermsByPermissionPrefixes(
                [`fs:${node}`],
                { primary: true, onlyRowsRead: true },
            );
            expect(second.members.map((m) => m.id)).toEqual([unseenMember.id]);
            expect(
                await store.queryIssuerGroupPermsByPrefixes(
                    [{ issuerUserId: issuer.id, groupId: unseenGroup }],
                    [`fs:${node}`],
                ),
            ).toEqual([]);
        });

        it('sends a former member to the primary once membership changes', async () => {
            const issuer = await makeUser();
            const member = await makeUser();
            const groupId = await seedGroup(issuer.id);
            await server.clients.db.write(
                'INSERT INTO `jct_user_group` (`user_id`, `group_id`) VALUES (?, ?)',
                [member.id, groupId],
            );
            await seedGroupPerm(issuer.id, groupId, 'fs:left:read');
            const [stale] = await store.readUserGroupPerms(member.id, [
                'fs:left:read',
            ]);
            await server.clients.db.write(
                'DELETE FROM `jct_user_group` WHERE `user_id` = ? AND `group_id` = ?',
                [member.id, groupId],
            );

            const emit = vi.spyOn(server.clients.event, 'emit');
            try {
                await store.markGroupMembershipChanged([member.id]);
                // Only tombstones go out; there is no cached value to drop.
                const sent = emit.mock.calls
                    .filter(([name]) => name === 'outer.cacheUpdate')
                    .flatMap(
                        ([, data]) => (data as { cacheKey: string[] }).cacheKey,
                    );
                expect(sent).toEqual([
                    `perms:u2g:${member.id}${CACHE_TOMBSTONE_SUFFIX}`,
                ]);
            } finally {
                emit.mockRestore();
            }

            const restore = lagReplica('user_to_group_permissions', () => [
                { ...stale, extra: '{}' },
            ]);
            try {
                expect(
                    await store.readUserGroupPerms(member.id, ['fs:left:read']),
                ).toEqual([]);
            } finally {
                restore();
            }
        });

        const seedMember = async (issuerId: number, permission: string) => {
            const member = await makeUser();
            const groupId = await seedGroup(issuerId);
            await server.clients.db.write(
                'INSERT INTO `jct_user_group` (`user_id`, `group_id`) VALUES (?, ?)',
                [member.id, groupId],
            );
            await seedGroupPerm(issuerId, groupId, permission);
            return { member, groupId };
        };

        const tombstoneSet = async (userId: number) =>
            (await server.clients.redis.exists(
                `perms:u2g:${userId}${CACHE_TOMBSTONE_SUFFIX}`,
            )) > 0;

        it('sends member reads to the primary before the grant is deleted', async () => {
            const issuer = await makeUser();
            const node = uuidv4();
            const one = await seedMember(issuer.id, 'fs:order:read');
            const many = await seedMember(issuer.id, `fs:${node}:read`);

            const db = server.clients.db;
            const primaryWrite = db.write.bind(db);
            const seen: boolean[] = [];
            const write = vi
                .spyOn(db, 'write')
                .mockImplementation(async (sql, params) => {
                    if (String(sql).startsWith('DELETE FROM')) {
                        seen.push(
                            (await tombstoneSet(one.member.id)) ||
                                (await tombstoneSet(many.member.id)),
                        );
                    }
                    return primaryWrite(sql, params);
                });
            try {
                await store.deleteUserGroupPerm(
                    one.groupId,
                    issuer.id,
                    'fs:order:read',
                );
                await store.deleteUserGroupPermsByPermissionPrefixes([
                    `fs:${node}`,
                ]);
            } finally {
                write.mockRestore();
            }
            expect(seen).toEqual([true, true]);
        });

        it('leaves the grant in place when the member read fails', async () => {
            const issuer = await makeUser();
            const node = uuidv4();
            const one = await seedMember(issuer.id, 'fs:retry:read');
            const many = await seedMember(issuer.id, `fs:${node}:read`);

            const db = server.clients.db;
            const primaryRead = db.read.bind(db);
            const pread = vi
                .spyOn(db, 'pread')
                .mockImplementation(async (sql, params) => {
                    if (String(sql).includes('`jct_user_group` ug')) {
                        throw new Error('primary unavailable');
                    }
                    return primaryRead(sql, params);
                });
            try {
                await expect(
                    store.deleteUserGroupPerm(
                        one.groupId,
                        issuer.id,
                        'fs:retry:read',
                    ),
                ).rejects.toThrow('primary unavailable');
                await expect(
                    store.deleteUserGroupPermsByPermissionPrefixes([
                        `fs:${node}`,
                    ]),
                ).rejects.toThrow('primary unavailable');
            } finally {
                pread.mockRestore();
            }

            // The retry still finds the grants and whose they were.
            expect(
                await store.deleteUserGroupPerm(
                    one.groupId,
                    issuer.id,
                    'fs:retry:read',
                ),
            ).toEqual({
                removed: true,
                members: [{ id: one.member.id, uuid: expect.any(String) }],
            });
            expect(
                await store.deleteUserGroupPermsByPermissionPrefixes([
                    `fs:${node}`,
                ]),
            ).toEqual({
                rows: [
                    { group_id: many.groupId, permission: `fs:${node}:read` },
                ],
                members: [{ id: many.member.id, uuid: expect.any(String) }],
            });
        });

        it('includes someone who joined while the grant was deleted', async () => {
            const issuer = await makeUser();
            const joiner = await makeUser();
            const { member, groupId } = await seedMember(
                issuer.id,
                'fs:joined:read',
            );

            const db = server.clients.db;
            const primaryWrite = db.write.bind(db);
            const write = vi
                .spyOn(db, 'write')
                .mockImplementation(async (sql, params) => {
                    if (String(sql).startsWith('DELETE FROM')) {
                        await primaryWrite(
                            'INSERT INTO `jct_user_group` (`user_id`, `group_id`) VALUES (?, ?)',
                            [joiner.id, groupId],
                        );
                    }
                    return primaryWrite(sql, params);
                });
            let result;
            try {
                result = await store.deleteUserGroupPerm(
                    groupId,
                    issuer.id,
                    'fs:joined:read',
                );
            } finally {
                write.mockRestore();
            }
            expect(result.removed).toBe(true);
            expect(result.members.map((m) => m.id).sort()).toEqual(
                [member.id, joiner.id].sort(),
            );
            expect(await tombstoneSet(joiner.id)).toBe(true);
        });

        it('still reports the removal when the second member read fails', async () => {
            const issuer = await makeUser();
            const { member, groupId } = await seedMember(
                issuer.id,
                'fs:reread:read',
            );

            const db = server.clients.db;
            const primaryRead = db.read.bind(db);
            let memberReads = 0;
            const pread = vi
                .spyOn(db, 'pread')
                .mockImplementation(async (sql, params) => {
                    if (
                        String(sql).includes('`jct_user_group` ug') &&
                        ++memberReads > 1
                    ) {
                        throw new Error('primary unavailable');
                    }
                    return primaryRead(sql, params);
                });
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                expect(
                    await store.deleteUserGroupPerm(
                        groupId,
                        issuer.id,
                        'fs:reread:read',
                    ),
                ).toEqual({
                    removed: true,
                    members: [{ id: member.id, uuid: expect.any(String) }],
                });
            } finally {
                pread.mockRestore();
                warn.mockRestore();
            }
        });

        it("deletes several of one issuer's group grants at once and reports which were there", async () => {
            const issuer = await makeUser();
            const rival = await makeUser();
            const { member, groupId } = await seedMember(
                issuer.id,
                'fs:many:read',
            );
            await seedGroupPerm(issuer.id, groupId, 'manage:fs:many');
            await seedGroupPerm(rival.id, groupId, 'fs:many:write');

            const result = await store.deleteUserGroupPerms(
                groupId,
                issuer.id,
                ['fs:many:read', 'fs:many:write', 'manage:fs:many'],
            );
            expect(result.removed.sort()).toEqual([
                'fs:many:read',
                'manage:fs:many',
            ]);
            expect(result.members).toEqual([
                { id: member.id, uuid: expect.any(String) },
            ]);
            // Another issuer's grant of the same node stays.
            expect(
                (
                    await store.readUserGroupPerms(member.id, [
                        'fs:many:read',
                        'fs:many:write',
                        'manage:fs:many',
                    ])
                ).map((row) => row.permission),
            ).toEqual(['fs:many:write']);
            expect(
                await store.deleteUserGroupPerms(groupId, issuer.id, []),
            ).toEqual({ removed: [], members: [] });
        });

        it('reads many issuer/group pairs under many prefixes at once', async () => {
            const issuer = await makeUser();
            const rival = await makeUser();
            const [g1, g2] = [
                await seedGroup(issuer.id),
                await seedGroup(issuer.id),
            ];
            await seedGroupPerm(issuer.id, g1, 'fs:one:read');
            await seedGroupPerm(issuer.id, g2, 'manage:fs:two');
            await seedGroupPerm(issuer.id, g2, 'fs:twofold:read');
            await seedGroupPerm(rival.id, g1, 'fs:one:write');

            const rows = await store.queryIssuerGroupPermsByPrefixes(
                [
                    { issuerUserId: issuer.id, groupId: g1 },
                    { issuerUserId: issuer.id, groupId: g2 },
                ],
                ['fs:one', 'manage:fs:two', 'fs:two'],
            );
            expect(rows).toEqual(
                expect.arrayContaining([
                    {
                        issuerUserId: issuer.id,
                        groupId: g1,
                        permission: 'fs:one:read',
                    },
                    {
                        issuerUserId: issuer.id,
                        groupId: g2,
                        permission: 'manage:fs:two',
                    },
                ]),
            );
            // Not the rival's grant, and `fs:two` stops at a segment boundary.
            expect(rows).toHaveLength(2);
            expect(
                (
                    await store.queryIssuerGroupPermsByPrefixes(
                        [{ issuerUserId: issuer.id, groupId: g1 }],
                        ['fs:one'],
                    )
                ).map((row) => row.permission),
            ).toEqual(['fs:one:read']);
        });
    });

    // -- issuer-prefix discovery queries ---------------------------------

    describe('issuer-prefix queries', () => {
        it('lists what an issuer granted one holder under any of several prefixes', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const other = await makeUser();
            const rival = await makeUser();

            await store.upsertUserUserPerm(
                holder.id,
                issuer.id,
                'fs:abc:read',
                {},
            );
            await store.upsertUserUserPerm(
                holder.id,
                issuer.id,
                'manage:fs:abc',
                {},
            );
            await store.upsertUserUserPerm(holder.id, issuer.id, 'kv:x', {});
            await store.upsertUserUserPerm(other.id, issuer.id, 'fs:abc', {});
            await store.upsertUserUserPerm(
                holder.id,
                rival.id,
                'fs:abc:write',
                {},
            );

            expect(
                await store.queryIssuerHolderPermsByPrefixes(
                    issuer.id,
                    other.id,
                    ['kv'],
                ),
            ).toEqual([]);
            expect(
                (
                    await store.queryIssuerHolderPermsByPrefixes(
                        issuer.id,
                        holder.id,
                        ['fs:abc', 'manage:fs:abc'],
                    )
                ).sort(),
            ).toEqual(['fs:abc:read', 'manage:fs:abc']);
            expect(
                await store.queryIssuerHolderPermsByPrefixes(
                    issuer.id,
                    holder.id,
                    [],
                ),
            ).toEqual([]);
        });

        it('does not let a wildcard or a partial segment widen a prefix', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();

            await store.upsertUserUserPerm(holder.id, issuer.id, 'fs:abc', {});
            await store.upsertUserUserPerm(
                holder.id,
                issuer.id,
                'fs:abcdef:read',
                {},
            );
            await store.upsertUserUserPerm(holder.id, issuer.id, 'fsXy', {});

            // `_` is a LIKE wildcard, so `fs_` unescaped would take `fsXy`.
            expect(
                await store.queryIssuerHolderPermsByPrefixes(
                    issuer.id,
                    holder.id,
                    ['fs_'],
                ),
            ).toEqual([]);

            // A prefix ends on a segment boundary: `fs:abc` is not `fs:abcdef`.
            expect(
                await store.queryIssuerHolderPermsByPrefixes(
                    issuer.id,
                    holder.id,
                    ['fs:abc'],
                ),
            ).toEqual(['fs:abc']);
        });
    });

    // -- access token permissions --------------------------------------

    describe('access token permissions', () => {
        it('serves the grants cached until the store deletes them', async () => {
            const tokenUid = `tok-${uuidv4()}`;
            const authorizer = { userId: null, appId: null };
            await store.insertAccessTokenPerms(tokenUid, authorizer, [
                { permission: 'driver:kv' },
            ]);
            expect(await store.listAccessTokenPerms(tokenUid)).toEqual([
                'driver:kv',
            ]);

            // A row written behind the store is invisible while the list is cached.
            await server.clients.db.write(
                'INSERT INTO `access_token_permissions` (`token_uid`, `permission`) VALUES (?, ?)',
                [tokenUid, 'driver:fs'],
            );
            expect(await store.listAccessTokenPerms(tokenUid)).toEqual([
                'driver:kv',
            ]);

            await store.deleteAccessTokenPerms(tokenUid);
            expect(await store.listAccessTokenPerms(tokenUid)).toEqual([]);
        });

        it('inserts many grants a chunk per statement', async () => {
            const tokenUid = `tok-${uuidv4()}`;
            const grants = Array.from({ length: 150 }, (_, i) => ({
                permission: `driver:p${i}`,
            }));
            const write = vi.spyOn(server.clients.db, 'write');
            try {
                await store.insertAccessTokenPerms(
                    tokenUid,
                    { userId: 7, appId: null },
                    grants,
                );
                expect(write).toHaveBeenCalledTimes(2);
            } finally {
                write.mockRestore();
            }
            expect(await store.listAccessTokenPerms(tokenUid)).toHaveLength(
                150,
            );
            expect(await store.getAccessTokenAuthorizerId(tokenUid)).toBe(7);
            expect(
                await store.getAccessTokenAuthorizerId(`tok-${uuidv4()}`),
            ).toBeNull();
        });

        it('reports no permissions for an unknown token', async () => {
            expect(await store.listAccessTokenPerms(`tok-${uuidv4()}`)).toEqual(
                [],
            );
        });

        it('answers whether the token holds any of several grants', async () => {
            const tokenUid = `tok-${uuidv4()}`;
            await server.clients.db.write(
                'INSERT INTO `access_token_permissions` (`token_uid`, `permission`) VALUES (?, ?)',
                [tokenUid, 'fs:abc:read'],
            );

            expect(
                await store.hasAnyAccessTokenPerm(tokenUid, [
                    'fs:abc:list',
                    'fs:abc:read',
                ]),
            ).toBe(true);
            expect(
                await store.hasAnyAccessTokenPerm(tokenUid, [
                    'fs:abc:write',
                    'fs:other:read',
                ]),
            ).toBe(false);
            expect(await store.hasAnyAccessTokenPerm(tokenUid, [])).toBe(false);
        });

        const TOKEN_PERM_QUERIES = /FROM `access_token_permissions`/;
        const cachedTokenPerms = (tokenUid: string) =>
            server.clients.redis.get(`perms:token:${tokenUid}`);

        it("finds a new token's grants while the replica lags, and caches no empty list", async () => {
            const tokenUid = `tok-${uuidv4()}`;
            const replica = await lagReadReplica(server, TOKEN_PERM_QUERIES);
            try {
                await store.insertAccessTokenPerms(
                    tokenUid,
                    { userId: 7, appId: null },
                    [{ permission: 'fs:abc:read' }],
                );
                expect(await store.listAccessTokenPerms(tokenUid)).toEqual([
                    'fs:abc:read',
                ]);

                await server.clients.redis.del(`perms:token:${tokenUid}`);
                expect(await store.listAccessTokenPerms(tokenUid)).toEqual([
                    'fs:abc:read',
                ]);
                await vi.waitFor(async () =>
                    expect(await cachedTokenPerms(tokenUid)).toBe(
                        '["fs:abc:read"]',
                    ),
                );
                expect(await store.getAccessTokenAuthorizerId(tokenUid)).toBe(
                    7,
                );
            } finally {
                replica.catchUp();
            }
        });

        it('reads the primary only when the replica has no rows', async () => {
            const tokenUid = `tok-${uuidv4()}`;
            await store.insertAccessTokenPerms(
                tokenUid,
                { userId: 7, appId: null },
                [{ permission: 'fs:abc:read' }],
            );
            await server.clients.redis.del(`perms:token:${tokenUid}`);

            const current = await lagReadReplica(server, TOKEN_PERM_QUERIES, {
                mode: 'current',
            });
            try {
                expect(await store.listAccessTokenPerms(tokenUid)).toEqual([
                    'fs:abc:read',
                ]);
                expect(await store.getAccessTokenAuthorizerId(tokenUid)).toBe(
                    7,
                );
                expect(current.primaryReads()).toBe(0);
            } finally {
                current.catchUp();
            }

            const lagging = await lagReadReplica(server, TOKEN_PERM_QUERIES);
            try {
                expect(await store.getAccessTokenAuthorizerId(tokenUid)).toBe(
                    7,
                );
                expect(lagging.primaryReads()).toBe(1);
            } finally {
                lagging.catchUp();
            }
        });

        it('caches the grants it stores without reading them back', async () => {
            const scoped = `tok-${uuidv4()}`;
            const unscoped = `tok-${uuidv4()}`;
            const pread = vi.spyOn(server.clients.db, 'pread');
            try {
                await store.insertAccessTokenPerms(
                    scoped,
                    { userId: 7, appId: null },
                    [
                        { permission: 'fs:abc:read' },
                        { permission: 'fs:def:read' },
                    ],
                );
                // A token with no stored grants, as a full-access one is.
                await store.insertAccessTokenPerms(
                    unscoped,
                    { userId: 7, appId: null },
                    [],
                );
                expect(pread).not.toHaveBeenCalled();
            } finally {
                pread.mockRestore();
            }
            expect(await cachedTokenPerms(scoped)).toBe(
                '["fs:abc:read","fs:def:read"]',
            );
            expect(await cachedTokenPerms(unscoped)).toBe('[]');
        });

        it('caches nothing when the token is deleted while its grants are being cached', async () => {
            const tokenUid = `tok-${uuidv4()}`;
            const db = server.clients.db;
            const write = db.write.bind(db);
            // The delete lands after the grants are stored, before they're cached.
            const stored = vi
                .spyOn(db, 'write')
                .mockImplementationOnce(async (sql, params) => {
                    const result = await write(sql, params);
                    stored.mockRestore();
                    await store.deleteAccessTokenPerms(tokenUid);
                    return result;
                });
            try {
                await store.insertAccessTokenPerms(
                    tokenUid,
                    { userId: 7, appId: null },
                    [{ permission: 'fs:abc:read' }],
                );
            } finally {
                stored.mockRestore();
            }
            expect(await cachedTokenPerms(tokenUid)).toBeNull();
            expect(await store.listAccessTokenPerms(tokenUid)).toEqual([]);
        });
    });

    // -- cache generation + scan/check caches ----------------------------

    describe('cache generation and derived caches', () => {
        it('starts at zero and advances when bumped', async () => {
            const actorUid = `actor-${uuidv4()}`;
            expect(await store.getCacheGeneration(actorUid)).toBe(0);

            await store.bumpCacheGeneration(actorUid);
            const bumped = await store.getCacheGeneration(actorUid);
            expect(bumped).toBeGreaterThan(0);
        });

        it('orphans a cached scan result when the generation moves', async () => {
            const actorUid = `actor-${uuidv4()}`;
            const generation = await store.getCacheGeneration(actorUid);
            const key = store.buildScanCacheKey(
                actorUid,
                ['fs:1:read'],
                generation,
            );

            await store.setScanCache(key, { allowed: true });
            expect(await store.getScanCache(key)).toEqual({ allowed: true });

            await store.bumpCacheGeneration(actorUid);
            const nextKey = store.buildScanCacheKey(
                actorUid,
                ['fs:1:read'],
                await store.getCacheGeneration(actorUid),
            );
            expect(nextKey).not.toBe(key);
            expect(await store.getScanCache(nextKey)).toBeNull();
        });

        it('reads a scan cache that Redis fails to serve as a miss', async () => {
            const get = vi
                .spyOn(server.clients.redis, 'get')
                .mockRejectedValueOnce(new Error('Command timed out'));
            try {
                await expect(
                    store.getScanCache(`permission-scan:${uuidv4()}`),
                ).resolves.toBeNull();
            } finally {
                get.mockRestore();
            }
        });

        it('announces a bump so peer regions can bump their own counter', async () => {
            const actorUid = `actor-${uuidv4()}`;
            const seen: unknown[] = [];
            server.clients.event.on(
                'outer.permission.generationBumped',
                (_key, data) => {
                    seen.push(data);
                },
            );

            await store.bumpCacheGeneration(actorUid);
            expect(seen).toContainEqual({ actorUids: [actorUid] });
        });

        it('applies a remote bump without re-announcing it', async () => {
            const actorUid = `actor-${uuidv4()}`;
            const before = await store.getCacheGeneration(actorUid);
            let announced = 0;
            server.clients.event.on(
                'outer.permission.generationBumped',
                (_key, _data, meta) => {
                    if (!(meta as { from_outside?: boolean })?.from_outside) {
                        announced++;
                    }
                },
            );

            // What BroadcastService does with an inbound webhook event.
            await server.clients.event.emitAndWait(
                'outer.permission.generationBumped',
                { actorUids: [actorUid] },
                { from_outside: true },
            );

            expect(await store.getCacheGeneration(actorUid)).toBeGreaterThan(
                before,
            );
            // Re-announcing would ping-pong between regions forever.
            expect(announced).toBe(0);
        });

        it('ignores a locally-emitted bump event', async () => {
            const actorUid = `actor-${uuidv4()}`;
            await server.clients.event.emitAndWait(
                'outer.permission.generationBumped',
                { actorUids: [actorUid] },
                {},
            );
            expect(await store.getCacheGeneration(actorUid)).toBe(0);
        });

        it('announces a flat delete so peer regions drop their own copy', async () => {
            const holder = await makeUser();
            await store.setFlatUserPerm(holder.id, 'fs:u:read', {
                permission: 'fs:u:read',
                deleted: false,
            } as never);

            const seen: unknown[] = [];
            server.clients.event.on(
                'outer.permission.flatInvalidated',
                (_key, data) => {
                    seen.push(data);
                },
            );

            await store.delFlatUserPerm(holder.id, 'fs:u:read');
            expect(seen).toContainEqual({
                entries: [{ holderUserId: holder.id, permission: 'fs:u:read' }],
            });
        });

        it('applies a remote flat delete without re-announcing it', async () => {
            const holder = await makeUser();
            await store.setFlatUserPerm(holder.id, 'fs:u:read', {
                permission: 'fs:u:read',
                deleted: false,
            } as never);
            expect(
                await store.getFlatUserPerms(holder.id, ['fs:u:read']),
            ).toHaveLength(1);

            let announced = 0;
            server.clients.event.on(
                'outer.permission.flatInvalidated',
                (_key, _data, meta) => {
                    if (!(meta as { from_outside?: boolean })?.from_outside) {
                        announced++;
                    }
                },
            );

            await server.clients.event.emitAndWait(
                'outer.permission.flatInvalidated',
                {
                    entries: [
                        { holderUserId: holder.id, permission: 'fs:u:read' },
                    ],
                },
                { from_outside: true },
            );

            expect(
                await store.getFlatUserPerms(holder.id, ['fs:u:read']),
            ).toEqual([]);
            expect(announced).toBe(0);
        });

        it('ignores a locally-emitted flat invalidation', async () => {
            const holder = await makeUser();
            await store.setFlatUserPerm(holder.id, 'fs:u:read', {
                permission: 'fs:u:read',
                deleted: false,
            } as never);

            await server.clients.event.emitAndWait(
                'outer.permission.flatInvalidated',
                {
                    entries: [
                        { holderUserId: holder.id, permission: 'fs:u:read' },
                    ],
                },
                {},
            );

            expect(
                await store.getFlatUserPerms(holder.id, ['fs:u:read']),
            ).toHaveLength(1);
        });

        it('round-trips a multi-permission check cache, omitting unset entries', async () => {
            const actorUid = `actor-${uuidv4()}`;
            await store.setMultiCheckCache(
                actorUid,
                [
                    { permission: 'a', granted: true },
                    { permission: 'b', granted: false },
                ],
                1,
            );

            const hits = await store.getMultiCheckCache(
                actorUid,
                ['a', 'b', 'c'],
                1,
            );
            expect(hits.get('a')).toBe(true);
            expect(hits.get('b')).toBe(false);
            expect(hits.has('c')).toBe(false);
        });

        it('keys the check cache by generation so a bump misses every entry', async () => {
            const actorUid = `actor-${uuidv4()}`;
            await store.setMultiCheckCache(
                actorUid,
                [{ permission: 'a', granted: true }],
                1,
            );
            expect(
                (await store.getMultiCheckCache(actorUid, ['a'], 2)).size,
            ).toBe(0);
        });

        it('treats empty inputs as no-ops', async () => {
            const actorUid = `actor-${uuidv4()}`;
            await expect(
                store.setMultiCheckCache(actorUid, [], 0),
            ).resolves.toBeUndefined();
            expect((await store.getMultiCheckCache(actorUid, [], 0)).size).toBe(
                0,
            );
        });

        const generationKey = (actorUid: string) =>
            PermissionUtil.join('permission-cachegen', actorUid);

        it('reads generation zero while the counter cannot be read, without keeping it', async () => {
            const actorUid = `actor-${uuidv4()}`;
            await server.clients.redis.set(generationKey(actorUid), '4');

            const get = vi
                .spyOn(server.clients.redis, 'get')
                .mockRejectedValue(new Error('redis unavailable'));
            try {
                expect(await store.getCacheGeneration(actorUid)).toBe(0);
            } finally {
                get.mockRestore();
            }

            expect(await store.getCacheGeneration(actorUid)).toBe(4);
        });

        it('reads a counter that is not a number as generation zero', async () => {
            const actorUid = `actor-${uuidv4()}`;
            await server.clients.redis.set(generationKey(actorUid), 'garbage');
            expect(await store.getCacheGeneration(actorUid)).toBe(0);
        });

        it('re-reads the counter after a bump that failed', async () => {
            const actorUid = `actor-${uuidv4()}`;
            expect(await store.getCacheGeneration(actorUid)).toBe(0);
            // Moved by another node; this one still holds its local zero.
            await server.clients.redis.set(generationKey(actorUid), '7');
            expect(await store.getCacheGeneration(actorUid)).toBe(0);

            const pipeline = vi
                .spyOn(server.clients.redis, 'pipeline')
                .mockImplementation(() => {
                    throw new Error('redis unavailable');
                });
            try {
                await expect(
                    store.bumpCacheGeneration(actorUid),
                ).resolves.toBeUndefined();
            } finally {
                pipeline.mockRestore();
            }

            expect(await store.getCacheGeneration(actorUid)).toBe(7);
        });

        it('re-reads the counter after a bump that returned no value', async () => {
            const actorUid = `actor-${uuidv4()}`;
            expect(await store.getCacheGeneration(actorUid)).toBe(0);
            await server.clients.redis.set(generationKey(actorUid), '7');

            // What a pipeline answers when it was discarded before running.
            const discarded = {
                incr: () => discarded,
                expire: () => discarded,
                exec: async () => null,
            };
            const pipeline = vi
                .spyOn(server.clients.redis, 'pipeline')
                .mockReturnValue(discarded as never);
            try {
                await store.bumpCacheGeneration(actorUid);
            } finally {
                pipeline.mockRestore();
            }

            expect(await store.getCacheGeneration(actorUid)).toBe(7);
        });

        it('ignores remote events that name nothing usable', async () => {
            const holder = await makeUser();
            const actorUid = `actor-${uuidv4()}`;
            await store.setFlatUserPerm(holder.id, 'fs:u:read', {
                permission: 'fs:u:read',
                deleted: false,
            } as never);

            const payloads: Array<[string, unknown]> = [
                ['outer.permission.flatInvalidated', { entries: 'all' }],
                [
                    'outer.permission.flatInvalidated',
                    {
                        entries: [
                            {
                                holderUserId: String(holder.id),
                                permission: 'fs:u:read',
                            },
                            { holderUserId: holder.id, permission: '' },
                            null,
                        ],
                    },
                ],
                ['outer.permission.generationBumped', { actorUids: actorUid }],
                ['outer.permission.generationBumped', { actorUids: ['', 7] }],
            ];
            for (const [key, data] of payloads) {
                await server.clients.event.emitAndWait(
                    key as never,
                    data as never,
                    { from_outside: true },
                );
            }

            expect(
                await store.getFlatUserPerms(holder.id, ['fs:u:read']),
            ).toHaveLength(1);
            expect(await store.getCacheGeneration(actorUid)).toBe(0);
        });

        it('keeps a flat entry whose remote delete failed, without failing the event', async () => {
            const holder = await makeUser();
            await store.setFlatUserPerm(holder.id, 'fs:u:read', {
                permission: 'fs:u:read',
                deleted: false,
            } as never);

            const failure = new Error('kv unavailable');
            const batchDel = vi
                .spyOn(server.stores.kv, 'batchDel')
                .mockRejectedValue(failure);
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                await server.clients.event.emitAndWait(
                    'outer.permission.flatInvalidated',
                    {
                        entries: [
                            {
                                holderUserId: holder.id,
                                permission: 'fs:u:read',
                            },
                        ],
                    },
                    { from_outside: true },
                );
                expect(warn).toHaveBeenCalledWith(
                    '[PermissionStore] failed to apply remote flat-perm deletes:',
                    failure,
                );
            } finally {
                batchDel.mockRestore();
                warn.mockRestore();
            }

            expect(
                await store.getFlatUserPerms(holder.id, ['fs:u:read']),
            ).toHaveLength(1);
        });

        it('reads a scan cache entry that is not JSON as a miss', async () => {
            const key = store.buildScanCacheKey(
                `actor-${uuidv4()}`,
                ['fs:1:read'],
                0,
            );
            await server.clients.redis.set(key, '{"allowed":');
            expect(await store.getScanCache(key)).toBeNull();
        });

        it('answers no check-cache hits when the cache cannot be read', async () => {
            const actorUid = `actor-${uuidv4()}`;
            await store.setMultiCheckCache(
                actorUid,
                [{ permission: 'a', granted: true }],
                1,
            );

            const pipeline = vi
                .spyOn(server.clients.redis, 'pipeline')
                .mockImplementation(() => {
                    throw new Error('redis unavailable');
                });
            try {
                expect(
                    await store.getMultiCheckCache(actorUid, ['a'], 1),
                ).toEqual(new Map());
            } finally {
                pipeline.mockRestore();
            }

            expect(await store.getMultiCheckCache(actorUid, ['a'], 1)).toEqual(
                new Map([['a', true]]),
            );
        });

        it('reads check-cache entries that sit in different cluster slots', async () => {
            const actorUid = `actor-${uuidv4()}`;
            await store.setMultiCheckCache(
                actorUid,
                [
                    { permission: 'a', granted: true },
                    { permission: 'b', granted: false },
                ],
                1,
            );

            // A cluster refuses a multi-key read across slots.
            const mget = vi
                .spyOn(server.clients.redis, 'mget')
                .mockRejectedValue(
                    new Error(
                        "CROSSSLOT Keys in request don't hash to the same slot",
                    ),
                );
            try {
                expect(
                    await store.getMultiCheckCache(actorUid, ['a', 'b'], 1),
                ).toEqual(
                    new Map([
                        ['a', true],
                        ['b', false],
                    ]),
                );
            } finally {
                mget.mockRestore();
            }
        });
    });

    // -- user → user ------------------------------------------------------

    describe('user-to-user permissions', () => {
        it('reads a holder grant back and clears it on revoke', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            await store.upsertUserUserPerm(
                holder.id,
                issuer.id,
                'fs:u:read',
                {},
            );

            const rows = await store.readLinkedUserUserPerms(holder.id, [
                'fs:u:read',
            ]);
            expect(rows).toHaveLength(1);
            expect(rows[0].issuer_user_id).toBe(issuer.id);

            await store.deleteUserUserPermByHolder(
                holder.id,
                'fs:u:read',
                issuer.id,
            );
            expect(
                await store.readLinkedUserUserPerms(holder.id, ['fs:u:read']),
            ).toEqual([]);
        });

        it('broadcasts a revoked row-cache key so peer regions drop it too', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            await store.upsertUserUserPerm(
                holder.id,
                issuer.id,
                'fs:u:read',
                {},
            );

            const seen: unknown[] = [];
            server.clients.event.on('outer.cacheUpdate', (_key, data) => {
                seen.push(data);
            });

            await store.deleteUserUserPermByHolder(
                holder.id,
                'fs:u:read',
                issuer.id,
            );

            // Without the broadcast, a peer region's warm `perms:u2u:holder:*`
            // cache keeps serving the revoked row for its full TTL — and every
            // scan there re-warms the flat view from it.
            expect(seen).toContainEqual({
                cacheKey: [`perms:u2u:holder:${holder.id}`],
            });
        });

        it('returns nothing for an empty permission list', async () => {
            const holder = await makeUser();
            expect(await store.readLinkedUserUserPerms(holder.id, [])).toEqual(
                [],
            );
        });

        it('deletes every grant at or beneath a permission prefix', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const other = await makeUser();
            const uid = uuidv4();

            for (const [h, perm] of [
                [holder, `fs:${uid}:read`],
                [other, `fs:${uid}:write`],
                [holder, `fs:${uid}`],
            ] as const) {
                await store.upsertUserUserPerm(h.id, issuer.id, perm, {});
                await store.setFlatUserPerm(h.id, perm, {
                    permission: perm,
                    deleted: false,
                } as never);
            }
            // A different entry must survive.
            const keeper = `fs:${uuidv4()}:read`;
            await store.upsertUserUserPerm(holder.id, issuer.id, keeper, {});

            const removed = await store.deleteUserUserPermsByPermissionPrefixes(
                [`fs:${uid}`],
            );

            expect(removed).toHaveLength(3);
            expect(
                await store.readLinkedUserUserPerms(holder.id, [
                    `fs:${uid}:read`,
                    `fs:${uid}`,
                ]),
            ).toEqual([]);
            expect(
                await store.getFlatUserPerms(holder.id, [`fs:${uid}:read`]),
            ).toEqual([]);
            expect(
                await store.readLinkedUserUserPerms(holder.id, [keeper]),
            ).toHaveLength(1);
        });

        it('removes a grant the replica has not seen yet with its node, when asked to read the primary', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const node = uuidv4();
            await store.upsertUserUserPerm(
                holder.id,
                issuer.id,
                `fs:${node}:read`,
                {},
            );

            const restore = lagReplica('user_to_user_permissions', () => []);
            let unasked;
            let removed;
            try {
                unasked = await store.deleteUserUserPermsByPermissionPrefixes([
                    `fs:${node}`,
                ]);
                removed = await store.deleteUserUserPermsByPermissionPrefixes(
                    [`fs:${node}`],
                    { primary: true },
                );
            } finally {
                restore();
            }
            // Unasked, the replica's answer stands and the primary is left alone.
            expect(unasked).toEqual([]);
            expect(removed).toHaveLength(1);
            expect(
                await store.readLinkedUserUserPermsFromPrimary(holder.id, [
                    `fs:${node}:read`,
                ]),
            ).toEqual([]);
        });

        it('with onlyRowsRead, leaves a grant the replica did not return, with its flat entry, for the primary sweep', async () => {
            const issuer = await makeUser();
            const seen = await makeUser();
            const unseen = await makeUser();
            const perm = `fs:${uuidv4()}:read`;
            for (const holder of [seen, unseen]) {
                await store.upsertUserUserPerm(holder.id, issuer.id, perm, {});
                await store.setFlatUserPerm(holder.id, perm, {
                    permission: perm,
                    deleted: false,
                } as never);
            }

            const restore = lagReplica('user_to_user_permissions', () => [
                {
                    holder_user_id: seen.id,
                    issuer_user_id: issuer.id,
                    permission: perm,
                },
            ]);
            let removed;
            try {
                removed = await store.deleteUserUserPermsByPermissionPrefixes(
                    [perm],
                    { onlyRowsRead: true },
                );
            } finally {
                restore();
            }
            expect(removed).toHaveLength(1);
            expect(await store.getFlatUserPerms(seen.id, [perm])).toEqual([]);
            expect(
                await store.readLinkedUserUserPermsFromPrimary(unseen.id, [
                    perm,
                ]),
            ).toHaveLength(1);
            expect(
                await store.getFlatUserPerms(unseen.id, [perm]),
            ).toHaveLength(1);

            expect(
                await store.deleteUserUserPermsByPermissionPrefixes([perm], {
                    primary: true,
                    onlyRowsRead: true,
                }),
            ).toEqual([expect.objectContaining({ holder_user_id: unseen.id })]);
            expect(await store.getFlatUserPerms(unseen.id, [perm])).toEqual([]);
        });

        it('with onlyRowsRead, rolls every chunk back when a later one fails', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const node = uuidv4();
            const bindsPerPair =
                server.clients.db.engineName === 'mysql' ? 3 : 2;
            const count =
                Math.floor(U2U_PAIR_DELETE_MAX_BINDS / bindsPerPair) + 1;
            const perms = Array.from(
                { length: count },
                (_, i) => `fs:${node}:p${i}`,
            );
            for (let i = 0; i < perms.length; i += 100) {
                const slice = perms.slice(i, i + 100);
                await server.clients.db.write(
                    'INSERT INTO `user_to_user_permissions` ' +
                        '(`holder_user_id`, `issuer_user_id`, `permission`, `extra`) VALUES ' +
                        slice.map(() => '(?, ?, ?, ?)').join(', '),
                    slice.flatMap((perm) => [holder.id, issuer.id, perm, '{}']),
                );
            }
            const db = server.clients.db;
            const batchWrite = db.batchWrite.bind(db);
            // The second statement names a table that doesn't exist.
            const writes = vi
                .spyOn(db, 'batchWrite')
                .mockImplementationOnce(async (entries) =>
                    batchWrite(
                        entries.map((entry, i) =>
                            i === 1
                                ? {
                                      ...entry,
                                      statement: entry.statement.replace(
                                          '`user_to_user_permissions`',
                                          '`user_to_user_permissions_missing`',
                                      ),
                                  }
                                : entry,
                        ),
                    ),
                );
            let failed = false;
            try {
                await store.deleteUserUserPermsByPermissionPrefixes(
                    [`fs:${node}`],
                    { primary: true, onlyRowsRead: true },
                );
            } catch {
                failed = true;
            } finally {
                writes.mockRestore();
            }

            expect(failed).toBe(true);
            expect(
                await store.readLinkedUserUserPermsFromPrimary(
                    holder.id,
                    perms,
                ),
            ).toHaveLength(count);
        });

        it('with onlyRowsRead, matches the permissions read byte for byte on MySQL', async () => {
            /** Answers the sweep's read with one row and records the deletes. */
            class MysqlRows extends AbstractDatabaseClient {
                override readonly engineName = 'mysql';
                readonly batches: { statement: string; values: unknown[] }[][] =
                    [];

                constructor() {
                    super({ port: 0, extensions: [] } as IConfig);
                }

                override async pread() {
                    return [
                        {
                            holder_user_id: 7,
                            issuer_user_id: 1,
                            permission: 'fs:n:READ',
                        },
                    ];
                }

                override async read() {
                    return this.pread();
                }

                override async batchWrite(
                    entries: { statement: string; values: unknown[] }[],
                ) {
                    this.batches.push(entries);
                    return [];
                }
            }
            const db = new MysqlRows();
            const mysqlStore = new PermissionStore(
                { port: 0, extensions: [], jwt_secret_v2: 'x' } as IConfig,
                { ...server.clients, db } as unknown as ConstructorParameters<
                    typeof PermissionStore
                >[1],
                server.stores as unknown as ConstructorParameters<
                    typeof PermissionStore
                >[2],
            );

            await mysqlStore.deleteUserUserPermsByPermissionPrefixes(['fs:n'], {
                primary: true,
                onlyRowsRead: true,
            });
            expect(db.batches).toEqual([
                [
                    {
                        statement:
                            'DELETE FROM `user_to_user_permissions` WHERE ' +
                            '(`holder_user_id` = ? AND `permission` = ? AND CAST(`permission` AS BINARY) = ?)',
                        values: [7, 'fs:n:READ', 'fs:n:READ'],
                    },
                ],
            ]);
        });

        it('does not let a wildcard in the prefix widen the match', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const victim = `fs:${uuidv4()}:read`;
            await store.upsertUserUserPerm(holder.id, issuer.id, victim, {});

            // `_` and `%` are LIKE wildcards; unescaped they would match this.
            expect(
                await store.deleteUserUserPermsByPermissionPrefixes(['fs:%']),
            ).toEqual([]);
            expect(
                await store.deleteUserUserPermsByPermissionPrefixes(['fs:_']),
            ).toEqual([]);
            expect(
                await store.readLinkedUserUserPerms(holder.id, [victim]),
            ).toHaveLength(1);
        });

        it('returns an empty list when the prefix matches nothing', async () => {
            expect(
                await store.deleteUserUserPermsByPermissionPrefixes([
                    `fs:${uuidv4()}`,
                ]),
            ).toEqual([]);
        });

        it('revokes only the named issuer grant, not another issuer identical one', async () => {
            const issuerA = await makeUser();
            const issuerB = await makeUser();
            const holder = await makeUser();
            await store.upsertUserUserPerm(
                holder.id,
                issuerA.id,
                'fs:shared:read',
                {},
            );
            await store.upsertUserUserPerm(
                holder.id,
                issuerB.id,
                'fs:shared:read',
                {},
            );

            expect(
                await store.deleteUserUserPermByHolder(
                    holder.id,
                    'fs:shared:read',
                    issuerA.id,
                ),
            ).toBe(true);

            // Two people can grant the same access independently; one of them
            // withdrawing must not take the other's grant with it.
            const rows = await store.readLinkedUserUserPerms(holder.id, [
                'fs:shared:read',
            ]);
            expect(rows).toHaveLength(1);
            expect(rows[0].issuer_user_id).toBe(issuerB.id);
        });

        it('takes a subtree from one holder without touching another`s', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const other = await makeUser();
            const region = 'kv-share:owner:app:team:abc';

            for (const user of [holder, other]) {
                await store.upsertUserUserPerm(user.id, issuer.id, region, {});
                await store.upsertUserUserPerm(
                    user.id,
                    issuer.id,
                    `${region}:messages`,
                    {},
                );
            }
            // A neighbour that merely shares the text prefix.
            await store.upsertUserUserPerm(
                holder.id,
                issuer.id,
                'kv-share:owner:app:team:abcdef',
                {},
            );

            const removed = await store.deleteUserUserPermSubtreeForHolder(
                holder.id,
                issuer.id,
                region,
            );

            expect(removed.sort()).toEqual([region, `${region}:messages`]);
            expect(
                (
                    await store.readLinkedUserUserPerms(holder.id, [
                        'kv-share:owner:app:team:abcdef',
                    ])
                ).map((row) => row.permission),
            ).toEqual(['kv-share:owner:app:team:abcdef']);
            // The same region granted to somebody else is a different grant.
            expect(
                await store.readLinkedUserUserPerms(other.id, [
                    region,
                    `${region}:messages`,
                ]),
            ).toHaveLength(2);
        });

        it('takes several roots in one delete', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const roots = ['kv-share:owner:app:a', 'kv-share-read:owner:app:b'];
            for (const permission of [...roots, `${roots[0]}:deep`])
                await store.upsertUserUserPerm(
                    holder.id,
                    issuer.id,
                    permission,
                    {},
                );
            await store.upsertUserUserPerm(
                holder.id,
                issuer.id,
                'kv-share:owner:app:c',
                {},
            );

            const removed = await store.deleteUserUserPermSubtreeForHolder(
                holder.id,
                issuer.id,
                roots,
            );
            expect(removed.sort()).toEqual(
                [...roots, `${roots[0]}:deep`].sort(),
            );
            expect(
                await store.readLinkedUserUserPerms(holder.id, [
                    'kv-share:owner:app:c',
                ]),
            ).toHaveLength(1);
        });

        it('scans flat entries a few roots at a time, once per outermost root', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const outer = Array.from(
                { length: 12 },
                (_, i) => `kv-share:owner:app:r${i}`,
            );
            const nested = outer.map((root) => `${root}:deep`);
            for (const root of outer) {
                await store.upsertUserUserPerm(holder.id, issuer.id, root, {});
                await store.setFlatUserPerm(holder.id, root, {
                    permission: root,
                    issuer_user_id: issuer.id,
                });
            }
            // Flat only, beneath a nested root: the outer scan has to find it.
            const orphan = `${nested[0]}:orphan`;
            await store.setFlatUserPerm(holder.id, orphan, {
                permission: orphan,
                issuer_user_id: issuer.id,
            });

            const holderPrefix = PermissionUtil.join('perm', String(holder.id));
            const dynamo = server.clients.dynamo;
            const query = dynamo.query.bind(dynamo);
            const scanned: string[] = [];
            let inFlight = 0;
            let peak = 0;
            const spy = vi
                .spyOn(dynamo, 'query')
                .mockImplementation(async (...args) => {
                    const prefix = args[6]?.beginsWith?.value;
                    if (!prefix?.startsWith(holderPrefix))
                        return query(...args);
                    scanned.push(prefix);
                    peak = Math.max(peak, ++inFlight);
                    try {
                        await new Promise((resolve) => setTimeout(resolve, 5));
                        return await query(...args);
                    } finally {
                        inFlight--;
                    }
                });
            let removed: string[];
            try {
                removed = await store.deleteUserUserPermSubtreeForHolder(
                    holder.id,
                    issuer.id,
                    [...outer, ...nested, outer[0]],
                );
            } finally {
                spy.mockRestore();
            }

            expect(peak).toBeGreaterThan(1);
            expect(peak).toBeLessThanOrEqual(FLAT_PERM_SCAN_CONCURRENCY);
            expect(scanned.sort()).toEqual(
                outer
                    .map((root) =>
                        PermissionUtil.join('perm', String(holder.id), root),
                    )
                    .sort(),
            );
            expect(removed.sort()).toEqual([...outer].sort());
            expect(
                await store.getFlatUserPerms(holder.id, [...outer, orphan]),
            ).toEqual([]);
        });

        it('deletes several exact grants of one issuer in one statement, reporting the ones it found', async () => {
            const issuer = await makeUser();
            const other = await makeUser();
            const holder = await makeUser();
            await store.upsertUserUserPerm(
                holder.id,
                issuer.id,
                'kv-share:o:a:x',
                {},
            );
            await store.upsertUserUserPerm(
                holder.id,
                issuer.id,
                'kv-share:o:a:x:deep',
                {},
            );
            await store.upsertUserUserPerm(
                holder.id,
                other.id,
                'kv-share-read:o:a:x',
                {},
            );

            const write = vi.spyOn(server.clients.db, 'write');
            let removed: string[];
            try {
                removed = await store.deleteUserUserPermsByHolder(
                    holder.id,
                    [
                        'kv-share:o:a:x',
                        'kv-share-read:o:a:x',
                        'kv-share-write:o:a:x',
                    ],
                    issuer.id,
                );
                expect(
                    write.mock.calls.filter(([sql]) =>
                        String(sql).startsWith('DELETE'),
                    ),
                ).toHaveLength(1);
            } finally {
                write.mockRestore();
            }
            expect(removed).toEqual(['kv-share:o:a:x']);
            // Exact, not a subtree, and never another issuer's grant.
            expect(
                (
                    await store.readLinkedUserUserPerms(holder.id, [
                        'kv-share:o:a:x:deep',
                        'kv-share-read:o:a:x',
                    ])
                )
                    .map((row) => row.permission)
                    .sort(),
            ).toEqual(['kv-share-read:o:a:x', 'kv-share:o:a:x:deep']);
            expect(
                await store.deleteUserUserPermsByHolder(
                    holder.id,
                    [],
                    issuer.id,
                ),
            ).toEqual([]);
        });

        it('leaves another issuer`s subtree grant standing', async () => {
            const issuerA = await makeUser();
            const issuerB = await makeUser();
            const holder = await makeUser();
            const region = 'kv-share:owner:app:shared';
            await store.upsertUserUserPerm(holder.id, issuerA.id, region, {});
            await store.upsertUserUserPerm(holder.id, issuerB.id, region, {});

            expect(
                await store.deleteUserUserPermSubtreeForHolder(
                    holder.id,
                    issuerA.id,
                    region,
                ),
            ).toEqual([region]);

            const rows = await store.readLinkedUserUserPerms(holder.id, [
                region,
            ]);
            expect(rows).toHaveLength(1);
            expect(rows[0].issuer_user_id).toBe(issuerB.id);
        });

        it('treats LIKE wildcards in the holder-scoped subtree as literal text', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();

            // Same hazard as deleteAppGrantsByPermissionPrefix, at the
            // holder-scoped delete this family also uses.
            await store.upsertUserUserPerm(
                holder.id,
                issuer.id,
                'kv-share:owner:app:a_c',
                {},
            );
            await store.upsertUserUserPerm(
                holder.id,
                issuer.id,
                'kv-share:owner:app:abc',
                {},
            );

            const removed = await store.deleteUserUserPermSubtreeForHolder(
                holder.id,
                issuer.id,
                'kv-share:owner:app:a_c',
            );

            expect(removed).toEqual(['kv-share:owner:app:a_c']);
            expect(
                await store.readLinkedUserUserPerms(holder.id, [
                    'kv-share:owner:app:abc',
                ]),
            ).toHaveLength(1);
        });

        it('deletes only grants spelled exactly as named, in every delete', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const live = [
                'kv-share-read:owner:app:notes:x',
                'kv-share-read:owner:app:notes:y',
                'kv-share-read:owner:app:notes:z',
            ];
            for (const permission of live)
                await store.upsertUserUserPerm(
                    holder.id,
                    issuer.id,
                    permission,
                    {},
                );

            expect(
                await store.deleteUserUserPermSubtreeForHolder(
                    holder.id,
                    issuer.id,
                    'kv-share-read:owner:app:Notes',
                ),
            ).toEqual([]);
            expect(
                await store.deleteUserUserPermByHolder(
                    holder.id,
                    'kv-share-read:owner:app:Notes:x',
                    issuer.id,
                ),
            ).toBe(false);
            expect(
                await store.deleteUserUserPermsByHolder(
                    holder.id,
                    ['kv-share-read:owner:app:NOTES:y'],
                    issuer.id,
                ),
            ).toEqual([]);
            expect(
                await store.findUserUserPermsByIssuer(
                    holder.id,
                    issuer.id,
                    live.map((permission) => permission.toUpperCase()),
                ),
            ).toEqual([]);
            expect(
                (
                    await store.findUserUserPermsByIssuer(
                        holder.id,
                        issuer.id,
                        live,
                    )
                ).sort(),
            ).toEqual(live);
        });

        it('withdraws a subtree larger than one delete names, in chunks', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const root = 'kv-share-read:owner:app:big';
            const perms = Array.from(
                { length: U2U_EXACT_DELETE_CHUNK + 1 },
                (_, i) => `${root}:k${i}`,
            );
            for (let i = 0; i < perms.length; i += 200) {
                const rows = perms.slice(i, i + 200);
                await server.clients.db.write(
                    'INSERT INTO `user_to_user_permissions` (`holder_user_id`, `issuer_user_id`, `permission`, `extra`) VALUES ' +
                        rows.map(() => '(?, ?, ?, ?)').join(', '),
                    rows.flatMap((perm) => [holder.id, issuer.id, perm, '{}']),
                );
            }

            const writes = vi.spyOn(server.clients.db, 'write');
            let removed: string[];
            let deletes: unknown[][];
            try {
                removed = await store.deleteUserUserPermSubtreeForHolder(
                    holder.id,
                    issuer.id,
                    root,
                );
                deletes = writes.mock.calls.filter(([sql]) =>
                    String(sql).startsWith(
                        'DELETE FROM `user_to_user_permissions`',
                    ),
                );
            } finally {
                writes.mockRestore();
            }

            expect(removed.sort()).toEqual([...perms].sort());
            expect(deletes).toHaveLength(2);
            expect(
                await store.findUserUserPermsByIssuer(
                    holder.id,
                    issuer.id,
                    perms,
                ),
            ).toEqual([]);
        });

        it('reports whether the delete matched a row', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            await store.upsertUserUserPerm(
                holder.id,
                issuer.id,
                'fs:u:read',
                {},
            );

            expect(
                await store.deleteUserUserPermByHolder(
                    holder.id,
                    'fs:u:read',
                    issuer.id,
                ),
            ).toBe(true);
            expect(
                await store.deleteUserUserPermByHolder(
                    holder.id,
                    'fs:u:read',
                    issuer.id,
                ),
            ).toBe(false);
            expect(
                await store.deleteUserUserPermByHolder(
                    holder.id,
                    'fs:never-granted:read',
                    issuer.id,
                ),
            ).toBe(false);
        });
    });

    describe('unusable cache entries and empty inputs', () => {
        // Valid JSON, but not the list the reader expects.
        const WRONG_SHAPE = '{"rows":[]}';

        it('reads a token`s grants from the table past a cached value of the wrong shape', async () => {
            const tokenUid = `tok-${uuidv4()}`;
            await server.clients.db.write(
                'INSERT INTO `access_token_permissions` (`token_uid`, `permission`) VALUES (?, ?)',
                [tokenUid, 'driver:kv'],
            );
            await server.clients.redis.set(
                `perms:token:${tokenUid}`,
                WRONG_SHAPE,
            );

            expect(await store.listAccessTokenPerms(tokenUid)).toEqual([
                'driver:kv',
            ]);
        });

        it('reads user-to-app grants from the table past a cached value of the wrong shape', async () => {
            const user = await makeUser();
            const app = await makeApp(user.id);
            // Written past the store: its upsert would mark the key deleted
            // and the read would skip the cache altogether.
            await server.clients.db.write(
                'INSERT INTO `user_to_app_permissions` (`user_id`, `app_id`, `permission`, `extra`) VALUES (?, ?, ?, ?)',
                [user.id, app.id, 'driver:kv', '{"granted":true}'],
            );
            await server.clients.redis.set(
                `perms:u2a:${user.id}:${app.id}`,
                WRONG_SHAPE,
            );

            const rows = await store.readUserAppPerms(user.id, app.id, [
                'driver:kv',
            ]);
            expect(rows.map((r) => [r.permission, r.extra])).toEqual([
                ['driver:kv', { granted: true }],
            ]);
        });

        it('reads developer grants from the table past a cached value of the wrong shape', async () => {
            const dev = await makeUser();
            const app = await makeApp(dev.id);
            await server.clients.db.write(
                'INSERT INTO `dev_to_app_permissions` (`user_id`, `app_id`, `permission`, `extra`) VALUES (?, ?, ?, ?)',
                [dev.id, app.id, 'dev:cached', '{"scope":"c"}'],
            );
            await server.clients.redis.set(`perms:d2a:${app.id}`, WRONG_SHAPE);

            const rows = await store.readDevAppPerms(app.id, ['dev:cached']);
            expect(rows.map((r) => [r.permission, r.extra])).toEqual([
                ['dev:cached', { scope: 'c' }],
            ]);
        });

        it('answers batched reads and deletes of nothing without a query', async () => {
            const db = server.clients.db;
            const spies = [
                vi.spyOn(db, 'read'),
                vi.spyOn(db, 'pread'),
                vi.spyOn(db, 'write'),
            ];
            const pair = { issuerUserId: 1, groupId: 1 };
            try {
                expect(
                    await store.readLinkedUserUserPermsFromPrimary(1, []),
                ).toEqual([]);
                expect(
                    await store.readLinkedUserUserPermsForHolders([], ['p']),
                ).toEqual([]);
                expect(
                    await store.readLinkedUserUserPermsForHolders([1], []),
                ).toEqual([]);
                expect(await store.getFlatUserPermsForRefs([])).toEqual([]);
                expect(
                    await store.readUserGroupPermsForHolders([], ['p']),
                ).toEqual([]);
                expect(
                    await store.readUserGroupPermsForHolders([1], []),
                ).toEqual([]);
                expect(
                    await store.queryIssuerGroupPermsByPrefixes([], ['p']),
                ).toEqual([]);
                expect(
                    await store.queryIssuerGroupPermsByPrefixes([pair], []),
                ).toEqual([]);
                expect(
                    await store.deleteUserGroupPermsByPermissionPrefixes([]),
                ).toEqual({ rows: [], members: [] });
                expect(
                    await store.deleteUserUserPermsByPermissionPrefixes([]),
                ).toEqual([]);
                expect(
                    await store.deleteUserUserPermSubtreeForHolder(1, 2, []),
                ).toEqual([]);

                // Other work on the server may query; none of it is ours.
                const queries = spies.flatMap((spy) =>
                    spy.mock.calls
                        .map(([sql]) => String(sql))
                        .filter((sql) =>
                            /_permissions`|jct_user_group/u.test(sql),
                        ),
                );
                expect(queries).toEqual([]);
            } finally {
                for (const spy of spies) spy.mockRestore();
            }
        });
    });

    describe('the user-to-user audit trail', () => {
        const record = (
            issuerUserId: number,
            holderUserId: number,
            permission: string,
            action: 'grant' | 'revoke',
            extra: Record<string, unknown> | null = null,
        ) =>
            store.auditUserUserPerm({
                holder_user_id: holderUserId,
                issuer_user_id: issuerUserId,
                permission,
                action,
                reason: 'test',
                extra,
            });

        it('reads rows back newest first, with what was recorded on them', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const permission = `fs:${uuidv4()}:read`;
            const appUid = uuidv4();

            await record(issuer.id, holder.id, permission, 'grant', { appUid });
            await record(issuer.id, holder.id, permission, 'revoke');

            const page = await store.listUserUserAudit({
                permissions: [permission],
            });
            expect(page.items.map((r) => r.action)).toEqual([
                'revoke',
                'grant',
            ]);
            expect(page.items[1].extra).toEqual({ appUid });
            expect(page.items[1].issuer_user_id).toBe(issuer.id);
            expect(page.items[1].holder_user_id).toBe(holder.id);
            expect(
                await store.countUserUserAudit({ permissions: [permission] }),
            ).toBe(2);
        });

        it('pages backwards through the cursor', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const permission = `fs:${uuidv4()}:read`;
            for (let i = 0; i < 3; i++) {
                await record(issuer.id, holder.id, permission, 'grant');
            }

            const seen: number[] = [];
            let cursor: string | undefined;
            for (let guard = 0; guard < 10; guard++) {
                const page = await store.listUserUserAudit(
                    { permissions: [permission] },
                    { limit: 1, cursor },
                );
                seen.push(...page.items.map((r) => r.id));
                cursor = page.cursor;
                if (!cursor) break;
                // Sealed: it reads as nothing but a cursor.
                expect(() => decodeCursor(cursor)).toThrow();
            }

            expect(seen).toHaveLength(3);
            expect([...seen].sort((a, b) => b - a)).toEqual(seen);
            expect(cursor).toBeUndefined();
        });

        it('narrows to one issuer, and refuses to read the table unfiltered', async () => {
            const issuer = await makeUser();
            const other = await makeUser();
            const holder = await makeUser();
            const permission = `fs:${uuidv4()}:read`;

            await record(issuer.id, holder.id, permission, 'grant');
            await record(other.id, holder.id, permission, 'grant');

            const page = await store.listUserUserAudit({
                issuerUserId: issuer.id,
            });
            expect(
                page.items.every((r) => r.issuer_user_id === issuer.id),
            ).toBe(true);
            await expect(store.listUserUserAudit({})).rejects.toThrow(
                /requires a filter/u,
            );
        });

        it('narrows to one holder, in the listing and the count', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const other = await makeUser();
            const permission = `fs:${uuidv4()}:read`;

            await record(issuer.id, holder.id, permission, 'grant');
            await record(issuer.id, holder.id, permission, 'revoke');
            await record(issuer.id, other.id, permission, 'grant');

            const filter = { issuerUserId: issuer.id, holderUserId: holder.id };
            const page = await store.listUserUserAudit(filter);
            expect(page.items.map((r) => [r.holder_user_id, r.action])).toEqual(
                [
                    [holder.id, 'revoke'],
                    [holder.id, 'grant'],
                ],
            );
            expect(await store.countUserUserAudit(filter)).toBe(2);
        });

        it('reads a row whose `extra` is not JSON as having none', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const permission = `fs:${uuidv4()}:read`;
            await server.clients.db.write(
                'INSERT INTO `audit_user_to_user_permissions` (' +
                    '`holder_user_id`, `holder_user_id_keep`, `issuer_user_id`, `issuer_user_id_keep`, ' +
                    '`permission`, `extra`, `action`, `reason`) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    holder.id,
                    holder.id,
                    issuer.id,
                    issuer.id,
                    permission,
                    '{"appUid":',
                    'grant',
                    'test',
                ],
            );

            const page = await store.listUserUserAudit({
                permissions: [permission],
            });
            expect(page.items).toHaveLength(1);
            expect(page.items[0]).toMatchObject({
                issuer_user_id: issuer.id,
                holder_user_id: holder.id,
                permission,
                action: 'grant',
                extra: null,
            });
        });

        it('matches nothing for an empty permission list', async () => {
            const page = await store.listUserUserAudit({ permissions: [] });
            expect(page.items).toEqual([]);
            expect(await store.countUserUserAudit({ permissions: [] })).toBe(0);
        });
    });

    describe('listGrantsForUser', () => {
        it('lists grants to apps and users and from users, with extra parsed', async () => {
            const me = await makeUser();
            const other = await makeUser();
            const app = (await makeApp(me.id)) as { id: number; uid: string };
            await store.upsertUserAppPerm(me.id, app.id, 'driver:kv', {
                note: 'a',
            });
            await store.upsertUserUserPerm(other.id, me.id, 'fs:/x:read', {
                note: 'out',
            });
            await store.upsertUserUserPerm(me.id, other.id, 'fs:/y:read', {});

            const grants = await store.listGrantsForUser(me.id);
            expect(grants.toApps).toEqual([
                {
                    appUid: app.uid,
                    permission: 'driver:kv',
                    extra: { note: 'a' },
                },
            ]);
            expect(grants.toUsers).toEqual([
                {
                    username: other.username,
                    permission: 'fs:/x:read',
                    extra: { note: 'out' },
                },
            ]);
            expect(grants.fromUsers).toEqual([
                {
                    username: other.username,
                    permission: 'fs:/y:read',
                    extra: {},
                },
            ]);
        });
    });

    // -- values an ascii `permission` column cannot hold ----------------

    describe('permission lists with a non-ASCII value', () => {
        const WIDE = 'kv-share:owner:app:\u7528\u6237';
        const LIST = ['fs:a:read', 'fs:b:read', WIDE];

        /** Answers no rows and records what it was asked. */
        class RecordingClient extends AbstractDatabaseClient {
            override readonly engineName = 'mysql';
            readonly params: unknown[][] = [];

            constructor() {
                super({ port: 0, extensions: [] } as IConfig);
            }

            override async read(_query: string, params: unknown[] = []) {
                this.params.push(params);
                return [];
            }

            override async pread(_query: string, params: unknown[] = []) {
                this.params.push(params);
                return [];
            }

            override async write(
                _query: string,
                params: unknown[] = [],
            ): Promise<WriteResult> {
                this.params.push(params);
                return { insertId: 0, affectedRows: 0, anyRowsAffected: false };
            }
        }

        it('leaves it out of the lists sent to MySQL', async () => {
            const db = new RecordingClient();
            const mysqlStore = new PermissionStore(
                { port: 0, extensions: [], jwt_secret_v2: 'x' } as IConfig,
                { db } as unknown as ConstructorParameters<
                    typeof PermissionStore
                >[1],
            );

            await mysqlStore.findUserUserPermsByIssuer(1, 2, LIST);
            await mysqlStore.deleteUserUserPermsByHolder(1, LIST, 2);
            await mysqlStore.readLinkedUserUserPermsForHolders([1, 2], LIST);
            await mysqlStore.readUserGroupPermsForHolders([1, 2], LIST);
            await mysqlStore.deleteUserGroupPerms(1, 2, LIST);
            await mysqlStore.listUserUserAudit({ permissions: LIST });
            await mysqlStore.countUserUserAudit({ permissions: LIST });

            const sent = db.params.flat();
            expect(sent).not.toContain(WIDE);
            expect(sent).toContain('fs:a:read');

            // Nothing but such values: no statement names one.
            db.params.length = 0;
            expect(
                await mysqlStore.findUserUserPermsByIssuer(1, 2, [WIDE]),
            ).toEqual([]);
            expect(
                await mysqlStore.deleteUserUserPermByHolder(1, WIDE, 2),
            ).toBe(false);
            expect(
                await mysqlStore.readUserGroupPermsForHolders([1], [WIDE]),
            ).toEqual([]);
            expect(
                (await mysqlStore.listUserUserAudit({ permissions: [WIDE] }))
                    .items,
            ).toEqual([]);
            expect(db.params.flat()).not.toContain(WIDE);
        });

        it('still matches it where the column holds any text', async () => {
            if (server.clients.db.engineName === 'mysql') return;
            const issuer = await makeUser();
            const holder = await makeUser();
            await store.upsertUserUserPerm(holder.id, issuer.id, WIDE, {});

            expect(
                await store.findUserUserPermsByIssuer(holder.id, issuer.id, [
                    'fs:a:read',
                    'fs:b:read',
                    WIDE,
                ]),
            ).toEqual([WIDE]);
        });
    });
});
