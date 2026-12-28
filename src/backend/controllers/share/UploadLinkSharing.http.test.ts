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
import { runWithContext } from '../../core/context.js';
import { uploadLinkDefaults } from '../../services/share/uploadLink.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import { installSeatStub } from '../../testFixtures/seatStub.js';
import {
    createTestUser,
    setupPuterTestEnv,
    type PuterTestEnv,
    type TestUserCredentials,
} from '../../testUtil.js';
import { newLinkNonce } from '../../util/publicLinkToken.js';

const DAY = 24 * 60 * 60 * 1000;
const GB = 1024 ** 3;
const LINK = { anyone: true, requireAccount: false };

/** Links that take files, as their owner makes, sees and ends them. */
describe('links that take files, for their owner', () => {
    let env: PuterTestEnv;
    let stores: PuterTestEnv['server']['stores'];
    let services: PuterTestEnv['server']['services'];
    const paid = new Set<string>();

    beforeAll(async () => {
        env = await setupPuterTestEnv({
            fileLibrary: { publicLinks: true, uploadLinks: true },
        } as never);
        ({ stores, services } = env.server);
        vi.spyOn(services.metering, 'getActorSubscription').mockImplementation(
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
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

    type Owner = TestUserCredentials & { id: number };
    const makeUser = async (plan: 'paid' | 'free' = 'paid'): Promise<Owner> => {
        const username = `us${Math.random().toString(36).slice(2, 9)}`;
        const user = await createTestUser(env.server, {
            username,
            password: 'puter-test-user-password',
        });
        if (plan === 'paid') paid.add(username);
        const row = await stores.user.getByUsername(username);
        return { ...user, id: row!.id };
    };
    const entryAt = async (path: string): Promise<FSEntry> => {
        const entry = await stores.fsEntry.getEntryByPath(path);
        if (!entry) throw new Error(`nothing at ${path}`);
        return entry;
    };
    const makeFolder = async (owner: Owner, path: string) => {
        await services.fs.mkdir(owner.id, {
            path: `/${owner.username}/${path}`,
            createMissingParents: true,
        });
        return entryAt(`/${owner.username}/${path}`);
    };

    type Row = Record<string, unknown>;
    const call = async (
        user: { token: string },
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
        return { status: res.status, body: await res.json() };
    };
    const share = async (
        user: { token: string },
        entry: FSEntry,
        over: Row = {},
    ): Promise<Row> => {
        const { body } = await call(user, 'POST', '/share', {
            recipients: [LINK],
            items: [{ uid: entry.uuid }],
            mode: 'upload',
            ...over,
        });
        return body.results?.[0] ?? body;
    };
    const unshare = async (owner: Owner, entry: FSEntry, over: Row = {}) => {
        const { body } = await call(owner, 'POST', '/share/revoke', {
            recipients: [{ anyone: true }],
            items: [{ uid: entry.uuid }],
            ...over,
        });
        return body;
    };
    /** The links of a folder, by the kind each is. */
    const linksOf = async (user: { token: string }, entry: FSEntry) => {
        const { body } = await call(
            user,
            'GET',
            `/share/shares?uid=${entry.uuid}`,
        );
        const links = (body.items as Row[]).filter((item) => item.anyone);
        return {
            upload: links.find(({ mode }) => mode === 'upload'),
            viewing: links.find(({ mode }) => mode !== 'upload'),
        };
    };
    const tokenOf = (row: Row | undefined) => String(row?.url).split('/s/')[1]!;
    const open = async (row: Row | undefined) => {
        const res = await fetch(
            new URL(`/share/public/${tokenOf(row)}`, env.apiOrigin),
        );
        return { status: res.status, body: await res.json() };
    };
    const uploadRows = (entry: FSEntry) =>
        env.server.clients.db.read(
            'SELECT * FROM `share` WHERE `fsentry_id` = ? AND `anyone` = 2',
            [entry.id],
        );

    // -- Making and changing one --------------------------------------

    it('is made with limits, and shows them and what it has received', async () => {
        const owner = await makeUser();
        const folder = await makeFolder(owner, 'inbox');
        const made = await share(owner, folder, { title: '  Class  photos ' });
        expect(made).toMatchObject({
            status: 'success',
            mode: 'upload',
            anyone: true,
            requireAccount: false,
            url: expect.stringMatching(/\/s\/[^/]+$/),
            title: 'Class photos',
            maxFileSize: GB,
            maxFiles: 100,
            maxTotalSize: 10 * GB,
            received: { files: 0, bytes: 0 },
            is_new: true,
        });
        const ends = Date.parse(String(made.expiresAt)) - Date.now();
        expect(Math.abs(ends - 14 * DAY)).toBeLessThan(60_000);
        expect((await open(made)).body).toMatchObject({
            mode: 'upload',
            title: 'Class photos',
            username: owner.username,
        });

        await receive(folder, 7);
        const shown = {
            uid: made.uid,
            url: made.url,
            title: 'Class photos',
            maxFiles: 100,
            received: { files: 1, bytes: 7 },
        };
        const { upload } = await linksOf(owner, folder);
        expect(upload).toMatchObject(shown);
        expect(upload).not.toHaveProperty('pausedBecause');
        const { body } = await call(
            owner,
            'GET',
            '/share/shared-by-me?includeTotal=true',
        );
        expect(body).toMatchObject({ total: 1, items: [shown] });
        // Its files land in the folder itself, so nothing below has it.
        const inner = await makeFolder(owner, 'inbox/inner');
        expect((await linksOf(owner, inner)).upload).toBeUndefined();
    });

    const receive = async (folder: FSEntry, size: number) => {
        const { id } = (await stores.share.getUploadLinkOn(folder.id))!;
        await env.server.clients.db.write(
            'UPDATE `share_uploads` SET `files` = 1, `bytes` = ? WHERE `share_id` = ?',
            [size, id],
        );
    };

    it('changes only what is named, and keeps its address and counts', async () => {
        const owner = await makeUser();
        const folder = await makeFolder(owner, 'inbox');
        const first = await share(owner, folder, {
            title: 'Kept',
            maxFiles: 5,
            expiresAt: Date.now() + DAY,
        });
        await receive(folder, 3);
        const kept = {
            uid: first.uid,
            title: 'Kept',
            expiresAt: first.expiresAt,
            received: { files: 1, bytes: 3 },
            is_new: false,
        };
        expect(await share(owner, folder, { maxFiles: 9 })).toMatchObject({
            ...kept,
            url: first.url,
            maxFiles: 9,
        });
        const rotated = await share(owner, folder, { rotate: true });
        expect(rotated).toMatchObject({ ...kept, maxFiles: 9 });
        expect(rotated.url).not.toBe(first.url);
        expect((await open(first)).status).toBe(404);
        expect((await open(rotated)).status).toBe(200);
        expect(await share(owner, folder, { title: null })).toMatchObject({
            title: null,
            maxFiles: 9,
        });
    });

    it('keeps what someone else changed since it was read', async () => {
        const owner = await makeUser();
        const folder = await makeFolder(owner, 'inbox');
        const first = await share(owner, folder, { title: 'Old' });
        const expiresAt = Date.now() + 3 * DAY;
        const save = stores.share.saveUploadLink.bind(stores.share);
        const saving = vi
            .spyOn(stores.share, 'saveUploadLink')
            .mockImplementationOnce(async (input) => {
                await share(owner, folder, { title: 'New', expiresAt });
                return save(input);
            });
        const changed = await share(owner, folder, { maxFiles: 9 });
        saving.mockRestore();
        expect(changed).toMatchObject({
            url: first.url,
            title: 'New',
            maxFiles: 9,
            expiresAt: new Date(expiresAt).toISOString(),
        });
    });

    it('starts over once it has ended, and shows nowhere until then', async () => {
        const owner = await makeUser();
        const folder = await makeFolder(owner, 'inbox');
        const first = await share(owner, folder, {
            title: 'Over',
            maxFiles: 5,
            expiresAt: Date.now() + DAY,
        });
        later(DAY + 1);
        expect((await linksOf(owner, folder)).upload).toBeUndefined();
        const { body } = await call(owner, 'GET', '/share/shared-by-me');
        expect(body.items).toEqual([]);
        const next = await share(owner, folder);
        expect(next).toMatchObject({
            title: null,
            maxFiles: 100,
            received: { files: 0, bytes: 0 },
            is_new: true,
        });
        expect(next.uid).not.toBe(first.uid);
        expect((await open(first)).status).toBe(404);
    });

    it('settles two people making it at once on one address', async () => {
        const owner = await makeUser();
        const folder = await makeFolder(owner, 'inbox');
        const made = await Promise.all([
            share(owner, folder),
            share(owner, folder),
        ]);
        expect(new Set(made.map(({ url }) => url)).size).toBe(1);
        expect(made.filter(({ is_new }) => is_new)).toHaveLength(1);
        expect(await uploadRows(folder)).toHaveLength(1);
    });

    it('is one of 20 at most, not counting those that ended', async () => {
        const owner = await makeUser();
        const folders: FSEntry[] = [];
        for (let i = 0; i < 21; i++) {
            folders.push(await makeFolder(owner, `f${i}`));
        }
        for (const [i, folder] of folders.slice(0, 20).entries()) {
            await stores.share.saveUploadLink({
                issuerUserId: owner.id,
                fsentryId: folder.id,
                nonce: newLinkNonce(),
                rotate: false,
                changes: { expiresAt: Date.now() + (i === 0 ? DAY : 2 * DAY) },
                defaults: uploadLinkDefaults(),
            });
        }
        expect(await share(owner, folders[20]!)).toMatchObject({
            status: 'error',
            code: 'too_many_upload_links',
        });
        // One it has can still be changed.
        expect(await share(owner, folders[5]!)).toMatchObject({
            status: 'success',
        });
        later(DAY + 1);
        expect(await share(owner, folders[20]!)).toMatchObject({
            status: 'success',
        });
    });

    it('counts the links that one call makes for many folders', async () => {
        const owner = await makeUser();
        const folders: FSEntry[] = [];
        for (let i = 0; i < 24; i++) {
            folders.push(await makeFolder(owner, `f${i}`));
        }
        const { body } = await call(owner, 'POST', '/share', {
            recipients: [LINK],
            items: folders.map(({ uuid }) => ({ uid: uuid })),
            mode: 'upload',
        });
        const results = body.results as Row[];
        expect(results.map(({ code }) => code)).toEqual([
            ...Array(20).fill(undefined),
            ...Array(4).fill('too_many_upload_links'),
        ]);
    });

    // -- Who may, and for what ----------------------------------------

    it('is made by the owner in person, on a plan', async () => {
        const free = await makeUser('free');
        const unpaid = await makeFolder(free, 'inbox');
        expect(await share(free, unpaid)).toMatchObject({
            code: 'subscription_required',
        });

        const owner = await makeUser();
        const folder = await makeFolder(owner, 'inbox');
        const delegate = await makeUser();
        await call(owner, 'POST', '/share', {
            recipients: [delegate.username],
            items: [{ uid: folder.uuid }],
            mode: 'manage',
        });
        const actor = makeActor({
            user: (await stores.user.getById(owner.id)) as never,
        });
        const app = await stores.app.create(
            {
                name: `upload-app-${crypto.randomUUID().slice(0, 8)}`,
                title: 'Upload app',
                index_url: `https://upload-${crypto.randomUUID()}.test/`,
            },
            { ownerUserId: owner.id },
        );
        await runWithContext({ actor }, () =>
            services.permission.grantUserAppPermission(
                actor,
                app!.uid,
                `fs:${folder.uuid}:write`,
            ),
        );
        const token = await services.auth.getUserAppToken(actor, app!.uid);
        for (const [who, user] of Object.entries({
            delegate,
            app: { token },
        })) {
            expect(await share(user, folder), who).toMatchObject({
                status: 'error',
                code: 'forbidden',
            });
        }
        expect(await uploadRows(folder)).toEqual([]);

        const { url } = await share(owner, folder);
        const { upload } = await linksOf(delegate, folder);
        expect(upload).toMatchObject({ mode: 'upload' });
        expect(upload).not.toHaveProperty('url');
        expect(JSON.stringify(upload)).not.toContain(tokenOf({ url }));
        expect((await linksOf({ token }, folder)).upload).toBeUndefined();
    });

    it("follows the owner's team and the switch", async () => {
        const owner = await makeUser();
        const folder = await makeFolder(owner, 'inbox');
        const { fileLibrary } = (
            services.uploadLink as unknown as {
                config: { fileLibrary: { uploadLinks: boolean } };
            }
        ).config;
        fileLibrary.uploadLinks = false;
        try {
            expect(await share(owner, folder)).toMatchObject({
                code: 'not_enabled',
            });
        } finally {
            fileLibrary.uploadLinks = true;
        }
        installSeatStub(env.server as never, [owner.id], {
            policy: { publicLinks: false },
        });
        expect(await share(owner, folder)).toMatchObject({ status: 'error' });
        expect(await uploadRows(folder)).toEqual([]);
    });

    it('is for people without an account, and its options for it alone', async () => {
        const owner = await makeUser();
        const folder = await makeFolder(owner, 'inbox');
        const other = await makeUser();
        for (const recipient of [
            { anyone: true },
            { anyone: true, requireAccount: true },
            other.username,
        ]) {
            expect(
                await share(owner, folder, { recipients: [recipient] }),
            ).toMatchObject({ code: 'invalid_mode' });
        }
        for (const [recipient, mode] of [
            [LINK, 'read'],
            [{ anyone: true }, 'read'],
            [other.username, 'read'],
        ]) {
            expect(
                await share(owner, folder, {
                    recipients: [recipient],
                    mode,
                    maxFiles: 5,
                }),
            ).toMatchObject({ code: 'bad_request' });
        }
        for (const wrong of [
            { expiresAt: null },
            { expiresAt: Date.now() + 91 * DAY },
            { maxFiles: 10_001 },
            { maxFileSize: 6 * GB },
            { maxTotalSize: 0 },
            { title: 'x'.repeat(101) },
        ]) {
            expect(await share(owner, folder, wrong)).toMatchObject({
                code: 'bad_request',
            });
        }
        const rows = await env.server.clients.db.read(
            'SELECT * FROM `share` WHERE `fsentry_id` = ?',
            [folder.id],
        );
        expect(rows).toEqual([]);
    });

    it.each(['for all', 'for this account'])(
        'leaves other shares as they were while the switch is off %s',
        async (which) => {
            const owner = await makeUser();
            const folder = await makeFolder(owner, 'inbox');
            const other = await makeUser();
            const { fileLibrary } = (
                services.uploadLink as unknown as {
                    config: { fileLibrary: Record<string, unknown> };
                }
            ).config;
            const before = { ...fileLibrary };
            if (which === 'for all') fileLibrary.uploadLinks = false;
            else fileLibrary.userIds = [owner.id + 1_000_000];
            try {
                const ignored = {
                    mode: 'read',
                    title: 5,
                    maxFileSize: 'big',
                    maxFiles: 5,
                    maxTotalSize: -1,
                };
                for (const recipient of [{ anyone: true }, other.username]) {
                    expect(
                        await share(owner, folder, {
                            recipients: [recipient],
                            ...ignored,
                        }),
                    ).toMatchObject({ status: 'success', mode: 'read' });
                }
                for (const mode of ['nothing', 7]) {
                    await share(owner, folder, {
                        recipients: [{ anyone: true }],
                        mode: 'read',
                    });
                    expect(
                        await unshare(owner, folder, { mode }),
                    ).toMatchObject({ revoked: 1 });
                }
            } finally {
                delete fileLibrary.userIds;
                Object.assign(fileLibrary, before);
            }
        },
    );

    it('stays when the other link ends while the switch is off', async () => {
        const owner = await makeUser();
        const folder = await makeFolder(owner, 'inbox');
        const link = await share(owner, folder);
        const { fileLibrary } = (
            services.uploadLink as unknown as {
                config: { fileLibrary: Record<string, unknown> };
            }
        ).config;
        const deleting = vi.spyOn(stores.share, 'deleteUploadLink');
        fileLibrary.uploadLinks = false;
        try {
            for (const over of [{ mode: 'read' }, {}]) {
                await share(owner, folder, { mode: 'read' });
                expect(await unshare(owner, folder, over)).toMatchObject({
                    revoked: 1,
                });
            }
            // Asked for by itself, it is refused and not taken for the other.
            await share(owner, folder, { mode: 'read' });
            expect(
                await unshare(owner, folder, { mode: 'upload' }),
            ).toMatchObject({
                revoked: 0,
                results: [{ code: 'not_enabled' }],
            });
            expect(await stores.share.getAnyone(folder.id)).toBeTruthy();
            await unshare(owner, folder, { mode: 'read' });
            expect(deleting).not.toHaveBeenCalled();
        } finally {
            fileLibrary.uploadLinks = true;
            deleting.mockRestore();
        }
        expect(await linksOf(owner, folder)).toMatchObject({
            upload: { url: link.url },
            viewing: undefined,
        });
        expect((await open(link)).status).toBe(200);
    });

    it('is for a folder of files, not for a place that has a meaning', async () => {
        const owner = await makeUser();
        await services.fs.write(owner.id, {
            fileMetadata: { path: `/${owner.username}/a.txt`, size: 1 },
            fileContent: 'a',
        } as never);
        await makeFolder(owner, 'AppData/app-1/in');
        await makeFolder(owner, 'Trash/in');
        for (const path of [
            '/a.txt',
            '',
            '/AppData',
            '/AppData/app-1/in',
            '/Trash',
            '/Trash/in',
        ]) {
            const entry = await entryAt(`/${owner.username}${path}`);
            expect(await share(owner, entry), path).toMatchObject({
                status: 'error',
                code: 'cannot_share_item',
            });
            expect(await uploadRows(entry)).toEqual([]);
        }
    });

    // -- A folder that people nobody named can see --------------------

    const view = (owner: Owner, entry: FSEntry, requireAccount = false) =>
        share(owner, entry, {
            mode: 'read',
            recipients: [{ anyone: true, requireAccount }],
        });
    const publish = (owner: Owner, dir: FSEntry) =>
        stores.subdomain.create({
            userId: owner.id,
            subdomain: `up-${Math.random().toString(36).slice(2, 10)}`,
            rootDirId: dir.id,
        });

    it.each<[string, string, (owner: Owner, outer: FSEntry) => unknown]>([
        ['published', 'outer/in', publish],
        ['in Public', 'Public/in', () => undefined],
        ['open to anyone', 'outer/in', (owner, outer) => view(owner, outer)],
        [
            'open to any account',
            'outer/in',
            (owner, outer) => view(owner, outer, true),
        ],
    ])('is not made for a folder that is %s', async (_what, path, show) => {
        const owner = await makeUser();
        const folder = await makeFolder(owner, path);
        await show(
            owner,
            await entryAt(`/${owner.username}/${path.split('/')[0]}`),
        );
        expect(await share(owner, folder)).toMatchObject({
            status: 'error',
            code: 'folder_is_public',
        });
        expect(await uploadRows(folder)).toEqual([]);
    });

    it('stops while a viewing link is on the folder, and says so', async () => {
        const owner = await makeUser();
        const folder = await makeFolder(owner, 'album');
        const made = await share(owner, folder);
        const viewing = await view(owner, folder);
        expect(viewing).toMatchObject({ status: 'success', mode: 'read' });
        expect((await open(viewing)).body).toMatchObject({ uid: folder.uuid });
        expect((await open(made)).status).toBe(404);

        const links = await linksOf(owner, folder);
        expect(links.upload).toMatchObject({
            url: made.url,
            pausedBecause: 'sharedWithAnyone',
        });
        expect(links.viewing).toMatchObject({ url: viewing.url });
        expect(links.viewing).not.toHaveProperty('pausedBecause');
        const { body } = await call(owner, 'GET', '/share/shared-by-me');
        expect(
            Object.fromEntries(
                (body.items as Row[]).map((row) => [
                    row.mode,
                    row.pausedBecause,
                ]),
            ),
        ).toEqual({ upload: 'sharedWithAnyone', read: undefined });

        expect(await unshare(owner, folder, { mode: 'read' })).toMatchObject({
            revoked: 1,
        });
        expect((await open(viewing)).status).toBe(404);
        expect((await open(made)).status).toBe(200);
        expect((await linksOf(owner, folder)).upload).not.toHaveProperty(
            'pausedBecause',
        );
    });

    // -- Ending one ---------------------------------------------------

    it('ends by its mode, with the other link, or by its uid', async () => {
        const owner = await makeUser();
        const folder = await makeFolder(owner, 'both');
        const both = async () => {
            const upload = await share(owner, folder, { title: 'again' });
            if (upload.status === 'success') await view(owner, folder);
        };
        const standing = async () => {
            const { upload, viewing } = await linksOf(owner, folder);
            return [Boolean(upload), Boolean(viewing)];
        };
        await both();
        expect(await standing()).toEqual([true, true]);
        expect(await unshare(owner, folder, { mode: 'nothing' })).toMatchObject(
            {
                revoked: 0,
                results: [{ code: 'invalid_mode' }],
            },
        );
        expect(
            await unshare(owner, folder, {
                recipients: [{ anyone: true, requireAccount: true }],
            }),
        ).toMatchObject({ revoked: 0 });
        expect(await standing()).toEqual([true, true]);
        expect(await unshare(owner, folder, { mode: 'upload' })).toMatchObject({
            revoked: 1,
        });
        expect(await standing()).toEqual([false, true]);
        expect(await unshare(owner, folder, { mode: 'upload' })).toMatchObject({
            revoked: 0,
        });

        await unshare(owner, folder);
        await both();
        expect(await unshare(owner, folder)).toMatchObject({ revoked: 2 });
        expect(await standing()).toEqual([false, false]);

        const { uid, ...made } = await share(owner, folder);
        const { body } = await call(
            owner,
            'DELETE',
            `/share/shared-by-me/${uid}`,
        );
        expect(body).toEqual({ uid, revoked: 1 });
        expect((await open(made)).status).toBe(404);
    });

    it('gives an account nothing', async () => {
        const owner = await makeUser();
        const other = await makeUser();
        const folder = await makeFolder(owner, 'inbox');
        await share(owner, folder);
        const { body } = await call(other, 'GET', '/share/shared-with-me');
        expect(body.items).toEqual([]);
        for (const [path, json] of [
            ['/stat', { uid: folder.uuid }],
            ['/readdir', { uid: folder.uuid }],
            ['/mkdir', { parent: folder.path, path: 'mine' }],
        ] as const) {
            const res = await call(other, 'POST', path, json);
            expect(res.status, path).toBeGreaterThanOrEqual(400);
        }
        expect(await share(other, folder)).toMatchObject({ status: 'error' });
    });

    it('is announced when made, renewed or ended, never with its address', async () => {
        const owner = await makeUser();
        const folder = await makeFolder(owner, 'inbox');
        const seen: Row[] = [];
        for (const key of ['share.granted', 'share.withdrawn'] as const) {
            env.server.clients.event.on(key, (_key, data) => {
                const { entry, ...rest } = data as unknown as Row & {
                    entry: FSEntry;
                };
                if (entry.uuid === folder.uuid) seen.push({ key, ...rest });
            });
        }
        const made = await share(owner, folder);
        await share(owner, folder, { title: 'no news' });
        const rotated = await share(owner, folder, { rotate: true });
        await unshare(owner, folder);
        const link = {
            recipient: { kind: 'anyone', requireAccount: false },
            mode: 'upload',
        };
        expect(seen).toEqual([
            expect.objectContaining({ ...link, isNew: true }),
            expect.objectContaining({ ...link, isNew: false, rotated: true }),
            { ...link, key: 'share.withdrawn', actorUserId: owner.id },
        ]);
        const told = JSON.stringify(seen);
        for (const row of [made, rotated]) {
            expect(told).not.toContain(tokenOf(row).split('.')[1]);
        }
    });
});
