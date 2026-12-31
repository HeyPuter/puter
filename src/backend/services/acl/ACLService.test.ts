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
import type { Actor } from '../../core/actor.js';
import { SYSTEM_ACTOR_UUID, makeActor } from '../../core/actor.js';
import { runWithContext } from '../../core/context.js';
import type { PuterServer } from '../../server.js';
import {
    createTestUser,
    lagReadReplica,
    setupTestServer,
} from '../../testUtil.js';
import { MANAGE_PERM_PREFIX } from '../permission/consts.js';
import {
    ACLService,
    aclRefusal,
    FS_ROUTE_REFUSAL,
    type ResourceDescriptor,
} from './ACLService.js';

// -- Test scaffolding -------------------------------------------------

const ISSUER_USER = { uuid: 'u-issuer', id: 1, username: 'issuer' };

/** Plain user actor — the entity that mints (and bounds) access tokens. */
const issuerActor: Actor = { user: ISSUER_USER };

/** A user-issued full-access ("personal access token") actor. */
function fullAccessTokenActor(): Actor {
    return {
        user: ISSUER_USER,
        accessToken: {
            uid: 'tok-full',
            issuer: issuerActor,
            authorized: null,
            fullAccess: true,
        },
    };
}

/** A scoped (non-full-access) access-token actor issued by the same user. */
function scopedTokenActor(): Actor {
    return {
        user: ISSUER_USER,
        accessToken: {
            uid: 'tok-scoped',
            issuer: issuerActor,
            authorized: null,
            fullAccess: false,
        },
    };
}

/**
 * Build a ResourceDescriptor whose ancestor chain is derived from the path
 * (resource first, down to the direct child of root) with deterministic uids.
 */
function resource(path: string): ResourceDescriptor {
    const parts = path.slice(1).split('/');
    const ancestors = parts.map((_, i) => {
        const p = '/' + parts.slice(0, parts.length - i).join('/');
        return { uid: `uid:${p}`, path: p };
    });
    return { path, resolveAncestors: async () => ancestors };
}

function makeService() {
    const stores = {
        permission: {
            // Default: token carries no explicit fs grant rows.
            hasAnyAccessTokenPerm: vi.fn().mockResolvedValue(false),
            // Default: the user granted the app nothing.
            readUserAppPerms: vi.fn().mockResolvedValue([]),
        },
        user: {
            getByUsername: vi.fn().mockResolvedValue(null),
            getById: vi.fn().mockResolvedValue(null),
        },
        share: {
            // Default: no node on the chain is open to anyone with the link.
            listAnyoneReaching: vi.fn().mockResolvedValue([]),
        },
        app: {
            // Default: no app row behind any AppData folder.
            getByUids: vi.fn().mockResolvedValue(new Map()),
        },
    };
    const services = {
        permission: {
            // Default: issuer holds no scanned (shared/granted) permission.
            scan: vi.fn().mockResolvedValue([]),
        },
        metering: {
            getActorSubscription: vi
                .fn()
                .mockResolvedValue({ id: 'user_free' }),
        },
    };
    const config = { enable_public_folders: false };
    const args = [
        config,
        {},
        stores,
        services,
    ] as unknown as ConstructorParameters<typeof ACLService>;
    const service = new ACLService(...args);
    return { service, stores, services };
}

// -- Full-access tokens ----------------------------------------------

describe('ACLService.check — full-access tokens', () => {
    it("grants write to the issuing user's own home dir", async () => {
        const { service, stores, services } = makeService();

        const allowed = await service.check(
            fullAccessTokenActor(),
            resource('/issuer/projects'),
            'write',
        );

        expect(allowed).toBe(true);
        // The grant comes from the fullAccess short-circuit (bounded by the
        // issuer check), NOT from per-token permission rows or a scan.
        expect(stores.permission.hasAnyAccessTokenPerm).not.toHaveBeenCalled();
        expect(services.permission.scan).not.toHaveBeenCalled();
    });

    it('denies a path the issuing user cannot reach (no leak)', async () => {
        const { service } = makeService();

        // Another user's home: issuer has no home short-circuit and no
        // scanned permission (scan defaults to []), so the issuer check at
        // the top of the access-token branch fails and the token is denied.
        const allowed = await service.check(
            fullAccessTokenActor(),
            resource('/victim/secrets'),
            'write',
        );

        expect(allowed).toBe(false);
    });

    it('inherits a path explicitly shared with the issuing user', async () => {
        const { service, services } = makeService();
        // Issuer holds a scanned grant on the shared resource.
        services.permission.scan.mockResolvedValue([{ $: 'option', key: 'k' }]);

        const allowed = await service.check(
            fullAccessTokenActor(),
            resource('/other/Shared'),
            'write',
        );

        expect(allowed).toBe(true);
    });

    it('cannot exceed the issuer: denied even with a token perm row when the issuer lacks access', async () => {
        const { service, stores } = makeService();
        // Even if the token row claims the grant, the issuer gate runs first.
        stores.permission.hasAnyAccessTokenPerm.mockResolvedValue(true);

        const allowed = await service.check(
            fullAccessTokenActor(),
            resource('/victim/secrets'),
            'write',
        );

        expect(allowed).toBe(false);
    });
});

// -- Scoped tokens are unaffected by the full-access change ------------

describe('ACLService.check — scoped tokens (regression)', () => {
    it("denies the issuer's own home without an explicit token grant", async () => {
        const { service, stores } = makeService();

        // Issuer passes its own home short-circuit, but a scoped token must
        // still carry an explicit fs permission row — it does not inherit
        // the owner short-circuit the way a full-access token does.
        const allowed = await service.check(
            scopedTokenActor(),
            resource('/issuer/projects'),
            'write',
        );

        expect(allowed).toBe(false);
        expect(stores.permission.hasAnyAccessTokenPerm).toHaveBeenCalled();
    });

    it('grants when the token carries an explicit fs permission row', async () => {
        const { service, stores } = makeService();
        stores.permission.hasAnyAccessTokenPerm.mockResolvedValue(true);

        const allowed = await service.check(
            scopedTokenActor(),
            resource('/issuer/projects'),
            'write',
        );

        expect(allowed).toBe(true);
    });

    it('reads the token grants once for the whole ancestor chain', async () => {
        const { service, stores } = makeService();

        await service.check(
            scopedTokenActor(),
            resource('/issuer/a/b/c.txt'),
            'read',
        );

        expect(stores.permission.hasAnyAccessTokenPerm).toHaveBeenCalledTimes(
            1,
        );
        const [, asked] =
            stores.permission.hasAnyAccessTokenPerm.mock.calls[0]!;
        // Four nodes, each answered by read, write or manage.
        expect(asked).toHaveLength(12);
        expect(asked).toContain('fs:uid\\C/issuer/a/b/c.txt:read');
        expect(asked).toContain('manage:fs:uid\\C/issuer');
    });
});

// -- System actor ------------------------------------------------------

describe('ACLService.check — system actor', () => {
    it('is allowed everything, without consulting the stores', async () => {
        const { service, stores, services } = makeService();
        const allowed = await service.check(
            {
                user: { uuid: SYSTEM_ACTOR_UUID, username: 'system' },
                system: true,
            },
            resource('/victim/secrets'),
            'write',
        );
        expect(allowed).toBe(true);
        expect(stores.permission.hasAnyAccessTokenPerm).not.toHaveBeenCalled();
        expect(services.permission.scan).not.toHaveBeenCalled();
    });
});

// -- Root ---------------------------------------------------------------

describe('ACLService.check — root', () => {
    it.each(['see', 'list', 'read'] as const)(
        'allows %s on root for any user',
        async (mode) => {
            const { service } = makeService();
            expect(await service.check(issuerActor, resource('/'), mode)).toBe(
                true,
            );
        },
    );

    it('refuses write and manage on root', async () => {
        const { service } = makeService();
        expect(await service.check(issuerActor, resource('/'), 'write')).toBe(
            false,
        );
        expect(
            await service.check(issuerActor, resource('/'), MANAGE_PERM_PREFIX),
        ).toBe(false);
    });
});

// -- Owner short-circuit ------------------------------------------------

describe('ACLService.check — the owner of a home directory', () => {
    it('allows the home directory itself and anything beneath it', async () => {
        const { service, services } = makeService();
        expect(
            await service.check(issuerActor, resource('/issuer'), 'write'),
        ).toBe(true);
        expect(
            await service.check(
                issuerActor,
                resource('/issuer/a/b/c'),
                MANAGE_PERM_PREFIX,
            ),
        ).toBe(true);
        expect(services.permission.scan).not.toHaveBeenCalled();
    });

    it('does not extend to a sibling whose name merely shares the prefix', async () => {
        const { service } = makeService();
        // `/issuer2` starts with `/issuer` as a *string* but is a different
        // user's home — the check must compare path segments, not prefixes.
        expect(
            await service.check(issuerActor, resource('/issuer2'), 'read'),
        ).toBe(false);
    });

    it("falls through to the permission scan for another user's tree", async () => {
        const { service, services } = makeService();
        expect(
            await service.check(issuerActor, resource('/victim/x'), 'read'),
        ).toBe(false);
        expect(services.permission.scan).toHaveBeenCalled();
    });
});

// -- App actors ---------------------------------------------------------

const appActor = (username: string, appUid = 'app-1'): Actor =>
    makeActor({
        user: { uuid: `u-${username}`, id: 9, username },
        app: { uid: appUid, id: 9 },
    });

