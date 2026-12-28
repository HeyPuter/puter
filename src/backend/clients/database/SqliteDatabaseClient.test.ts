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

import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IConfig } from '../../types';
import { DatabaseClientFactory } from './index.js';
import { legacySchemaVersion, legacyVersionOf } from './legacySqliteVersion.js';
import { findMigrations } from './migrationRunner.js';
import { SqliteDatabaseClient } from './SqliteDatabaseClient.js';

/**
 * These suites migrate real files on disk. Idle they finish in well under a
 * second, but the whole migration chain runs against the filesystem — enough
 * that a loaded runner blows the 5s default and reports a timeout where there
 * is no fault.
 */
const DISK_MIGRATION_TIMEOUT_MS = 30_000;
const SYSTEM_USER_UUID = '5d4adce0-a381-4982-9c02-6e2540026238';

const sqliteConfig = (
    database: Partial<NonNullable<IConfig['database']>> = {},
): IConfig =>
    ({
        port: 0,
        extensions: [],
        database: { engine: 'sqlite', inMemory: true, ...database },
    }) as IConfig;

const bootClient = async (
    database: Partial<NonNullable<IConfig['database']>> = {},
): Promise<SqliteDatabaseClient> => {
    const client = new SqliteDatabaseClient(sqliteConfig(database));
    await client.onServerStart();
    return client;
};

const BUNDLED = findMigrations('sqlite', sqliteConfig()).map((f) => f.name);

const recordedIn = async (client: SqliteDatabaseClient): Promise<string[]> =>
    (await client.read('SELECT `name` FROM `schema_migrations`')).map((r) =>
        String(r.name),
    );

/**
 * A database as it stood before the migration numbered `number`: the later ones
 * are recorded as run, and `migrateTheRest` takes that back.
 */
const bootBefore = async (
    path: string,
    number: string,
): Promise<{
    client: SqliteDatabaseClient;
    migrateTheRest: () => Promise<SqliteDatabaseClient>;
}> => {
    const later = BUNDLED.filter((name) => name >= number);
    const seed = new Database(path);
    seed.exec(
        'CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)',
    );
    for (const name of later)
        seed.prepare('INSERT INTO schema_migrations (name) VALUES (?)').run(
            name,
        );
    seed.close();
    const client = await bootClient({ inMemory: false, path });
    return {
        client,
        migrateTheRest: async () => {
            await client.write(
                'DELETE FROM `schema_migrations` WHERE `name` >= ?',
                [number],
            );
            client.onServerShutdown();
            return bootClient({ inMemory: false, path });
        },
    };
};

