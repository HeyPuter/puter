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
import { makeActor } from '../../core/actor.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import { WORKER_SUBDOMAIN_PREFIX } from '../../stores/subdomain/SubdomainStore.js';
import { installSeatStub } from '../../testFixtures/seatStub.js';
import {
    createTestUser,
    setupPuterTestEnv,
    type PuterTestEnv,
    type TestUserCredentials,
} from '../../testUtil.js';

/** "Anyone with the link" shares an app makes in a folder it was allowed. */
describe('links an app makes', () => {
    let env: PuterTestEnv;
    const paid = new Set<string>();

    beforeAll(async () => {
        env = await setupPuterTestEnv({
            fileLibrary: { publicLinks: true },
        } as never);
        vi.spyOn(
            env.server.services.metering,
            'getActorSubscription',
        ).mockImplementation(
            async (actor) =>
                ({
                    id: paid.has(actor.user?.username ?? '')
                        ? 'business'
                        : 'user_free',
                }) as never,
        );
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
    /** Past the time an opened link is held for. */
    const settle = () => vi.setSystemTime(Date.now() + 6_000);

    type Owner = TestUserCredentials & { id: number };
    type Caller = { token: string };
    const makeUser = async (plan: 'paid' | 'free' = 'paid'): Promise<Owner> => {
        const username = `al${Math.random().toString(36).slice(2, 9)}`;
        const user = await createTestUser(env.server, {
            username,
            password: 'puter-test-user-password',
        });
        if (plan === 'paid') paid.add(username);
        const row = await env.server.stores.user.getByUsername(username);
        return { ...user, id: row!.id };
    };
    const actorOf = async (user: Owner) =>
        makeActor({
            user: (await env.server.stores.user.getById(user.id)) as never,
        });

    type TestApp = Caller & { uid: string; id: number };
    const tokenOf = async (user: Owner, appUid: string) =>
        env.server.services.auth.getUserAppToken(await actorOf(user), appUid);
    const makeApp = async (
        user: Owner,
        metadata?: Record<string, unknown>,
    ): Promise<TestApp> => {
        const row = await env.server.stores.app.create(
            {
                name: `app-link-${crypto.randomUUID().slice(0, 8)}`,
                title: 'Link app',
                index_url: `https://link-${crypto.randomUUID()}.test/`,
                ...(metadata ? { metadata: JSON.stringify(metadata) } : {}),
            },
            { ownerUserId: user.id },
        );
        return {
            uid: row!.uid,
            id: row!.id,
            token: await tokenOf(user, row!.uid),
        };
    };

    const call = async (
        user: Caller,
        method: string,
        path: string,
        body?: unknown,
    ) => {
        const res = await fetch(new URL(path, env.apiOrigin), {
            method,
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${user.token}`,
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : null };
    };

    const entryAt = async (path: string): Promise<FSEntry> => {
        const entry = await env.server.stores.fsEntry.getEntryByPath(path);
        if (!entry) throw new Error(`nothing at ${path}`);
        return entry;
    };
    const writeFile = async (owner: Owner, path: string) => {
        await env.server.services.fs.write(owner.id, {
            fileMetadata: {
                path: `/${owner.username}/${path}`,
                size: 5,
                contentType: 'text/plain',
                createMissingParents: true,
            },
            fileContent: 'hello',
        } as never);
        return entryAt(`/${owner.username}/${path}`);
    };
    const move = async (
        owner: Owner,
        source: FSEntry,
        destination: string,
        extra: Record<string, unknown> = {},
    ) => {
        const { status } = await call(owner, 'POST', '/move', {
            source: { uid: source.uuid },
            destination: { path: destination },
            ...extra,
        });
        expect(status).toBe(200);
    };

    /** As the consent dialog does it, for the signed-in user. */
    const grant = (
        user: Caller,
        app: { uid: string },
        permissions: string[],
        create: boolean | 'dir' | 'file' = false,
    ) =>
        call(user, 'POST', '/auth/grant-user-app', {
            app_uid: app.uid,
            permissions,
            create,
        });
    const allow = async (user: Caller, app: { uid: string }, dir: FSEntry) => {
        const { status, body } = await grant(user, app, [
            `fs:${dir.uuid}:read`,
            `fs:${dir.uuid}:link`,
        ]);
        expect(body).toEqual({});
        expect(status).toBe(200);
    };
    const takeBack = async (
        user: Caller,
        app: { uid: string },
        permission: string,
    ) => {
        const { status } = await call(user, 'POST', '/auth/revoke-user-app', {
            app_uid: app.uid,
            permission,
        });
        expect(status).toBe(200);
    };

    /** Both kinds of link: one opened by its address, one by any account. */
    const NO_ACCOUNT = { anyone: true, requireAccount: false };
    const SIGNED_IN = { anyone: true };
    interface ShareResult {
        status: string;
        code?: string;
        uid?: string;
        url?: string;
        [key: string]: unknown;
    }
    const share = async (
        user: Caller,
        item: { uuid: string },
        recipient: Record<string, unknown> = NO_ACCOUNT,
        extra: Record<string, unknown> = {},
    ): Promise<ShareResult> => {
        const { body } = await call(user, 'POST', '/share', {
            recipients: [recipient],
            items: [{ uid: item.uuid }],
            mode: 'read',
            ...extra,
        });
        return body.results?.[0] ?? body;
    };
    const makeLink = async (
        user: Caller,
        item: { uuid: string },
        extra: Record<string, unknown> = {},
    ) => {
        const result = await share(user, item, NO_ACCOUNT, extra);
        expect(result).toMatchObject({ status: 'success' });
        return { uid: result.uid!, token: result.url!.split('/s/')[1]! };
    };
    const unshare = async (user: Caller, item: { uuid: string }) => {
        const { body } = await call(user, 'POST', '/share/revoke', {
            recipients: [{ anyone: true }],
            items: [{ uid: item.uuid }],
        });
        return body.results?.[0] ?? body;
    };
    const opens = async (token: string) => {
        const res = await fetch(
            new URL(`/share/public/${token}`, env.apiOrigin),
        );
        await res.arrayBuffer();
        return res.status === 200;
    };
    const canRead = async (user: Caller, item: { uuid: string }) =>
        (await call(user, 'POST', '/stat', { uid: item.uuid })).status === 200;
    const linkRows = (item: FSEntry) =>
        env.server.clients.db.read(
            'SELECT * FROM `share` WHERE `fsentry_id` = ? AND `anyone` = 1',
            [item.id],
        );
    type Row = Record<string, unknown>;
    const linksIn = async (user: Caller, path: string): Promise<Row[]> =>
        (await call(user, 'GET', path)).body.items.filter(
            (item: Row) => item.anyone,
        );

    /** An owner whose app may link in `Photos`, with a file in and outside it. */
    const setup = async () => {
        const owner = await makeUser();
        const app = await makeApp(owner);
        const file = await writeFile(owner, 'Photos/trip/a.txt');
        const outside = await writeFile(owner, 'Other/b.txt');
        const dir = await entryAt(`/${owner.username}/Photos`);
        await allow(owner, app, dir);
        return { owner, app, dir, file, outside };
    };

    // -- Asking -------------------------------------------------------

    it('makes both kinds of link in the folder and below it, to read', async () => {
        const { owner, app, dir, file } = await setup();
        const stranger = await makeUser('free');

        for (const item of [dir, file]) {
            const link = await makeLink(app, item);
            expect(await opens(link.token)).toBe(true);
            expect(await canRead(stranger, item)).toBe(false);

            expect(await share(app, item, SIGNED_IN)).toMatchObject({
                status: 'success',
                anyone: true,
                issued_by_app: app.uid,
            });
            expect(await opens(link.token)).toBe(false);
            expect(await canRead(stranger, item)).toBe(true);
            expect(await unshare(app, item)).toMatchObject({
                status: 'success',
            });
            expect(await canRead(stranger, item)).toBe(false);
        }

        await share(app, dir, SIGNED_IN);
        expect(await canRead(stranger, file)).toBe(true);
        // Whether or not the app could write the file itself.
        for (const holds of ['read', 'write']) {
            await grant(owner, app, [`fs:${dir.uuid}:${holds}`]);
            for (const recipient of [NO_ACCOUNT, SIGNED_IN]) {
                expect(
                    await share(app, file, recipient, { mode: 'write' }),
                    `${holds} ${JSON.stringify(recipient)}`,
                ).toMatchObject({ status: 'error', code: 'invalid_mode' });
            }
        }
        expect(await linkRows(file)).toEqual([]);
        // The user's own can still give write.
        expect(
            await share(owner, file, SIGNED_IN, { mode: 'write' }),
        ).toMatchObject({ status: 'success', issued_by_app: null });
    });

    it('refuses an app without it, whatever else the app holds', async () => {
        const { owner, app, outside } = await setup();
        const other = await makeApp(owner);
        const otherDir = await entryAt(`/${owner.username}/Other`);
        await grant(owner, other, [`fs:${otherDir.uuid}:write`]);
        await grant(owner, app, [`fs:${otherDir.uuid}:write`]);

        for (const caller of [other, app]) {
            for (const recipient of [NO_ACCOUNT, SIGNED_IN]) {
                expect(await share(caller, outside, recipient)).toMatchObject({
                    status: 'error',
                    code: 'link_permission_required',
                });
            }
            expect(await unshare(caller, outside)).toMatchObject({
                status: 'error',
                code: 'link_permission_required',
            });
        }
        expect(await linkRows(outside)).toEqual([]);
    });

    it('needs the app to reach the file too', async () => {
        const owner = await makeUser();
        const app = await makeApp(owner);
        const file = await writeFile(owner, 'Photos/a.txt');
        const dir = await entryAt(`/${owner.username}/Photos`);
        expect((await grant(owner, app, [`fs:${dir.uuid}:link`])).status).toBe(
            200,
        );

        expect((await share(app, file)).status).not.toBe('success');
        expect(await canRead(app, file)).toBe(false);
        expect(await linkRows(file)).toEqual([]);
    });

    it('tells an app whether it holds it, from a parent folder too', async () => {
        const { owner, app, dir, file, outside } = await setup();
        const other = await makeApp(owner);
        const asked = [
            `fs:${dir.uuid}:link`,
            `fs:${dir.path}/trip:link`,
            `fs:${file.uuid}:link`,
            `fs:${outside.uuid}:link`,
        ];
        const check = async (caller: Caller, extra = {}) =>
            Object.values(
                (
                    await call(caller, 'POST', '/auth/check-permissions', {
                        permissions: asked,
                        ...extra,
                    })
                ).body.permissions,
            );
        expect(await check(app)).toEqual([true, true, true, false]);
        expect(await check(owner, { app_uid: app.uid })).toEqual([
            true,
            true,
            true,
            false,
        ]);
        expect(await check(other)).toEqual([false, false, false, false]);
    });

    it('is granted by the owner of the folder in person', async () => {
        const { owner, app, dir } = await setup();
        const delegate = await makeUser();
        expect(
            await share(
                owner,
                dir,
                { username: delegate.username },
                { mode: 'manage' },
            ),
        ).toMatchObject({ status: 'success' });
        expect(await canRead(delegate, dir)).toBe(true);
        const theirApp = await makeApp(delegate);
        const permission = `fs:${dir.uuid}:link`;
        expect(await grant(delegate, theirApp, [permission])).toMatchObject({
            status: 403,
            body: { code: 'permission_denied' },
        });
        // The same answer for a folder that isn't there.
        expect(
            await grant(delegate, theirApp, [`fs:${crypto.randomUUID()}:link`]),
        ).toMatchObject({ status: 403, body: { code: 'permission_denied' } });

        const other = await makeApp(owner);
        expect((await grant(app, other, [permission])).status).toBe(403);
        const accessToken = await env.server.services.auth.createAccessToken(
            await actorOf(owner),
            [[`fs:${dir.uuid}:write`]],
        );
        expect(
            (await grant({ token: accessToken }, other, [permission])).status,
        ).toBe(403);
        const fullAccess = {
            ...(await actorOf(owner)),
            accessToken: { uid: 'full', fullAccess: true },
        };
        for (const actor of [
            fullAccess,
            { ...(await actorOf(owner)), viaWorker: true },
        ]) {
            await expect(
                env.server.services.permission.grantUserAppPermission(
                    actor as never,
                    other.uid,
                    permission,
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        }
        expect(await share(other, dir)).toMatchObject({ status: 'error' });
    });

    it('is not granted on a file, a home, AppData or the Trash', async () => {
        const { owner, app, file } = await setup();
        const home = `/${owner.username}`;
        for (const path of [
            file.path,
            home,
            `${home}/AppData`,
            `${home}/Trash`,
        ]) {
            expect(
                await grant(owner, app, [`fs:${path}:link`]),
                path,
            ).toMatchObject({
                status: 400,
                body: { code: 'permission_not_grantable' },
            });
        }
        for (const permission of [
            `manage:fs:${home}/Photos:link`,
            `fs:${home}/Photos:link:read`,
        ]) {
            expect(
                (await grant(owner, app, [permission])).status,
                permission,
            ).toBe(400);
        }
    });

    it("stays out of another app's closed AppData, and inside the app's own", async () => {
        const owner = await makeUser();
        const app = await makeApp(owner);
        const closed = await makeApp(owner, { share_app_data: false });
        const dataOf = async (uid: string) => {
            const file = await writeFile(owner, `AppData/${uid}/out/a.txt`);
            return {
                file,
                dir: await entryAt(`/${owner.username}/AppData/${uid}`),
            };
        };
        const theirs = await dataOf(closed.uid);
        expect(
            await grant(owner, app, [`fs:${theirs.dir.uuid}:link`]),
        ).toMatchObject({ status: 403, body: { code: 'forbidden' } });
        // A grant from before that app closed its data stops counting.
        await env.server.stores.permission.upsertUserAppPerm(
            owner.id,
            app.id,
            `fs:${theirs.dir.uuid}:link`,
            {},
        );
        expect((await share(app, theirs.file)).status).not.toBe('success');
        expect(await linkRows(theirs.file)).toEqual([]);

        const own = await dataOf(app.uid);
        expect(await share(app, own.file)).toMatchObject({
            code: 'link_permission_required',
        });
        expect(
            (await grant(owner, app, [`fs:${own.dir.uuid}:link`])).status,
        ).toBe(200);
        expect(await opens((await makeLink(app, own.file)).token)).toBe(true);
    });

    it('creates the folder it is asked for, never a file', async () => {
        const owner = await makeUser();
        const app = await makeApp(owner);
        const home = `/${owner.username}`;
        const asked = (name: string) => [
            `fs:${home}/${name}:link`,
            `fs:${home}/${name}:write`,
        ];
        expect(
            await grant(owner, app, [`fs:${home}/x:link`], 'file'),
        ).toMatchObject({
            status: 400,
            body: { code: 'permission_not_grantable' },
        });
        expect((await grant(owner, app, asked('Album'), true)).status).toBe(
            200,
        );
        expect((await entryAt(`${home}/Album`)).isDir).toBe(true);
        expect(
            (await grant(owner, app, [`fs:${home}/my.photos:link`], true))
                .status,
        ).toBe(200);
        expect((await entryAt(`${home}/my.photos`)).isDir).toBe(true);
        // A name that looks like a file's, whichever entry comes last.
        for (const [name, modes] of [
            ['v1.0', ['link', 'read']],
            ['v2.0', ['read', 'link']],
        ] as const) {
            expect(
                await grant(
                    owner,
                    app,
                    [
                        `fs:${home}/Album:read`,
                        ...modes.map((mode) => `fs:${home}/${name}:${mode}`),
                    ],
                    true,
                ),
            ).toEqual({ status: 200, body: {} });
            expect((await entryAt(`${home}/${name}`)).isDir).toBe(true);
        }
        const file = await writeFile(owner, 'Album/a.txt');
        expect(await opens((await makeLink(app, file)).token)).toBe(true);
    });

    // -- Whose link ----------------------------------------------------

    it("sees, changes and removes the app's own links only", async () => {
        const { owner, app, dir, file } = await setup();
        const other = await makeApp(owner);
        await allow(owner, other, dir);
        const mine = await makeLink(owner, dir);
        const others = await makeLink(other, file);

        for (const [item, token] of [
            [dir, mine.token],
            [file, others.token],
        ] as const) {
            for (const recipient of [NO_ACCOUNT, SIGNED_IN]) {
                const refused = await share(app, item, recipient, {
                    ...(recipient === NO_ACCOUNT ? { rotate: true } : {}),
                });
                expect(refused).toMatchObject({
                    status: 'error',
                    code: 'link_exists',
                });
                expect(JSON.stringify(refused)).not.toContain(token);
            }
            await unshare(app, item);
            const { body } = await call(
                app,
                'GET',
                `/share/shares?uid=${item.uuid}`,
            );
            expect(JSON.stringify(body)).not.toContain(token);
            settle();
            expect(await opens(token)).toBe(true);
        }
        for (const { uid } of [mine, others]) {
            const { status } = await call(
                app,
                'DELETE',
                `/share/shared-by-me/${uid}`,
            );
            expect(status).toBe(404);
        }

        const sub = await entryAt(`${dir.path}/trip`);
        const own = await makeLink(app, sub);
        const changed = await makeLink(app, sub, { rotate: true });
        expect(changed.token).not.toBe(own.token);
        expect(await opens(own.token)).toBe(false);
        for (const [caller, seen] of [
            [app, true],
            [other, false],
            [owner, true],
        ] as const) {
            const { body } = await call(
                caller,
                'GET',
                `/share/shares?uid=${sub.uuid}`,
            );
            expect(JSON.stringify(body).includes(changed.token)).toBe(seen);
        }
        expect(await unshare(app, sub)).toMatchObject({ status: 'success' });
        expect(await opens(changed.token)).toBe(false);
    });

    it('leaves the user able to see and remove every link', async () => {
        const { owner, app, dir, file } = await setup();
        const onDir = await makeLink(app, dir);
        const onFile = await makeLink(app, file);
        const listed = await linksIn(owner, '/share/shared-by-me');
        expect(listed.map((row) => row.uid).sort()).toEqual(
            [onDir.uid, onFile.uid].sort(),
        );
        expect(listed.every((row) => row.url)).toBe(true);

        expect(await unshare(owner, dir)).toMatchObject({ status: 'success' });
        expect(
            (await call(owner, 'DELETE', `/share/shared-by-me/${onFile.uid}`))
                .status,
        ).toBe(200);
        expect(await opens(onDir.token)).toBe(false);
        expect(await opens(onFile.token)).toBe(false);
    });

    it("becomes the user's when the user shares the item again", async () => {
        const { owner, app, dir, file } = await setup();
        const made = await makeLink(app, file);
        const kept = await makeLink(owner, file);
        expect(kept.token).toBe(made.token);
        expect(await share(app, file)).toMatchObject({ code: 'link_exists' });

        await takeBack(owner, app, `fs:${dir.uuid}:link`);
        settle();
        expect(await opens(kept.token)).toBe(true);
    });

    it('replaces a link that has expired with one of its own', async () => {
        const { owner, app, file } = await setup();
        const old = await makeLink(owner, file, {
            expiresAt: Date.now() + 60_000,
        });
        vi.setSystemTime(Date.now() + 120_000);
        const made = await makeLink(app, file);
        expect(made.token).not.toBe(old.token);
        expect(await opens(old.token)).toBe(false);
        expect(await opens(made.token)).toBe(true);
    });

    it('leaves a stopped or expired link as it was when the new one is refused', async () => {
        const { owner, app, dir, file } = await setup();
        const moved = await makeLink(app, file);
        await move(owner, file, `/${owner.username}/Other`);
        const second = await writeFile(owner, 'Photos/second.txt');
        const expired = await makeLink(owner, second, {
            expiresAt: Date.now() + 60_000,
        });
        vi.setSystemTime(Date.now() + 120_000);

        const count = vi
            .spyOn(env.server.stores.share, 'incrementDailyShareCount')
            .mockResolvedValue(1e9);
        try {
            for (const [caller, item] of [
                [owner, file],
                [app, second],
            ] as const) {
                expect(await share(caller, item)).toMatchObject({
                    code: 'share_daily_limit_reached',
                });
            }
        } finally {
            count.mockRestore();
        }
        expect(await linkRows(second)).toMatchObject([{ uid: expired.uid }]);
        await move(owner, file, `${dir.path}/trip`);
        settle();
        expect(await opens(moved.token)).toBe(true);
    });

    // -- The user's own limits -----------------------------------------

    it("keeps to the plan and the team's policy", async () => {
        const free = await makeUser('free');
        const app = await makeApp(free);
        const file = await writeFile(free, 'Photos/a.txt');
        const dir = await entryAt(`/${free.username}/Photos`);
        await allow(free, app, dir);
        expect(await share(app, file)).toMatchObject({
            code: 'subscription_required',
        });

        paid.add(free.username);
        env.server.services.metering.invalidateActorSubscription(free.uuid);
        const link = await makeLink(app, file);
        const restore = installSeatStub(env.server as never, [free.id], {
            policy: { publicLinks: false },
        });
        try {
            settle();
            expect(await opens(link.token)).toBe(false);
            expect(await share(app, await entryAt(dir.path))).toMatchObject({
                status: 'error',
            });
        } finally {
            restore();
        }

        paid.delete(free.username);
        env.server.services.metering.invalidateActorSubscription(free.uuid);
        settle();
        expect(await opens(link.token)).toBe(false);
    });

    // -- Stopping ------------------------------------------------------

    it.each(['the permission', 'the app'])(
        'stops and drops its links when the user takes back %s',
        async (what) => {
            const { owner, app, dir, file } = await setup();
            const stranger = await makeUser('free');
            const mine = await makeLink(owner, dir);
            const link = await makeLink(app, file);
            const sub = await entryAt(`${dir.path}/trip`);
            await share(app, sub, SIGNED_IN);
            expect(await canRead(stranger, sub)).toBe(true);
            expect(await opens(link.token)).toBe(true);

            await takeBack(
                owner,
                app,
                what === 'the app' ? '*' : `fs:${dir.uuid}:link`,
            );
            settle();
            expect(await opens(link.token)).toBe(false);
            expect(await canRead(stranger, sub)).toBe(false);
            await vi.waitFor(async () => {
                expect(await linkRows(file)).toEqual([]);
                expect(await linkRows(sub)).toEqual([]);
            });

            // Granting it again opens no address from before.
            await allow(owner, app, dir);
            settle();
            expect(await opens(link.token)).toBe(false);
            expect(await canRead(stranger, sub)).toBe(false);
            expect(await opens(mine.token)).toBe(true);
        },
    );

    it('keeps a link that another granted folder still covers', async () => {
        const { owner, app, dir, file } = await setup();
        const sub = await entryAt(`${dir.path}/trip`);
        await allow(owner, app, sub);
        const covered = await makeLink(app, file);
        const onDir = await makeLink(app, dir);

        await takeBack(owner, app, `fs:${dir.uuid}:link`);
        await vi.waitFor(async () => expect(await linkRows(dir)).toEqual([]));
        settle();
        expect(await opens(covered.token)).toBe(true);
        expect(await opens(onDir.token)).toBe(false);
        expect(await linkRows(file)).toHaveLength(1);
    });

    it('keeps a link whose item moved out when another folder is taken back', async () => {
        const { owner, app, dir, file, outside } = await setup();
        const home = `/${owner.username}`;
        const [other, third] = await Promise.all(
            ['Third/c.txt', 'Fourth/d.txt'].map(async (path) => {
                const entry = await writeFile(owner, path);
                return entryAt(
                    entry.path.slice(0, entry.path.lastIndexOf('/')),
                );
            }),
        );
        await allow(owner, app, other!);
        await allow(owner, app, third!);
        const link = await makeLink(app, file);
        const swept = await makeLink(app, other!);
        await move(owner, file, `${home}/Other`);

        await takeBack(owner, app, `fs:${other!.uuid}:link`);
        await vi.waitFor(async () =>
            expect(await linkRows(other!)).toEqual([]),
        );
        await move(owner, file, dir.path);
        settle();
        expect(await opens(link.token)).toBe(true);
        expect(await opens(swept.token)).toBe(false);

        // In a folder that is itself taken back, it goes with the rest there.
        await move(owner, file, third!.path);
        settle();
        expect(await opens(link.token)).toBe(true);
        await takeBack(owner, app, `fs:${third!.uuid}:link`);
        await vi.waitFor(async () => expect(await linkRows(file)).toEqual([]));

        // So does one that is out of its folder when that one is taken back.
        const photo = await writeFile(owner, 'Photos/e.txt');
        const last = await makeLink(app, photo);
        await move(owner, photo, `${home}/Other`);
        await takeBack(owner, app, `fs:${dir.uuid}:link`);
        await vi.waitFor(async () => expect(await linkRows(photo)).toEqual([]));
        await allow(owner, app, await entryAt(`${home}/Other`));
        settle();
        expect(await opens(last.token)).toBe(false);
        expect(await linkRows(outside)).toEqual([]);
    });

    it('keeps a link whose item moved out while its folder is in the Trash', async () => {
        const { owner, app, dir, file, outside } = await setup();
        const home = `/${owner.username}`;
        const other = await entryAt(`${home}/Other`);
        await allow(owner, app, other);
        const link = await makeLink(app, file);
        await makeLink(app, outside);
        await move(owner, file, home);
        await move(owner, dir, `${home}/Trash`);

        await takeBack(owner, app, `fs:${other.uuid}:link`);
        await vi.waitFor(async () =>
            expect(await linkRows(outside)).toEqual([]),
        );
        expect(await linkRows(file)).toHaveLength(1);
        await move(owner, dir, home);
        await move(owner, file, `${home}/Photos`);
        settle();
        expect(await opens(link.token)).toBe(true);
    });

    it('keeps a link that stands in its new folder while the cache and replica lag', async () => {
        const { owner, app, dir, file } = await setup();
        const other = await entryAt(`/${owner.username}/Other`);
        await allow(owner, app, other);
        const link = await makeLink(app, file);
        await makeLink(app, dir);
        await move(owner, file, other.path);

        const { db, redis } = env.server.clients;
        const read = db.read.bind(db);
        const primary = vi.spyOn(db, 'pread').mockImplementation(read as never);
        const replica = vi
            .spyOn(db, 'read')
            .mockImplementation(async (sql: string, params?: unknown[]) =>
                sql.includes('FROM fsentries')
                    ? []
                    : read(sql, params as never),
            );
        // The file where it was, and an earlier folder by the new one's name.
        await redis.set(`prodfsv2:fsentry:id:${file.id}`, JSON.stringify(file));
        await redis.set(
            `prodfsv2:fsentry:path:any:${other.path}`,
            JSON.stringify({ ...other, uuid: crypto.randomUUID() }),
        );
        try {
            await takeBack(owner, app, `fs:${dir.uuid}:link`);
            await vi.waitFor(async () =>
                expect(await linkRows(dir)).toEqual([]),
            );
        } finally {
            replica.mockRestore();
            primary.mockRestore();
            await redis.flushall();
        }
        settle();
        expect(await linkRows(file)).toHaveLength(1);
        expect(await opens(link.token)).toBe(true);
    });

    it('goes through the links of an app only when some could be left over', async () => {
        const { owner, app, outside } = await setup();
        const other = await entryAt(`/${owner.username}/Other`);
        const sweeps = vi.spyOn(env.server.stores.share, 'linksIssuedByApp');
        const ofApp = (uid: string) =>
            sweeps.mock.calls.filter((args) => args[1] === uid);
        try {
            await allow(owner, app, other);
            await makeLink(app, outside);
            await allow(owner, app, other);
            expect(ofApp(app.uid)).toEqual([]);

            const fresh = await makeApp(owner);
            await allow(owner, fresh, other);
            expect(ofApp(fresh.uid).length).toBeGreaterThan(0);
        } finally {
            sweeps.mockRestore();
        }
    });

    it('opens no old address in a folder allowed again after its clean-up failed', async () => {
        const { owner, app, dir, file, outside } = await setup();
        await allow(owner, app, await entryAt(`/${owner.username}/Other`));
        const link = await makeLink(app, file);
        const kept = await makeLink(app, outside);

        const failing = vi
            .spyOn(env.server.stores.share, 'deleteLinks')
            .mockRejectedValueOnce(new Error('database timeout'));
        try {
            await takeBack(owner, app, `fs:${dir.uuid}:link`);
            await vi.waitFor(() => expect(failing).toHaveBeenCalledTimes(1));
        } finally {
            failing.mockRestore();
        }
        expect(await linkRows(file)).toHaveLength(1);

        await allow(owner, app, dir);
        settle();
        expect(await opens(link.token)).toBe(false);
        expect(await linkRows(file)).toEqual([]);
        expect(await opens(kept.token)).toBe(true);
    });

    it('opens no old address of a web app that was deleted and came back', async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'Photos/a.txt');
        const dir = await entryAt(`/${owner.username}/Photos`);
        const origin = `https://link-${crypto.randomUUID()}.test`;
        const permissions = [`fs:${dir.uuid}:read`, `fs:${dir.uuid}:link`];
        // Opening the site for the user is what registers it as an app.
        const allowSite = async () => {
            const { body } = await call(
                owner,
                'POST',
                '/auth/get-user-app-token',
                { origin },
            );
            await grant(owner, { uid: body.app_uid }, permissions);
            const app = await env.server.stores.app.getByUid(body.app_uid);
            return { ...app!, token: body.token as string };
        };
        const before = await allowSite();
        const link = await makeLink(before, file);
        expect(await opens(link.token)).toBe(true);

        await env.server.stores.app.delete(before.id);
        const after = await allowSite();
        expect(after.uid).toBe(before.uid);
        settle();
        expect(await opens(link.token)).toBe(false);
        expect(await linkRows(file)).toEqual([]);
    });

    it('asks for its grants once for a listing, however many links are in it', async () => {
        const { owner, app, dir } = await setup();
        for (const name of ['one', 'two', 'three', 'four']) {
            await writeFile(owner, `Photos/${name}/a.txt`);
            await share(app, await entryAt(`${dir.path}/${name}`), SIGNED_IN);
        }
        const { permission, fsEntry } = env.server.stores;
        const grants = vi.spyOn(permission, 'readUserAppPerms');
        const folders = vi.spyOn(fsEntry, 'getAncestorsByPaths');
        try {
            for (const list of [
                () => call(owner, 'POST', '/readdir', { path: dir.path }),
                () => call(owner, 'GET', '/share/shared-by-me'),
            ]) {
                grants.mockClear();
                folders.mockClear();
                const { status, body } = await list();
                expect(status).toBe(200);
                expect((body.items ?? body).length).toBeGreaterThanOrEqual(4);
                expect(grants).toHaveBeenCalledTimes(1);
                expect(
                    folders.mock.calls.filter(([paths]) => paths.length > 1),
                ).toHaveLength(1);
            }
        } finally {
            grants.mockRestore();
            folders.mockRestore();
        }
    });

    it('stops while the item is out of the folder, and is not listed', async () => {
        const { owner, app, dir, file } = await setup();
        const stranger = await makeUser('free');
        const home = `/${owner.username}`;
        const second = await writeFile(owner, 'Photos/second.txt');
        const link = await makeLink(app, file);
        await share(app, second, SIGNED_IN);

        await move(owner, file, `${home}/Other`);
        await move(owner, second, `${home}/Other`);
        settle();
        expect(await opens(link.token)).toBe(false);
        expect(await canRead(stranger, second)).toBe(false);
        expect(await linksIn(owner, '/share/shared-by-me')).toEqual([]);
        expect(await linksIn(owner, `/share/shares?uid=${file.uuid}`)).toEqual(
            [],
        );

        // The user's own link there starts fresh.
        const mine = await makeLink(owner, file);
        expect(mine.token).not.toBe(link.token);

        await move(owner, second, dir.path);
        expect(await canRead(stranger, second)).toBe(true);
    });

    it('follows the folder when it is moved or renamed', async () => {
        const { owner, app, dir, file } = await setup();
        const link = await makeLink(app, file);
        await move(owner, dir, `/${owner.username}/Other`, {
            new_name: 'Album',
        });
        settle();
        expect(await opens(link.token)).toBe(true);
        expect(await opens((await makeLink(app, dir)).token)).toBe(true);
    });

    it('stops when the folder goes to the Trash, and makes none there', async () => {
        const { owner, app, dir, file } = await setup();
        const link = await makeLink(app, file);
        await move(owner, dir, `/${owner.username}/Trash`);
        settle();
        expect(await opens(link.token)).toBe(false);
        expect((await share(app, file)).status).not.toBe('success');
        expect((await share(app, file, SIGNED_IN)).status).not.toBe('success');
    });

    it('stops when the folder is deleted', async () => {
        const { owner, app, dir, file } = await setup();
        const link = await makeLink(app, file);
        await call(owner, 'POST', '/delete', {
            uid: dir.uuid,
            recursive: true,
        });
        settle();
        expect(await opens(link.token)).toBe(false);
        expect(await linkRows(file)).toEqual([]);
    });

    it('stops when the app is deleted', async () => {
        const { owner, app, dir, file } = await setup();
        const stranger = await makeUser('free');
        const link = await makeLink(app, file);
        await share(app, dir, SIGNED_IN);
        expect(await canRead(stranger, dir)).toBe(true);
        await env.server.stores.app.delete(app.id);
        settle();
        expect(await opens(link.token)).toBe(false);
        expect(await canRead(stranger, dir)).toBe(false);
        expect(await linksIn(owner, '/share/shared-by-me')).toEqual([]);
    });

    it('stops counting when the folder changes hands', async () => {
        const { owner, app, dir, file } = await setup();
        const next = await makeUser();
        const link = await makeLink(app, file);
        // The file stays the owner's, so only the folder can stop the link.
        await env.server.stores.fsEntry.updateEntry(dir.uuid, {
            userId: next.id,
        });
        settle();
        expect((await entryAt(file.path)).userId).toBe(owner.id);
        expect(await opens(link.token)).toBe(false);
        expect(await share(app, file)).toMatchObject({
            code: 'link_permission_required',
        });
    });

    // -- Workers and tokens --------------------------------------------

    it("lets the app's worker use it, and no access token", async () => {
        const { owner, app, dir, file } = await setup();
        const { auth } = env.server.services;
        const actor = await actorOf(owner);
        const { uuid: workerUid } = await env.server.stores.subdomain.create({
            userId: owner.id,
            subdomain: `${WORKER_SUBDOMAIN_PREFIX}linker`,
            appOwner: app.id,
        });
        const worker = {
            token: await auth.createWorkerAppToken(actor, app.uid, 'linker', {
                workerUid,
            }),
        };
        const link = await makeLink(worker, file);
        expect(await opens(link.token)).toBe(true);

        const appActor = makeActor({
            user: actor.user,
            app: { uid: app.uid, id: app.id },
        } as never);
        const permissions: [string][] = [
            [`fs:${dir.uuid}:read`],
            [`fs:${dir.uuid}:link`],
        ];
        for (const token of [
            await auth.createAccessToken(appActor, permissions),
            await auth.createAccessToken(actor, permissions),
        ]) {
            const caller = { token };
            expect((await share(caller, dir)).status).not.toBe('success');
            expect((await unshare(caller, file)).status).not.toBe('success');
            const { body } = await call(
                caller,
                'GET',
                `/share/shares?uid=${file.uuid}`,
            );
            expect(JSON.stringify(body)).not.toContain(link.token);
        }
        settle();
        expect(await opens(link.token)).toBe(true);
        expect(await linkRows(dir)).toEqual([]);
    });
});