describe('ACLService.check — app-under-user', () => {
    it('reaches its own AppData directory under its own user without a grant', async () => {
        const { service, services } = makeService();
        const actor = appActor('issuer');
        expect(
            await service.check(
                actor,
                resource('/issuer/AppData/app-1/state.json'),
                'write',
            ),
        ).toBe(true);
        expect(services.permission.scan).not.toHaveBeenCalled();
    });

    it("cannot reach a different app's AppData under the same user", async () => {
        const { service } = makeService();
        expect(
            await service.check(
                appActor('issuer'),
                resource('/issuer/AppData/app-2/state.json'),
                'read',
            ),
        ).toBe(false);
    });

    it('is bounded by its user: denied wherever the user has no access', async () => {
        const { service, services } = makeService();
        // Underlying user has nothing on /victim, so the app can't either.
        expect(
            await service.check(
                appActor('issuer'),
                resource('/victim/AppData/app-1/x'),
                'read',
            ),
        ).toBe(false);
        expect(services.permission.scan).toHaveBeenCalled();
    });

    it('reaches its AppData under another user once that user has access', async () => {
        const { service, services } = makeService();
        // The user-level check passes (the directory was shared), which is
        // exactly the condition the shared-appdata rule keys on.
        services.permission.scan.mockResolvedValue([{ $: 'option', key: 'k' }]);
        expect(
            await service.check(
                appActor('issuer'),
                resource('/other/AppData/app-1/x'),
                'write',
            ),
        ).toBe(true);
    });

    it('inherits a plain shared folder from its user (not the appdata rule)', async () => {
        const { service, services } = makeService();
        services.permission.scan.mockResolvedValue([{ $: 'option', key: 'k' }]);
        expect(
            await service.check(
                appActor('issuer'),
                resource('/other/Shared/doc.txt'),
                'read',
            ),
        ).toBe(true);
    });

    it("is refused an opted-out app's AppData whatever it was granted", async () => {
        const { service, stores, services } = makeService();
        services.permission.scan.mockResolvedValue([{ $: 'option', key: 'k' }]);
        const closed = `app-${uuidv4()}`;
        stores.app.getByUids.mockImplementation(async (uids: string[]) =>
            uids.includes(closed)
                ? new Map([
                      [
                          closed,
                          { uid: closed, metadata: { share_app_data: false } },
                      ],
                  ])
                : new Map(),
        );
        // Asked in another case; the stored chain names the real folder.
        const asked: ResourceDescriptor = {
            path: `/issuer/appdata/${closed.toUpperCase()}/state.json`,
            resolveAncestors: async () => [
                {
                    uid: 'uid:file',
                    path: `/issuer/AppData/${closed}/state.json`,
                },
                { uid: 'uid:root', path: `/issuer/AppData/${closed}` },
                { uid: 'uid:appdata', path: '/issuer/AppData' },
                { uid: 'uid:home', path: '/issuer' },
            ],
        };
        expect(await service.check(appActor('issuer'), asked, 'read')).toBe(
            false,
        );
        expect(stores.app.getByUids).toHaveBeenCalledWith(
            expect.arrayContaining([closed]),
        );
    });

    it('looks up no app for an AppData folder not named like one', async () => {
        const { service, stores, services } = makeService();
        services.permission.scan.mockResolvedValue([{ $: 'option', key: 'k' }]);
        for (const name of ['日本', 'notes', 'app-2']) {
            expect(
                await service.check(
                    appActor('issuer'),
                    resource(`/issuer/AppData/${name}/x`),
                    'read',
                ),
            ).toBe(true);
        }
        expect(stores.app.getByUids).not.toHaveBeenCalled();
    });

    it("does not get its user's home short-circuit", async () => {
        const { service, services } = makeService();
        // The app's user owns /issuer, so the recursive user check passes,
        // but the app itself still needs a scanned grant outside AppData.
        expect(
            await service.check(
                appActor('issuer'),
                resource('/issuer/Documents/notes.txt'),
                'read',
            ),
        ).toBe(false);
        expect(services.permission.scan).toHaveBeenCalled();
    });
});

// -- Public folders -----------------------------------------------------

describe('ACLService.check — public folders', () => {
    const publicService = () => {
        const made = makeService();
        (
            made.service as unknown as {
                config: { enable_public_folders: boolean };
            }
        ).config.enable_public_folders = true;
        return made;
    };

    it('opens /<user>/Public to a stranger when the owner confirmed their email', async () => {
        const { service, stores } = publicService();
        stores.user.getByUsername.mockResolvedValue({
            username: 'owner',
            email_confirmed: true,
        });
        expect(
            await service.check(
                issuerActor,
                resource('/owner/Public/index.html'),
                'read',
            ),
        ).toBe(true);
    });

    it('leaves Public reach out when asked for the actor’s own', async () => {
        const { service, stores } = publicService();
        stores.user.getByUsername.mockResolvedValue({
            username: 'owner',
            email_confirmed: true,
        });
        const asked = resource('/owner/Public/index.html');
        expect(await service.check(appActor('issuer'), asked, 'read')).toBe(
            true,
        );
        expect(
            await service.check(appActor('issuer'), asked, 'read', {
                publicFolders: false,
            }),
        ).toBe(false);
    });

    it('opens it for the admin account even without a confirmed email', async () => {
        const { service, stores } = publicService();
        stores.user.getByUsername.mockResolvedValue({
            username: 'admin',
            email_confirmed: false,
        });
        expect(
            await service.check(
                issuerActor,
                resource('/admin/Public/index.html'),
                'list',
            ),
        ).toBe(true);
    });

    const seatOwner = (
        stores: ReturnType<typeof makeService>['stores'],
        policy: () => Promise<unknown>,
    ) => {
        stores.user.getByUsername.mockResolvedValue({
            id: 42,
            username: 'owner',
            email_confirmed: true,
        });
        const standingOf = vi.fn(async (id: number) => ({
            seat: id === 42 ? { user_id: id, team_uid: 'team-1' } : null,
            requires2fa: false,
        }));
        Object.assign(stores, {
            team: { standingOf },
            teamPolicies: { enabled: true, effectiveFor: policy },
        });
        return standingOf;
    };

    it.each([
        ['on', true, true],
        ['on', false, false],
        ['team', true, false],
        ['off', true, false],
    ])(
        'of a seat whose team sets sharing %s and links %s: open is %s',
        async (sharing, publicLinks, open) => {
            const { service, stores } = publicService();
            seatOwner(stores, async () => ({ sharing, publicLinks }));
            for (const mode of ['see', 'list', 'read'] as const) {
                expect(
                    await service.check(
                        issuerActor,
                        resource('/owner/Public/index.html'),
                        mode,
                    ),
                ).toBe(open);
            }
        },
    );

    it("stays closed while the owner's team policy can't be read", async () => {
        const { service, stores } = publicService();
        seatOwner(stores, () => Promise.reject(new Error('down')));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(
            await service.check(
                issuerActor,
                resource('/owner/Public/index.html'),
                'read',
            ),
        ).toBe(false);
        warn.mockRestore();
    });

    it('asks about the team only where the folder would have been open', async () => {
        const { service, stores } = publicService();
        const standingOf = seatOwner(stores, async () => ({ sharing: 'off' }));
        for (const [path, mode] of [
            ['/owner/Private/secret', 'read'],
            ['/owner/Public/index.html', 'write'],
        ] as const)
            await service.check(issuerActor, resource(path), mode);
        stores.user.getByUsername.mockResolvedValue({
            id: 42,
            username: 'owner',
            email_confirmed: false,
        });
        await service.check(
            issuerActor,
            resource('/owner/Public/index.html'),
            'read',
        );
        expect(standingOf).not.toHaveBeenCalled();
    });

    it('stays closed when the owner never confirmed their email', async () => {
        const { service, stores } = publicService();
        stores.user.getByUsername.mockResolvedValue({
            username: 'owner',
            email_confirmed: false,
        });
        expect(
            await service.check(
                issuerActor,
                resource('/owner/Public/index.html'),
                'read',
            ),
        ).toBe(false);
    });

    it('stays closed when the owner does not exist', async () => {
        const { service, stores } = publicService();
        stores.user.getByUsername.mockResolvedValue(null);
        expect(
            await service.check(
                issuerActor,
                resource('/ghost/Public/index.html'),
                'see',
            ),
        ).toBe(false);
    });

    it('never opens a public folder for writes', async () => {
        const { service, stores } = publicService();
        stores.user.getByUsername.mockResolvedValue({
            username: 'owner',
            email_confirmed: true,
        });
        expect(
            await service.check(
                issuerActor,
                resource('/owner/Public/index.html'),
                'write',
            ),
        ).toBe(false);
    });

    it('does not apply to a non-Public folder or to the home root itself', async () => {
        const { service, stores } = publicService();
        stores.user.getByUsername.mockResolvedValue({
            username: 'owner',
            email_confirmed: true,
        });
        expect(
            await service.check(
                issuerActor,
                resource('/owner/Private/secret'),
                'read',
            ),
        ).toBe(false);
        expect(
            await service.check(issuerActor, resource('/owner'), 'read'),
        ).toBe(false);
    });

    it('stays closed for a case variant that resolved a private folder', async () => {
        const { service, stores } = publicService();
        stores.user.getByUsername.mockResolvedValue({
            username: 'owner',
            email_confirmed: true,
        });
        // What MySQL hands back for `/owner/Public/...` when the owner's
        // folder is stored as `public`: the lookup collates case-insensitively.
        const variant: ResourceDescriptor = {
            path: '/owner/Public/secret.txt',
            resolveAncestors: async () => [
                { uid: 'uid:secret', path: '/owner/public/secret.txt' },
                { uid: 'uid:public', path: '/owner/public' },
                { uid: 'uid:owner', path: '/owner' },
            ],
        };
        expect(await service.check(issuerActor, variant, 'read')).toBe(false);
    });

    it('stays closed when no Public folder is stored under the path', async () => {
        const { service, stores } = publicService();
        stores.user.getByUsername.mockResolvedValue({
            username: 'owner',
            email_confirmed: true,
        });
        const orphan: ResourceDescriptor = {
            path: '/owner/Public/index.html',
            resolveAncestors: async () => [
                { uid: 'uid:owner', path: '/owner' },
            ],
        };
        expect(await service.check(issuerActor, orphan, 'read')).toBe(false);
    });

    it('stays closed when the feature flag is off', async () => {
        const { service, stores } = makeService();
        stores.user.getByUsername.mockResolvedValue({
            username: 'owner',
            email_confirmed: true,
        });
        expect(
            await service.check(
                issuerActor,
                resource('/owner/Public/index.html'),
                'read',
            ),
        ).toBe(false);
        expect(stores.user.getByUsername).not.toHaveBeenCalled();
    });
});

// -- Mode widening ------------------------------------------------------

