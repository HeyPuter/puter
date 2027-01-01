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
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { makeActor, SYSTEM_ACTOR, type Actor } from '../../core/actor.js';
import { runWithContext } from '../../core/context.js';
import { PuterServer } from '../../server.js';
import { createTestUser, setupTestServer } from '../../testUtil.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';
import { kv } from '../../util/kvSingleton.js';
import { PermissionService } from './PermissionService.js';

// The servers here share one redis mock; start each on an empty one.
const setupFreshServer = async (
    ...args: Parameters<typeof setupTestServer>
): Promise<PuterServer> => {
    const redis = new MockRedis();
    await redis.flushall();
    redis.disconnect();
    return setupTestServer(...args);
};

/** `default_temp_group` from config.default.json. */
const DEFAULT_TEMP_GROUP_UID = 'b7220104-7905-4985-b996-649fdcdb3c8f';

function createPermissionService(): PermissionService {
    const permissionStore = {
        getCacheGeneration: async () => 0,
        getMultiCheckCache: async () => new Map<string, boolean>(),
        setMultiCheckCache: async () => undefined,
    };
    const [config, clients, stores, services] = [
        {},
        {},
        { permission: permissionStore },
        {},
    ] as ConstructorParameters<typeof PermissionService>;
    return new PermissionService(config, clients, stores, services);
}

describe('PermissionService.checkMany', () => {
    it('evaluates every uncached permission independently', async () => {
        const service = createPermissionService();
        const actor: Actor = {
            user: {
                uuid: 'user-1',
                id: 1,
                username: 'user',
            },
        };
        const checked: string[] = [];
        service.check = async (_actor, permissionOptions) => {
            const permission = String(permissionOptions);
            checked.push(permission);
            return (
                permission === 'app:uid#a:access' ||
                permission === 'app:uid#b:access'
            );
        };

        const result = await service.checkMany(actor, [
            'app:uid#a:access',
            'app:uid#b:access',
            'app:uid#c:access',
        ]);

        expect(result).toEqual(
            new Map([
                ['app:uid#a:access', true],
                ['app:uid#b:access', true],
                ['app:uid#c:access', false],
            ]),
        );
        expect(checked).toEqual([
            'app:uid#a:access',
            'app:uid#b:access',
            'app:uid#c:access',
        ]);
    });

    it('returns an empty map when given no permissions', async () => {
        const service = createPermissionService();
        const actor: Actor = {
            user: { uuid: 'user-1', id: 1, username: 'user' },
        };
        const result = await service.checkMany(actor, []);
        expect(result).toEqual(new Map());
    });

    it('deduplicates input permissions', async () => {
        const service = createPermissionService();
        const actor: Actor = {
            user: { uuid: 'user-1', id: 1, username: 'user' },
        };
        const checked: string[] = [];
        service.check = async (_a, p) => {
            checked.push(String(p));
            return true;
        };
        const result = await service.checkMany(actor, [
            'app:uid#a:access',
            'app:uid#a:access',
        ]);
        expect(result.size).toBe(1);
        // `check` was invoked exactly once thanks to dedup.
        expect(checked).toEqual(['app:uid#a:access']);
    });
});

// ── pure-helper tests ──────────────────────────────────────────────

describe('PermissionService.getParentPermissions', () => {
    it('returns each prefix path in reverse order, most-specific first', () => {
        const service = createPermissionService();
        expect(service.getParentPermissions('a:b:c:d')).toEqual([
            'a:b:c:d',
            'a:b:c',
            'a:b',
            'a',
        ]);
    });

    it('handles a single segment', () => {
        const service = createPermissionService();
        expect(service.getParentPermissions('lonely')).toEqual(['lonely']);
    });
});

describe('PermissionService.rewritePermission', () => {
    it('returns input unchanged when no rewriters match', async () => {
        const service = createPermissionService();
        const out = await service.rewritePermission('fs:read');
        expect(out).toBe('fs:read');
    });

    it('applies registered rewriters in order', async () => {
        const service = createPermissionService();
        service.registerRewriter({
            matches: (p) => p.startsWith('alias:'),
            rewrite: async (p) => p.replace(/^alias:/, 'real:'),
        });
        service.registerRewriter({
            matches: (p) => p.startsWith('real:'),
            rewrite: async (p) => p.toUpperCase(),
        });
        const out = await service.rewritePermission('alias:foo');
        expect(out).toBe('REAL:FOO');
    });
});

describe('PermissionService.getHigherPermissions', () => {
    it('returns the permission plus its ancestors', async () => {
        const service = createPermissionService();
        const higher = await service.getHigherPermissions('a:b:c');
        expect(higher).toEqual(expect.arrayContaining(['a:b:c', 'a:b', 'a']));
    });

    it('drops the bare fs parents, which no grant may hold', async () => {
        const service = createPermissionService();
        const higher = await service.getHigherPermissions('fs:some-uuid:write');
        expect(higher).toContain('fs:some-uuid:write');
        expect(higher).not.toContain('fs:some-uuid');
        expect(higher).not.toContain('fs');
    });

    it('expands via registered exploders when the parent matches', async () => {
        const service = createPermissionService();
        service.registerExploder({
            matches: (p) => p === 'a:b',
            explode: async () => ['x:y', 'z:q'],
        });
        const higher = await service.getHigherPermissions('a:b:c');
        expect(higher).toEqual(
            expect.arrayContaining(['a:b:c', 'a:b', 'x:y', 'z:q', 'a']),
        );
    });
});

// ── Real-server integration tests ──────────────────────────────────