describe(
    'SqliteDatabaseClient — boot and migrations',
    { timeout: DISK_MIGRATION_TIMEOUT_MS },
    () => {
        let client: SqliteDatabaseClient;

        beforeEach(async () => {
            client = await bootClient();
        });

        afterEach(() => {
            client.onServerShutdown();
        });

        it('is what the factory picks for the sqlite engine', () => {
            expect(new DatabaseClientFactory(sqliteConfig())).toBeInstanceOf(
                SqliteDatabaseClient,
            );
        });

        it('runs and records every bundled migration on a fresh database', async () => {
            expect(await recordedIn(client)).toEqual([...BUNDLED].sort());
        });

        it('applies the team columns and indexes from 0076', async () => {
            const columnsOf = async (table: string) =>
                (
                    (await client.read(
                        `SELECT name FROM pragma_table_info('${table}')`,
                    )) as { name: string }[]
                ).map((r) => r.name);

            expect(await columnsOf('group')).toEqual(
                expect.arrayContaining([
                    'kind',
                    'name',
                    'handle',
                    'deleted_at',
                ]),
            );
            expect(await columnsOf('jct_user_group')).toContain('org_owned');
            expect(await columnsOf('user')).toContain(
                'requires_password_change',
            );

            const indexes = (await client.read(
                "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (?, ?, ?)",
                [
                    'idx_group_handle',
                    'idx_group_owner',
                    'idx_jct_user_group_group',
                ],
            )) as { name: string }[];
            expect(indexes.map((r) => r.name).sort()).toEqual([
                'idx_group_handle',
                'idx_group_owner',
                'idx_jct_user_group_group',
            ]);
        });

        it('applies the event_subscriptions indexes from 0081', async () => {
            const indexes = (await client.read(
                "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (?, ?, ?)",
                [
                    'idx_event_subscriptions_app_handler',
                    'idx_event_subscriptions_expires',
                    'idx_event_subscriptions_suspended',
                ],
            )) as { name: string }[];
            expect(indexes.map((r) => r.name).sort()).toEqual([
                'idx_event_subscriptions_app_handler',
                'idx_event_subscriptions_expires',
                'idx_event_subscriptions_suspended',
            ]);
        });

        it('keeps `handle` unique but lets the seeded groups share a NULL one', async () => {
            const seeded = (await client.read(
                'SELECT COUNT(*) AS n FROM `group` WHERE `handle` IS NULL',
            )) as { n: number }[];
            expect(seeded[0].n).toBeGreaterThan(1);

            await client.write(
                'UPDATE `group` SET `handle` = ? WHERE `id` = (SELECT MIN(`id`) FROM `group`)',
                ['taken'],
            );
            await expect(
                client.write(
                    'UPDATE `group` SET `handle` = ? WHERE `id` = (SELECT MAX(`id`) FROM `group`)',
                    ['taken'],
                ),
            ).rejects.toThrow(/UNIQUE/iu);
        });

        it('treats `handle` case-insensitively, as usernames are treated', async () => {
            await client.write(
                'UPDATE `group` SET `handle` = ? WHERE `id` = (SELECT MIN(`id`) FROM `group`)',
                ['design-team'],
            );
            // Without NOCASE this differs per engine: mysql rejects, the others accept.
            await expect(
                client.write(
                    'UPDATE `group` SET `handle` = ? WHERE `id` = (SELECT MAX(`id`) FROM `group`)',
                    ['Design-Team'],
                ),
            ).rejects.toThrow(/UNIQUE/iu);
        });

        it('matches a handle case-insensitively on lookup, not just on insert', async () => {
            // Index-only NOCASE would leave `WHERE handle = ?` case-sensitive here while
            // mysql's utf8mb4_unicode_ci column matched -- one query, two behaviours.
            await client.write(
                'UPDATE `group` SET `handle` = ? WHERE `id` = (SELECT MIN(`id`) FROM `group`)',
                ['design-team'],
            );
            await expect(
                client.read('SELECT `handle` FROM `group` WHERE `handle` = ?', [
                    'Design-Team',
                ]),
            ).resolves.toEqual([{ handle: 'design-team' }]);
        });

        it('rejects a duplicate membership pair after 0078', async () => {
            const [{ user_id, group_id }] = (await client.read(
                'SELECT (SELECT MIN(`id`) FROM `user`) AS user_id, ' +
                    '(SELECT MIN(`id`) FROM `group`) AS group_id',
            )) as { user_id: number; group_id: number }[];

            const insert = () =>
                client.write(
                    'INSERT INTO `jct_user_group` (`user_id`, `group_id`) VALUES (?, ?)',
                    [user_id, group_id],
                );

            await insert();
            // `GroupStore.addUsers` has no conflict clause, so before 0075 this
            // second call silently doubled every group permission the user reads.
            await expect(insert()).rejects.toThrow(/UNIQUE/iu);
        });

        it('applies the audit table and group-share columns from 0079', async () => {
            const columns = (await client.read(
                "SELECT name FROM pragma_table_info('audit_team_membership')",
            )) as { name: string }[];
            expect(columns.map((r) => r.name)).toEqual([
                'id',
                'group_id',
                'group_id_keep',
                'user_id',
                'user_id_keep',
                'actor_user_id',
                'action',
                'reason',
                'created_at',
            ]);

            const shareColumns = (await client.read(
                "SELECT name FROM pragma_table_info('share')",
            )) as { name: string }[];
            expect(shareColumns.map((r) => r.name)).toContain(
                'holder_group_id',
            );

            const indexes = (await client.read(
                "SELECT name FROM sqlite_master WHERE type = 'index' " +
                    'AND (name LIKE ? OR name LIKE ?)',
                ['idx_audit_team_membership%', 'idx_share_holder_group%'],
            )) as { name: string }[];
            expect(indexes.map((r) => r.name).sort()).toEqual([
                // The `_fk` three stop a user or group delete scanning the audit table.
                'idx_audit_team_membership_actor_fk',
                'idx_audit_team_membership_group',
                'idx_audit_team_membership_group_fk',
                'idx_audit_team_membership_user',
                'idx_audit_team_membership_user_fk',
                'idx_share_holder_group',
                'idx_share_holder_group_entry_issuer',
            ]);
        });

        it('keeps an audit row after its group is deleted, blanking only the FK', async () => {
            // 0043 leaves `PRAGMA foreign_keys = ON`, so this is real behaviour.
            const [group] = (await client.read(
                'SELECT MIN(`id`) AS id FROM `group`',
            )) as { id: number }[];
            const [user] = (await client.read(
                'SELECT MIN(`id`) AS id FROM `user`',
            )) as { id: number }[];

            await client.write(
                'INSERT INTO `audit_team_membership` ' +
                    '(`group_id`, `group_id_keep`, `user_id`, `user_id_keep`, ' +
                    '`actor_user_id`, `action`) VALUES (?, ?, ?, ?, ?, ?)',
                [
                    group.id,
                    group.id,
                    user.id,
                    user.id,
                    user.id,
                    'reset_member_password',
                ],
            );

            await client.write('DELETE FROM `group` WHERE `id` = ?', [
                group.id,
            ]);

            await expect(
                client.read(
                    'SELECT `group_id`, `group_id_keep`, `action` FROM `audit_team_membership`',
                ),
            ).resolves.toEqual([
                {
                    group_id: null,
                    group_id_keep: group.id,
                    action: 'reset_member_password',
                },
            ]);
        });

        it('deletes the subdomain rows an app owns when the app is deleted', async () => {
            const [user] = (await client.read(
                'SELECT MIN(`id`) AS id FROM `user`',
            )) as { id: number }[];
            await client.write(
                'INSERT INTO `apps` (`uid`, `owner_user_id`, `name`, `title`, `index_url`) ' +
                    'VALUES (?, ?, ?, ?, ?)',
                [
                    'app-cascade-test',
                    user.id,
                    'cascade-test',
                    'cascade-test',
                    'https://cascade.test/',
                ],
            );
            const [app] = (await client.read(
                'SELECT `id` FROM `apps` WHERE `uid` = ?',
                ['app-cascade-test'],
            )) as { id: number }[];
            const insertSubdomain = (
                uuid: string,
                name: string,
                appOwner: number | null,
            ) =>
                client.write(
                    'INSERT INTO `subdomains` (`uuid`, `subdomain`, `user_id`, `app_owner`) ' +
                        'VALUES (?, ?, ?, ?)',
                    [uuid, name, user.id, appOwner],
                );
            await insertSubdomain('sd-cascade-owned', 'cascade-owned', app.id);
            await insertSubdomain(
                'sd-cascade-unowned',
                'cascade-unowned',
                null,
            );

            await client.write('DELETE FROM `apps` WHERE `id` = ?', [app.id]);

            await expect(
                client.read(
                    'SELECT `subdomain` FROM `subdomains` WHERE `subdomain` LIKE ? ORDER BY `id`',
                    ['cascade-%'],
                ),
            ).resolves.toEqual([{ subdomain: 'cascade-unowned' }]);
        });

        it('keeps every subdomains column through the 0086 rebuild', async () => {
            const columns = (await client.read(
                "SELECT `name` FROM pragma_table_info('subdomains') ORDER BY `cid`",
            )) as { name: string }[];
            expect(columns.map((c) => c.name)).toEqual([
                'id',
                'uuid',
                'subdomain',
                'user_id',
                'root_dir_id',
                'associated_app_id',
                'ts',
                'app_owner',
                'protected',
                'domain',
                'database_id',
                'preamble_version',
            ]);
        });

        it('constrains team shares that the user-holder index cannot', async () => {
            const [user] = (await client.read(
                'SELECT MIN(`id`) AS id FROM `user`',
            )) as { id: number }[];
            const groups = (await client.read(
                'SELECT `id` FROM `group` ORDER BY `id` LIMIT 2',
            )) as { id: number }[];

            await client.write(
                'INSERT INTO `fsentries` (`uuid`, `name`, `user_id`, `modified`) ' +
                    'VALUES (?, ?, ?, ?)',
                [
                    '11111111-1111-4111-8111-111111111111',
                    'shared.txt',
                    user.id,
                    0,
                ],
            );
            const [entry] = (await client.read(
                'SELECT `id` FROM `fsentries` WHERE `uuid` = ?',
                ['11111111-1111-4111-8111-111111111111'],
            )) as { id: number }[];

            const insertShare = (uid: string, groupId: number) =>
                client.write(
                    'INSERT INTO `share` ' +
                        '(`uid`, `issuer_user_id`, `recipient_email`, `holder_user_id`, ' +
                        '`holder_group_id`, `fsentry_id`) VALUES (?, ?, ?, NULL, ?, ?)',
                    [uid, user.id, 'team@test.local', groupId, entry.id],
                );

            await insertShare('share-team-a', groups[0].id);
            // Different group, same file and issuer -- allowed.
            await insertShare('share-team-b', groups[1].id);
            // Both have `holder_user_id` NULL, so the user-holder index permitted them.
            await expect(
                insertShare('share-team-c', groups[0].id),
            ).rejects.toThrow(/UNIQUE/iu);
        });

        it('runs the javascript migrations, not just the .sql ones', async () => {
            // The `system` user only exists because 0025 (a .dbmig.js file) ran
            // inside the migration VM.
            const rows = await client.read(
                'SELECT `username` FROM `user` WHERE `uuid` = ?',
                [SYSTEM_USER_UUID],
            );
            expect(rows).toEqual([{ username: 'system' }]);
        });

        // 0070 sweeps three by-hand groups no code reads. Both tables it can reach
        // cascade on delete, so the guard is the point: a group that still carries
        // permissions or members has to survive, or the sweep silently revokes
        // them. Re-running the statement is safe — it is a plain conditional DELETE.
        describe('0070 drop-orphaned-default-groups', () => {
            const MIGRATION = readFileSync(
                new URL(
                    './migrations/sqlite/0070_drop-orphaned-default-groups.sql',
                    import.meta.url,
                ),
                'utf8',
            );

            const seedGroup = async (name: string): Promise<number> => {
                const [system] = await client.read(
                    'SELECT `id` FROM `user` WHERE `uuid` = ?',
                    [SYSTEM_USER_UUID],
                );
                const uid = `grp-${name}-${Math.random().toString(36).slice(2, 10)}`;
                await client.write(
                    'INSERT INTO `group` (`uid`, `owner_user_id`, `extra`, `metadata`) ' +
                        'VALUES (?, ?, ?, ?)',
                    [uid, system.id, JSON.stringify({ name }), '{}'],
                );
                const [row] = await client.read(
                    'SELECT `id` FROM `group` WHERE `uid` = ?',
                    [uid],
                );
                return Number(row.id);
            };

            const stillThere = async (id: number): Promise<boolean> => {
                const rows = await client.read(
                    'SELECT `id` FROM `group` WHERE `id` = ?',
                    [id],
                );
                return rows.length > 0;
            };

            it('drops an orphaned freeai/experimental/dangerous group', async () => {
                const ids = await Promise.all(
                    ['freeai', 'experimental', 'dangerous'].map(seedGroup),
                );
                await client.write(MIGRATION);
                for (const id of ids) expect(await stillThere(id)).toBe(false);
            });

            it('spares one that still carries a permission row', async () => {
                const id = await seedGroup('freeai');
                const [system] = await client.read(
                    'SELECT `id` FROM `user` WHERE `uuid` = ?',
                    [SYSTEM_USER_UUID],
                );
                await client.write(
                    'INSERT INTO `user_to_group_permissions` ' +
                        '(`user_id`, `group_id`, `permission`, `extra`) VALUES (?, ?, ?, ?)',
                    [system.id, id, 'service:some-paid-thing', '{}'],
                );

                await client.write(MIGRATION);

                expect(await stillThere(id)).toBe(true);
                // And the grant it carries is still intact, not cascaded away.
                const perms = await client.read(
                    'SELECT `permission` FROM `user_to_group_permissions` WHERE `group_id` = ?',
                    [id],
                );
                expect(perms).toEqual([
                    { permission: 'service:some-paid-thing' },
                ]);
            });

            it('spares one that still has members', async () => {
                const id = await seedGroup('experimental');
                const [system] = await client.read(
                    'SELECT `id` FROM `user` WHERE `uuid` = ?',
                    [SYSTEM_USER_UUID],
                );
                await client.write(
                    'INSERT INTO `jct_user_group` (`user_id`, `group_id`) VALUES (?, ?)',
                    [system.id, id],
                );

                await client.write(MIGRATION);

                expect(await stillThere(id)).toBe(true);
            });

            it('leaves the groups the platform actually depends on alone', async () => {
                // system, admin, user and temp are named by config or code.
                await client.write(MIGRATION);
                const rows = await client.read(
                    "SELECT json_extract(`extra`, '$.name') AS name FROM `group`",
                );
                const names = rows.map((r) => String(r.name));
                for (const name of ['system', 'admin', 'user']) {
                    expect(names).toContain(name);
                }
            });
        });

        // 0072 rebuilds `notification` for the scope tuple, and picks up the
        // user_id index and the delete cascade mysql and postgres already had.
        describe('0072 notification-scope', () => {
            // Only the backfill re-runs: the rebuild half is once-only by
            // construction, but mysql and postgres replay their whole file on
            // every boot, so these statements have to be safe twice.
            const BACKFILL = readFileSync(
                new URL(
                    './migrations/sqlite/0072_notification-scope.sql',
                    import.meta.url,
                ),
                'utf8',
            )
                .split(/;\s*\n/)
                .map((s) => s.trim())
                .filter((s) => /(^|\n)UPDATE /.test(s));

            const seedUser = async (): Promise<number> => {
                const name = `notif-${Math.random().toString(36).slice(2, 10)}`;
                await client.write(
                    'INSERT INTO `user` (`username`, `uuid`) VALUES (?, ?)',
                    [name, `${name}-uuid`],
                );
                const [row] = await client.read(
                    'SELECT `id` FROM `user` WHERE `username` = ?',
                    [name],
                );
                return Number(row.id);
            };

            const seedLegacy = async (
                userId: number,
                value: Record<string, unknown> | string,
            ): Promise<string> => {
                const uid = `n-${Math.random().toString(36).slice(2, 12)}`;
                await client.write(
                    'INSERT INTO `notification` (`uid`, `user_id`, `value`) VALUES (?, ?, ?)',
                    [
                        uid,
                        userId,
                        typeof value === 'string'
                            ? value
                            : JSON.stringify(value),
                    ],
                );
                return uid;
            };

            const scopeOf = async (uid: string) => {
                const [row] = await client.read(
                    'SELECT `type`, `audience`, `app_uid` FROM `notification` WHERE `uid` = ?',
                    [uid],
                );
                return row;
            };

            const runBackfill = async () => {
                for (const stmt of BACKFILL) await client.write(stmt);
            };

            it('carries every backfill statement', () => {
                expect(BACKFILL).toHaveLength(3);
            });

            it('classifies the markers legacy rows actually carried', async () => {
                const userId = await seedUser();
                const received = await seedLegacy(userId, {
                    source: 'sharing',
                    template: 'file-shared-with-you',
                });
                const claimed = await seedLegacy(userId, {
                    source: 'sharing',
                    template: 'file-shared-before-you-joined',
                });
                const deployed = await seedLegacy(userId, {
                    source: 'worker',
                    title: 'Successfully deployed https://x.puter.work',
                    template: 'user-requesting-share',
                });
                const failed = await seedLegacy(userId, {
                    source: 'worker',
                    title: 'Failed to deploy x! boom',
                    template: 'user-requesting-share',
                });

                await runBackfill();

                expect(await scopeOf(received)).toEqual({
                    type: 'share.received',
                    audience: 'account',
                    app_uid: null,
                });
                expect(await scopeOf(claimed)).toEqual({
                    type: 'share.claimed',
                    audience: 'account',
                    app_uid: null,
                });
                // The app is unrecoverable — the payload only ever named a worker.
                expect(await scopeOf(deployed)).toEqual({
                    type: 'app.worker.deployed',
                    audience: 'developer',
                    app_uid: null,
                });
                expect(await scopeOf(failed)).toEqual({
                    type: 'app.worker.deployFailed',
                    audience: 'developer',
                    app_uid: null,
                });
            });

            it('leaves anything it does not recognise reading as legacy', async () => {
                const userId = await seedUser();
                const unknown = await seedLegacy(userId, {
                    source: 'sharing',
                    template: 'something-else',
                });
                const bare = await seedLegacy(userId, { title: 'hi' });
                const notJson = await seedLegacy(userId, 'plain text');

                await runBackfill();

                for (const uid of [unknown, bare, notJson]) {
                    expect(await scopeOf(uid)).toEqual({
                        type: '',
                        audience: 'account',
                        app_uid: null,
                    });
                }
            });

            it('does not reclassify on replay', async () => {
                const userId = await seedUser();
                const uid = await seedLegacy(userId, {
                    source: 'sharing',
                    template: 'file-shared-with-you',
                });

                await runBackfill();
                // A row already classified as something else must survive a
                // second pass untouched.
                await client.write(
                    'UPDATE `notification` SET `audience` = ?, `app_uid` = ? WHERE `uid` = ?',
                    ['app-user', 'app-1234', uid],
                );
                await runBackfill();

                expect(await scopeOf(uid)).toEqual({
                    type: 'share.received',
                    audience: 'app-user',
                    app_uid: 'app-1234',
                });
            });

            it('indexes user_id and the scope tuple', async () => {
                const rows = await client.read(
                    'PRAGMA index_list(`notification`)',
                );
                const names = rows.map((r) => String(r.name));
                expect(names).toContain('idx_notification_user_id');
                expect(names).toContain('idx_notification_scope');
            });

            it('retires a deleted user rows', async () => {
                const [{ foreign_keys: enforcing }] = await client.read(
                    'PRAGMA foreign_keys',
                );
                expect(enforcing).toBe(1);

                const userId = await seedUser();
                const uid = await seedLegacy(userId, { title: 'orphan-to-be' });
                await client.write('DELETE FROM `user` WHERE `id` = ?', [
                    userId,
                ]);

                expect(
                    await client.read(
                        'SELECT `uid` FROM `notification` WHERE `uid` = ?',
                        [uid],
                    ),
                ).toEqual([]);
            });
        });

        it('adds kv_share_handles.notify from 0099, off for every existing share', async () => {
            const dir = mkdtempSync(join(tmpdir(), 'puter-sqlite-notify-'));
            const path = join(dir, 'puter.sqlite');
            try {
                const { client: before, migrateTheRest } = await bootBefore(
                    path,
                    '0099',
                );
                await before.write(
                    'INSERT INTO `kv_share_handles` (`handle`, `owner_user_id`, ' +
                        '`grantee_user_id`, `app_uid`, `key_prefix`, `permission`, ' +
                        '`created_at`) VALUES (?, 1, 1, ?, ?, ?, 0)',
                    ['kvh-before-notify', 'os-global', 'a:', 'kv-share:x'],
                );

                const after = await migrateTheRest();
                await expect(
                    after.read(
                        'SELECT `notify` FROM `kv_share_handles` WHERE `handle` = ?',
                        ['kvh-before-notify'],
                    ),
                ).resolves.toEqual([{ notify: 0 }]);
                after.onServerShutdown();
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });

        it('applies 0107 and 0108 as empty files', async () => {
            const columns = (
                (await client.read(
                    "SELECT name FROM pragma_table_info('group')",
                )) as { name: string }[]
            ).map((row) => row.name);
            expect(columns).not.toContain('seat_cap');
            expect(columns).not.toContain('directory_version');
        });

        it('fills a share row missing its entry owner from 0103, invites left alone', async () => {
            const dir = mkdtempSync(
                join(tmpdir(), 'puter-sqlite-share-owner-'),
            );
            const path = join(dir, 'puter.sqlite');
            try {
                const { client: before, migrateTheRest } = await bootBefore(
                    path,
                    '0103',
                );
                const [user] = (await before.read(
                    'SELECT MIN(`id`) AS id FROM `user`',
                )) as { id: number }[];
                await before.write(
                    'INSERT INTO `fsentries` (`uuid`, `name`, `user_id`, `modified`) ' +
                        'VALUES (?, ?, ?, ?)',
                    [
                        '22222222-2222-4222-8222-222222222222',
                        'owned.txt',
                        user.id,
                        0,
                    ],
                );
                const [entry] = (await before.read(
                    'SELECT `id` FROM `fsentries` WHERE `uuid` = ?',
                    ['22222222-2222-4222-8222-222222222222'],
                )) as { id: number }[];
                await before.write(
                    'INSERT INTO `share` (`uid`, `issuer_user_id`, ' +
                        '`recipient_email`, `fsentry_id`) VALUES (?, ?, ?, ?)',
                    ['share-no-owner', user.id, 'held@test.local', entry.id],
                );
                await before.write(
                    'INSERT INTO `share` (`uid`, `issuer_user_id`, ' +
                        '`recipient_email`) VALUES (?, ?, ?)',
                    ['share-invite', user.id, 'invite@test.local'],
                );

                const after = await migrateTheRest();
                await expect(
                    after.read(
                        'SELECT `uid`, `entry_owner_user_id` FROM `share` ' +
                            'WHERE `uid` IN (?, ?) ORDER BY `uid`',
                        ['share-invite', 'share-no-owner'],
                    ),
                ).resolves.toEqual([
                    { uid: 'share-invite', entry_owner_user_id: null },
                    { uid: 'share-no-owner', entry_owner_user_id: user.id },
                ]);
                after.onServerShutdown();
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });

        it('holds a version author once, until the file goes', async () => {
            const uuid = '33333333-3333-4333-8333-333333333333';
            await client.write(
                'INSERT INTO `user` (`uuid`, `username`) VALUES (?, ?)',
                [uuid, 'version-author'],
            );
            const [author] = await client.read(
                'SELECT `id` FROM `user` WHERE `uuid` = ?',
                [uuid],
            );
            await client.write(
                'INSERT INTO `fsentries` (`uuid`, `name`, `user_id`, `modified`) ' +
                    'SELECT ?, ?, MIN(`id`), 0 FROM `user`',
                [uuid, 'versioned.txt'],
            );
            const [entry] = await client.read(
                'SELECT `id` FROM `fsentries` WHERE `uuid` = ?',
                [uuid],
            );
            const record = (versionId: string) =>
                client.write(
                    'INSERT INTO `file_versions` (`fsentry_id`, `version_id`, `user_id`, ' +
                        '`owner_id`, `size`, `is_current`, `is_overwrite`, `created_at`) VALUES (?, ?, ?, ?, 0, 1, 0, 0)',
                    [entry!.id, versionId, author!.id, author!.id],
                );
            const recorded = () =>
                client.read(
                    'SELECT `version_id`, `user_id` FROM `file_versions` ORDER BY `id`',
                );

            await record('v');
            // Ids differing in case are different versions.
            await record('V');
            await expect(record('v')).rejects.toThrow(/UNIQUE/iu);

            await client.write('DELETE FROM `user` WHERE `id` = ?', [
                author!.id,
            ]);
            expect(await recorded()).toEqual([
                { version_id: 'v', user_id: null },
                { version_id: 'V', user_id: null },
            ]);
            await client.write('DELETE FROM `fsentries` WHERE `id` = ?', [
                entry!.id,
            ]);
            expect(await recorded()).toEqual([]);
        });

        it('indexes notification.created_at for the retention sweep', async () => {
            const rows = await client.read('PRAGMA index_list(`notification`)');
            expect(rows.map((r) => String(r.name))).toContain(
                'idx_notification_created_at',
            );
        });

        it('indexes notification.replaced_at per mailbox slice for catch-up', async () => {
            const columns = await client.read(
                'PRAGMA index_info(`idx_notification_replaced`)',
            );
            expect(columns.map((c) => String(c.name))).toEqual([
                'user_id',
                'audience',
                'app_uid',
                'replaced_at',
            ]);
        });

        it('keeps notification.send_key unique', async () => {
            const rows = await client.read('PRAGMA index_list(`notification`)');
            expect(
                rows.find((r) => r.name === 'idx_notification_send_key'),
            ).toMatchObject({ unique: 1 });
            const columns = await client.read(
                'PRAGMA index_info(`idx_notification_send_key`)',
            );
            expect(columns.map((c) => String(c.name))).toEqual(['send_key']);
        });

        it('creates event_user_handlers with its unique and holder indexes', async () => {
            const columns = await client.read(
                'PRAGMA table_info(`event_user_handlers`)',
            );
            expect(columns.map((c) => String(c.name))).toEqual([
                'id',
                'app_uid',
                'holder_user_id',
                'name',
                'source',
                'source_hash',
                'created_at',
                'updated_at',
                'scope_since',
            ]);
            const indexes = await client.read(
                'PRAGMA index_list(`event_user_handlers`)',
            );
            expect(
                indexes.find(
                    (i) => i.name === 'idx_event_user_handlers_app_holder_name',
                ),
            ).toMatchObject({ unique: 1 });
            expect(
                indexes.find(
                    (i) => i.name === 'idx_event_user_handlers_holder_app',
                ),
            ).toMatchObject({ unique: 0 });
            const columnsOf = async (index: string) =>
                (await client.read(`PRAGMA index_info(\`${index}\`)`)).map(
                    (c) => String(c.name),
                );
            expect(
                await columnsOf('idx_event_user_handlers_app_holder_name'),
            ).toEqual(['app_uid', 'holder_user_id', 'name']);
            expect(
                await columnsOf('idx_event_user_handlers_holder_app'),
            ).toEqual(['holder_user_id', 'app_uid']);
        });

        it('leaves event_handlers as it was', async () => {
            const columns = await client.read(
                'PRAGMA table_info(`event_handlers`)',
            );
            expect(columns.map((c) => String(c.name))).toEqual([
                'id',
                'app_uid',
                'name',
                'source',
                'source_hash',
                'created_at',
                'updated_at',
            ]);
        });

        it('adds event_subscriptions.handler_scope, app scope for existing rows', async () => {
            const columns = await client.read(
                'PRAGMA table_info(`event_subscriptions`)',
            );
            expect(
                columns.find((c) => c.name === 'handler_scope'),
            ).toMatchObject({
                notnull: 1,
                dflt_value: '0',
            });
            const indexes = await client.read(
                'PRAGMA index_list(`event_subscriptions`)',
            );
            expect(indexes.map((i) => String(i.name))).toContain(
                'idx_event_subscriptions_holder',
            );
        });

        it('leaves an already-migrated database untouched on a second boot', async () => {
            const dir = mkdtempSync(join(tmpdir(), 'puter-sqlite-'));
            const path = join(dir, 'nested', 'puter.sqlite');
            try {
                const first = new SqliteDatabaseClient(
                    sqliteConfig({ inMemory: false, path }),
                );
                await first.onServerStart();
                await first.write(
                    'INSERT INTO `kv` (`user_id`, `kkey_hash`, `kkey`, `value`) ' +
                        'VALUES (?, ?, ?, ?)',
                    [1, 1, 'boot-marker', '"kept"'],
                );
                first.onServerShutdown();

                expect(existsSync(path)).toBe(true);

                const second = new SqliteDatabaseClient(
                    sqliteConfig({ inMemory: false, path }),
                );
                await second.onServerStart();
                await expect(
                    second.read('SELECT `value` FROM `kv` WHERE `kkey` = ?', [
                        'boot-marker',
                    ]),
                ).resolves.toEqual([{ value: '"kept"' }]);
                expect(await recordedIn(second)).toHaveLength(BUNDLED.length);
                second.onServerShutdown();
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });

        it('deduplicates pre-existing membership rows when 0078 applies', async () => {
            const dir = mkdtempSync(join(tmpdir(), 'puter-sqlite-dedup-'));
            const path = join(dir, 'puter.sqlite');
            try {
                // The duplicates exist the way a live database's do: written
                // before the unique index, not after it.
                const { client: before, migrateTheRest } = await bootBefore(
                    path,
                    '0078',
                );

                const [{ user_id, group_id }] = (await before.read(
                    'SELECT (SELECT MIN(`id`) FROM `user`) AS user_id, ' +
                        '(SELECT MIN(`id`) FROM `group`) AS group_id',
                )) as { user_id: number; group_id: number }[];

                for (const pair of [
                    [user_id, group_id],
                    [user_id, group_id],
                    [user_id, group_id],
                    [user_id, group_id + 1],
                ]) {
                    await before.write(
                        'INSERT INTO `jct_user_group` (`user_id`, `group_id`) VALUES (?, ?)',
                        pair,
                    );
                }
                const seeded = (await before.read(
                    'SELECT `id`, `group_id` FROM `jct_user_group` ORDER BY `id`',
                )) as { id: number; group_id: number }[];
                expect(seeded).toHaveLength(4);

                const after = await migrateTheRest();

                // Three copies collapse to the lowest id; the distinct pair is left
                // alone. Losing the higher ids costs nothing -- `addUsers` writes
                // only the two id columns, so `extra` and `metadata` are NULL.
                await expect(
                    after.read(
                        'SELECT `id`, `group_id` FROM `jct_user_group` ORDER BY `id`',
                    ),
                ).resolves.toEqual([seeded[0], seeded[3]]);

                await expect(
                    after.write(
                        'INSERT INTO `jct_user_group` (`user_id`, `group_id`) VALUES (?, ?)',
                        [user_id, group_id],
                    ),
                ).rejects.toThrow(/UNIQUE/iu);
                after.onServerShutdown();
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });
    },
);

describe('SqliteDatabaseClient — databases from before the record', () => {
    it.each([
        // Versions that name a file, up to the last one there was.
        [23, '0025_system-user.dbmig.js', '0026_user-groups.dbmig.js'],
        [68, '0072_notification-scope.sql', '0073_notification-created-at.sql'],
        [
            104,
            '0108_team-directory-version.sql',
            '0109_file-metadata-search.sql',
        ],
    ])(
        'takes version %i as everything up to %s',
        async (version, last, next) => {
            const applied = BUNDLED.filter(
                (n) => legacyVersionOf(n) <= version,
            );
            expect(applied.at(-1)).toBe(last);
            expect(BUNDLED[applied.length]).toBe(next);
        },
    );

    it('never counts a migration added since', () => {
        expect(legacyVersionOf('0109_next.sql')).toBeGreaterThan(104);
    });

    it('starts the record from the counted version and runs only the rest', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'puter-sqlite-legacy-'));
        const path = join(dir, 'puter.sqlite');
        try {
            const { client } = await bootBefore(path, '0105');
            await client.write('DROP TABLE `schema_migrations`');
            await client.write('PRAGMA user_version = 100');
            client.onServerShutdown();

            const log = vi.spyOn(console, 'log').mockImplementation(() => {});
            const upgraded = await bootClient({ inMemory: false, path });
            const ran = log.mock.calls.flat().filter((l) => /applied/.test(l));
            log.mockRestore();
            expect(ran).toHaveLength(BUNDLED.filter((n) => n >= '0105').length);
            expect(await recordedIn(upgraded)).toHaveLength(BUNDLED.length);
            upgraded.onServerShutdown();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('goes by tables and columns when there is no count', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const db = new Database(':memory:');
        try {
            expect(legacySchemaVersion(db)).toBe(-1);
            db.exec(`
                CREATE TABLE user (id INTEGER PRIMARY KEY, username TEXT);
                CREATE TABLE apps (id INTEGER PRIMARY KEY, uid TEXT);
            `);
            expect(legacySchemaVersion(db)).toBe(0);
            db.exec(`
                ALTER TABLE user ADD COLUMN otp_secret TEXT;
                ALTER TABLE user ADD COLUMN otp_enabled INTEGER;
                ALTER TABLE user ADD COLUMN otp_recovery_codes TEXT;
                CREATE TABLE kv (id INTEGER PRIMARY KEY, value JSON);
            `);
            expect(legacySchemaVersion(db)).toBe(21);
        } finally {
            db.close();
            warn.mockRestore();
        }
    });
});

describe('SqliteDatabaseClient — query interface', () => {
    let client: SqliteDatabaseClient;

    beforeEach(async () => {
        client = await bootClient();
        await client.write(
            'CREATE TABLE `widget` (`id` INTEGER PRIMARY KEY, ' +
                '`name` TEXT, `enabled` INTEGER, `seen_at` TEXT)',
        );
    });

    afterEach(() => {
        client.onServerShutdown();
    });

    it('reports lastInsertRowid and change counts on write', async () => {
        const inserted = await client.write(
            'INSERT INTO `widget` (`name`) VALUES (?)',
            ['spanner'],
        );
        expect(inserted).toEqual({
            insertId: 1,
            affectedRows: 1,
            anyRowsAffected: true,
        });
        expect(inserted).not.toHaveProperty('warningStatus');

        const missed = await client.write(
            'UPDATE `widget` SET `name` = ? WHERE `id` = ?',
            ['nope', 999],
        );
        expect(missed).toMatchObject({
            affectedRows: 0,
            anyRowsAffected: false,
        });
    });

    it('binds booleans as sqlite integers', async () => {
        await client.write(
            'INSERT INTO `widget` (`name`, `enabled`) VALUES (?, ?)',
            ['toggled', true],
        );
        await client.write(
            'INSERT INTO `widget` (`name`, `enabled`) VALUES (?, ?)',
            ['untoggled', false],
        );

        await expect(
            client.read('SELECT `name`, `enabled` FROM `widget` ORDER BY `id`'),
        ).resolves.toEqual([
            { name: 'toggled', enabled: 1 },
            { name: 'untoggled', enabled: 0 },
        ]);
    });

    it('rewrites now() into the sqlite equivalent', async () => {
        await client.write(
            'INSERT INTO `widget` (`name`, `seen_at`) VALUES (?, NOW())',
            ['stamped'],
        );
        const [row] = await client.read(
            'SELECT `seen_at` FROM `widget` WHERE `name` = ?',
            ['stamped'],
        );
        expect(row.seen_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    });

    it('generates an INSERT from a data object', async () => {
        await client.insert('widget', { name: 'generated', enabled: true });
        await expect(
            client.read('SELECT `name`, `enabled` FROM `widget`'),
        ).resolves.toEqual([{ name: 'generated', enabled: 1 }]);
    });

    it('primary-reads through the same single-node connection', async () => {
        await client.write('INSERT INTO `widget` (`name`) VALUES (?)', ['p']);
        await expect(
            client.pread('SELECT `name` FROM `widget`'),
        ).resolves.toEqual([{ name: 'p' }]);
    });

    it('applies a batch write atomically', async () => {
        await client.batchWrite([
            {
                statement:
                    'INSERT INTO `widget` (`name`, `enabled`) VALUES (?, ?)',
                values: ['one', true],
            },
            {
                statement: 'INSERT INTO `widget` (`name`) VALUES (?)',
                values: ['two'],
            },
        ]);

        await expect(
            client.read('SELECT `name` FROM `widget` ORDER BY `id`'),
        ).resolves.toEqual([{ name: 'one' }, { name: 'two' }]);
    });

    it('answers a batch write with each statement`s result', async () => {
        await client.write('INSERT INTO `widget` (`name`) VALUES (?)', ['a']);
        const results = await client.batchWrite([
            {
                statement: 'UPDATE `widget` SET `name` = ? WHERE `name` = ?',
                values: ['b', 'a'],
            },
            {
                statement: 'DELETE FROM `widget` WHERE `name` = ?',
                values: ['missing'],
            },
        ]);
        expect(
            results.map(({ affectedRows, anyRowsAffected }) => ({
                affectedRows,
                anyRowsAffected,
            })),
        ).toEqual([
            { affectedRows: 1, anyRowsAffected: true },
            { affectedRows: 0, anyRowsAffected: false },
        ]);
    });

    it('rolls the whole batch back when one statement fails', async () => {
        await expect(
            client.batchWrite([
                {
                    statement: 'INSERT INTO `widget` (`name`) VALUES (?)',
                    values: ['kept-if-broken'],
                },
                {
                    statement: 'INSERT INTO `nonexistent` (`name`) VALUES (?)',
                    values: ['boom'],
                },
            ]),
        ).rejects.toThrow(/no such table/i);

        await expect(
            client.read('SELECT `name` FROM `widget`'),
        ).resolves.toEqual([]);
    });

    it('surfaces sqlite errors for malformed SQL', async () => {
        await expect(client.read('SELEC oops')).rejects.toThrow(
            /syntax error/i,
        );
    });

    it('refuses an array or object parameter with a 400', async () => {
        await client.write('INSERT INTO `widget` (`name`) VALUES (?)', ['a']);
        for (const value of [['a'], { name: 'a' }]) {
            await expect(
                client.read('SELECT * FROM `widget` WHERE `name` = ?', [value]),
            ).rejects.toMatchObject({ statusCode: 400 });
            await expect(
                client.write('DELETE FROM `widget` WHERE `name` = ?', [value]),
            ).rejects.toMatchObject({ statusCode: 400 });
            await expect(
                client.batchWrite([
                    {
                        statement: 'DELETE FROM `widget` WHERE `name` = ?',
                        values: [value],
                    },
                ]),
            ).rejects.toMatchObject({ statusCode: 400 });
        }
        expect(await client.read('SELECT `name` FROM `widget`')).toEqual([
            { name: 'a' },
        ]);
    });

    it('refuses a non-finite or unsafe number parameter with a 400', async () => {
        for (const value of [NaN, Infinity, -Infinity, 2 ** 53, 1e21]) {
            await expect(
                client.read('SELECT * FROM `widget` WHERE `name` = ?', [value]),
            ).rejects.toMatchObject({ statusCode: 400 });
        }
        await expect(
            client.read('SELECT ? AS n', [Number.MAX_SAFE_INTEGER]),
        ).resolves.toEqual([{ n: Number.MAX_SAFE_INTEGER }]);
    });

    it('closes the database on shutdown', async () => {
        const closable = await bootClient();
        closable.onServerShutdown();
        await expect(closable.read('SELECT 1')).rejects.toThrow(
            'The database connection is not open',
        );
    });
});

// Single-node engines have no replica to race, so `tryHardRead` must not
// issue the query twice on the one connection.
describe('SqliteDatabaseClient — tryHardRead', () => {
    let client: SqliteDatabaseClient;

    beforeEach(async () => {
        client = await bootClient();
        await client.write(
            'CREATE TABLE `widget` (`id` INTEGER PRIMARY KEY, `name` TEXT)',
        );
    });

    afterEach(() => {
        client.onServerShutdown();
    });

    it('executes the statement exactly once', async () => {
        await client.write('INSERT INTO `widget` (`name`) VALUES (?)', ['one']);
        const readSpy = vi.spyOn(client, 'read');
        const preadSpy = vi.spyOn(client, 'pread');

        await expect(
            client.tryHardRead('SELECT `name` FROM `widget`'),
        ).resolves.toEqual([{ name: 'one' }]);

        expect(readSpy).toHaveBeenCalledTimes(1);
        expect(preadSpy).not.toHaveBeenCalled();
    });

    it('executes the statement exactly once when it matches no rows', async () => {
        const readSpy = vi.spyOn(client, 'read');
        const preadSpy = vi.spyOn(client, 'pread');

        await expect(
            client.tryHardRead('SELECT `name` FROM `widget`'),
        ).resolves.toEqual([]);

        expect(readSpy).toHaveBeenCalledTimes(1);
        expect(preadSpy).not.toHaveBeenCalled();
    });
});

describe('SqliteDatabaseClient — prepared statements', () => {
    let client: SqliteDatabaseClient;
    let prepare: ReturnType<typeof vi.spyOn>;

    beforeEach(async () => {
        client = await bootClient();
        await client.write(
            'CREATE TABLE `widget` (`id` INTEGER PRIMARY KEY, `name` TEXT)',
        );
        // better-sqlite3 is the driver boundary; count compilations there.
        const db = (client as unknown as { db: Database.Database }).db;
        prepare = vi.spyOn(db, 'prepare');
    });

    afterEach(() => {
        client.onServerShutdown();
    });

    it('compiles a repeated query once', async () => {
        const insert = 'INSERT INTO `widget` (`name`) VALUES (?)';
        await client.write(insert, ['a']);
        await client.write(insert, ['b']);
        await client.batchWrite([{ statement: insert, values: ['c'] }]);
        const select = 'SELECT `name` FROM `widget` ORDER BY `id`';
        await client.read(select);

        await expect(client.read(select)).resolves.toEqual([
            { name: 'a' },
            { name: 'b' },
            { name: 'c' },
        ]);
        expect(prepare).toHaveBeenCalledTimes(2);
    });

    it('keeps serving a cached query after the schema changes', async () => {
        const select = 'SELECT * FROM `widget`';
        await client.write('INSERT INTO `widget` (`name`) VALUES (?)', ['a']);
        await client.read(select);
        await client.write('ALTER TABLE `widget` ADD COLUMN `size` INTEGER');

        await expect(client.read(select)).resolves.toEqual([
            { id: 1, name: 'a', size: null },
        ]);
    });
});