describe('ACLService.check — stronger modes imply weaker ones', () => {
    it('accepts a write grant for a read request', async () => {
        const { service, services } = makeService();
        services.permission.scan.mockImplementation(
            async (_actor: unknown, permissions: string[]) =>
                permissions.includes('fs:uid\\C/other/f:write')
                    ? [{ $: 'option', key: 'k' }]
                    : [],
        );
        expect(
            await service.check(issuerActor, resource('/other/f'), 'read'),
        ).toBe(true);
    });

    it('does not accept a read grant for a write request', async () => {
        const { service, services } = makeService();
        services.permission.scan.mockImplementation(
            async (_actor: unknown, permissions: string[]) =>
                permissions.includes('fs:uid\\C/other/f:read')
                    ? [{ $: 'option', key: 'k' }]
                    : [],
        );
        expect(
            await service.check(issuerActor, resource('/other/f'), 'write'),
        ).toBe(false);
    });

    it('scans the manage namespace only for a manage request', async () => {
        const { service, services } = makeService();
        await service.check(
            issuerActor,
            resource('/other/f'),
            MANAGE_PERM_PREFIX,
        );
        expect(services.permission.scan).toHaveBeenCalledWith(issuerActor, [
            'manage:fs:uid\\C/other/f',
        ]);
    });

    it.each(['see', 'list', 'read', 'write'] as const)(
        'answers %s from a manage grant on the same node',
        async (mode) => {
            const { service, services } = makeService();
            services.permission.scan.mockImplementation(
                async (_actor: unknown, permissions: string[]) =>
                    permissions.includes('manage:fs:uid\\C/other/f')
                        ? [{ $: 'option', key: 'k' }]
                        : [],
            );
            expect(
                await service.check(issuerActor, resource('/other/f'), mode),
            ).toBe(true);
        },
    );

    it('answers write from a manage grant on an ancestor directory', async () => {
        const { service, services } = makeService();
        services.permission.scan.mockImplementation(
            async (_actor: unknown, permissions: string[]) =>
                permissions.includes('manage:fs:uid\\C/other')
                    ? [{ $: 'option', key: 'k' }]
                    : [],
        );
        expect(
            await service.check(
                issuerActor,
                resource('/other/deep/file.txt'),
                'write',
            ),
        ).toBe(true);
    });

    it('inherits access granted on an ancestor directory', async () => {
        const { service, services } = makeService();
        services.permission.scan.mockImplementation(
            async (_actor: unknown, permissions: string[]) =>
                permissions.includes('fs:uid\\C/other:read')
                    ? [{ $: 'option', key: 'k' }]
                    : [],
        );
        expect(
            await service.check(
                issuerActor,
                resource('/other/deep/file.txt'),
                'read',
            ),
        ).toBe(true);
    });
});

describe('ACLService.check — ancestor scans', () => {
    const path = '/other/a/b/file.txt';

    /**
     * Scan answers by the ancestor they ask about: each after its own delay, a
     * hit, a miss, or a failure.
     */
    const answering = (
        services: ReturnType<typeof makeService>['services'],
        answers: Record<string, { ms: number; hit?: boolean; fail?: boolean }>,
        events: string[] = [],
    ) =>
        services.permission.scan.mockImplementation(
            async (_actor: unknown, permissions: string[]) => {
                const ancestor = Object.keys(answers).find((p) =>
                    permissions.includes(`fs:uid\\C${p}:read`),
                )!;
                const answer = answers[ancestor];
                events.push(`${ancestor}:start`);
                await new Promise((resolve) => setTimeout(resolve, answer.ms));
                events.push(`${ancestor}:end`);
                if (answer.fail) throw new Error(`${ancestor} scan failed`);
                return answer.hit ? [{ $: 'option', key: 'k' }] : [];
            },
        );

    const outcome = async (run: () => Promise<boolean>) => {
        try {
            return { granted: await run() };
        } catch (error) {
            return { error: (error as Error).message };
        }
    };

    it('answers a grant on the node itself with one scan', async () => {
        const { service, services } = makeService();
        const events: string[] = [];
        answering(
            services,
            {
                [path]: { ms: 5, hit: true },
                '/other/a/b': { ms: 5 },
                '/other/a': { ms: 5 },
                '/other': { ms: 5 },
            },
            events,
        );
        expect(await service.check(issuerActor, resource(path), 'read')).toBe(
            true,
        );
        expect(events).toEqual([`${path}:start`, `${path}:end`]);
    });

    it('after a miss on the node, starts the scans above it before the first answers', async () => {
        const { service, services } = makeService();
        const events: string[] = [];
        answering(
            services,
            {
                [path]: { ms: 5 },
                '/other/a/b': { ms: 5 },
                '/other/a': { ms: 5 },
                '/other': { ms: 5 },
            },
            events,
        );
        expect(await service.check(issuerActor, resource(path), 'read')).toBe(
            false,
        );
        expect(events.slice(0, 2)).toEqual([`${path}:start`, `${path}:end`]);
        expect(events.slice(2, 5).every((e) => e.endsWith(':start'))).toBe(
            true,
        );
        expect(services.permission.scan).toHaveBeenCalledTimes(4);
    });

    it('lets the deepest hit win over a failed scan above it', async () => {
        const { service, services } = makeService();
        answering(services, {
            [path]: { ms: 0 },
            '/other/a/b': { ms: 15, hit: true },
            '/other/a': { ms: 0, fail: true },
            '/other': { ms: 0, fail: true },
        });
        expect(
            await outcome(() =>
                service.check(issuerActor, resource(path), 'read'),
            ),
        ).toEqual({ granted: true });
    });

    it('fails with the first failed scan below any hit, however fast the hit', async () => {
        const { service, services } = makeService();
        answering(services, {
            [path]: { ms: 0 },
            '/other/a/b': { ms: 15, fail: true },
            '/other/a': { ms: 0, hit: true },
            '/other': { ms: 0, fail: true },
        });
        expect(
            await outcome(() =>
                service.check(issuerActor, resource(path), 'read'),
            ),
        ).toEqual({ error: '/other/a/b scan failed' });
    });

    it('fails with the deepest failure when nothing hits', async () => {
        const { service, services } = makeService();
        answering(services, {
            [path]: { ms: 0 },
            '/other/a/b': { ms: 15, fail: true },
            '/other/a': { ms: 0 },
            '/other': { ms: 0, fail: true },
        });
        expect(
            await outcome(() =>
                service.check(issuerActor, resource(path), 'read'),
            ),
        ).toEqual({ error: '/other/a/b scan failed' });
    });

    it('fails on a failed node scan without scanning above it, even where a grant sits', async () => {
        const { service, services } = makeService();
        const events: string[] = [];
        answering(
            services,
            {
                [path]: { ms: 0, fail: true },
                '/other/a/b': { ms: 0, hit: true },
                '/other/a': { ms: 0 },
                '/other': { ms: 0 },
            },
            events,
        );
        expect(
            await outcome(() =>
                service.check(issuerActor, resource(path), 'read'),
            ),
        ).toEqual({ error: `${path} scan failed` });
        expect(events).toEqual([`${path}:start`, `${path}:end`]);
    });

    it('lets a grant on the node win before any scan above it could fail', async () => {
        const { service, services } = makeService();
        answering(services, {
            [path]: { ms: 0, hit: true },
            '/other/a/b': { ms: 0, fail: true },
            '/other/a': { ms: 0, fail: true },
            '/other': { ms: 0, fail: true },
        });
        expect(
            await outcome(() =>
                service.check(issuerActor, resource(path), 'read'),
            ),
        ).toEqual({ granted: true });
        expect(services.permission.scan).toHaveBeenCalledTimes(1);
    });
});

// -- Scoped access tokens, manage mode ---------------------------------

describe('ACLService.check — scoped tokens and manage', () => {
    it('accepts a manage grant recorded against the token', async () => {
        const { service, stores } = makeService();
        stores.permission.hasAnyAccessTokenPerm.mockImplementation(
            async (_uid: string, permissions: string[]) =>
                permissions.includes('manage:fs:uid\\C/issuer/projects'),
        );
        expect(
            await service.check(
                scopedTokenActor(),
                resource('/issuer/projects'),
                MANAGE_PERM_PREFIX,
            ),
        ).toBe(true);
    });

    it('accepts a manage grant recorded against the token for a write', async () => {
        const { service, stores } = makeService();
        stores.permission.hasAnyAccessTokenPerm.mockImplementation(
            async (_uid: string, permissions: string[]) =>
                permissions.includes('manage:fs:uid\\C/issuer/projects'),
        );
        expect(
            await service.check(
                scopedTokenActor(),
                resource('/issuer/projects'),
                'write',
            ),
        ).toBe(true);
    });

    it('accepts an ancestor grant recorded against the token', async () => {
        const { service, stores } = makeService();
        stores.permission.hasAnyAccessTokenPerm.mockImplementation(
            async (_uid: string, permissions: string[]) =>
                permissions.includes('fs:uid\\C/issuer:write'),
        );
        expect(
            await service.check(
                scopedTokenActor(),
                resource('/issuer/projects/a.txt'),
                'read',
            ),
        ).toBe(true);
    });
});

// -- Group holders ----------------------------------------------------