describe('PermissionService (integration)', () => {
    let server: PuterServer;
    let permService: PermissionService;

    beforeAll(async () => {
        server = await setupFreshServer();
        permService = server.services
            .permission as unknown as PermissionService;
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    const makeUserActor = async (): Promise<{
        user: { id: number; uuid: string; username: string };
        actor: Actor;
    }> => {
        const username = `ps-${Math.random().toString(36).slice(2, 10)}`;
        const u = await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
            free_storage: 100 * 1024 * 1024,
            requires_email_confirmation: false,
        });
        return {
            user: { id: u.id, uuid: u.uuid, username: u.username },
            actor: {
                user: {
                    id: u.id,
                    uuid: u.uuid,
                    username: u.username,
                    email: u.email ?? null,
                    email_confirmed: true,
                } as Actor['user'],
            },
        };
    };

    describe('check / canManagePermission', () => {
        it('returns false for an unrelated permission', async () => {
            const { actor } = await makeUserActor();
            const allowed = await permService.check(
                actor,
                `zztest:nope-${uuidv4()}:ii:read`,
            );
            expect(allowed).toBeFalsy();
        });

        it('canManagePermission delegates to check on manage:<perm>', async () => {
            const { user, actor } = await makeUserActor();
            const perm = `zztest:manage-test-${uuidv4()}:ii:read`;
            // Grant manage:<perm> via the flat store.
            await server.stores.permission.setFlatUserPerm(
                user.id,
                `manage:${perm}`,
                {
                    permission: `manage:${perm}`,
                    deleted: false,
                    issuer_user_id: user.id,
                } as never,
            );
            expect(
                await permService.canManagePermission(actor, perm),
            ).toBeTruthy();
        });
    });

    describe('grantUserUserPermission / revokeUserUserPermission', () => {
        it('throws 404 when the target user does not exist', async () => {
            const { actor } = await makeUserActor();
            await expect(
                permService.grantUserUserPermission(
                    actor,
                    `does-not-exist-${uuidv4()}`,
                    'zztest:foo:ii:read',
                ),
            ).rejects.toMatchObject({ statusCode: 404 });
        });

        it('throws 400 when the issuer tries to grant to themselves', async () => {
            const { user, actor } = await makeUserActor();
            await expect(
                permService.grantUserUserPermission(
                    actor,
                    user.username,
                    'zztest:foo:ii:read',
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('throws 403 when the issuer lacks manage:<permission>', async () => {
            const { actor: issuer } = await makeUserActor();
            const { user: target } = await makeUserActor();
            await expect(
                runWithContext({ actor: issuer }, () =>
                    permService.grantUserUserPermission(
                        issuer,
                        target.username,
                        `zztest:unmanaged-${uuidv4()}:ii:read`,
                    ),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it('revokeUserUserPermission throws 404 when the target user does not exist', async () => {
            const { actor } = await makeUserActor();
            await expect(
                permService.revokeUserUserPermission(
                    actor,
                    `does-not-exist-${uuidv4()}`,
                    'zztest:foo:ii:read',
                ),
            ).rejects.toMatchObject({ statusCode: 404 });
        });

        it('lets a holder give up a permission it cannot manage', async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: target, actor: targetActor } = await makeUserActor();
            const permission = `zztest:self-revoke-${uuidv4()}:ii:read`;
            await server.stores.permission.setFlatUserPerm(
                issuer.id,
                `manage:${permission}`,
                {
                    permission: `manage:${permission}`,
                    deleted: false,
                    issuer_user_id: issuer.id,
                } as never,
            );
            await runWithContext({ actor: issuerActor }, () =>
                permService.grantUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );
            expect(await permService.check(targetActor, permission)).toBe(true);

            // The holder has no manage authority here — renouncing access is
            // allowed anyway, since it can only narrow their own reach.
            await runWithContext({ actor: targetActor }, () =>
                permService.revokeUserUserPermission(
                    targetActor,
                    target.username,
                    permission,
                    {},
                    { issuerUserId: issuer.id },
                ),
            );
            expect(
                await permService.check(targetActor, permission),
            ).toBeFalsy();
        });

        it('revokeUserUserPermission throws 403 when the issuer lacks manage', async () => {
            const { actor: issuer } = await makeUserActor();
            const { user: target } = await makeUserActor();
            await expect(
                runWithContext({ actor: issuer }, () =>
                    permService.revokeUserUserPermission(
                        issuer,
                        target.username,
                        `zztest:unmanaged-${uuidv4()}:ii:read`,
                    ),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });
    });

    describe('grantUserAppPermission / revokeUserAppPermission / revokeUserAppAll', () => {
        const makeApp = async (ownerUserId: number) =>
            (
                server.stores.app.create as unknown as (
                    fields: Record<string, unknown>,
                    opts: { ownerUserId: number },
                ) => Promise<{ uid: string; id: number }>
            )(
                {
                    name: `ps-${uuidv4()}`,
                    title: 'PS app',
                    index_url: `https://ps-${uuidv4()}.test/`,
                },
                { ownerUserId },
            );

        it('throws 404 when app does not exist', async () => {
            const { actor } = await makeUserActor();
            await expect(
                runWithContext({ actor }, () =>
                    permService.grantUserAppPermission(
                        actor,
                        `does-not-exist-${uuidv4()}`,
                        'zztest:foo:ii:read',
                    ),
                ),
            ).rejects.toMatchObject({ statusCode: 404 });
        });

        it('answers the same for a foreign path that exists and one that does not', async () => {
            const { user, actor } = await makeUserActor();
            const app = await makeApp(user.id);
            const other = await makeUserActor();
            const otherName = other.actor.user!.username!;

            // One path that really is there, and one that is not.
            const real = `/${otherName}/real-${uuidv4()}`;
            const absent = `/${otherName}/nope-${uuidv4()}`;
            await server.clients.db.write(
                'INSERT INTO fsentries (uuid, parent_uid, user_id, name, path, is_dir, size, created, accessed, modified) ' +
                    'VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    uuidv4(),
                    other.user.id,
                    real.split('/').pop(),
                    real,
                    1,
                    0,
                    Date.now(),
                    Date.now(),
                    Date.now(),
                ],
            );

            const attempt = (path: string) =>
                runWithContext({ actor }, () =>
                    permService.grantUserAppPermission(
                        actor,
                        app.uid,
                        `fs:${path}:read`,
                    ),
                );

            const existing = await attempt(real).then(
                () => null,
                (e) => e,
            );
            const missing = await attempt(absent).then(
                () => null,
                (e) => e,
            );

            // Both refused, identically: the difference would be the oracle.
            expect(existing).toMatchObject({
                statusCode: 403,
                legacyCode: 'permission_denied',
            });
            expect(missing).toMatchObject({
                statusCode: 403,
                legacyCode: 'permission_denied',
            });
        });

        it('grants an app a foreign path the user was given access to', async () => {
            const { user, actor } = await makeUserActor();
            const app = await makeApp(user.id);
            const other = await makeUserActor();
            const entryUid = uuidv4();
            const path = `/${other.user.username}/shared-${uuidv4()}`;
            await server.clients.db.write(
                'INSERT INTO fsentries (uuid, parent_uid, user_id, name, path, is_dir, size, created, accessed, modified) ' +
                    'VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    entryUid,
                    other.user.id,
                    path.split('/').pop(),
                    path,
                    1,
                    0,
                    Date.now(),
                    Date.now(),
                    Date.now(),
                ],
            );
            const held = `fs:${entryUid}:read`;
            await server.stores.permission.setFlatUserPerm(user.id, held, {
                permission: held,
                deleted: false,
                issuer_user_id: other.user.id,
            } as never);

            await runWithContext({ actor }, () =>
                permService.grantUserAppPermission(
                    actor,
                    app.uid,
                    `fs:${path}:read`,
                ),
            );

            // Stored against the node, not the path it was asked as.
            expect(
                await server.stores.permission.hasUserAppPerm(
                    user.id,
                    app.id,
                    held,
                ),
            ).toBe(true);
        });

        it('surfaces a failed write that is not a missing parent, tombstoning nothing', async () => {
            const { user, actor } = await makeUserActor();
            const app = await makeApp(user.id);
            const permission = `zztest:gua-fail-${uuidv4()}:ii:read`;

            const spy = vi
                .spyOn(server.stores.permission, 'upsertUserAppPerm')
                .mockRejectedValue(new Error('simulated db failure'));
            try {
                await expect(
                    runWithContext({ actor }, () =>
                        permService.grantUserAppPermission(
                            actor,
                            app.uid,
                            permission,
                        ),
                    ),
                ).rejects.toThrow('simulated db failure');
            } finally {
                spy.mockRestore();
            }

            expect(await server.stores.user.getById(user.id)).toBeTruthy();
            expect(await server.stores.app.resolveApp(app.uid)).toBeTruthy();
            expect(
                await server.stores.permission.hasUserAppPerm(
                    user.id,
                    app.id,
                    permission,
                ),
            ).toBe(false);
        });

        it('persists a user→app grant and is idempotent', async () => {
            const { user, actor } = await makeUserActor();
            const app = await makeApp(user.id);
            const permission = `zztest:gua-${uuidv4()}:ii:read`;

            await runWithContext({ actor }, () =>
                permService.grantUserAppPermission(actor, app.uid, permission),
            );
            // Second call short-circuits via the existing-perm check.
            await runWithContext({ actor }, () =>
                permService.grantUserAppPermission(actor, app.uid, permission),
            );

            const has = await server.stores.permission.hasUserAppPerm(
                user.id,
                app.id,
                permission,
            );
            expect(has).toBeTruthy();
        });

        it('announces a written grant once, and not a redundant one', async () => {
            const { user, actor } = await makeUserActor();
            const app = await makeApp(user.id);
            const permission = `zztest:gan-${uuidv4()}:ii:read`;
            const emit = vi.spyOn(server.clients.event, 'emit');
            try {
                for (let i = 0; i < 2; i++) {
                    await runWithContext({ actor }, () =>
                        permService.grantUserAppPermission(
                            actor,
                            app.uid,
                            permission,
                        ),
                    );
                }
                expect(
                    emit.mock.calls
                        .filter(([key]) => key === 'permission.granted')
                        .map(([, data]) => data),
                ).toEqual([
                    { holderUserId: user.id, appUid: app.uid, permission },
                ]);
            } finally {
                emit.mockRestore();
            }
        });

        it('announces a revoke only when a row was removed', async () => {
            const { user, actor } = await makeUserActor();
            const app = await makeApp(user.id);
            const permission = `zztest:rvn-${uuidv4()}:ii:read`;
            await runWithContext({ actor }, () =>
                permService.grantUserAppPermission(actor, app.uid, permission),
            );
            const emit = vi.spyOn(server.clients.event, 'emit');
            try {
                for (let i = 0; i < 2; i++) {
                    await runWithContext({ actor }, () =>
                        permService.revokeUserAppPermission(
                            actor,
                            app.uid,
                            permission,
                        ),
                    );
                }
                expect(
                    emit.mock.calls
                        .filter(([key]) => key === 'permission.revoked')
                        .map(([, data]) => data),
                ).toEqual([
                    { holderUserId: user.id, appUid: app.uid, permission },
                ]);
            } finally {
                emit.mockRestore();
            }
        });

        it('lets a registered validator refuse a grant before anything is written', async () => {
            const { user, actor } = await makeUserActor();
            const app = await makeApp(user.id);
            const family = `zztest:val-${uuidv4()}`;
            const refused = `${family}:ii:read`;
            const seen: string[] = [];
            permService.registerUserAppGrantValidator({
                matches: (p) => p.startsWith(`${family}:`),
                validate: ({ actor: a, permission, appUid }) => {
                    seen.push(`${a.user?.uuid} ${appUid} ${permission}`);
                    if (permission === refused)
                        throw Object.assign(new Error('no'), {
                            statusCode: 403,
                        });
                },
            });
            const emit = vi.spyOn(server.clients.event, 'emit');
            try {
                await expect(
                    runWithContext({ actor }, () =>
                        permService.assertUserAppPermissionWritable(
                            actor,
                            app.uid,
                            refused,
                        ),
                    ),
                ).rejects.toMatchObject({ statusCode: 403 });
                await expect(
                    runWithContext({ actor }, () =>
                        permService.grantUserAppPermission(
                            actor,
                            app.uid,
                            refused,
                        ),
                    ),
                ).rejects.toMatchObject({ statusCode: 403 });
                expect(
                    emit.mock.calls.some(
                        ([key]) => key === 'permission.granted',
                    ),
                ).toBe(false);
            } finally {
                emit.mockRestore();
            }
            expect(
                await server.stores.permission.hasUserAppPerm(
                    user.id,
                    app.id,
                    refused,
                ),
            ).toBe(false);

            const allowed = `${family}:ii:write`;
            const other = `zztest:val-${uuidv4()}:ii:read`;
            for (const p of [allowed, other]) {
                await runWithContext({ actor }, () =>
                    permService.grantUserAppPermission(actor, app.uid, p),
                );
            }
            expect(seen).toEqual([
                `${user.uuid} ${app.uid} ${refused}`,
                `${user.uuid} ${app.uid} ${refused}`,
                `${user.uuid} ${app.uid} ${allowed}`,
            ]);
        });

        it('lets the user`s own grant clear a narrower `via`, and never the reverse', async () => {
            const { user, actor } = await makeUserActor();
            const app = await makeApp(user.id);
            const permission = `zztest:via-${uuidv4()}:ii:read`;
            const extraOf = async () =>
                (
                    await server.stores.permission.readUserAppPerms(
                        user.id,
                        app.id,
                        [permission],
                    )
                )[0]?.extra;
            const grant = (extra?: Record<string, unknown>) =>
                runWithContext({ actor }, () =>
                    permService.grantUserAppPermission(
                        actor,
                        app.uid,
                        permission,
                        extra,
                    ),
                );

            await grant({ via: 'webpush', note: 'kept' });
            expect(await extraOf()).toEqual({ via: 'webpush', note: 'kept' });

            await grant({});
            expect(await extraOf()).toEqual({ note: 'kept' });

            await grant({ via: 'webpush' });
            expect(await extraOf()).toEqual({ note: 'kept' });
        });

        it('revokeUserAppPermission removes the row', async () => {
            const { user, actor } = await makeUserActor();
            const app = await makeApp(user.id);
            const permission = `zztest:rua-${uuidv4()}:ii:read`;
            await runWithContext({ actor }, () =>
                permService.grantUserAppPermission(actor, app.uid, permission),
            );
            await permService.revokeUserAppPermission(
                actor,
                app.uid,
                permission,
            );
            const has = await server.stores.permission.hasUserAppPerm(
                user.id,
                app.id,
                permission,
            );
            expect(has).toBeFalsy();
        });

        it('reads a user→app grant past a stale cache with `primary`', async () => {
            const { user, actor } = await makeUserActor();
            const app = await makeApp(user.id);
            const permission = 'events:background';
            await runWithContext({ actor }, () =>
                permService.grantUserAppPermission(actor, app.uid, permission),
            );
            // The grant set a node cached before the grant landed.
            const grants = `perms:u2a:${user.id}:${app.id}`;
            await server.clients.redis.del(`${grants}:deleted`);
            await server.clients.redis.set(grants, '[]', 'EX', 60);
            const appActor = makeActor({
                user: actor.user as never,
                app: { uid: app.uid, id: app.id },
            });

            try {
                // `noCache` skips only the scan cache.
                await expect(
                    permService.check(appActor, permission, { noCache: true }),
                ).resolves.toBe(false);
                await expect(
                    permService.check(appActor, permission, { primary: true }),
                ).resolves.toBe(true);
            } finally {
                await server.clients.redis.del(grants);
            }
        });

        it('revokeUserAppPermission throws 403 when actor is an app-under-user', async () => {
            const { user } = await makeUserActor();
            const app = await makeApp(user.id);
            const appActor = makeActor({
                user: { id: user.id, uuid: user.uuid, username: user.username },
                app: { id: app.id, uid: app.uid },
            });
            await expect(
                permService.revokeUserAppPermission(
                    appActor,
                    app.uid,
                    'zztest:foo:ii:read',
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it('revokeUserAppAll throws 404 when app does not exist', async () => {
            const { actor } = await makeUserActor();
            await expect(
                permService.revokeUserAppAll(
                    actor,
                    `does-not-exist-${uuidv4()}`,
                ),
            ).rejects.toMatchObject({ statusCode: 404 });
        });

        it('revokeUserAppAll throws 403 when actor is an app-under-user', async () => {
            const { user } = await makeUserActor();
            const app = await makeApp(user.id);
            const appActor = makeActor({
                user: { id: user.id, uuid: user.uuid, username: user.username },
                app: { id: app.id, uid: app.uid },
            });
            await expect(
                permService.revokeUserAppAll(appActor, app.uid),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it('revokeUserAppAll removes every grant on the app', async () => {
            const { user, actor } = await makeUserActor();
            const app = await makeApp(user.id);
            for (const p of [
                `zztest:rua-${uuidv4()}:ii:read`,
                `zztest:rua-${uuidv4()}:ii:write`,
            ]) {
                await runWithContext({ actor }, () =>
                    permService.grantUserAppPermission(actor, app.uid, p),
                );
            }
            await permService.revokeUserAppAll(actor, app.uid);
            // Both perms gone.
            const rows = (await server.clients.db.read(
                'SELECT 1 FROM `user_to_app_permissions` WHERE `user_id` = ? AND `app_id` = ?',
                [user.id, app.id],
            )) as unknown[];
            expect(rows).toHaveLength(0);
        });

        it('revokeUserAppAll announces the grant strings it removed, and only those', async () => {
            const { user, actor } = await makeUserActor();
            const app = await makeApp(user.id);
            const other = await makeApp(user.id);
            const granted = [
                `zztest:raa-${uuidv4()}:ii:read`,
                `zztest:raa-${uuidv4()}:ii:write`,
            ];
            for (const p of granted) {
                await runWithContext({ actor }, () =>
                    permService.grantUserAppPermission(actor, app.uid, p),
                );
            }
            const unrelated = `zztest:raa-${uuidv4()}:ii:read`;
            await runWithContext({ actor }, () =>
                permService.grantUserAppPermission(actor, other.uid, unrelated),
            );

            const emit = vi.spyOn(server.clients.event, 'emit');
            try {
                await permService.revokeUserAppAll(actor, app.uid);
                const revoked = emit.mock.calls
                    .filter(([key]) => key === 'permission.revoked')
                    .map(([, data]) => data as Record<string, unknown>);
                expect(revoked).toHaveLength(1);
                expect(revoked[0]).toMatchObject({
                    holderUserId: user.id,
                    appUid: app.uid,
                    permission: null,
                });
                expect(
                    [...(revoked[0].permissions as string[])].sort(),
                ).toEqual([...granted].sort());
            } finally {
                emit.mockRestore();
            }
            expect(
                await server.stores.permission.hasUserAppPerm(
                    user.id,
                    other.id,
                    unrelated,
                ),
            ).toBe(true);
        });
    });

    describe('grantDevAppPermission / revokeDevAppPermission / revokeDevAppAll', () => {
        const makeApp = async (ownerUserId: number) =>
            (
                server.stores.app.create as unknown as (
                    fields: Record<string, unknown>,
                    opts: { ownerUserId: number },
                ) => Promise<{ uid: string; id: number }>
            )(
                {
                    name: `dev-${uuidv4()}`,
                    title: 'Dev app',
                    index_url: `https://dev-${uuidv4()}.test/`,
                },
                { ownerUserId },
            );

        it('throws 404 when app does not exist', async () => {
            const { actor } = await makeUserActor();
            await expect(
                runWithContext({ actor }, () =>
                    permService.grantDevAppPermission(
                        actor,
                        `does-not-exist-${uuidv4()}`,
                        'zztest:foo:ii:read',
                    ),
                ),
            ).rejects.toMatchObject({ statusCode: 404 });
        });

        it('throws 403 when actor lacks manage:<permission>', async () => {
            const { user, actor } = await makeUserActor();
            const app = await makeApp(user.id);
            await expect(
                runWithContext({ actor }, () =>
                    permService.grantDevAppPermission(
                        actor,
                        app.uid,
                        `zztest:unmanaged-${uuidv4()}:ii:read`,
                    ),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it('grant persists when manage:<perm> is held', async () => {
            const { user, actor } = await makeUserActor();
            const app = await makeApp(user.id);
            const permission = `zztest:dev-${uuidv4()}:ii:read`;
            await server.stores.permission.setFlatUserPerm(
                user.id,
                `manage:${permission}`,
                {
                    permission: `manage:${permission}`,
                    deleted: false,
                    issuer_user_id: user.id,
                } as never,
            );
            await runWithContext({ actor }, () =>
                permService.grantDevAppPermission(actor, app.uid, permission),
            );
            const rows = (await server.clients.db.read(
                'SELECT 1 FROM `dev_to_app_permissions` WHERE `user_id` = ? AND `app_id` = ? AND `permission` = ?',
                [user.id, app.id, permission],
            )) as unknown[];
            expect(rows.length).toBeGreaterThan(0);
        });

        it('revokeDevAppPermission throws 403 when actor is an app-under-user', async () => {
            const { user } = await makeUserActor();
            const app = await makeApp(user.id);
            const appActor = makeActor({
                user: { id: user.id, uuid: user.uuid, username: user.username },
                app: { id: app.id, uid: app.uid },
            });
            await expect(
                permService.revokeDevAppPermission(
                    appActor,
                    app.uid,
                    'zztest:foo:ii:read',
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it('revokeDevAppAll throws 404 when app does not exist', async () => {
            const { actor } = await makeUserActor();
            await expect(
                permService.revokeDevAppAll(
                    actor,
                    `does-not-exist-${uuidv4()}`,
                ),
            ).rejects.toMatchObject({ statusCode: 404 });
        });

        it('keeps each refusal’s status and wording', async () => {
            const { user, actor } = await makeUserActor();
            const app = await makeApp(user.id);
            const tooLong = `zztest:${'x'.repeat(300)}:ii:read`;

            await expect(
                permService.grantDevAppPermission(actor, app.uid, tooLong),
            ).rejects.toMatchObject({
                statusCode: 400,
                message: 'Invalid `permission`',
            });
            await expect(
                permService.grantUserGroupPermission(actor, uuidv4(), tooLong),
            ).rejects.toMatchObject({
                statusCode: 400,
                message: 'permission is too long',
            });
            await expect(
                permService.revokeDevAppAll({ user: {} } as Actor, app.uid),
            ).rejects.toMatchObject({
                statusCode: 403,
                legacyCode: 'forbidden',
                message: 'actor must be a user',
            });
        });
    });

    describe('check on a system actor (universal grant)', () => {
        it('checkMany returns true for every permission when actor is system', async () => {
            const permissions = [
                `zztest:sys-${uuidv4()}:ii:read`,
                `zztest:sys-${uuidv4()}:ii:write`,
            ];
            const result = await permService.checkMany(SYSTEM_ACTOR, [
                ...permissions,
                permissions[0],
            ]);
            expect(result).toEqual(
                new Map(permissions.map((permission) => [permission, true])),
            );
        });

        it('check grants a system actor a permission nobody holds', async () => {
            expect(
                await permService.check(
                    SYSTEM_ACTOR,
                    `zztest:sys-${uuidv4()}:ii:read`,
                ),
            ).toBe(true);
        });
    });

    describe('cache-generation invalidation on grant/revoke', () => {
        // The grant/revoke paths bump the holder's per-actor cache
        // generation so a change takes effect on the very next check
        // rather than after the scan-cache TTL. These exercise the real
        // Redis-backed (ioredis-mock) cache via the live permission store.
        const grantManage = async (
            issuer: { id: number },
            permission: string,
        ) => {
            await server.stores.permission.setFlatUserPerm(
                issuer.id,
                `manage:${permission}`,
                {
                    permission: `manage:${permission}`,
                    deleted: false,
                    issuer_user_id: issuer.id,
                } as never,
            );
        };

        it('revoke is visible immediately — a cached "granted" reading is not served', async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: target, actor: targetActor } = await makeUserActor();
            const permission = `zztest:revoke-now-${uuidv4()}:ii:read`;
            await grantManage(issuer, permission);

            await runWithContext({ actor: issuerActor }, () =>
                permService.grantUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );

            // Prime the cache: the holder sees the grant (this writes the
            // scan/check cache under the current generation).
            expect(await permService.check(targetActor, permission)).toBe(true);

            await runWithContext({ actor: issuerActor }, () =>
                permService.revokeUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );

            // Without the generation bump this would still read `true` from
            // the primed cache for up to the TTL.
            expect(await permService.check(targetActor, permission)).toBe(
                false,
            );
        });

        it('caches the generation in-process so repeat reads skip Redis, and a bump updates the local copy at once', async () => {
            const { user } = await makeUserActor();
            const aUid = `user:${user.uuid}`;
            const localKey = `permgen-local:${aUid}`;

            // Cold: nothing cached locally yet.
            expect(kv.get(localKey)).toBeUndefined();

            // First read populates the in-process cache (avoids a Redis GET
            // on every subsequent permission check for this actor).
            const g = await server.stores.permission.getCacheGeneration(aUid);
            expect(kv.get(localKey)).toBe(g);

            // A bump makes this node consistent immediately — no waiting for
            // the local TTL — so single-node revocation is instant.
            await server.stores.permission.bumpCacheGeneration(aUid);
            expect(kv.get(localKey)).toBe(g + 1);
            expect(
                await server.stores.permission.getCacheGeneration(aUid),
            ).toBe(g + 1);
        });

        it('bumpPermissionCacheForUsernames bumps each known user once and skips the rest', async () => {
            const { user } = await makeUserActor();
            const before = await server.stores.permission.getCacheGeneration(
                `user:${user.uuid}`,
            );
            const bump = vi.spyOn(
                server.stores.permission,
                'bumpCacheGeneration',
            );
            try {
                await permService.bumpPermissionCacheForUsernames([
                    user.username,
                    user.username,
                    '',
                    `no-such-user-${uuidv4()}`,
                ]);
                expect(bump.mock.calls).toEqual([[`user:${user.uuid}`]]);
            } finally {
                bump.mockRestore();
            }
            expect(
                await server.stores.permission.getCacheGeneration(
                    `user:${user.uuid}`,
                ),
            ).toBe(before + 1);
        });

        it('grant is visible immediately — a cached "denied" reading is not served', async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: target, actor: targetActor } = await makeUserActor();
            const permission = `zztest:grant-now-${uuidv4()}:ii:read`;
            await grantManage(issuer, permission);

            // Prime a "denied" reading into the cache.
            expect(await permService.check(targetActor, permission)).toBe(
                false,
            );

            await runWithContext({ actor: issuerActor }, () =>
                permService.grantUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );

            expect(await permService.check(targetActor, permission)).toBe(true);
        });
    });

    describe('derived-actor cache invalidation (app-under-user)', () => {
        // An app-under-user actor's reading embeds its user's reading, and
        // its cache keys fold in the user's generation counter — so a
        // user-level grant/revoke must take effect for the user's app
        // actors on their very next check, not after the scan-cache TTL.
        const grantManage = async (
            issuer: { id: number },
            permission: string,
        ) => {
            await server.stores.permission.setFlatUserPerm(
                issuer.id,
                `manage:${permission}`,
                {
                    permission: `manage:${permission}`,
                    deleted: false,
                    issuer_user_id: issuer.id,
                } as never,
            );
        };

        const makeApp = async (ownerUserId: number) =>
            (
                server.stores.app.create as unknown as (
                    fields: Record<string, unknown>,
                    opts: { ownerUserId: number },
                ) => Promise<{ uid: string; id: number }>
            )(
                {
                    name: `dac-${uuidv4()}`,
                    title: 'Derived-actor cache app',
                    index_url: `https://dac-${uuidv4()}.test/`,
                },
                { ownerUserId },
            );

        it("a user-level revoke is visible immediately to the user's app actors", async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: target, actor: targetActor } = await makeUserActor();
            const app = await makeApp(target.id);
            const permission = `zztest:app-revoke-now-${uuidv4()}:ii:read`;
            await grantManage(issuer, permission);

            await runWithContext({ actor: issuerActor }, () =>
                permService.grantUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );
            // The user lets the app act with this permission, so the app
            // actor resolves it through the user's own reading.
            await runWithContext({ actor: targetActor }, () =>
                permService.grantUserAppPermission(
                    targetActor,
                    app.uid,
                    permission,
                ),
            );

            const appActor = makeActor({
                user: targetActor.user,
                app: { id: app.id, uid: app.uid },
            });

            // Prime the app actor's cache with a "granted" reading.
            expect(await permService.check(appActor, permission)).toBe(true);

            await runWithContext({ actor: issuerActor }, () =>
                permService.revokeUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );

            // Without the user generation folded into the app actor's
            // cache keys this would still read `true` for up to the TTL.
            expect(await permService.check(appActor, permission)).toBe(false);
        });

        it("a user-level grant busts an app actor's cached denial immediately", async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: target, actor: targetActor } = await makeUserActor();
            const app = await makeApp(target.id);
            const permission = `zztest:app-grant-now-${uuidv4()}:ii:read`;
            await grantManage(issuer, permission);

            // App is allowed to act with the permission, but the user does
            // not hold it yet — primes a "denied" reading for the app actor.
            await runWithContext({ actor: targetActor }, () =>
                permService.grantUserAppPermission(
                    targetActor,
                    app.uid,
                    permission,
                ),
            );
            const appActor = makeActor({
                user: targetActor.user,
                app: { id: app.id, uid: app.uid },
            });
            expect(await permService.check(appActor, permission)).toBe(false);

            await runWithContext({ actor: issuerActor }, () =>
                permService.grantUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );

            expect(await permService.check(appActor, permission)).toBe(true);
        });
    });

    describe('fs path rewrite does not oracle existence', () => {
        it('answers the same for a foreign path that exists and one that does not', async () => {
            const { user: prober, actor: proberActor } = await makeUserActor();
            const { user: victim } = await makeUserActor();
            const { user: recipient } = await makeUserActor();
            for (const u of [prober, victim]) {
                await generateDefaultFsentries(
                    server.clients.db,
                    server.stores.user,
                    u as never,
                );
            }

            const real = `fs:/${victim.username}/Documents:read`;
            const absent = `fs:/${victim.username}/no-such-${uuidv4()}:read`;

            const outcome = async (permission: string) => {
                try {
                    await runWithContext({ actor: proberActor }, () =>
                        permService.grantUserUserPermission(
                            proberActor,
                            recipient.username,
                            permission,
                        ),
                    );
                    return 'granted';
                } catch (e) {
                    const err = e as {
                        statusCode?: number;
                        legacyCode?: string;
                    };
                    return `${err.statusCode}:${err.legacyCode}`;
                }
            };

            const [onReal, onAbsent] = [
                await outcome(real),
                await outcome(absent),
            ];
            expect(onAbsent).toBe(onReal);
            expect(onReal).toBe('403:permission_denied');
        });

        it('still says so for a missing path in the caller own home', async () => {
            const { user, actor } = await makeUserActor();
            await generateDefaultFsentries(
                server.clients.db,
                server.stores.user,
                user as never,
            );

            await expect(
                permService.rewritePermissionForActor(
                    actor,
                    `fs:/${user.username}/no-such-${uuidv4()}:read`,
                ),
            ).rejects.toMatchObject({
                statusCode: 404,
                legacyCode: 'subject_does_not_exist',
            });
        });
    });

    // The flat view must hold the holder's own grant and nothing broader that
    // the issuer happens to hold above it.
    describe('flat warm scope', () => {
        it('warms the granted row, not the wider permission the issuer holds', async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: holder, actor: holderActor } = await makeUserActor();

            const resource = `zztest:warm-${uuidv4()}`;
            const granted = `${resource}:ii:read`;

            // The issuer holds the whole resource and may hand out pieces of it.
            for (const held of [resource, `manage:${granted}`]) {
                await server.stores.permission.setFlatUserPerm(
                    issuer.id,
                    held,
                    {
                        permission: held,
                        deleted: false,
                        issuer_user_id: issuer.id,
                    } as never,
                );
            }
            await runWithContext({ actor: issuerActor }, () =>
                permService.grantUserUserPermission(
                    issuerActor,
                    holder.username,
                    granted,
                ),
            );

            const written: string[] = [];
            const store = server.stores.permission;
            const realSetFlat = store.setFlatUserPerm.bind(store);
            const setFlat = vi
                .spyOn(store, 'setFlatUserPerm')
                .mockImplementation(async (userId, perm, value, opts) => {
                    if (userId === holder.id) written.push(perm);
                    return realSetFlat(userId, perm, value, opts);
                });

            // Force the miss the warm runs on.
            await store.delFlatUserPerms([
                { holderUserId: holder.id, permission: granted },
            ]);

            await runWithContext({ actor: holderActor }, () =>
                permService.validateUserPerms({
                    actor: holderActor,
                    permissions: [granted],
                }),
            );
            await vi.waitFor(() => expect(written.length).toBeGreaterThan(0));
            setFlat.mockRestore();

            // The issuer's wider `resource` must not land under the holder.
            expect([...new Set(written)]).toEqual([granted]);
            const [wider] = await store.getFlatUserPerms(holder.id, [resource]);
            expect(wider?.permission).toBeUndefined();
        });
    });

    // The fs variant the ticket describes: `fs-access-levels` puts
    // `manage:fs:<id>` in the higher set for `fs:<id>:read`, so a delegate who
    // holds the manage terminates the issuer scan with it as the leaf.
    describe('flat warm scope (fs delegate)', () => {
        it('never warms the delegate manage under the holder', async () => {
            const { user: owner, actor: ownerActor } = await makeUserActor();
            const { user: delegate, actor: delegateActor } =
                await makeUserActor();
            const { user: holder, actor: holderActor } = await makeUserActor();
            await generateDefaultFsentries(
                server.clients.db,
                server.stores.user,
                owner as never,
            );

            const dir = `/${owner.username}/shared-${uuidv4().slice(0, 8)}`;
            await server.services.fs.mkdir(owner.id, {
                path: dir,
                createMissingParents: true,
            });
            const entry = await server.stores.fsEntry.getEntryByPath(dir);
            const manage = `manage:fs:${entry!.uuid}`;
            const read = `fs:${entry!.uuid}:read`;

            // The owner delegates management; the delegate hands out a read.
            await runWithContext({ actor: ownerActor }, () =>
                permService.grantUserUserPermission(
                    ownerActor,
                    delegate.username,
                    manage,
                ),
            );
            await runWithContext({ actor: delegateActor }, () =>
                permService.grantUserUserPermission(
                    delegateActor,
                    holder.username,
                    read,
                ),
            );

            const written: string[] = [];
            const store = server.stores.permission;
            const realSetFlat = store.setFlatUserPerm.bind(store);
            const setFlat = vi
                .spyOn(store, 'setFlatUserPerm')
                .mockImplementation(async (userId, perm, value, opts) => {
                    if (userId === holder.id) written.push(perm);
                    return realSetFlat(userId, perm, value, opts);
                });

            // Force the miss the warm runs on.
            await store.delFlatUserPerms([
                { holderUserId: holder.id, permission: read },
            ]);

            await runWithContext({ actor: holderActor }, () =>
                permService.validateUserPerms({
                    actor: holderActor,
                    permissions: [read],
                }),
            );
            await vi.waitFor(() => expect(written.length).toBeGreaterThan(0));
            setFlat.mockRestore();

            expect(written).not.toContain(manage);
            const [escalated] = await store.getFlatUserPerms(holder.id, [
                manage,
            ]);
            expect(escalated?.permission).toBeUndefined();

            // So a read holder still cannot re-share the entry.
            await expect(
                runWithContext({ actor: holderActor }, () =>
                    permService.canManagePermission(holderActor, read),
                ),
            ).resolves.toBe(false);
        });
    });

    describe('revoke durability (flat/linked consistency)', () => {
        const grantManage = async (
            issuer: { id: number },
            permission: string,
        ) => {
            await server.stores.permission.setFlatUserPerm(
                issuer.id,
                `manage:${permission}`,
                {
                    permission: `manage:${permission}`,
                    deleted: false,
                    issuer_user_id: issuer.id,
                } as never,
            );
        };

        it('revokeUserUserPermission deletes the linked SQL row before resolving', async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: target } = await makeUserActor();
            const permission = `zztest:rvk-sync-${uuidv4()}:ii:read`;
            await grantManage(issuer, permission);
            await runWithContext({ actor: issuerActor }, () =>
                permService.grantUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );

            await runWithContext({ actor: issuerActor }, () =>
                permService.revokeUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );

            // The linked row must be gone the moment the revoke resolves —
            // a fire-and-forget delete could lose the race against the
            // post-bump rescan, which would re-warm the flat view from the
            // surviving SQL row and resurrect the grant.
            const rows = await server.stores.permission.readLinkedUserUserPerms(
                target.id,
                [permission],
            );
            expect(rows).toHaveLength(0);
        });

        it('revokeUserUserPermission surfaces a failed SQL delete instead of swallowing it', async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: target } = await makeUserActor();
            const permission = `zztest:rvk-fail-${uuidv4()}:ii:read`;
            await grantManage(issuer, permission);
            await runWithContext({ actor: issuerActor }, () =>
                permService.grantUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );

            const spy = vi
                .spyOn(server.stores.permission, 'deleteUserUserPermByHolder')
                .mockRejectedValue(new Error('simulated db failure'));
            try {
                await expect(
                    runWithContext({ actor: issuerActor }, () =>
                        permService.revokeUserUserPermission(
                            issuerActor,
                            target.username,
                            permission,
                        ),
                    ),
                ).rejects.toThrow('simulated db failure');
            } finally {
                spy.mockRestore();
            }

            // Retry once the store works again — the revoke completes.
            await runWithContext({ actor: issuerActor }, () =>
                permService.revokeUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );
        });

        it('drops the flat entry even when a lagging replica still shows the deleted row', async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: target } = await makeUserActor();
            const permission = `zztest:rvk-lag-${uuidv4()}:ii:read`;
            await grantManage(issuer, permission);
            await runWithContext({ actor: issuerActor }, () =>
                permService.grantUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );

            // Simulate replica lag at the store boundary (sqlite has no
            // replica to lag): the plain read path keeps returning the row
            // the revoke just deleted from the primary. The remaining-check
            // must go through the primary-read variant instead — trusting
            // the replica view (or re-warming the row cache from it) skips
            // the flat delete and leaves a no-TTL flat grant standing with
            // no SQL rows behind it.
            const staleRow = {
                holder_user_id: target.id,
                issuer_user_id: issuer.id,
                permission,
                extra: {},
            };
            const spy = vi
                .spyOn(server.stores.permission, 'readLinkedUserUserPerms')
                .mockResolvedValue([staleRow as never]);
            try {
                await runWithContext({ actor: issuerActor }, () =>
                    permService.revokeUserUserPermission(
                        issuerActor,
                        target.username,
                        permission,
                    ),
                );
            } finally {
                spy.mockRestore();
            }

            const flat = await server.stores.permission.getFlatUserPerms(
                target.id,
                [permission],
            );
            expect(flat.filter((v) => !v.deleted)).toHaveLength(0);
        });

        it('revokeUserUserPermissions removes several grants with one delete and one generation bump, announcing each', async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: target } = await makeUserActor();
            const tag = uuidv4();
            const granted = [
                `zztest:rvk-many-${tag}:a:read`,
                `zztest:rvk-many-${tag}:b:read`,
            ];
            const absent = `zztest:rvk-many-${tag}:c:read`;
            for (const permission of [...granted, absent])
                await grantManage(issuer, permission);
            for (const permission of granted)
                await runWithContext({ actor: issuerActor }, () =>
                    permService.grantUserUserPermission(
                        issuerActor,
                        target.username,
                        permission,
                    ),
                );

            const store = server.stores.permission;
            const single = vi.spyOn(store, 'deleteUserUserPermByHolder');
            const bump = vi.spyOn(store, 'bumpCacheGeneration');
            const emit = vi.spyOn(server.clients.event, 'emit');
            let removed: string[];
            try {
                removed = await runWithContext({ actor: issuerActor }, () =>
                    permService.revokeUserUserPermissions(
                        issuerActor,
                        target.username,
                        [...granted, absent],
                    ),
                );
                expect(single).not.toHaveBeenCalled();
                expect(bump).toHaveBeenCalledTimes(1);
                expect(
                    emit.mock.calls
                        .filter(([key]) => key === 'permission.revoked')
                        .map(
                            ([, data]) =>
                                (data as { permission: string }).permission,
                        )
                        .sort(),
                ).toEqual([...granted].sort());
            } finally {
                single.mockRestore();
                bump.mockRestore();
                emit.mockRestore();
            }
            expect(removed.sort()).toEqual([...granted].sort());
            expect(
                await store.readLinkedUserUserPerms(target.id, granted),
            ).toHaveLength(0);
            const flat = await store.getFlatUserPerms(target.id, granted);
            expect(flat.filter((v) => !v.deleted)).toHaveLength(0);
        });

        it('revokeUserUserPermissions removes nothing for an empty list, before looking the holder up', async () => {
            const { actor } = await makeUserActor();
            const bump = vi.spyOn(
                server.stores.permission,
                'bumpCacheGeneration',
            );
            try {
                expect(
                    await permService.revokeUserUserPermissions(
                        actor,
                        `does-not-exist-${uuidv4()}`,
                        [],
                    ),
                ).toEqual([]);
                expect(bump).not.toHaveBeenCalled();
            } finally {
                bump.mockRestore();
            }
        });

        it('revokeUserUserPermissions refuses an issuer who may not manage one of them, removing nothing', async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: target } = await makeUserActor();
            const managed = `zztest:rvk-auth-${uuidv4()}:ii:read`;
            const unmanaged = `zztest:rvk-auth-${uuidv4()}:ii:read`;
            await grantManage(issuer, managed);
            await runWithContext({ actor: issuerActor }, () =>
                permService.grantUserUserPermission(
                    issuerActor,
                    target.username,
                    managed,
                ),
            );
            await expect(
                runWithContext({ actor: issuerActor }, () =>
                    permService.revokeUserUserPermissions(
                        issuerActor,
                        target.username,
                        [managed, unmanaged],
                    ),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
            expect(
                await server.stores.permission.readLinkedUserUserPerms(
                    target.id,
                    [managed],
                ),
            ).toHaveLength(1);
        });

        it('grantUserUserPermission persists the linked SQL row before resolving', async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: target } = await makeUserActor();
            const permission = `zztest:grant-sync-${uuidv4()}:ii:read`;
            await grantManage(issuer, permission);

            await runWithContext({ actor: issuerActor }, () =>
                permService.grantUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );

            // A fire-and-forget upsert leaves the flat view claiming a grant
            // that nothing durable backs — losing it if the entry is ever
            // dropped, with no SQL row to re-derive from.
            const rows = await server.stores.permission.readLinkedUserUserPerms(
                target.id,
                [permission],
            );
            expect(rows).toHaveLength(1);
            expect(rows[0].issuer_user_id).toBe(issuer.id);
        });

        it('grantUserUserPermission surfaces a failed SQL upsert instead of swallowing it', async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: target, actor: targetActor } = await makeUserActor();
            const permission = `zztest:grant-fail-${uuidv4()}:ii:read`;
            await grantManage(issuer, permission);

            const spy = vi
                .spyOn(server.stores.permission, 'upsertUserUserPerm')
                .mockRejectedValue(new Error('simulated db failure'));
            try {
                await expect(
                    runWithContext({ actor: issuerActor }, () =>
                        permService.grantUserUserPermission(
                            issuerActor,
                            target.username,
                            permission,
                        ),
                    ),
                ).rejects.toThrow('simulated db failure');
            } finally {
                spy.mockRestore();
            }

            // Fails closed: the durable write went first, so a failure there
            // leaves no flat entry granting access either.
            expect(
                await permService.check(targetActor, permission),
            ).toBeFalsy();
        });

        it('keeps the flat entry while another issuer still grants the permission', async () => {
            const { user: issuerA, actor: actorA } = await makeUserActor();
            const { user: issuerB, actor: actorB } = await makeUserActor();
            const { user: target, actor: targetActor } = await makeUserActor();
            const permission = `zztest:two-issuers-${uuidv4()}:ii:read`;
            await grantManage(issuerA, permission);
            await grantManage(issuerB, permission);

            for (const actor of [actorA, actorB]) {
                await runWithContext({ actor }, () =>
                    permService.grantUserUserPermission(
                        actor,
                        target.username,
                        permission,
                    ),
                );
            }

            await runWithContext({ actor: actorA }, () =>
                permService.revokeUserUserPermission(
                    actorA,
                    target.username,
                    permission,
                ),
            );

            // B's grant stands, so the shared flat key must survive with it —
            // the key isn't issuer-scoped and B may not resolve via the chain.
            expect(await permService.check(targetActor, permission)).toBe(true);

            await runWithContext({ actor: actorB }, () =>
                permService.revokeUserUserPermission(
                    actorB,
                    target.username,
                    permission,
                ),
            );
            expect(
                await permService.check(targetActor, permission),
            ).toBeFalsy();
        });

        it('revokeUserUserPermissions keeps the flat entry of a permission another issuer still grants', async () => {
            const { user: issuerA, actor: actorA } = await makeUserActor();
            const { user: issuerB, actor: actorB } = await makeUserActor();
            const { user: target, actor: targetActor } = await makeUserActor();
            const tag = uuidv4();
            const shared = `zztest:many-issuers-${tag}:shared:read`;
            const solo = `zztest:many-issuers-${tag}:solo:read`;
            await grantManage(issuerA, shared);
            await grantManage(issuerA, solo);
            await grantManage(issuerB, shared);
            const grants: Array<[Actor, string]> = [
                [actorA, shared],
                [actorA, solo],
                [actorB, shared],
            ];
            for (const [actor, permission] of grants) {
                await runWithContext({ actor }, () =>
                    permService.grantUserUserPermission(
                        actor,
                        target.username,
                        permission,
                    ),
                );
            }

            const removed = await runWithContext({ actor: actorA }, () =>
                permService.revokeUserUserPermissions(actorA, target.username, [
                    shared,
                    solo,
                ]),
            );

            expect([...removed].sort()).toEqual([shared, solo].sort());
            const flat = await server.stores.permission.getFlatUserPerms(
                target.id,
                [shared, solo],
            );
            expect(
                flat.filter((v) => !v.deleted).map((v) => v.permission),
            ).toEqual([shared]);
            expect(await permService.check(targetActor, shared)).toBe(true);
            expect(await permService.check(targetActor, solo)).toBeFalsy();
        });

        it('revokeUserUserPermissionSubtree takes several roots and everything beneath them', async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: target, actor: targetActor } = await makeUserActor();
            const base = `zztest:subtree-${uuidv4()}`;
            const granted = [
                `${base}:a`,
                `${base}:a:deep:read`,
                `${base}:b:read`,
            ];
            const kept = `${base}:c:read`;
            for (const permission of [...granted, kept]) {
                await grantManage(issuer, permission);
                await runWithContext({ actor: issuerActor }, () =>
                    permService.grantUserUserPermission(
                        issuerActor,
                        target.username,
                        permission,
                    ),
                );
            }

            const emit = vi.spyOn(server.clients.event, 'emit');
            let removed: string[];
            try {
                removed = await runWithContext({ actor: issuerActor }, () =>
                    permService.revokeUserUserPermissionSubtree(
                        issuerActor,
                        target.username,
                        [`${base}:a`, `${base}:b:read`],
                        { reason: 'region withdrawn' },
                    ),
                );
                expect(
                    emit.mock.calls
                        .filter(([key]) => key === 'permission.revoked')
                        .map(
                            ([, data]) =>
                                (data as { permission: string }).permission,
                        )
                        .sort(),
                ).toEqual([...granted].sort());
            } finally {
                emit.mockRestore();
            }

            expect([...removed].sort()).toEqual([...granted].sort());
            for (const permission of granted) {
                expect(
                    await permService.check(targetActor, permission),
                ).toBeFalsy();
            }
            expect(await permService.check(targetActor, kept)).toBe(true);
            await vi.waitFor(async () => {
                const rows = await server.clients.db.read(
                    'SELECT `permission` FROM `audit_user_to_user_permissions` ' +
                        'WHERE `holder_user_id` = ? AND `action` = ? AND `reason` = ?',
                    [target.id, 'revoke', 'region withdrawn'],
                );
                expect(rows.map((row) => row.permission).sort()).toEqual(
                    [...granted].sort(),
                );
            });
        });

        it('hasUserUserGrant finds a grant among the named permissions, and none in an empty list', async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: target } = await makeUserActor();
            const permission = `zztest:has-grant-${uuidv4()}:ii:read`;
            const never = `zztest:has-grant-${uuidv4()}:ii:read`;
            await grantManage(issuer, permission);
            await runWithContext({ actor: issuerActor }, () =>
                permService.grantUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );

            expect(
                await permService.hasUserUserGrant(target.id, issuer.id, [
                    never,
                    permission,
                ]),
            ).toBe(true);
            expect(
                await permService.hasUserUserGrant(target.id, issuer.id, [
                    never,
                ]),
            ).toBe(false);
            expect(
                await permService.hasUserUserGrant(target.id, issuer.id, []),
            ).toBe(false);
        });

        it('reports whether a grant was actually removed', async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: target } = await makeUserActor();
            const permission = `zztest:rvk-reports-${uuidv4()}:ii:read`;
            await grantManage(issuer, permission);
            await runWithContext({ actor: issuerActor }, () =>
                permService.grantUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );

            const first = await runWithContext({ actor: issuerActor }, () =>
                permService.revokeUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );
            expect(first).toBe(true);

            // Nothing left to revoke — still not an error, but it must not
            // claim to have removed something.
            const second = await runWithContext({ actor: issuerActor }, () =>
                permService.revokeUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );
            expect(second).toBe(false);
        });

        it('writes no audit row for a revoke that matched nothing', async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: target } = await makeUserActor();
            const permission = `zztest:rvk-noaudit-${uuidv4()}:ii:read`;
            await grantManage(issuer, permission);

            // Never granted, so there is no row to remove.
            const revoked = await runWithContext({ actor: issuerActor }, () =>
                permService.revokeUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );
            expect(revoked).toBe(false);

            const rows = await server.clients.db.read(
                'SELECT `action` FROM `audit_user_to_user_permissions` WHERE `holder_user_id` = ? AND `permission` = ?',
                [target.id, permission],
            );
            expect(rows).toHaveLength(0);
        });

        it('scan-path warms of the flat view carry an expiry (grants are permanent)', async () => {
            const { user: issuer, actor: issuerActor } = await makeUserActor();
            const { user: target, actor: targetActor } = await makeUserActor();
            const permission = `zztest:warm-ttl-${uuidv4()}:ii:read`;
            await grantManage(issuer, permission);
            // The linked (SQL) path is a delegation chain: it only grants
            // if the issuer holds the permission themselves. Give the
            // issuer a terminal flat grant so the fallback below resolves.
            await server.stores.permission.setFlatUserPerm(
                issuer.id,
                permission,
                {
                    permission,
                    deleted: false,
                    issuer_user_id: issuer.id,
                } as never,
            );
            await runWithContext({ actor: issuerActor }, () =>
                permService.grantUserUserPermission(
                    issuerActor,
                    target.username,
                    permission,
                ),
            );
            // The grant's linked-row upsert is fire-and-forget — wait for
            // it so the linked fallback below has something to find.
            await vi.waitFor(async () => {
                const rows =
                    await server.stores.permission.readLinkedUserUserPerms(
                        target.id,
                        [permission],
                    );
                expect(rows.length).toBeGreaterThan(0);
            });
            // Drop the flat entry so the next check takes the linked SQL
            // fallback and re-warms the flat view.
            await server.stores.permission.delFlatUserPerm(
                target.id,
                permission,
            );

            const spy = vi.spyOn(server.stores.permission, 'setFlatUserPerm');
            try {
                expect(await permService.check(targetActor, permission)).toBe(
                    true,
                );
                // The warm is fire-and-forget; wait for it to land.
                await vi.waitFor(() => {
                    const warmCall = spy.mock.calls.find(
                        (c) => c[1] === permission,
                    );
                    expect(warmCall).toBeDefined();
                    // Derived warms must self-expire so one that races a
                    // concurrent revoke cannot persist indefinitely.
                    expect(warmCall![3]?.expireAt).toBeGreaterThan(
                        Math.floor(Date.now() / 1000),
                    );
                });
            } finally {
                spy.mockRestore();
            }
        });
    });
});