describe('ACLService.setUserGroup', () => {
    const withGroupGrants = (existing: string[]) => {
        const made = makeService();
        const permission = Object.assign(made.services.permission, {
            queryIssuerGroupPermissionsByPrefixes: vi.fn(
                async (_issuer: Actor, _group: string, prefixes: string[]) =>
                    existing.filter((perm) =>
                        prefixes.some((prefix) =>
                            perm.startsWith(`${prefix}:`),
                        ),
                    ),
            ),
            grantUserGroupPermission: vi.fn().mockResolvedValue(undefined),
            revokeUserGroupPermissions: vi.fn().mockResolvedValue([]),
        });
        return { service: made.service, permission };
    };
    const node = 'fs:uid\\C/issuer/projects';

    it('grants the new mode to the group and clears the one it supersedes', async () => {
        const { service, permission } = withGroupGrants([`${node}:read`]);

        expect(
            await service.setUserGroup(
                issuerActor,
                'g-1',
                resource('/issuer/projects'),
                'write',
            ),
        ).toBe(true);
        expect(permission.grantUserGroupPermission).toHaveBeenCalledWith(
            issuerActor,
            'g-1',
            `${node}:write`,
        );
        expect(permission.revokeUserGroupPermissions).toHaveBeenCalledWith(
            issuerActor,
            'g-1',
            [`${node}:read`],
        );
    });

    it('writes the grant without waiting on the read', async () => {
        const { service, permission } = withGroupGrants([`${node}:read`]);
        let grantedDuringRead = false;
        permission.queryIssuerGroupPermissionsByPrefixes.mockImplementation(
            async () => {
                await new Promise((resolve) => setImmediate(resolve));
                grantedDuringRead =
                    permission.grantUserGroupPermission.mock.calls.length > 0;
                return [`${node}:read`];
            },
        );

        await service.setUserGroup(
            issuerActor,
            'g-1',
            resource('/issuer/projects'),
            'write',
        );
        expect(grantedDuringRead).toBe(true);
        expect(permission.revokeUserGroupPermissions).toHaveBeenCalledWith(
            issuerActor,
            'g-1',
            [`${node}:read`],
        );
    });

    it('keeps the new grant when the read already sees it', async () => {
        const { service, permission } = withGroupGrants([
            `${node}:read`,
            `${node}:write`,
        ]);

        await service.setUserGroup(
            issuerActor,
            'g-1',
            resource('/issuer/projects'),
            'write',
        );
        expect(permission.revokeUserGroupPermissions).toHaveBeenCalledWith(
            issuerActor,
            'g-1',
            [`${node}:read`],
        );
    });

    it('reads only the node, not the folders above it', async () => {
        const { service, permission } = withGroupGrants([]);

        await service.setUserGroup(
            issuerActor,
            'g-1',
            resource('/issuer/projects/a.txt'),
            'read',
        );
        expect(
            permission.queryIssuerGroupPermissionsByPrefixes,
        ).toHaveBeenCalledTimes(1);
        expect(
            permission.queryIssuerGroupPermissionsByPrefixes,
        ).toHaveBeenCalledWith(
            issuerActor,
            'g-1',
            [
                'fs:uid\\C/issuer/projects/a.txt',
                'manage:fs:uid\\C/issuer/projects/a.txt',
            ],
            { primary: true },
        );
        expect(permission.revokeUserGroupPermissions).not.toHaveBeenCalled();
    });

    it("throws the grant's error and revokes nothing when the grant fails", async () => {
        const { service, permission } = withGroupGrants([`${node}:read`]);
        const failure = new Error('grant failed');
        permission.grantUserGroupPermission.mockRejectedValueOnce(failure);

        await expect(
            service.setUserGroup(
                issuerActor,
                'g-1',
                resource('/issuer/projects'),
                'write',
            ),
        ).rejects.toBe(failure);
        expect(permission.revokeUserGroupPermissions).not.toHaveBeenCalled();
    });

    it('refuses a non-user issuer', async () => {
        const { service } = withGroupGrants([`${node}:read`]);

        await expect(
            service.setUserGroup(
                scopedTokenActor(),
                'g-1',
                resource('/issuer/projects'),
                'read',
            ),
        ).rejects.toMatchObject({ statusCode: 403 });
    });
});

// -- Safe error shaping -------------------------------------------------

describe('ACLService.getSafeAclError', () => {
    it('hides existence with a 404 when the actor cannot even see the resource', async () => {
        const { service } = makeService();
        await expect(
            service.getSafeAclError(
                issuerActor,
                resource('/victim/secret'),
                'write',
            ),
        ).resolves.toEqual({
            status: 404,
            message: 'Subject does not exist',
            fields: { code: 'subject_does_not_exist' },
        });
    });

    it('answers a refused `see` with a 404 without checking again', async () => {
        const { service, services, stores } = makeService();
        await expect(
            service.getSafeAclError(
                issuerActor,
                resource('/victim/secret'),
                'see',
            ),
        ).resolves.toMatchObject({ status: 404 });
        expect(services.permission.scan).not.toHaveBeenCalled();
        expect(stores.share.listAnyoneReaching).not.toHaveBeenCalled();
    });

    it('returns 403 when the actor can see it but not do the operation', async () => {
        const { service, services } = makeService();
        services.permission.scan.mockImplementation(
            async (_actor: unknown, permissions: string[]) =>
                permissions.includes('fs:uid\\C/victim/secret:see')
                    ? [{ $: 'option', key: 'k' }]
                    : [],
        );
        await expect(
            service.getSafeAclError(
                issuerActor,
                resource('/victim/secret'),
                'write',
            ),
        ).resolves.toEqual({
            status: 403,
            message: 'Forbidden',
            fields: { code: 'forbidden' },
        });
    });
});

// -- setUserUser against a real PermissionService ------------------------

describe('ACLService.setUserUser (integration)', () => {
    let server: PuterServer;
    let acl: ACLService;

    beforeAll(async () => {
        server = await setupTestServer();
        acl = server.services.acl as unknown as ACLService;
    }, 60_000);

    afterAll(async () => {
        await server?.shutdown();
    }, 60_000);

    const makeUser = async (): Promise<Actor> => {
        const username = `acl${Math.random().toString(36).slice(2, 10)}`;
        const created = await createTestUser(server, {
            username,
            password: 'acl-test-password',
        });
        const row = await server.stores.user.getByUsername(created.username);
        return {
            user: {
                id: row!.id,
                uuid: row!.uuid,
                username: row!.username,
                email: row!.email ?? null,
            },
        };
    };

    /**
     * A real provisioned folder in the issuer's home. Ownership is what makes
     * the issuer hold `manage:fs:<uuid>` through the fs is-owner implicator.
     */
    const ownedResource = async (
        issuer: Actor,
        folder = 'Documents',
    ): Promise<ResourceDescriptor & { uid: string }> => {
        const path = `/${issuer.user.username}/${folder}`;
        const home = `/${issuer.user.username}`;
        const entry = await server.stores.fsEntry.getEntryByPath(path);
        const homeEntry = await server.stores.fsEntry.getEntryByPath(home);
        const uid = String(entry!.uuid);
        return {
            path,
            uid,
            resolveAncestors: async () => [
                { uid, path },
                { uid: String(homeEntry!.uuid), path: home },
            ],
        };
    };

    /** What `issuer` has granted `holder` on `res`, as `setUserUser` reads it. */
    const grantsOn = (issuer: Actor, holder: Actor, res: { uid: string }) =>
        server.services.permission.queryIssuerHolderPermissionsByPrefixes(
            issuer,
            holder,
            [`fs:${res.uid}`, `manage:fs:${res.uid}`],
        );

    it('refuses to set with a non-user issuer or holder', async () => {
        const issuer = await makeUser();
        const holder = await makeUser();
        const asApp: Actor = makeActor({
            ...issuer,
            app: { uid: 'app-1', id: 1 },
        });
        const res = await ownedResource(issuer);

        await expect(
            acl.setUserUser(
                issuer,
                makeActor({ ...holder, app: { uid: 'a', id: 1 } }),
                res,
                'read',
            ),
        ).rejects.toMatchObject({ statusCode: 403 });
        await expect(
            acl.setUserUser(asApp, holder, res, 'read'),
        ).rejects.toMatchObject({ statusCode: 403 });
        await expect(
            acl.setUserUser(
                issuer,
                { ...holder, accessToken: { uid: 't', issuer: holder } },
                res,
                'read',
            ),
        ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('refuses a holder with no username', async () => {
        const issuer = await makeUser();
        await expect(
            acl.setUserUser(
                issuer,
                { user: { id: 999_999 } },
                await ownedResource(issuer),
                'read',
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('grants a mode, reports it back, and keeps one grant the second time', async () => {
        const issuer = await makeUser();
        const holder = await makeUser();
        const res = await ownedResource(issuer);
        const uid = res.uid;

        expect(await grantsOn(issuer, holder, res)).toEqual([]);

        const wrote = await runWithContext({ actor: issuer }, () =>
            acl.setUserUser(issuer, holder, res, 'read'),
        );
        expect(wrote).toBe(true);

        expect(await grantsOn(issuer, holder, res)).toEqual([`fs:${uid}:read`]);
        // The holder can now actually read it.
        expect(await acl.check(holder, res, 'read')).toBe(true);
        expect(await acl.check(holder, res, 'write')).toBe(false);

        // Same mode again: the upsert leaves the one grant.
        await runWithContext({ actor: issuer }, () =>
            acl.setUserUser(issuer, holder, res, 'read'),
        );
        expect(await grantsOn(issuer, holder, res)).toEqual([`fs:${uid}:read`]);
    });

    it('upgrading to write revokes the superseded read grant', async () => {
        const issuer = await makeUser();
        const holder = await makeUser();
        const res = await ownedResource(issuer);
        const uid = res.uid;

        await runWithContext({ actor: issuer }, () =>
            acl.setUserUser(issuer, holder, res, 'read'),
        );
        expect(
            await runWithContext({ actor: issuer }, () =>
                acl.setUserUser(issuer, holder, res, 'write'),
            ),
        ).toBe(true);

        // One mode per node per issuer/holder — the read grant is gone.
        expect(await grantsOn(issuer, holder, res)).toEqual([
            `fs:${uid}:write`,
        ]);
        expect(await acl.check(holder, res, 'read')).toBe(true);
    });

    it('clears a superseded grant a half-finished downgrade left behind', async () => {
        const issuer = await makeUser();
        const holder = await makeUser();
        const res = await ownedResource(issuer);
        const uid = res.uid;

        await runWithContext({ actor: issuer }, () =>
            acl.setUserUser(issuer, holder, res, 'write'),
        );
        // What a downgrade that granted `read` and then failed looks like.
        await runWithContext({ actor: issuer }, () =>
            server.services.permission.grantUserUserPermission(
                issuer,
                holder.user!.username!,
                `fs:${uid}:read`,
            ),
        );
        expect(await grantsOn(issuer, holder, res)).toHaveLength(2);

        // Asking for the same mode again is what finishes it.
        expect(
            await runWithContext({ actor: issuer }, () =>
                acl.setUserUser(issuer, holder, res, 'read'),
            ),
        ).toBe(true);
        expect(await grantsOn(issuer, holder, res)).toEqual([`fs:${uid}:read`]);
    });

    // -- Mode changes against a replica behind the primary --

    const USER_GRANT_READS = /FROM `user_to_user_permissions`/;
    const GROUP_GRANT_READS = /FROM `user_to_group_permissions`/;
    const setAs = (issuer: Actor, fn: () => Promise<boolean>) =>
        runWithContext({ actor: issuer }, fn);

    it('downgrades a write grant the replica has not seen yet', async () => {
        const issuer = await makeUser();
        const holder = await makeUser();
        const res = await ownedResource(issuer);

        await setAs(issuer, () =>
            acl.setUserUser(issuer, holder, res, 'write'),
        );
        const replica = await lagReadReplica(server, USER_GRANT_READS);
        try {
            await setAs(issuer, () =>
                acl.setUserUser(issuer, holder, res, 'read'),
            );
        } finally {
            replica.catchUp();
        }

        expect(await grantsOn(issuer, holder, res)).toEqual([
            `fs:${res.uid}:read`,
        ]);
        expect(await acl.check(holder, res, 'write')).toBe(false);
    });

    it('upgrades again while the replica still shows the grant a downgrade removed', async () => {
        const issuer = await makeUser();
        const holder = await makeUser();
        const res = await ownedResource(issuer);

        await setAs(issuer, () =>
            acl.setUserUser(issuer, holder, res, 'write'),
        );
        const replica = await lagReadReplica(server, USER_GRANT_READS, {
            mode: 'frozen',
        });
        try {
            await setAs(issuer, () =>
                acl.setUserUser(issuer, holder, res, 'read'),
            );
            expect(
                await setAs(issuer, () =>
                    acl.setUserUser(issuer, holder, res, 'write'),
                ),
            ).toBe(true);
        } finally {
            replica.catchUp();
        }

        expect(await grantsOn(issuer, holder, res)).toEqual([
            `fs:${res.uid}:write`,
        ]);
    });

    it("downgrades a team's write grant the replica has not seen yet", async () => {
        const issuer = await makeUser();
        const res = await ownedResource(issuer);
        const groupUid = uuidv4();
        await server.clients.db.write(
            'INSERT INTO `group` (`uid`, `owner_user_id`, `extra`, `metadata`) VALUES (?, ?, ?, ?)',
            [groupUid, issuer.user.id, '{}', '{}'],
        );
        const teamGrants = async () =>
            (
                await server.clients.db.pread(
                    'SELECT `permission` FROM `user_to_group_permissions` ' +
                        'WHERE `user_id` = ? AND `permission` LIKE ?',
                    [issuer.user.id, `fs:${res.uid}:%`],
                )
            ).map((row) => String(row.permission));

        await setAs(issuer, () =>
            acl.setUserGroup(issuer, groupUid, res, 'write'),
        );
        const replica = await lagReadReplica(server, GROUP_GRANT_READS);
        try {
            await setAs(issuer, () =>
                acl.setUserGroup(issuer, groupUid, res, 'read'),
            );
        } finally {
            replica.catchUp();
        }

        expect(await teamGrants()).toEqual([`fs:${res.uid}:read`]);
    });

    // -- A failed read of the holder's grants --

    const HOLDER_GRANT_READ =
        /^SELECT permission FROM `user_to_user_permissions` WHERE issuer_user_id = \? AND holder_user_id = \?/;
    const HOLDER_GRANT_WRITE = /^INSERT INTO `user_to_user_permissions`/;

    /** Fails the next primary read of a holder's grants, once. */
    const failNextGrantRead = () => {
        const db = server.clients.db;
        const pread = db.pread.bind(db);
        let failed = false;
        return vi
            .spyOn(db, 'pread')
            .mockImplementation(async (sql: string, params?: unknown[]) => {
                if (!failed && HOLDER_GRANT_READ.test(sql)) {
                    failed = true;
                    throw new Error('primary read failed');
                }
                return pread(sql, params);
            });
    };

    it('revokes the superseded mode when the first read of grants fails', async () => {
        const issuer = await makeUser();
        const holder = await makeUser();
        const res = await ownedResource(issuer);

        await setAs(issuer, () =>
            acl.setUserUser(issuer, holder, res, 'write'),
        );
        const reads = failNextGrantRead();
        try {
            await setAs(issuer, () =>
                acl.setUserUser(issuer, holder, res, 'read'),
            );
        } finally {
            reads.mockRestore();
        }

        expect(await grantsOn(issuer, holder, res)).toEqual([
            `fs:${res.uid}:read`,
        ]);
        expect(await acl.check(holder, res, 'write')).toBe(false);
    });

    it('does not settle before a paused grant does when the read fails', async () => {
        const issuer = await makeUser();
        const holder = await makeUser();
        const res = await ownedResource(issuer);

        const db = server.clients.db;
        const write = db.write.bind(db);
        let reachedGrant!: () => void;
        const atGrant = new Promise<void>((resolve) => {
            reachedGrant = resolve;
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let grantSettled = false;
        const writes = vi
            .spyOn(db, 'write')
            .mockImplementation(async (sql: string, params?: unknown[]) => {
                if (!HOLDER_GRANT_WRITE.test(sql)) return write(sql, params);
                reachedGrant();
                await gate;
                try {
                    return await write(sql, params);
                } finally {
                    grantSettled = true;
                }
            });
        const reads = failNextGrantRead();
        let setSettled = false;
        let settledBeforeGrant = false;
        try {
            const setting = setAs(issuer, () =>
                acl.setUserUser(issuer, holder, res, 'read'),
            );
            const watched = (async () => {
                try {
                    await setting;
                } finally {
                    setSettled = true;
                    settledBeforeGrant = !grantSettled;
                }
            })();
            await atGrant;
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(setSettled).toBe(false);
            release();
            await watched;
        } finally {
            release();
            writes.mockRestore();
            reads.mockRestore();
        }

        expect(settledBeforeGrant).toBe(false);
        expect(await grantsOn(issuer, holder, res)).toEqual([
            `fs:${res.uid}:read`,
        ]);
    });

    it("does not release the next holder's lock when its own TTL lapses mid-release", async () => {
        const issuer = await makeUser();
        const holder = await makeUser();
        const res = await ownedResource(issuer);
        const key = `acl:set-user-user:${issuer.user!.id}:${holder.user!.id}:${res.uid}`;
        const redis = server.clients.redis;
        const real = {
            set: redis.set.bind(redis),
            get: redis.get.bind(redis),
            del: redis.del.bind(redis),
            eval: redis.eval.bind(redis),
        };
        // After the first command on the held lock (the release), the lock
        // lapses and another node takes it, as if the TTL ran out in between.
        let held = false;
        let lapsed = false;
        const spies = (Object.keys(real) as Array<keyof typeof real>).map(
            (name) =>
                vi.spyOn(redis, name).mockImplementation((async (
                    ...args: unknown[]
                ) => {
                    const result = await (
                        real[name] as (...a: unknown[]) => Promise<unknown>
                    )(...args);
                    const touched = name === 'eval' ? args[2] : args[0];
                    if (touched !== key || lapsed) return result;
                    if (!held) {
                        held = name === 'set' && result === 'OK';
                        return result;
                    }
                    lapsed = true;
                    await real.del(key);
                    await real.set(key, 'next-holder', 'PX', 60_000, 'NX');
                    return result;
                }) as never),
        );
        try {
            await runWithContext({ actor: issuer }, () =>
                acl.setUserUser(issuer, holder, res, 'read'),
            );
            // The release is sent without being awaited.
            await vi.waitFor(async () =>
                expect(await real.get(key)).toBe('next-holder'),
            );
        } finally {
            for (const spy of spies) spy.mockRestore();
        }
        expect(lapsed).toBe(true);
        expect(await redis.get(key)).toBe('next-holder');
        await redis.del(key);
    });

    it('onlyIfHigher declines to downgrade an existing stronger grant', async () => {
        const issuer = await makeUser();
        const holder = await makeUser();
        const res = await ownedResource(issuer);
        const uid = res.uid;

        await runWithContext({ actor: issuer }, () =>
            acl.setUserUser(issuer, holder, res, 'write'),
        );
        expect(
            await runWithContext({ actor: issuer }, () =>
                acl.setUserUser(issuer, holder, res, 'read', {
                    onlyIfHigher: true,
                }),
            ),
        ).toBe(false);
        expect(await grantsOn(issuer, holder, res)).toEqual([
            `fs:${uid}:write`,
        ]);
    });

    it('onlyIfHigher treats an existing manage grant as covering every mode', async () => {
        const issuer = await makeUser();
        const holder = await makeUser();
        const res = await ownedResource(issuer);
        const uid = res.uid;

        await runWithContext({ actor: issuer }, () =>
            acl.setUserUser(issuer, holder, res, MANAGE_PERM_PREFIX),
        );
        expect(await grantsOn(issuer, holder, res)).toEqual([
            `manage:fs:${uid}`,
        ]);
        expect(
            await runWithContext({ actor: issuer }, () =>
                acl.setUserUser(issuer, holder, res, 'write', {
                    onlyIfHigher: true,
                }),
            ),
        ).toBe(false);
    });

    it('reads a scoped token grant list once per check, however deep the path', async () => {
        const issuer = await makeUser();
        const tokenUid = `tok-${uuidv4()}`;
        const token: Actor = {
            user: issuer.user,
            accessToken: {
                uid: tokenUid,
                issuer,
                authorized: null,
                fullAccess: false,
            },
        };
        const home = `/${issuer.user.username}`;
        const deep = resource(`${home}/a/b/c/d.txt`);
        const top = acl.permissionsFor(`uid:${home}`, 'read')[0]!;
        await server.clients.db.write(
            'INSERT INTO `access_token_permissions` (`token_uid`, `permission`) VALUES (?, ?)',
            [tokenUid, top],
        );

        const list = vi.spyOn(server.stores.permission, 'listAccessTokenPerms');
        try {
            expect(await acl.check(token, deep, 'read')).toBe(true);
            expect(await acl.check(token, deep, 'write')).toBe(false);
            const tokenReads = list.mock.calls.filter(
                ([uid]) => uid === tokenUid,
            );
            expect(tokenReads).toHaveLength(2);
        } finally {
            list.mockRestore();
        }
    });

    describe('app-under-user on shared paths', () => {
        const makeApp = async (
            ownerUserId: number,
            fields: Record<string, unknown> = {},
        ) =>
            (
                server.stores.app.create as unknown as (
                    fields: Record<string, unknown>,
                    opts: { ownerUserId: number },
                ) => Promise<{ uid: string; id: number }>
            )(
                {
                    name: `acl-app-${uuidv4()}`,
                    title: 'ACL app',
                    index_url: `https://acl-${uuidv4()}.test/`,
                    ...fields,
                },
                { ownerUserId },
            );

        const asApp = (user: Actor, app: { uid: string; id: number }): Actor =>
            makeActor({
                user: user.user,
                app: { uid: app.uid, id: app.id },
            });

        it('does not hand an app its user’s shared access', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const res = await ownedResource(issuer);
            const app = await makeApp(holder.user.id!);

            await runWithContext({ actor: issuer }, () =>
                acl.setUserUser(issuer, holder, res, 'read'),
            );

            expect(await acl.check(holder, res, 'read')).toBe(true);
            expect(await acl.check(asApp(holder, app), res, 'read')).toBe(
                false,
            );
        });

        it('bounds an app by its user even with its own grant', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const res = await ownedResource(issuer);
            const app = await makeApp(holder.user.id!);
            const appActorForHolder = asApp(holder, app);

            await runWithContext({ actor: issuer }, () =>
                acl.setUserUser(issuer, holder, res, 'read'),
            );
            await runWithContext({ actor: holder }, () =>
                server.services.permission.grantUserAppPermission(
                    holder,
                    app.uid,
                    `fs:${res.uid}:read`,
                ),
            );
            expect(await acl.check(appActorForHolder, res, 'read')).toBe(true);

            await runWithContext({ actor: issuer }, () =>
                server.services.permission.revokeUserUserPermission(
                    issuer,
                    holder.user.username!,
                    `fs:${res.uid}:read`,
                ),
            );

            // The app grant survives, but the user no longer has the file, so
            // the app cannot outlive its user's access.
            expect(await acl.check(appActorForHolder, res, 'read')).toBe(false);
        });

        it('follows a moved node and does not spread to its siblings', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const res = await ownedResource(issuer);
            const sibling = await ownedResource(issuer, 'Pictures');

            await runWithContext({ actor: issuer }, () =>
                acl.setUserUser(issuer, holder, res, 'read'),
            );

            const moved: ResourceDescriptor = {
                path: `/${issuer.user.username}/Renamed`,
                resolveAncestors: async () => [
                    { uid: res.uid, path: `/${issuer.user.username}/Renamed` },
                ],
            };

            // Grants key on the uuid, so a rename carries access with it and
            // cannot leak onto a neighbour that merely took the old name.
            expect(await acl.check(holder, moved, 'read')).toBe(true);
            expect(await acl.check(holder, sibling, 'read')).toBe(false);
        });

        it('keeps a shared AppData directory to the app it belongs to', async () => {
            const issuer = await makeUser();
            const holder = await makeUser();
            const mine = await makeApp(holder.user.id!);
            const theirs = await makeApp(holder.user.id!);
            const home = `/${issuer.user.username}`;
            const homeEntry = await server.stores.fsEntry.getEntryByPath(home);

            const appDataOf = (appUid: string): ResourceDescriptor => ({
                path: `${home}/AppData/${appUid}`,
                resolveAncestors: async () => [
                    {
                        uid: `virtual-${appUid}`,
                        path: `${home}/AppData/${appUid}`,
                    },
                    { uid: String(homeEntry!.uuid), path: home },
                ],
            });

            await runWithContext({ actor: issuer }, () =>
                acl.setUserUser(
                    issuer,
                    holder,
                    {
                        path: home,
                        resolveAncestors: async () => [
                            { uid: String(homeEntry!.uuid), path: home },
                        ],
                    },
                    'write',
                ),
            );

            expect(
                await acl.check(
                    asApp(holder, mine),
                    appDataOf(mine.uid),
                    'write',
                ),
            ).toBe(true);
            expect(
                await acl.check(
                    asApp(holder, mine),
                    appDataOf(theirs.uid),
                    'write',
                ),
            ).toBe(false);
        });

        describe('a file opened with the app inside a shared folder', () => {
            /** `Documents/<name>` of an issuer, shared with a holder at `mode`. */
            const sharedFile = async (mode: 'read' | 'write') => {
                const issuer = await makeUser();
                const holder = await makeUser();
                const folder = await ownedResource(issuer);
                const path = `${folder.path}/note-${uuidv4()}.txt`;
                const entry = await server.services.fs.touch(issuer.user.id!, {
                    path,
                });
                await runWithContext({ actor: issuer }, () =>
                    acl.setUserUser(issuer, holder, folder, mode),
                );
                return { issuer, holder, folder, path, uid: entry.uuid };
            };

            const open = (user: Actor, app: { uid: string }, uid: string) =>
                runWithContext({ actor: user }, () =>
                    server.services.permission.grantUserAppPermission(
                        user,
                        app.uid,
                        `fs:${uid}:write`,
                    ),
                );

            it('reads and writes it', async () => {
                const { holder, path, uid } = await sharedFile('write');
                const app = await makeApp(holder.user.id!);
                await open(holder, app, uid);

                const file = () => acl.fsDescriptor(path);
                expect(
                    await acl.check(asApp(holder, app), file(), 'read'),
                ).toBe(true);
                expect(
                    await acl.check(asApp(holder, app), file(), 'write'),
                ).toBe(true);
            });

            it('can only read it once the share drops to read', async () => {
                const { issuer, holder, folder, path, uid } =
                    await sharedFile('write');
                const app = await makeApp(holder.user.id!);
                await open(holder, app, uid);
                await runWithContext({ actor: issuer }, () =>
                    acl.setUserUser(issuer, holder, folder, 'read'),
                );

                const file = () => acl.fsDescriptor(path);
                expect(await acl.check(holder, file(), 'write')).toBe(false);
                expect(
                    await acl.check(asApp(holder, app), file(), 'read'),
                ).toBe(true);
                expect(
                    await acl.check(asApp(holder, app), file(), 'write'),
                ).toBe(false);
            });

            it('gives nothing to another app of the same user', async () => {
                const { holder, path, uid } = await sharedFile('write');
                const opened = await makeApp(holder.user.id!);
                const other = await makeApp(holder.user.id!);
                await open(holder, opened, uid);

                expect(
                    await acl.check(
                        asApp(holder, other),
                        acl.fsDescriptor(path),
                        'read',
                    ),
                ).toBe(false);
            });

            it('reaches it through a token the app issued', async () => {
                const { holder, path, uid } = await sharedFile('write');
                const app = await makeApp(holder.user.id!);
                await open(holder, app, uid);
                const tokenUid = `tok-${uuidv4()}`;
                await server.clients.db.write(
                    'INSERT INTO `access_token_permissions` (`token_uid`, `permission`) VALUES (?, ?)',
                    [tokenUid, `fs:${uid}:read`],
                );
                const token = makeActor({
                    user: holder.user,
                    accessToken: {
                        uid: tokenUid,
                        issuer: asApp(holder, app),
                        authorized: null,
                        fullAccess: false,
                    },
                });

                const file = () => acl.fsDescriptor(path);
                expect(await acl.check(token, file(), 'read')).toBe(true);
                expect(await acl.check(token, file(), 'write')).toBe(false);
            });

            it('reaches a file below a folder it was granted, and no sibling of a granted file', async () => {
                const { issuer, holder, folder, path, uid } =
                    await sharedFile('write');
                const sub = `${folder.path}/sub-${uuidv4()}`;
                const dir = await server.services.fs.mkdir(issuer.user.id!, {
                    path: sub,
                } as never);
                const below = `${sub}/below.txt`;
                await server.services.fs.touch(issuer.user.id!, {
                    path: below,
                });
                const folderApp = await makeApp(holder.user.id!);
                const fileApp = await makeApp(holder.user.id!);
                await open(holder, folderApp, (dir as { uuid: string }).uuid);
                await open(holder, fileApp, uid);

                const at = (p: string) => acl.fsDescriptor(p);
                expect(
                    await acl.check(
                        asApp(holder, folderApp),
                        at(below),
                        'write',
                    ),
                ).toBe(true);
                expect(
                    await acl.check(asApp(holder, fileApp), at(path), 'write'),
                ).toBe(true);
                expect(
                    await acl.check(asApp(holder, fileApp), at(below), 'read'),
                ).toBe(false);
            });

            it('is refused once the share is withdrawn, though its grant stays', async () => {
                const { issuer, holder, folder, path, uid } =
                    await sharedFile('write');
                const app = await makeApp(holder.user.id!);
                await open(holder, app, uid);
                await runWithContext({ actor: issuer }, () =>
                    server.services.permission.revokeUserUserPermission(
                        issuer,
                        holder.user.username!,
                        `fs:${folder.uid}:write`,
                    ),
                );

                const file = () => acl.fsDescriptor(path);
                expect(await acl.check(holder, file(), 'read')).toBe(false);
                expect(
                    await acl.check(asApp(holder, app), file(), 'read'),
                ).toBe(false);
            });

            it('cannot write with a read grant while its user can write', async () => {
                const { holder, path, uid } = await sharedFile('write');
                const app = await makeApp(holder.user.id!);
                await runWithContext({ actor: holder }, () =>
                    server.services.permission.grantUserAppPermission(
                        holder,
                        app.uid,
                        `fs:${uid}:read`,
                    ),
                );

                const file = () => acl.fsDescriptor(path);
                expect(await acl.check(holder, file(), 'write')).toBe(true);
                expect(
                    await acl.check(asApp(holder, app), file(), 'read'),
                ).toBe(true);
                expect(
                    await acl.check(asApp(holder, app), file(), 'write'),
                ).toBe(false);
            });

            const shareFile = (issuer: Actor, holder: Actor, path: string) =>
                runWithContext({ actor: issuer }, () =>
                    acl.setUserUser(
                        issuer,
                        holder,
                        acl.fsDescriptor(path),
                        'write',
                    ),
                );

            it('counts a folder grant only while the user holds that folder', async () => {
                const { issuer, holder, folder, path } =
                    await sharedFile('write');
                const app = await makeApp(holder.user.id!);
                await open(holder, app, folder.uid);
                await runWithContext({ actor: issuer }, () =>
                    server.services.permission.revokeUserUserPermission(
                        issuer,
                        holder.user.username!,
                        `fs:${folder.uid}:write`,
                    ),
                );
                await shareFile(issuer, holder, path);

                const file = () => acl.fsDescriptor(path);
                expect(await acl.check(holder, folder, 'see')).toBe(false);
                expect(await acl.check(holder, file(), 'write')).toBe(true);
                expect(
                    await acl.check(asApp(holder, app), file(), 'read'),
                ).toBe(false);

                await runWithContext({ actor: issuer }, () =>
                    acl.setUserUser(issuer, holder, folder, 'write'),
                );
                expect(
                    await acl.check(asApp(holder, app), file(), 'write'),
                ).toBe(true);
            });

            it('does not count a grant on a folder the user never held', async () => {
                const issuer = await makeUser();
                const holder = await makeUser();
                const folder = await ownedResource(issuer);
                const path = `${folder.path}/note-${uuidv4()}.txt`;
                await server.services.fs.touch(issuer.user.id!, { path });
                const app = await makeApp(holder.user.id!);
                await open(holder, app, folder.uid);
                await shareFile(issuer, holder, path);

                const file = () => acl.fsDescriptor(path);
                expect(await acl.check(holder, file(), 'write')).toBe(true);
                expect(
                    await acl.check(asApp(holder, app), file(), 'read'),
                ).toBe(false);
            });

            it('leaves a file the user owns as it was', async () => {
                const user = await makeUser();
                const path = `/${user.user.username}/Documents/own-${uuidv4()}.txt`;
                const entry = await server.services.fs.touch(user.user.id!, {
                    path,
                });
                const opened = await makeApp(user.user.id!);
                const other = await makeApp(user.user.id!);
                await open(user, opened, entry.uuid);

                const file = () => acl.fsDescriptor(path);
                expect(
                    await acl.check(asApp(user, opened), file(), 'write'),
                ).toBe(true);
                expect(
                    await acl.check(asApp(user, other), file(), 'read'),
                ).toBe(false);
            });
        });

        describe("another app's AppData", () => {
            /** `/<user>/AppData/<appUid>/inner`, as the app would leave it. */
            const seedAppData = async (user: Actor, appUid: string) => {
                const root = `/${user.user.username}/AppData/${appUid}`;
                await server.services.fs.mkdir(user.user.id!, {
                    path: `${root}/inner`,
                    createMissingParents: true,
                } as never);
                return root;
            };

            const grantTo = (
                user: Actor,
                app: { uid: string },
                permission: string,
            ) =>
                runWithContext({ actor: user }, () =>
                    server.services.permission.grantUserAppPermission(
                        user,
                        app.uid,
                        permission,
                    ),
                );

            it('stays closed to every grant once that app opts out of sharing', async () => {
                const user = await makeUser();
                const closed = await makeApp(user.user.id!, {
                    metadata: JSON.stringify({ share_app_data: false }),
                });
                const root = await seedAppData(user, closed.uid);
                const inner = acl.fsDescriptor(`${root}/inner`);
                const home = `/${user.user.username}`;

                // The folder by path, its parent, and the whole home.
                for (const target of [root, `${home}/AppData`, home]) {
                    const reader = await makeApp(user.user.id!);
                    await grantTo(user, reader, `fs:${target}:read`);
                    expect(
                        await acl.check(asApp(user, reader), inner, 'read'),
                    ).toBe(false);
                }

                // The user and the app that owns the folder keep their access.
                expect(await acl.check(user, inner, 'write')).toBe(true);
                expect(
                    await acl.check(asApp(user, closed), inner, 'write'),
                ).toBe(true);
            });

            it('stays closed once that app is deleted', async () => {
                const user = await makeUser();
                const closed = await makeApp(user.user.id!, {
                    metadata: JSON.stringify({ share_app_data: false }),
                });
                const root = await seedAppData(user, closed.uid);
                const inner = acl.fsDescriptor(`${root}/inner`);
                const home = `/${user.user.username}`;
                const readers = [];
                for (const target of [root, `${home}/AppData`, home]) {
                    const reader = await makeApp(user.user.id!);
                    await grantTo(user, reader, `fs:${target}:read`);
                    readers.push(reader);
                }

                const row = await server.stores.app.getByUid(closed.uid);
                await server.stores.app.delete(row!.id);

                for (const reader of readers) {
                    expect(
                        await acl.check(asApp(user, reader), inner, 'read'),
                    ).toBe(false);
                }
                expect(await acl.check(user, inner, 'write')).toBe(true);
            });

            it('stays closed to an app granted the home or AppData of a user who shared them', async () => {
                const issuer = await makeUser();
                const holder = await makeUser();
                const closed = await makeApp(issuer.user.id!, {
                    metadata: JSON.stringify({ share_app_data: false }),
                });
                const root = await seedAppData(issuer, closed.uid);
                const inner = acl.fsDescriptor(`${root}/inner`);
                const home = `/${issuer.user.username}`;
                await runWithContext({ actor: issuer }, () =>
                    acl.setUserUser(
                        issuer,
                        holder,
                        acl.fsDescriptor(home),
                        'write',
                    ),
                );
                expect(await acl.check(holder, inner, 'read')).toBe(true);

                for (const target of [home, `${home}/AppData`]) {
                    const entry =
                        await server.stores.fsEntry.getEntryByPath(target);
                    const reader = await makeApp(holder.user.id!);
                    await grantTo(holder, reader, `fs:${entry!.uuid}:read`);
                    expect(
                        await acl.check(asApp(holder, reader), inner, 'read'),
                    ).toBe(false);
                }
            });

            it('opens to an fs grant while that app shares', async () => {
                const user = await makeUser();
                const open = await makeApp(user.user.id!);
                const root = await seedAppData(user, open.uid);
                const reader = await makeApp(user.user.id!);
                await grantTo(user, reader, `fs:${root}:read`);
                expect(
                    await acl.check(
                        asApp(user, reader),
                        acl.fsDescriptor(`${root}/inner`),
                        'read',
                    ),
                ).toBe(true);
            });
        });
    });

    it('leaves one mode standing when two writes race on the same node', async () => {
        const issuer = await makeUser();
        const holder = await makeUser();
        const res = await ownedResource(issuer);

        // Unserialized, each call acts on the same empty snapshot and both
        // grants survive.
        await Promise.all([
            runWithContext({ actor: issuer }, () =>
                acl.setUserUser(issuer, holder, res, 'read'),
            ),
            runWithContext({ actor: issuer }, () =>
                acl.setUserUser(issuer, holder, res, 'write'),
            ),
        ]);

        expect(await grantsOn(issuer, holder, res)).toHaveLength(1);
    });

    it('downgrading a manage share to read revokes the manage grant', async () => {
        const issuer = await makeUser();
        const holder = await makeUser();
        const res = await ownedResource(issuer);
        const uid = res.uid;

        await runWithContext({ actor: issuer }, () =>
            acl.setUserUser(issuer, holder, res, MANAGE_PERM_PREFIX),
        );
        expect(
            await runWithContext({ actor: issuer }, () =>
                acl.setUserUser(issuer, holder, res, 'read'),
            ),
        ).toBe(true);

        // Regression: the manage grant lives outside the `fs:<uid>` prefix,
        // so a stat that only looked there left it behind and the holder kept
        // the right to re-share after being downgraded to read.
        expect(await grantsOn(issuer, holder, res)).toEqual([`fs:${uid}:read`]);
        expect(await acl.check(holder, res, MANAGE_PERM_PREFIX)).toBe(false);
    });

    it('onlyIfHigher still writes when nothing comparable exists', async () => {
        const issuer = await makeUser();
        const holder = await makeUser();
        const res = await ownedResource(issuer);
        expect(
            await runWithContext({ actor: issuer }, () =>
                acl.setUserUser(issuer, holder, res, 'read', {
                    onlyIfHigher: true,
                }),
            ),
        ).toBe(true);
    });

    it('refuses a resource with no ancestor chain', async () => {
        const issuer = await makeUser();
        const holder = await makeUser();
        await expect(
            acl.setUserUser(
                issuer,
                holder,
                { path: '/nowhere', resolveAncestors: async () => [] },
                'read',
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('refuses to grant on a node the issuer does not manage', async () => {
        const issuer = await makeUser();
        const other = await makeUser();
        const holder = await makeUser();
        // A node in someone else's home: the issuer holds no manage:fs:<uid>.
        const res = await ownedResource(other);
        await expect(
            runWithContext({ actor: issuer }, () =>
                acl.setUserUser(issuer, holder, res, 'read'),
            ),
        ).rejects.toMatchObject({ statusCode: 403 });
    });
});

// -- Anyone with the link ---------------------------------------------

describe('ACLService.check — anyone with the link', () => {
    const stranger: Actor = {
        user: { id: 77, uuid: 'u-stranger', username: 'stranger' },
    } as Actor;
    const owner = { id: 5, uuid: 'u-owner', username: 'owner' };

    /** A link share of `mode` on `path`'s node, owned by `owner`. */
    const linked = (
        { service, stores, services }: ReturnType<typeof makeService>,
        path: string,
        mode: string,
        plan = 'business',
    ) => {
        stores.share.listAnyoneReaching.mockImplementation(
            async (uuids: string[]) =>
                uuids.includes(`uid:${path}`)
                    ? [
                          {
                              mode,
                              entryUuid: `uid:${path}`,
                              ownerUserId: owner.id,
                          },
                      ]
                    : [],
        );
        stores.user.getById.mockResolvedValue(owner);
        services.metering.getActorSubscription.mockResolvedValue({ id: plan });
        return service;
    };

    it('opens the node, and what is beneath it, to a signed-in stranger', async () => {
        const made = makeService();
        const service = linked(made, '/owner/docs', 'read');
        expect(
            await service.check(stranger, resource('/owner/docs'), 'read'),
        ).toBe(true);
        expect(
            await service.check(
                stranger,
                resource('/owner/docs/a/b.txt'),
                'see',
            ),
        ).toBe(true);
        // The owner's plan was asked about, not the stranger's.
        expect(
            made.services.metering.getActorSubscription,
        ).toHaveBeenCalledWith(expect.objectContaining({ user: owner }));
    });

    it('grants no more than the mode the link carries', async () => {
        const service = linked(makeService(), '/owner/docs', 'read');
        expect(
            await service.check(stranger, resource('/owner/docs'), 'write'),
        ).toBe(false);
    });

    it('never hands out manage', async () => {
        const service = linked(makeService(), '/owner/docs', 'write');
        expect(
            await service.check(
                stranger,
                resource('/owner/docs'),
                MANAGE_PERM_PREFIX,
            ),
        ).toBe(false);
    });

    it('is silent while the owner is on a free plan', async () => {
        const service = linked(
            makeService(),
            '/owner/docs',
            'read',
            'user_free',
        );
        expect(
            await service.check(stranger, resource('/owner/docs'), 'read'),
        ).toBe(false);
    });

    it('needs no plan where plan gates are switched off', async () => {
        const made = makeService();
        (
            made.service as unknown as { config: Record<string, unknown> }
        ).config.meteringEnforcement = {
            subscriptions: false,
        };
        const service = linked(made, '/owner/docs', 'read', 'user_free');
        expect(
            await service.check(stranger, resource('/owner/docs'), 'read'),
        ).toBe(true);
        expect(
            made.services.metering.getActorSubscription,
        ).not.toHaveBeenCalled();
    });

    it('leaves the link out when asked for the actor’s own reach', async () => {
        const service = linked(makeService(), '/owner/docs', 'read');
        expect(
            await service.check(stranger, resource('/owner/docs'), 'read', {
                anyoneLinks: false,
            }),
        ).toBe(false);
    });

    it('does not reach a sibling of the linked node', async () => {
        const service = linked(makeService(), '/owner/docs', 'write');
        expect(
            await service.check(stranger, resource('/owner/other'), 'read'),
        ).toBe(false);
    });

    it('does not open the node to an app without a grant', async () => {
        const made = makeService();
        const service = linked(made, '/owner/docs', 'write');
        // The app's user reaches the node through the link.
        expect(
            await service.check(stranger, resource('/owner/docs'), 'read'),
        ).toBe(true);
        const app = makeActor({
            user: stranger.user,
            app: { uid: 'app-1', id: 9 },
        });
        expect(
            await service.check(app, resource('/owner/docs/a.txt'), 'read'),
        ).toBe(false);
        expect(
            await service.check(app, resource('/owner/docs'), 'write'),
        ).toBe(false);
    });

    it('opens the node to an app through a grant its user gave', async () => {
        const made = makeService();
        const service = linked(made, '/owner/docs', 'read');
        made.stores.permission.readUserAppPerms.mockResolvedValue([
            { permission: 'fs:uid\\C/owner/docs:read' },
        ]);
        const app = makeActor({
            user: stranger.user,
            app: { uid: 'app-1', id: 9 },
        });
        expect(
            await service.check(app, resource('/owner/docs'), 'read'),
        ).toBe(true);
    });

    it('is not consulted before the cheaper answers', async () => {
        const made = makeService();
        await made.service.check(issuerActor, resource('/issuer/mine'), 'read');
        expect(made.stores.share.listAnyoneReaching).not.toHaveBeenCalled();
    });
});

// -- Filesystem descriptors and refusals --------------------------------

describe('ACLService filesystem descriptors and refusals', () => {
    /** The chain `resource()` builds, served the way `FSEntryStore` would. */
    const withChains = () => {
        const made = makeService();
        const getAncestorChain = vi.fn(async (path: string) =>
            resource(path).resolveAncestors(),
        );
        (made.stores as Record<string, unknown>).fsEntry = { getAncestorChain };
        return { ...made, getAncestorChain };
    };

    /** Let the scan answer `mode` (and nothing else) on `path`. */
    const grant = (
        services: ReturnType<typeof makeService>['services'],
        grants: Array<[path: string, mode: string]>,
    ) =>
        services.permission.scan.mockImplementation(
            async (_actor: unknown, permissions: string[]) =>
                grants.some(([path, mode]) =>
                    permissions.includes(`fs:uid\\C${path}:${mode}`),
                )
                    ? [{ $: 'option', key: 'k' }]
                    : [],
        );

    const refusedWith = async (run: () => Promise<unknown>) => {
        try {
            await run();
        } catch (err) {
            const e = err as {
                statusCode: number;
                message: string;
                legacyCode?: string;
            };
            return {
                status: e.statusCode,
                message: e.message,
                legacyCode: e.legacyCode,
            };
        }
        throw new Error('expected a refusal');
    };

    it('reads a descriptor chain once however many checks share it', async () => {
        const { service, getAncestorChain } = withChains();
        const descriptor = service.fsDescriptor('/victim/secret');

        await service.check(issuerActor, descriptor, 'read');
        await service.check(issuerActor, descriptor, 'write');

        expect(getAncestorChain).toHaveBeenCalledTimes(1);
        expect(getAncestorChain).toHaveBeenCalledWith('/victim/secret');
    });

    it('passes what the actor may do', async () => {
        const { service } = withChains();
        await expect(
            service.assertFsAccess(issuerActor, '/issuer/notes', 'write'),
        ).resolves.toBeUndefined();
    });

    it('answers a node the actor cannot see as absent', async () => {
        const { service } = withChains();
        await expect(
            refusedWith(() =>
                service.assertFsAccess(issuerActor, '/victim/secret', 'write'),
            ),
        ).resolves.toEqual({
            status: 404,
            message: 'Subject does not exist',
            legacyCode: 'subject_does_not_exist',
        });
        await expect(
            refusedWith(() =>
                service.assertFsAccess(issuerActor, '/victim/secret', 'list', {
                    notFoundMessage: 'No such entry: x',
                }),
            ),
        ).resolves.toMatchObject({ status: 404, message: 'No such entry: x' });
    });

    it('answers a visible node as forbidden, in the code the route uses', async () => {
        const { service, services } = withChains();
        grant(services, [['/victim/secret', 'see']]);

        await expect(
            refusedWith(() =>
                service.assertFsAccess(issuerActor, '/victim/secret', 'write'),
            ),
        ).resolves.toEqual({
            status: 403,
            message: 'Forbidden',
            legacyCode: 'forbidden',
        });
        await expect(
            refusedWith(() =>
                service.assertFsAccess(
                    issuerActor,
                    '/victim/secret',
                    'write',
                    FS_ROUTE_REFUSAL,
                ),
            ),
        ).resolves.toMatchObject({ status: 403, legacyCode: 'access_denied' });
    });

    it('hides even a visible node from an app when asked to', async () => {
        const { service, services } = withChains();
        grant(services, [['/victim/secret', 'see']]);
        const app = makeActor({
            user: ISSUER_USER as never,
            app: { uid: 'app-x', id: 7 },
        });

        await expect(
            refusedWith(() =>
                service.assertFsAccess(app, '/victim/secret', 'write', {
                    hideFromApps: true,
                }),
            ),
        ).resolves.toEqual({
            status: 404,
            message: 'Subject does not exist',
            legacyCode: 'subject_does_not_exist',
        });
    });

    it('answers an entry with no path as absent', async () => {
        const { service } = withChains();
        const pathless = null as unknown as string;

        await expect(
            service.check(
                issuerActor,
                { path: pathless, resolveAncestors: async () => [] },
                'see',
            ),
        ).resolves.toBe(false);
        await expect(
            refusedWith(() =>
                service.assertFsAccess(issuerActor, pathless, 'list'),
            ),
        ).resolves.toEqual({
            status: 404,
            message: 'Subject does not exist',
            legacyCode: 'subject_does_not_exist',
        });
    });

    it('lets a create through on write to the parent or to the target', async () => {
        const { service, services } = withChains();
        grant(services, [['/victim/shared', 'write']]);
        await expect(
            service.assertFsCreate(issuerActor, '/victim/shared/new.txt'),
        ).resolves.toBeUndefined();

        grant(services, [['/victim/inbox/mine', 'write']]);
        await expect(
            service.assertFsCreate(issuerActor, '/victim/inbox/mine'),
        ).resolves.toBeUndefined();

        grant(services, [['/victim/inbox', 'see']]);
        await expect(
            refusedWith(() =>
                service.assertFsCreate(
                    issuerActor,
                    '/victim/inbox/x',
                    FS_ROUTE_REFUSAL,
                ),
            ),
        ).resolves.toMatchObject({ status: 403, legacyCode: 'access_denied' });
    });

    it('refuses an app creating a closed app’s AppData root before it exists', async () => {
        const { service, services, stores } = withChains();
        const closed = `app-${uuidv4()}`;
        stores.app.getByUids.mockImplementation(async (uids: string[]) =>
            uids.includes(closed)
                ? new Map([
                      [
                          closed,
                          { uid: closed, metadata: { share_app_data: false } },
                      ],
                  ])
                : new Map(),
        );
        grant(services, [['/issuer/AppData', 'write']]);
        const app = appActor('issuer');

        // The root's parent is visible to the app; a path inside the root isn't.
        for (const [target, status] of [
            [`/issuer/AppData/${closed}`, 403],
            [`/issuer/AppData/${closed}/state.json`, 404],
        ] as const) {
            await expect(
                refusedWith(() =>
                    service.assertFsCreate(app, target, FS_ROUTE_REFUSAL),
                ),
            ).resolves.toMatchObject({ status });
        }
        await expect(
            service.assertFsCreate(app, '/issuer/AppData/notes'),
        ).resolves.toBeUndefined();
    });

    it('maps a described refusal without asking anything else', () => {
        const notFound = aclRefusal({
            status: 404,
            message: 'Subject does not exist',
            fields: { code: 'subject_does_not_exist' },
        });
        expect(notFound.statusCode).toBe(404);
        expect(notFound.legacyCode).toBe('subject_does_not_exist');

        const forbidden = aclRefusal(
            {
                status: 403,
                message: 'Forbidden',
                fields: { code: 'forbidden' },
            },
            { forbiddenCode: 'access_denied' },
        );
        expect(forbidden.statusCode).toBe(403);
        expect(forbidden.legacyCode).toBe('access_denied');
    });
});