// -- Scan paths --------------------------------------------------------

describe('PermissionService — scan paths', () => {
    let server: PuterServer;
    let permService: PermissionService;

    beforeAll(async () => {
        server = await setupFreshServer();
        permService = server.services
            .permission as unknown as PermissionService;
    }, 60_000);

    afterAll(async () => {
        await server?.shutdown();
    }, 60_000);

    /** A user in the default user group, exactly as a verified signup is. */
    const makeGroupedUser = async (): Promise<{
        row: {
            id: number;
            uuid: string;
            username: string;
            email: string | null;
        };
        actor: Actor;
    }> => {
        const username = `psp${Math.random().toString(36).slice(2, 10)}`;
        await createTestUser(server, { username, password: 'psp-password' });
        const u = (await server.stores.user.getByUsername(username))!;
        const row = {
            id: u.id,
            uuid: u.uuid,
            username: u.username,
            email: u.email ?? null,
        };
        return { row, actor: { user: { ...row } } };
    };

    /** A bare user with no group membership at all. */
    const makeLooseUser = async (): Promise<{
        row: {
            id: number;
            uuid: string;
            username: string;
            email: string | null;
        };
        actor: Actor;
    }> => {
        const username = `psl${Math.random().toString(36).slice(2, 10)}`;
        const u = await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
            requires_email_confirmation: false,
        });
        const row = {
            id: u.id,
            uuid: u.uuid,
            username: u.username,
            email: u.email ?? null,
        };
        return { row, actor: { user: { ...row } } };
    };

    const makeApp = async (ownerUserId: number) =>
        (
            server.stores.app.create as unknown as (
                f: Record<string, unknown>,
                o: { ownerUserId: number },
            ) => Promise<{ uid: string; id: number }>
        )(
            {
                name: `psp-${uuidv4()}`,
                title: 'Scan path app',
                index_url: `https://psp-${uuidv4()}.test/`,
            },
            { ownerUserId },
        );

    describe('default user permissions and group grants', () => {
        it('grants the default permissions to a member of the default user group', async () => {
            const { actor } = await makeGroupedUser();
            expect(await permService.check(actor, 'driver:puter-kvstore')).toBe(
                true,
            );
            expect(
                await permService.check(
                    actor,
                    'service:puter-kvstore:ii:puter-kvstore',
                ),
            ).toBe(true);
        });

        it('grants the default permissions to a user in no group at all', async () => {
            // The floor does not depend on membership, which is what repairs
            // the account whose best-effort group insert failed at signup —
            // previously locked out of every driver call with no recovery.
            const { actor } = await makeLooseUser();
            expect(await permService.check(actor, 'driver:puter-kvstore')).toBe(
                true,
            );
            expect(
                await permService.check(
                    actor,
                    'service:puter-kvstore:ii:puter-kvstore',
                ),
            ).toBe(true);
        });

        it('grants the default permissions to a temp user', async () => {
            const { row: temp, actor: tempActor } = await makeLooseUser();
            await server.stores.group.addUsers(DEFAULT_TEMP_GROUP_UID, [
                temp.username,
            ]);
            expect(
                await permService.check(tempActor, 'driver:puter-kvstore'),
            ).toBe(true);
        });

        it('does not grant a permission outside the default set', async () => {
            // Both used to be admin-only entries in the group-keyed map.
            // Nothing grants them now.
            const { actor } = await makeLooseUser();
            expect(
                await permService.check(actor, 'local-terminal:access'),
            ).toBe(false);
            expect(await permService.check(actor, `feature:${uuidv4()}`)).toBe(
                false,
            );
        });

        // Group permissions are seeded by migration, not written at runtime, so
        // this drives the rows directly the way a migration does.
        it('honours a group permission row, and drops it when the row goes', async () => {
            const { row: issuer } = await makeGroupedUser();
            const { row: member, actor: memberActor } = await makeGroupedUser();
            const groupUid = uuidv4();
            await server.clients.db.write(
                'INSERT INTO `group` (`uid`, `owner_user_id`, `extra`, `metadata`) ' +
                    'VALUES (?, ?, ?, ?)',
                [groupUid, issuer.id, '{}', '{}'],
            );
            const [group] = await server.clients.db.read(
                'SELECT `id` FROM `group` WHERE `uid` = ?',
                [groupUid],
            );
            await server.stores.group.addUsers(groupUid, [member.username]);

            const permission = `zztest:grp-${uuidv4()}:ii:read`;
            // The group reading embeds the issuer's own reading, so the issuer
            // has to hold the permission for the chain to terminate.
            await server.stores.permission.setFlatUserPerm(
                issuer.id,
                permission,
                {
                    permission,
                    deleted: false,
                    issuer_user_id: issuer.id,
                } as never,
            );
            await server.clients.db.write(
                'INSERT INTO `user_to_group_permissions` ' +
                    '(`user_id`, `group_id`, `permission`, `extra`) VALUES (?, ?, ?, ?)',
                [issuer.id, group.id, permission, '{}'],
            );
            expect(await permService.check(memberActor, permission)).toBe(true);

            await server.clients.db.write(
                'DELETE FROM `user_to_group_permissions` ' +
                    'WHERE `group_id` = ? AND `permission` = ?',
                [group.id, permission],
            );
            // The member's reading resolved through the group, so their cached
            // answer has to be orphaned before the next check sees the deletion.
            await permService.bumpPermissionCacheForUsernames([
                member.username,
            ]);
            expect(await permService.check(memberActor, permission)).toBe(
                false,
            );
        });

        it('terminates when the sharer belongs to the group they shared into', async () => {
            const { row: sharer, actor: sharerActor } = await makeGroupedUser();
            const { row: member, actor: memberActor } = await makeGroupedUser();
            const groupUid = uuidv4();
            await server.clients.db.write(
                'INSERT INTO `group` (`uid`, `owner_user_id`, `extra`, `metadata`) ' +
                    'VALUES (?, ?, ?, ?)',
                [groupUid, sharer.id, '{}', '{}'],
            );
            const [group] = await server.clients.db.read(
                'SELECT `id` FROM `group` WHERE `uid` = ?',
                [groupUid],
            );
            await server.stores.group.addUsers(groupUid, [
                sharer.username,
                member.username,
            ]);

            const permission = `zztest:cyc-${uuidv4()}:ii:read`;
            await server.stores.permission.setFlatUserPerm(
                sharer.id,
                permission,
                {
                    permission,
                    deleted: false,
                    issuer_user_id: sharer.id,
                } as never,
            );
            await server.clients.db.write(
                'INSERT INTO `user_to_group_permissions` ' +
                    '(`user_id`, `group_id`, `permission`, `extra`) VALUES (?, ?, ?, ?)',
                [sharer.id, group.id, permission, '{}'],
            );

            expect(await permService.check(memberActor, permission)).toBe(true);
            expect(await permService.check(sharerActor, permission)).toBe(true);
        }, 20_000);

        it('does not let a cycle-pruned sub-reading deny the sharer later', async () => {
            const { row: origin, actor: originActor } = await makeGroupedUser();
            const { row: sharer, actor: sharerActor } = await makeGroupedUser();
            const groupUid = uuidv4();
            await server.clients.db.write(
                'INSERT INTO `group` (`uid`, `owner_user_id`, `extra`, `metadata`) ' +
                    'VALUES (?, ?, ?, ?)',
                [groupUid, origin.id, '{}', '{}'],
            );
            const [group] = await server.clients.db.read(
                'SELECT `id` FROM `group` WHERE `uid` = ?',
                [groupUid],
            );
            await server.stores.group.addUsers(groupUid, [
                origin.username,
                sharer.username,
            ]);

            const permission = `zztest:pcy-${uuidv4()}:ii:read`;
            await server.stores.permission.setFlatUserPerm(
                origin.id,
                permission,
                {
                    permission,
                    deleted: false,
                    issuer_user_id: origin.id,
                } as never,
            );
            await server.clients.db.write(
                'INSERT INTO `user_to_user_permissions` ' +
                    '(`holder_user_id`, `issuer_user_id`, `permission`, `extra`) ' +
                    'VALUES (?, ?, ?, ?)',
                [sharer.id, origin.id, permission, '{}'],
            );
            await server.clients.db.write(
                'INSERT INTO `user_to_group_permissions` ' +
                    '(`user_id`, `group_id`, `permission`, `extra`) VALUES (?, ?, ?, ?)',
                [sharer.id, group.id, permission, '{}'],
            );

            expect(await permService.check(originActor, permission)).toBe(true);
            expect(await permService.check(sharerActor, permission)).toBe(true);
        }, 20_000);

        it('does not read a revoked group grant back from a lagging replica', async () => {
            const { row: issuer } = await makeGroupedUser();
            const { row: member, actor: memberActor } = await makeGroupedUser();
            const groupUid = uuidv4();
            await server.clients.db.write(
                'INSERT INTO `group` (`uid`, `owner_user_id`, `extra`, `metadata`) ' +
                    'VALUES (?, ?, ?, ?)',
                [groupUid, issuer.id, '{}', '{}'],
            );
            const [group] = await server.clients.db.read(
                'SELECT `id` FROM `group` WHERE `uid` = ?',
                [groupUid],
            );
            await server.stores.group.addUsers(groupUid, [member.username]);

            const permission = `zztest:lag-${uuidv4()}:ii:read`;
            await server.stores.permission.setFlatUserPerm(
                issuer.id,
                permission,
                {
                    permission,
                    deleted: false,
                    issuer_user_id: issuer.id,
                } as never,
            );
            await server.clients.db.write(
                'INSERT INTO `user_to_group_permissions` ' +
                    '(`user_id`, `group_id`, `permission`, `extra`) VALUES (?, ?, ?, ?)',
                [issuer.id, group.id, permission, '{}'],
            );
            expect(await permService.check(memberActor, permission)).toBe(true);

            await server.stores.permission.deleteUserGroupPerm(
                Number(group.id),
                issuer.id,
                permission,
            );
            await permService.bumpPermissionCacheForUsernames([
                member.username,
            ]);

            // The replica still returns the row; the primary has deleted it.
            const db = server.clients.db;
            const primaryRead = db.read.bind(db);
            const pread = vi
                .spyOn(db, 'pread')
                .mockImplementation((sql, params) => primaryRead(sql, params));
            const read = vi
                .spyOn(db, 'read')
                .mockImplementation(async (sql, params) =>
                    String(sql).includes('user_to_group_permissions')
                        ? [
                              {
                                  permission,
                                  user_id: issuer.id,
                                  group_id: group.id,
                                  extra: '{}',
                              },
                          ]
                        : primaryRead(sql, params),
                );
            try {
                expect(await permService.check(memberActor, permission)).toBe(
                    false,
                );
            } finally {
                read.mockRestore();
                pread.mockRestore();
            }
        });
    });

    describe('app-under-user grants', () => {
        it('gives every app the default implicit driver permissions', async () => {
            const { row, actor } = await makeGroupedUser();
            const app = await makeApp(row.id);
            const appActor: Actor = makeActor({
                user: actor.user,
                app: { uid: app.uid, id: app.id },
            });
            expect(
                await permService.check(appActor, 'driver:puter-kvstore'),
            ).toBe(true);
            // Not in the implicit set, and no row grants it.
            expect(
                await permService.check(
                    appActor,
                    `driver:puter-analytics:record`,
                ),
            ).toBe(false);
        });

        it('gives a built-in app its extra hardcoded permissions', async () => {
            const { actor } = await makeGroupedUser();
            const appActor: Actor = makeActor({
                user: actor.user,
                // dev-center, from the builtin-apps bucket.
                app: { uid: 'app-240a43f4-43b1-49bc-b9fc-c8ae719dab77', id: 1 },
            });
            expect(
                await permService.check(
                    appActor,
                    'driver:puter-analytics:record',
                ),
            ).toBe(true);
        });

        it('scans the user for an app only when an option is implied for it', async () => {
            const { row, actor } = await makeGroupedUser();
            const app = await makeApp(row.id);
            const appActor: Actor = makeActor({
                user: actor.user,
                app: { uid: app.uid, id: app.id },
            });
            const scan = vi.spyOn(permService, 'scan');
            const userScans = () =>
                scan.mock.calls.filter(
                    ([scanned]) => !scanned.app && !scanned.accessToken,
                ).length;
            const scanAsApp = (permission: string) =>
                permService.scan(appActor, permission, undefined, {
                    noCache: true,
                });
            try {
                expect(
                    await scanAsApp(`zztest:none-${uuidv4()}:ii:read`),
                ).not.toContainEqual(
                    expect.objectContaining({ source: 'user-app-implied' }),
                );
                expect(userScans()).toBe(0);

                expect(await scanAsApp('driver:puter-kvstore')).toContainEqual(
                    expect.objectContaining({
                        source: 'user-app-implied',
                        has_terminal: true,
                    }),
                );
                expect(userScans()).toBeGreaterThan(0);
            } finally {
                scan.mockRestore();
            }
        });

        it('resolves a user-to-app grant, and stops once revoked', async () => {
            const { row, actor } = await makeGroupedUser();
            const app = await makeApp(row.id);
            const appActor: Actor = makeActor({
                user: actor.user,
                app: { uid: app.uid, id: app.id },
            });
            const permission = `zztest:u2a-${uuidv4()}:ii:read`;
            // The user must hold it for the app's delegation to terminate.
            await server.stores.permission.setFlatUserPerm(row.id, permission, {
                permission,
                deleted: false,
                issuer_user_id: row.id,
            } as never);

            expect(await permService.check(appActor, permission)).toBe(false);

            await runWithContext({ actor }, () =>
                permService.grantUserAppPermission(actor, app.uid, permission),
            );
            expect(await permService.check(appActor, permission)).toBe(true);

            await runWithContext({ actor }, () =>
                permService.revokeUserAppPermission(actor, app.uid, permission),
            );
            expect(await permService.check(appActor, permission)).toBe(false);
        });

        it('rejects a grant whose rewritten permission exceeds the column width', async () => {
            const { row, actor } = await makeGroupedUser();
            const app = await makeApp(row.id);
            await expect(
                runWithContext({ actor }, () =>
                    permService.grantUserAppPermission(
                        actor,
                        app.uid,
                        `zztest:${'x'.repeat(300)}:ii:read`,
                    ),
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('resolves a dev-to-app grant for any user running that app', async () => {
            const { row: developer, actor: devActor } = await makeGroupedUser();
            const { actor: visitor } = await makeGroupedUser();
            const app = await makeApp(developer.id);
            const permission = `zztest:d2a-${uuidv4()}:ii:read`;
            for (const p of [permission, `manage:${permission}`]) {
                await server.stores.permission.setFlatUserPerm(
                    developer.id,
                    p,
                    {
                        permission: p,
                        deleted: false,
                        issuer_user_id: developer.id,
                    } as never,
                );
            }

            const visitorAppActor: Actor = makeActor({
                user: visitor.user,
                app: { uid: app.uid, id: app.id },
            });
            // A dev-app grant is issued by the developer, not the visitor, so
            // it is not generation-linked to the visitor's cache — readings
            // only lapse with the scan-cache TTL. Read past the cache so the
            // assertions are about the rule, not the TTL.
            const live = { noCache: true };
            expect(
                await permService.check(visitorAppActor, permission, live),
            ).toBe(false);

            await runWithContext({ actor: devActor }, () =>
                permService.grantDevAppPermission(
                    devActor,
                    app.uid,
                    permission,
                ),
            );
            expect(
                await permService.check(visitorAppActor, permission, live),
            ).toBe(true);

            await runWithContext({ actor: devActor }, () =>
                permService.revokeDevAppPermission(
                    devActor,
                    app.uid,
                    permission,
                ),
            );
            expect(
                await permService.check(visitorAppActor, permission, live),
            ).toBe(false);
        });

        it('revokeDevAppAll clears every dev grant on the app', async () => {
            const { row: developer, actor: devActor } = await makeGroupedUser();
            const app = await makeApp(developer.id);
            const permission = `zztest:d2aall-${uuidv4()}:ii:read`;
            for (const p of [permission, `manage:${permission}`]) {
                await server.stores.permission.setFlatUserPerm(
                    developer.id,
                    p,
                    {
                        permission: p,
                        deleted: false,
                        issuer_user_id: developer.id,
                    } as never,
                );
            }
            await runWithContext({ actor: devActor }, () =>
                permService.grantDevAppPermission(
                    devActor,
                    app.uid,
                    permission,
                ),
            );
            await permService.revokeDevAppAll(devActor, app.uid);

            const rows = (await server.clients.db.read(
                'SELECT 1 FROM `dev_to_app_permissions` WHERE `app_id` = ?',
                [app.id],
            )) as unknown[];
            expect(rows).toHaveLength(0);
        });
    });

    describe('access tokens', () => {
        const permissionFor = async (holderId: number, permission: string) =>
            server.stores.permission.setFlatUserPerm(holderId, permission, {
                permission,
                deleted: false,
                issuer_user_id: holderId,
            } as never);

        const scopedToken = (issuer: Actor, uid: string): Actor => ({
            user: issuer.user,
            accessToken: { uid, issuer, authorized: null, fullAccess: false },
        });

        it('a scoped token with no row of its own resolves nothing', async () => {
            const { row, actor } = await makeGroupedUser();
            const permission = `zztest:tok-${uuidv4()}:ii:read`;
            await permissionFor(row.id, permission);

            expect(
                await permService.check(
                    scopedToken(actor, `tok-${uuidv4()}`),
                    permission,
                ),
            ).toBe(false);
        });

        it('a scoped token does not inherit the default user permissions', async () => {
            // The floor applies to user actors only. A token must still carry
            // its own row, or a scoped token would silently widen to every
            // driver the moment its issuer held the `driver` root.
            const { actor } = await makeGroupedUser();
            expect(await permService.check(actor, 'driver:puter-kvstore')).toBe(
                true,
            );
            expect(
                await permService.check(
                    scopedToken(actor, `tok-${uuidv4()}`),
                    'driver:puter-kvstore',
                ),
            ).toBe(false);
        });

        it('a scoped token resolves a permission it carries and its issuer holds', async () => {
            const { row, actor } = await makeGroupedUser();
            const permission = `zztest:tok-${uuidv4()}:ii:read`;
            await permissionFor(row.id, permission);
            const tokenUid = `tok-${uuidv4()}`;
            await server.clients.db.write(
                'INSERT INTO `access_token_permissions` (`token_uid`, `permission`, `extra`) VALUES (?, ?, ?)',
                [tokenUid, permission, '{}'],
            );

            expect(
                await permService.check(
                    scopedToken(actor, tokenUid),
                    permission,
                ),
            ).toBe(true);
        });

        it('a scoped token scan reads the token grant list once for every option', async () => {
            const { row, actor } = await makeGroupedUser();
            const permission = `zztest:tok-${uuidv4()}:ii:read`;
            await permissionFor(row.id, permission);
            const tokenUid = `tok-${uuidv4()}`;
            await server.clients.db.write(
                'INSERT INTO `access_token_permissions` (`token_uid`, `permission`, `extra`) VALUES (?, ?, ?)',
                [tokenUid, permission, '{}'],
            );

            const list = vi.spyOn(
                server.stores.permission,
                'listAccessTokenPerms',
            );
            try {
                expect(
                    await permService.check(
                        scopedToken(actor, tokenUid),
                        [
                            `zztest:tok-${uuidv4()}:ii:read`,
                            `zztest:tok-${uuidv4()}:ii:read`,
                            permission,
                        ],
                        { noCache: true },
                    ),
                ).toBe(true);
                expect(
                    list.mock.calls.filter(([uid]) => uid === tokenUid),
                ).toHaveLength(1);
            } finally {
                list.mockRestore();
            }
        });

        it('a scoped token cannot exceed its issuer even with a row of its own', async () => {
            const { actor } = await makeGroupedUser();
            const permission = `zztest:tok-${uuidv4()}:ii:read`;
            const tokenUid = `tok-${uuidv4()}`;
            await server.clients.db.write(
                'INSERT INTO `access_token_permissions` (`token_uid`, `permission`, `extra`) VALUES (?, ?, ?)',
                [tokenUid, permission, '{}'],
            );

            // The issuer never held it, so the delegation chain has no
            // terminal and the token resolves nothing.
            expect(
                await permService.check(
                    scopedToken(actor, tokenUid),
                    permission,
                ),
            ).toBe(false);
        });

        it('answers default grants for full-access tokens without reading the scan cache', async () => {
            const { actor } = await makeGroupedUser();
            const token: Actor = {
                user: actor.user,
                accessToken: {
                    uid: `tok-${uuidv4()}`,
                    issuer: actor,
                    authorized: null,
                    fullAccess: true,
                },
            };
            const get = vi.spyOn(server.clients.redis, 'get');
            try {
                expect(
                    await permService.check(
                        token,
                        'service:puter-kvstore:ii:puter-kvstore',
                    ),
                ).toBe(true);
                expect(get).not.toHaveBeenCalled();
            } finally {
                get.mockRestore();
            }
        });

        it('a full-access token resolves anything its issuer holds, and nothing more', async () => {
            const { row, actor } = await makeGroupedUser();
            const held = `zztest:full-${uuidv4()}:ii:read`;
            const notHeld = `zztest:full-${uuidv4()}:ii:read`;
            await permissionFor(row.id, held);

            const tokenActor: Actor = {
                user: actor.user,
                accessToken: {
                    uid: `tok-${uuidv4()}`,
                    issuer: actor,
                    authorized: null,
                    fullAccess: true,
                },
            };
            expect(await permService.check(tokenActor, held)).toBe(true);
            expect(await permService.check(tokenActor, notHeld)).toBe(false);
        });

        it('folds the authorized actor into the cache key so its bumps land', async () => {
            const { row, actor } = await makeGroupedUser();
            const { actor: authorized } = await makeGroupedUser();
            const permission = `zztest:auth-${uuidv4()}:ii:read`;
            const tokenActor: Actor = {
                user: actor.user,
                accessToken: {
                    uid: `tok-${uuidv4()}`,
                    issuer: actor,
                    authorized,
                    fullAccess: true,
                },
            };

            expect(await permService.check(tokenActor, permission)).toBe(false);
            await permissionFor(row.id, permission);
            // A grant to the issuer bumps the issuer's generation, which the
            // token's composite cache tag includes.
            await permService.bumpPermissionCacheForUsernames([row.username]);
            expect(await permService.check(tokenActor, permission)).toBe(true);
        });
    });

    describe('user-to-user delegation', () => {
        it('does not loop when two users have granted each other', async () => {
            const { row: a, actor: actorA } = await makeGroupedUser();
            const { row: b, actor: actorB } = await makeGroupedUser();
            const permission = `zztest:cycle-${uuidv4()}:ii:read`;

            // Reciprocal linked rows, with neither holding a terminal grant.
            await server.stores.permission.upsertUserUserPerm(
                a.id,
                b.id,
                permission,
                {},
            );
            await server.stores.permission.upsertUserUserPerm(
                b.id,
                a.id,
                permission,
                {},
            );

            expect(
                await permService.check(actorA, permission, { noCache: true }),
            ).toBe(false);
            expect(
                await permService.check(actorB, permission, { noCache: true }),
            ).toBe(false);
        });

        it('treats a tombstoned flat entry as no grant at all', async () => {
            const { row, actor } = await makeGroupedUser();
            const permission = `zztest:tomb-${uuidv4()}:ii:read`;
            await server.stores.permission.setFlatUserPerm(row.id, permission, {
                permission,
                deleted: true,
                issuer_user_id: row.id,
            } as never);
            expect(
                await permService.validateUserPerms({
                    actor,
                    permissions: [permission],
                }),
            ).toEqual([]);
            expect(await permService.check(actor, permission)).toBe(false);
        });

        // The traversal used to run beside the flat read with nobody awaiting it.
        it('answers a flat hit without running the linked traversal', async () => {
            const { row, actor } = await makeGroupedUser();
            const permission = `zztest:flat-${uuidv4()}:ii:read`;
            await server.stores.permission.setFlatUserPerm(row.id, permission, {
                permission,
                deleted: false,
                issuer_user_id: row.id,
            } as never);

            const linked = vi
                .spyOn(server.stores.permission, 'readLinkedUserUserPerms')
                .mockRejectedValue(new Error('db wobble'));
            try {
                const reading = await permService.validateUserPerms({
                    actor,
                    permissions: [permission],
                });
                expect(reading).toHaveLength(1);
                expect(reading[0]).toMatchObject({ permission });
                expect(linked).not.toHaveBeenCalled();
            } finally {
                linked.mockRestore();
            }
        });

        it('returns nothing for an actor with no user id', async () => {
            expect(
                await permService.validateUserPerms({
                    actor: { user: {} },
                    permissions: ['zztest:x:ii:read'],
                }),
            ).toEqual([]);
        });
    });

    describe('rules registered at runtime', () => {
        it('records the rewrite in the reading it returns', async () => {
            const { actor } = await makeLooseUser();
            const from = `alias-${uuidv4()}`;
            permService.registerRewriter({
                id: 'test-alias',
                matches: (p) => p === from,
                rewrite: async () => 'zztest:rewritten:ii:read',
            });
            const reading = await permService.scan(actor, from, undefined, {
                noCache: true,
            });
            expect(reading).toContainEqual({
                $: 'rewrite',
                from,
                to: 'zztest:rewritten:ii:read',
            });
        });

        it('a shortcut implicator wins immediately and suppresses the scanners', async () => {
            const { actor } = await makeLooseUser();
            const permission = `shortcut-${uuidv4()}:go`;
            let nonShortcutRan = false;
            permService.registerImplicator({
                id: 'test-shortcut',
                shortcut: true,
                matches: (p) => p.startsWith(permission.split(':')[0]),
                check: async () => ({ why: 'shortcut' }),
            });
            permService.registerImplicator({
                id: 'test-non-shortcut',
                matches: (p) => p.startsWith(permission.split(':')[0]),
                check: async () => {
                    nonShortcutRan = true;
                    return undefined;
                },
            });

            const reading = await permService.scan(
                actor,
                permission,
                undefined,
                { noCache: true },
            );
            expect(reading.find((n) => n.by === 'test-shortcut')).toMatchObject(
                {
                    $: 'option',
                    source: 'implied',
                    data: { why: 'shortcut' },
                },
            );
            expect(nonShortcutRan).toBe(false);
        });

        it('asks each rule about an option once, however many requested options explode into it', async () => {
            const { actor } = await makeLooseUser();
            const root = `zzdup${uuidv4().replaceAll('-', '')}`;
            const asked = { shortcut: [] as string[], plain: [] as string[] };
            permService.registerImplicator({
                id: 'test-dup-shortcut',
                shortcut: true,
                matches: (p) => p.startsWith(root),
                check: async ({ permission }) => {
                    asked.shortcut.push(permission);
                    return undefined;
                },
            });
            permService.registerImplicator({
                id: 'test-dup-plain',
                matches: (p) => p.startsWith(root),
                check: async ({ permission }) => {
                    asked.plain.push(permission);
                    return permission === `${root}:a` ? {} : undefined;
                },
            });

            // Both options share the parents `${root}:a` and `${root}`.
            expect(
                await permService.check(actor, [`${root}:a:b`, `${root}:a`], {
                    noCache: true,
                }),
            ).toBe(true);
            const firstSeen = [`${root}:a:b`, `${root}:a`, root];
            expect(asked.shortcut).toEqual(firstSeen);
            expect(asked.plain).toEqual(firstSeen);
        });

        it('a non-shortcut implicator contributes an option alongside the scanners', async () => {
            const { actor } = await makeLooseUser();
            const permission = `plain-${uuidv4()}:go`;
            permService.registerImplicator({
                id: 'test-plain',
                matches: (p) => p === permission,
                check: async ({ actor: a }) =>
                    a.user?.username ? { holder: a.user.username } : undefined,
            });
            expect(
                await permService.check(actor, permission, { noCache: true }),
            ).toBe(true);
        });
    });

    describe('scan caching', () => {
        it('serves a repeat scan from cache and re-derives with noCache', async () => {
            const { row, actor } = await makeLooseUser();
            const permission = `zztest:cache-${uuidv4()}:ii:read`;

            expect(await permService.check(actor, permission)).toBe(false);

            // Write the grant straight to the flat store, bypassing the
            // generation bump a real grant would do.
            await server.stores.permission.setFlatUserPerm(row.id, permission, {
                permission,
                deleted: false,
                issuer_user_id: row.id,
            } as never);

            // The cached "denied" reading is still served...
            expect(await permService.check(actor, permission)).toBe(false);
            // ...until the caller opts out of the cache.
            expect(
                await permService.check(actor, permission, { noCache: true }),
            ).toBe(true);
        });

        it('checkMany answers from the batch cache on the second call', async () => {
            const { row, actor } = await makeLooseUser();
            const granted = `zztest:many-${uuidv4()}:ii:read`;
            const denied = `zztest:many-${uuidv4()}:ii:read`;
            await server.stores.permission.setFlatUserPerm(row.id, granted, {
                permission: granted,
                deleted: false,
                issuer_user_id: row.id,
            } as never);

            const first = await permService.checkMany(actor, [
                granted,
                denied,
                granted,
            ]);
            expect(first).toEqual(
                new Map([
                    [granted, true],
                    [denied, false],
                ]),
            );

            const spy = vi.spyOn(permService, 'check');
            try {
                const second = await permService.checkMany(actor, [
                    granted,
                    denied,
                ]);
                expect(second).toEqual(first);
                // Everything came from the cache — no per-permission scan.
                expect(spy).not.toHaveBeenCalled();
            } finally {
                spy.mockRestore();
            }
        });

        it('checkMany reports false for a permission whose evaluation throws', async () => {
            const { actor } = await makeLooseUser();
            const permission = `zztest:boom-${uuidv4()}:ii:read`;
            const spy = vi
                .spyOn(permService, 'check')
                .mockRejectedValue(new Error('scan exploded'));
            try {
                expect(
                    await permService.checkMany(actor, [permission]),
                ).toEqual(new Map([[permission, false]]));
            } finally {
                spy.mockRestore();
            }
        });

        it('checkMany does not cache the answer of a check that threw', async () => {
            const { row, actor } = await makeLooseUser();
            const permission = `zztest:flaky-${uuidv4()}:ii:read`;
            await server.stores.permission.setFlatUserPerm(row.id, permission, {
                permission,
                deleted: false,
                issuer_user_id: row.id,
            } as never);

            const spy = vi
                .spyOn(permService, 'check')
                .mockRejectedValueOnce(new Error('store unavailable'));
            try {
                expect(
                    await permService.checkMany(actor, [permission]),
                ).toEqual(new Map([[permission, false]]));
                // Once the failure clears, the grant is seen.
                expect(
                    await permService.checkMany(actor, [permission]),
                ).toEqual(new Map([[permission, true]]));
            } finally {
                spy.mockRestore();
            }
        });

        it('checkMany drops empty permission strings', async () => {
            const { actor } = await makeLooseUser();
            expect(await permService.checkMany(actor, ['', ''])).toEqual(
                new Map(),
            );
        });
    });

    describe('issuer queries', () => {
        it('lists what an issuer granted a holder under several prefixes', async () => {
            const { row: issuer, actor: issuerActor } = await makeGroupedUser();
            const { row: holder, actor: holderActor } = await makeGroupedUser();
            const prefix = `zztest:iss-${uuidv4()}`;
            const other = `zztest:iss-${uuidv4()}`;
            const userPerm = `${prefix}:ii:read`;
            const otherPerm = `${other}:ii:read`;

            for (const p of [userPerm, otherPerm]) {
                await server.stores.permission.setFlatUserPerm(
                    issuer.id,
                    `manage:${p}`,
                    {
                        permission: `manage:${p}`,
                        deleted: false,
                        issuer_user_id: issuer.id,
                    } as never,
                );
                await runWithContext({ actor: issuerActor }, () =>
                    permService.grantUserUserPermission(
                        issuerActor,
                        holder.username,
                        p,
                    ),
                );
            }

            expect(
                (
                    await permService.queryIssuerHolderPermissionsByPrefixes(
                        issuerActor,
                        holderActor,
                        [prefix, other],
                    )
                ).sort(),
            ).toEqual([userPerm, otherPerm].sort());
            expect(
                await permService.queryIssuerHolderPermissionsByPrefixes(
                    issuerActor,
                    holderActor,
                    [prefix],
                ),
            ).toEqual([userPerm]);
        });

        it('returns nothing for an issuer or holder that is not a user actor', async () => {
            const { actor } = await makeGroupedUser();
            expect(
                await permService.queryIssuerHolderPermissionsByPrefixes(
                    { user: {} },
                    actor,
                    ['fs:'],
                ),
            ).toEqual([]);
        });
    });
});

describe('PermissionService — default user permissions vs. group config', () => {
    /** A user with no group membership, on an arbitrary server. */
    const makeLooseActor = async (srv: PuterServer): Promise<Actor> => {
        const username = `pdg${Math.random().toString(36).slice(2, 10)}`;
        const u = await srv.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
            requires_email_confirmation: false,
        });
        return {
            user: {
                id: u.id,
                uuid: u.uuid,
                username: u.username,
                email: u.email ?? null,
            },
        };
    };

    it('grants the default permissions with no default group configured', async () => {
        // Self-hosted deployments may run without default groups. The floor
        // is not group-derived, so it applies regardless — a deployment that
        // clears both no longer has every driver call fail closed.
        const bare = await setupFreshServer({
            default_user_group: '',
            default_temp_group: '',
        } as never);
        try {
            const perms = bare.services
                .permission as unknown as PermissionService;
            const actor = await makeLooseActor(bare);
            expect(await perms.check(actor, 'driver:puter-kvstore')).toBe(true);
            expect(
                await perms.check(
                    actor,
                    'service:puter-kvstore:ii:puter-kvstore',
                ),
            ).toBe(true);
            // Still only the roots the floor names.
            expect(await perms.check(actor, 'local-terminal:access')).toBe(
                false,
            );
        } finally {
            await bare.shutdown();
        }
    }, 60_000);
});
