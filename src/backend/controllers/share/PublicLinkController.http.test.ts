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
import { HttpError } from '../../core/http/HttpError.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import { installSeatStub } from '../../testFixtures/seatStub.js';
import {
    createTestUser,
    setupPuterTestEnv,
    type PuterTestEnv,
    type TestUserCredentials,
} from '../../testUtil.js';

/** Links that need no account, over HTTP: made by an owner, opened by nobody. */
describe('links that need no account', () => {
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

    // Only the clock: links are held for seconds and expire in days.
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
    });
    afterEach(() => {
        vi.useRealTimers();
    });
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
    /** Past the time an opened link is held for. */
    const settle = () => later(6_000);
    const HOUR = 3_600_000;

    type Owner = TestUserCredentials & { id: number };
    const makeUser = async (plan: 'paid' | 'free' = 'paid'): Promise<Owner> => {
        const username = `pl${Math.random().toString(36).slice(2, 9)}`;
        const user = await createTestUser(env.server, {
            username,
            password: 'puter-test-user-password',
        });
        if (plan === 'paid') paid.add(username);
        const row = await env.server.stores.user.getByUsername(username);
        return { ...user, id: row!.id };
    };

    const entryAt = async (path: string): Promise<FSEntry> => {
        const entry = await env.server.stores.fsEntry.getEntryByPath(path);
        if (!entry) throw new Error(`nothing at ${path}`);
        return entry;
    };
    const writeFile = async (
        owner: Owner,
        path: string,
        content = 'hello',
        contentType = 'text/plain',
    ) => {
        await env.server.services.fs.write(owner.id, {
            fileMetadata: {
                path: `/${owner.username}/${path}`,
                size: Buffer.byteLength(content),
                contentType,
                createMissingParents: true,
            },
            fileContent: content,
        } as never);
        return entryAt(`/${owner.username}/${path}`);
    };

    interface ShareResult {
        status: string;
        code?: string;
        uid?: string;
        url?: string;
        requireAccount?: boolean;
        expiresAt?: string | null;
        is_new?: boolean;
        [key: string]: unknown;
    }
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
    const LINK = { anyone: true, requireAccount: false };
    const share = async (
        user: { token: string },
        uid: string,
        extra: Record<string, unknown> = {},
    ): Promise<ShareResult> => {
        const { body } = await call(user, 'POST', '/share', {
            recipients: [LINK],
            items: [{ uid }],
            mode: 'read',
            ...extra,
        });
        return body.results?.[0] ?? body;
    };
    const makeLink = async (
        user: { token: string },
        uid: string,
        extra: Record<string, unknown> = {},
    ) => {
        const result = await share(user, uid, extra);
        expect(result).toMatchObject({ status: 'success' });
        return { ...result, token: result.url!.split('/s/')[1]! };
    };
    const revoke = (
        user: { token: string },
        uid: string,
        recipient: Record<string, unknown> = { anyone: true },
    ) =>
        call(user, 'POST', '/share/revoke', {
            recipients: [recipient],
            items: [{ uid }],
        });

    /** A visitor's request: no session, no token but the link's. */
    const visit = (path: string, init?: RequestInit) =>
        fetch(new URL(`/share/public/${path}`, env.apiOrigin), init);
    const opens = async (token: string) => {
        const res = await visit(token);
        await res.arrayBuffer();
        return res.status === 200;
    };
    const DEAD = {
        error: 'This link does not exist or no longer works',
        message: 'This link does not exist or no longer works',
        code: 'link_not_found',
    };
    const expectDead = async (path: string) => {
        const res = await visit(path);
        expect(res.status, path).toBe(404);
        expect(await res.json(), path).toEqual(DEAD);
        expect(res.headers.get('cache-control')).toBe('private, no-store');
    };

    /** `dir/{a.txt, sub/b.txt}` beside a sibling whose path starts the same. */
    const makeTree = async (owner: Owner) => {
        const a = await writeFile(owner, 'dir/a.txt', 'aaaaa');
        const b = await writeFile(owner, 'dir/sub/b.txt', 'bbbbbbb');
        const sibling = await writeFile(owner, 'dir-two/c.txt', 'ccc');
        const at = (path: string) => entryAt(`/${owner.username}/${path}`);
        return {
            a,
            b,
            sibling,
            dir: await at('dir'),
            sub: await at('dir/sub'),
            siblingDir: await at('dir-two'),
        };
    };

    // -- Opening ------------------------------------------------------

    it('shows a folder, its pages and its files, and nothing about the owner', async () => {
        const owner = await makeUser();
        const { dir, sub, a, b } = await makeTree(owner);
        const { token, url } = await makeLink(owner, dir.uuid);
        expect(url).toBe(`${env.origin}/s/${token}`);

        const about = await visit(token);
        expect(about.status).toBe(200);
        expect(await about.json()).toEqual({
            uid: dir.uuid,
            name: 'dir',
            isDir: true,
            size: null,
            type: 'folder',
            expiresAt: null,
        });

        const first = await (await visit(`${token}/items?limit=1`)).json();
        expect(first).toEqual({
            items: [
                {
                    uid: a.uuid,
                    name: 'a.txt',
                    isDir: false,
                    size: 5,
                    type: 'text/plain; charset=utf-8',
                },
            ],
            cursor: expect.any(String),
        });
        const rest = await (
            await visit(
                `${token}/items?limit=1&cursor=${encodeURIComponent(first.cursor)}`,
            )
        ).json();
        expect(rest).toEqual({
            items: [
                {
                    uid: sub.uuid,
                    name: 'sub',
                    isDir: true,
                    size: null,
                    type: 'folder',
                },
            ],
        });
        const inside = await visit(`${token}/items?folder=${sub.uuid}`);
        const listed = await inside.text();
        expect(JSON.parse(listed).items).toHaveLength(1);
        expect(listed).not.toContain(owner.username);

        const file = await visit(`${token}/file/${b.uuid}`);
        expect(file.status).toBe(200);
        expect(await file.text()).toBe('bbbbbbb');
    });

    it('opens a single file, and nothing beside it', async () => {
        const owner = await makeUser();
        const { a, b } = await makeTree(owner);
        const { token } = await makeLink(owner, a.uuid);

        expect(await (await visit(token)).json()).toMatchObject({
            uid: a.uuid,
            isDir: false,
            size: 5,
        });
        expect((await visit(`${token}/file/${a.uuid}`)).status).toBe(200);
        await expectDead(`${token}/file/${b.uuid}`);
        await expectDead(`${token}/items`);
    });

    it('answers a range, a download and a range past the end', async () => {
        const owner = await makeUser();
        const file = await writeFile(
            owner,
            'r\u00e9sum\u00e9.txt',
            '0123456789',
        );
        const { token } = await makeLink(owner, file.uuid);
        const path = `${token}/file/${file.uuid}`;

        const part = await visit(path, { headers: { range: 'bytes=2-4' } });
        expect(part.status).toBe(206);
        expect(part.headers.get('content-range')).toBe('bytes 2-4/10');
        expect(await part.text()).toBe('234');

        const inline = await visit(path);
        expect(inline.headers.get('content-disposition')).toMatch(/^inline/);
        await inline.arrayBuffer();
        const saved = await visit(`${path}?download=1`);
        expect(saved.headers.get('content-disposition')).toMatch(/^attachment/);
        await saved.arrayBuffer();

        for (const range of ['x', 'bytes=5-1', 'bytes=0-1,3-4']) {
            const whole = await visit(path, { headers: { range } });
            expect(whole.status).toBe(200);
            expect(await whole.text()).toBe('0123456789');
        }

        const past = await visit(path, { headers: { range: 'bytes=50-' } });
        expect(past.status).toBe(416);
        expect(await past.text()).not.toContain(owner.username);
    });

    it('is never cached, never says where it came from, and runs nothing', async () => {
        const owner = await makeUser();
        const kinds: Array<[string, string, boolean]> = [
            ['x.html', 'text/html', true],
            ['x.svg', 'image/svg+xml', true],
            ['x.rss', 'application/rss+xml', true],
            ['x.odd', 'application/x-odd', true],
            ['x.png', 'image/png', false],
            ['x.pdf', 'application/pdf', false],
        ];
        const files = [];
        for (const [name, type, sandboxed] of kinds) {
            const { uuid } = await writeFile(owner, `web/${name}`, 'x', type);
            files.push({ uuid, sandboxed, type });
        }
        const dir = await entryAt(`/${owner.username}/web`);
        const { token } = await makeLink(owner, dir.uuid);

        for (const path of [
            token,
            `${token}/items`,
            ...files.map((file) => `${token}/file/${file.uuid}`),
        ]) {
            const { headers } = await visit(path);
            expect(headers.get('cache-control')).toBe('private, no-store');
            expect(headers.get('referrer-policy')).toBe('no-referrer');
            expect(headers.get('x-content-type-options')).toBe('nosniff');
            expect(headers.get('x-robots-tag')).toContain('noindex');
        }
        for (const { uuid, sandboxed, type } of files) {
            const { headers } = await visit(`${token}/file/${uuid}`);
            expect(
                headers.get('content-security-policy')?.includes('sandbox') ??
                    false,
                type,
            ).toBe(sandboxed);
        }
    });

    it('sends someone downloading from a link that ended to its page', async () => {
        const owner = await makeUser();
        const { uuid } = await writeFile(owner, 'web/one', 'x');
        const { token } = await makeLink(owner, uuid);
        const path = `${token}/file/${uuid}?download=1`;
        const page: RequestInit = {
            headers: { 'sec-fetch-dest': 'document' },
            redirect: 'manual',
        };
        expect((await visit(path, page)).status).toBe(200);

        await revoke(owner, uuid, { anyone: true });
        const ended = await visit(path, page);
        expect(ended.status).toBe(302);
        expect(ended.headers.get('location')).toBe(`${env.origin}/s/${token}`);
        expect((await visit(path, { redirect: 'manual' })).status).toBe(404);
        const odd = `${encodeURIComponent('//evil.test')}/file/${uuid}`;
        expect((await visit(odd, page)).status).toBe(404);
    });

    it('sends someone to its page while the link can’t be checked', async () => {
        const owner = await makeUser();
        const { uuid } = await writeFile(owner, 'web/later', 'x');
        const { token } = await makeLink(owner, uuid);
        const leaveTeam = installSeatStub(env.server as never, [owner.id], {
            policy: {},
        });
        const policies = env.server.stores.teamPolicies!;
        const checking = vi
            .spyOn(policies, 'effectiveFor')
            .mockRejectedValue(new Error('unavailable'));
        const path = `${token}/file/${uuid}`;
        const asPage = await visit(path, {
            headers: { 'sec-fetch-dest': 'document' },
            redirect: 'manual',
        });
        const asData = await visit(path, { redirect: 'manual' });
        checking.mockRestore();
        leaveTeam();
        expect(asPage.status).toBe(302);
        expect(asPage.headers.get('location')).toBe(`${env.origin}/s/${token}`);
        expect(asData.status).toBe(503);
        expect(await asData.json()).toMatchObject({ code: 'link_unavailable' });
    });

    it.each(['image/png, text/html', 'text/plain, text/html'])(
        'runs nothing in a file typed %s',
        async (contentType) => {
            const owner = await makeUser();
            const { uuid } = await writeFile(owner, 'web/two', 'x');
            const { token } = await makeLink(owner, uuid);
            // The S3 stand-in refuses such a type, so it is put on the way out.
            const { s3Object } = env.server.stores;
            const read = s3Object.getObjectStream.bind(s3Object);
            const typed = vi
                .spyOn(s3Object, 'getObjectStream')
                .mockImplementation(async (...args) => ({
                    ...(await read(...args)),
                    contentType,
                }));
            try {
                const { headers } = await visit(`${token}/file/${uuid}`);
                expect(headers.get('content-type')).toContain(contentType);
                expect(headers.get('content-security-policy')).toContain(
                    'sandbox',
                );
            } finally {
                typed.mockRestore();
            }
        },
    );

    it('bills the owner, whoever is asking', async () => {
        const owner = await makeUser();
        const visitor = await makeUser();
        const file = await writeFile(owner, 'billed.txt', 'x'.repeat(2_000));
        const { token } = await makeLink(owner, file.uuid);
        const metered = vi.spyOn(
            env.server.services.metering,
            'bufferIncrementUsages',
        );
        try {
            for (const headers of [
                {},
                { authorization: `Bearer ${visitor.token}` },
            ]) {
                metered.mockClear();
                const res = await visit(`${token}/file/${file.uuid}`, {
                    headers: headers as Record<string, string>,
                });
                await res.arrayBuffer();
                await vi.waitFor(() => expect(metered).toHaveBeenCalled());
                expect(
                    metered.mock.calls.map(([actor]) => actor.user?.username),
                ).toEqual([owner.username]);
            }
        } finally {
            metered.mockRestore();
        }
    });

    it('answers a HEAD with the headers alone, and bills no more', async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'big.txt', 'x'.repeat(200_000));
        const { token } = await makeLink(owner, file.uuid);
        const metered = vi.spyOn(
            env.server.services.metering,
            'bufferIncrementUsages',
        );
        try {
            const res = await visit(`${token}/file/${file.uuid}`, {
                method: 'HEAD',
            });
            expect(res.status).toBe(200);
            expect(res.headers.get('content-length')).toBe('200000');
            await vi.waitFor(() => expect(metered).toHaveBeenCalled());
            const [, usages] = metered.mock.calls[0]!;
            expect(
                usages.find(({ usageType }) => usageType === 'egress:bytes')!
                    .usageAmount,
            ).toBeLessThan(5_000);
        } finally {
            metered.mockRestore();
        }
    });

    // -- What sits under a link ---------------------------------------

    it('refuses anything that does not sit under the shared folder', async () => {
        const owner = await makeUser();
        const stranger = await makeUser();
        const tree = await makeTree(owner);
        const theirs = await writeFile(stranger, 'theirs.txt');
        const home = await entryAt(`/${owner.username}`);
        const { token } = await makeLink(owner, tree.dir.uuid);

        for (const uid of [
            tree.sibling.uuid,
            tree.siblingDir.uuid,
            home.uuid,
            theirs.uuid,
            crypto.randomUUID(),
            'not-a-uid',
        ]) {
            await expectDead(`${token}/file/${uid}`);
            await expectDead(`${token}/preview/${uid}`);
            await expectDead(`${token}/items?folder=${uid}`);
        }
        // A folder has no bytes, and a file no items.
        await expectDead(`${token}/file/${tree.sub.uuid}`);
        await expectDead(`${token}/items?folder=${tree.a.uuid}`);
    });

    it('stops showing what is moved out, though its old path is remembered', async () => {
        const owner = await makeUser();
        const { dir, b, sub, siblingDir } = await makeTree(owner);
        const { token } = await makeLink(owner, dir.uuid);
        expect((await visit(`${token}/file/${b.uuid}`)).status).toBe(200);

        await env.server.services.fs.move(owner.id, {
            source: sub,
            destinationParent: siblingDir,
        });
        await expectDead(`${token}/file/${b.uuid}`);
        await expectDead(`${token}/items?folder=${sub.uuid}`);
    });

    it('looks an item up once for a few seconds, for each link', async () => {
        const owner = await makeUser();
        const { dir, b, siblingDir } = await makeTree(owner);
        const { token } = await makeLink(owner, dir.uuid);
        const other = await makeLink(owner, siblingDir.uuid);
        const lookups = vi.spyOn(
            env.server.stores.fsEntry,
            'getAncestorUuidsFromPrimary',
        );
        try {
            for (let i = 0; i < 3; i++) {
                const res = await visit(`${token}/file/${b.uuid}`);
                expect(await res.text()).toBe('bbbbbbb');
            }
            expect(lookups).toHaveBeenCalledTimes(1);
            await expectDead(`${other.token}/file/${b.uuid}`);

            settle();
            lookups.mockClear();
            await (await visit(`${token}/file/${b.uuid}`)).text();
            expect(lookups).toHaveBeenCalledTimes(1);
        } finally {
            lookups.mockRestore();
        }
    });

    it('stops showing a folder that is deleted', async () => {
        const owner = await makeUser();
        const { dir, sub } = await makeTree(owner);
        const { token } = await makeLink(owner, dir.uuid);
        const items = `${token}/items?folder=${sub.uuid}`;
        expect((await visit(items)).status).toBe(200);
        await env.server.services.fs.remove(owner.id, {
            entry: sub,
            recursive: true,
        });
        await expectDead(items);
    });

    it('does not hold on to what is moved out while it is looked up', async () => {
        const owner = await makeUser();
        const { dir, b, sub, siblingDir } = await makeTree(owner);
        const { token } = await makeLink(owner, dir.uuid);
        const { fsEntry } = env.server.stores;
        const real = fsEntry.getAncestorUuidsFromPrimary.bind(fsEntry);
        const lookup = vi
            .spyOn(fsEntry, 'getAncestorUuidsFromPrimary')
            .mockImplementationOnce(async (uid) => {
                const found = await real(uid);
                await env.server.services.fs.move(owner.id, {
                    source: sub,
                    destinationParent: siblingDir,
                });
                return found;
            });
        try {
            await (await visit(`${token}/file/${b.uuid}`)).arrayBuffer();
            await expectDead(`${token}/file/${b.uuid}`);
        } finally {
            lookup.mockRestore();
        }
    });

    it('goes by the parents, not by a path that says otherwise', async () => {
        const owner = await makeUser();
        const { dir, sibling } = await makeTree(owner);
        const { token } = await makeLink(owner, dir.uuid);
        await env.server.clients.db.write(
            'UPDATE `fsentries` SET `path` = ? WHERE `uuid` = ?',
            [`${dir.path}/planted.txt`, sibling.uuid],
        );
        await expectDead(`${token}/file/${sibling.uuid}`);
    });

    it('does not follow or list a shortcut', async () => {
        const owner = await makeUser();
        const { dir, sibling, siblingDir } = await makeTree(owner);
        const shortcuts = [];
        for (const target of [sibling, siblingDir]) {
            shortcuts.push(
                await env.server.services.fs.mkshortcut(owner.id, {
                    parent: dir,
                    name: `to-${target.name}`,
                    target,
                }),
            );
        }
        const { token } = await makeLink(owner, dir.uuid);

        const { items } = await (await visit(`${token}/items`)).json();
        expect(items.map((item: { name: string }) => item.name)).toEqual([
            'a.txt',
            'sub',
        ]);
        for (const { uuid } of shortcuts) {
            await expectDead(`${token}/file/${uuid}`);
            await expectDead(`${token}/items?folder=${uuid}`);
            expect(await share(owner, uuid)).toMatchObject({
                status: 'error',
                code: 'cannot_share_item',
            });
        }
    });

    it('leaves Trash and AppData out of a shared home', async () => {
        const owner = await makeUser();
        const trashed = await writeFile(owner, 'Trash/old.txt');
        const appFile = await writeFile(owner, 'AppData/app-x/state.json');
        const kept = await writeFile(owner, 'kept.txt');
        const home = await entryAt(`/${owner.username}`);
        const { token } = await makeLink(owner, home.uuid);

        expect((await visit(`${token}/file/${kept.uuid}`)).status).toBe(200);
        await expectDead(`${token}/file/${trashed.uuid}`);
        await expectDead(`${token}/file/${appFile.uuid}`);
        const { items } = await (
            await visit(`${token}/items?limit=200`)
        ).json();
        const names = items.map((item: { name: string }) => item.name);
        expect(names).toContain('kept.txt');
        expect(names).not.toContain('Trash');
        expect(names).not.toContain('AppData');
    });

    it('takes only a cursor it handed out', async () => {
        const owner = await makeUser();
        const { dir } = await makeTree(owner);
        const { token } = await makeLink(owner, dir.uuid);
        const forged = Buffer.from('{"v":"a","id":0}').toString('base64');
        const res = await visit(
            `${token}/items?cursor=${encodeURIComponent(forged)}`,
        );
        expect(res.status).toBe(400);
        expect((await res.json()).code).toBe('bad_request');
    });

    it('has no preview until something draws one', async () => {
        const owner = await makeUser();
        const { dir, a, sibling } = await makeTree(owner);
        const { token } = await makeLink(owner, dir.uuid);
        const services = env.server.services as Record<string, unknown>;
        const installed = services.previews;
        try {
            delete services.previews;
            await expectDead(`${token}/preview/${a.uuid}`);

            services.previews = { getPreview: async () => null };
            await expectDead(`${token}/preview/${a.uuid}`);

            services.previews = {
                getPreview: async () => {
                    throw new HttpError(503, 'Too many previews', {
                        legacyCode: 'preview_busy',
                    });
                },
            };
            const busy = await visit(`${token}/preview/${a.uuid}`);
            expect(busy.status).toBe(503);
            expect((await busy.json()).code).toBe('preview_busy');

            const getPreview = vi.fn(async () => ({
                body: Buffer.from('webp'),
                contentType: 'image/webp',
                etag: '"drawn-from"',
            }));
            services.previews = { getPreview };
            const res = await visit(`${token}/preview/${a.uuid}`);
            expect(res.status).toBe(200);
            expect(res.headers.get('content-type')).toBe('image/webp');
            expect(res.headers.get('cache-control')).toBe('private, no-store');
            expect(await res.text()).toBe('webp');
            // Never asked about a file the link doesn't reach.
            await expectDead(`${token}/preview/${sibling.uuid}`);
            expect(getPreview).toHaveBeenCalledTimes(1);
        } finally {
            if (installed === undefined) delete services.previews;
            else services.previews = installed;
        }
    });

    // -- Refusals -----------------------------------------------------

    it('answers every dead link alike', async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'dead.txt');
        const { token } = await makeLink(owner, file.uuid);
        const [uid, mac] = token.split('.') as [string, string];
        const flipped = (mac[0] === 'A' ? 'B' : 'A') + mac.slice(1);
        for (const bad of [
            `${uid}.${flipped}`,
            `${crypto.randomUUID()}.${mac}`,
            uid,
            'nonsense',
            '%00',
        ]) {
            await expectDead(bad);
            await expectDead(`${bad}/items`);
            await expectDead(`${bad}/file/${file.uuid}`);
        }
        expect(await opens(token)).toBe(true);
    });

    it('stops at its expiry, held or not', async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'expiring.txt');
        const at = Date.now() + 2_000;
        const link = await makeLink(owner, file.uuid, { expiresAt: at });
        expect(link.expiresAt).toBe(new Date(at).toISOString());
        expect(await (await visit(link.token)).json()).toMatchObject({
            expiresAt: new Date(at).toISOString(),
        });
        later(2_000);
        await expectDead(link.token);
    });

    it.each<[string, (owner: Owner, file: FSEntry) => Promise<unknown> | void]>(
        [
            [
                'the item is trashed',
                async (owner, file) => {
                    await writeFile(owner, 'Trash/keep.txt');
                    await env.server.services.fs.move(owner.id, {
                        source: file,
                        destinationParent: await entryAt(
                            `/${owner.username}/Trash`,
                        ),
                    });
                },
            ],
            [
                'the item is removed',
                (owner, file) =>
                    env.server.services.fs.remove(owner.id, { entry: file }),
            ],
            [
                'the item belongs to someone else',
                async (_owner, file) => {
                    const other = await makeUser();
                    await env.server.clients.db.write(
                        'UPDATE `fsentries` SET `user_id` = ? WHERE `uuid` = ?',
                        [other.id, file.uuid],
                    );
                },
            ],
            [
                'the owner is suspended',
                (owner) =>
                    env.server.clients.db.write(
                        'UPDATE `user` SET `suspended` = TRUE WHERE `id` = ?',
                        [owner.id],
                    ),
            ],
            [
                "the owner's plan lapses",
                (owner) => {
                    paid.delete(owner.username);
                },
            ],
            [
                "the owner's team turns public links off",
                (owner) => {
                    installSeatStub(env.server as never, [owner.id], {
                        policy: { publicLinks: false },
                    });
                },
            ],
            [
                "the owner's team turns sharing off",
                (owner) => {
                    installSeatStub(env.server as never, [owner.id], {
                        policy: { sharing: 'team' },
                    });
                },
            ],
        ],
    )('no longer opens once %s', async (_when, change) => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'gone.txt');
        const { token } = await makeLink(owner, file.uuid);
        expect(await opens(token)).toBe(true);
        await change(owner, file);
        settle();
        await expectDead(token);
        await expectDead(`${token}/file/${file.uuid}`);
    });

    it('is a dead link, not a disabled feature, where the switch is off', async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'off.txt');
        const { token } = await makeLink(owner, file.uuid);
        const library = (
            env.server.services.publicLink as unknown as {
                config: { fileLibrary: { publicLinks: boolean } };
            }
        ).config.fileLibrary;
        library.publicLinks = false;
        try {
            await expectDead(token);
            expect(await share(owner, file.uuid)).toMatchObject({
                status: 'error',
                code: 'not_enabled',
            });
            // Nor does the owner see it, or count it.
            const { body } = await call(
                owner,
                'GET',
                '/share/shared-by-me?includeTotal=true',
            );
            expect(body).toEqual({ items: [], total: 0 });
            // It can still be taken back.
            expect((await revoke(owner, file.uuid)).body.revoked).toBe(1);
        } finally {
            library.publicLinks = true;
        }
        await expectDead(token);
    });

    it('has no page where links are off for everyone', async () => {
        const library = (
            env.server.controllers.publicLinkPage as unknown as {
                config: { fileLibrary: { publicLinks: boolean } };
            }
        ).config.fileLibrary;
        const answer = async (path: string) => {
            const res = await fetch(`${env.origin}${path}`, {
                redirect: 'manual',
            });
            await res.arrayBuffer();
            return [res.status, res.headers.get('location')];
        };
        expect((await answer('/s/a.b'))[0]).toBe(200);
        library.publicLinks = false;
        try {
            expect(await answer('/s/a.b')).toEqual(await answer('/none/a.b'));
        } finally {
            library.publicLinks = true;
        }
    });

    it('limits each link on its own', async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'busy.txt');
        const other = await writeFile(owner, 'quiet.txt');
        const busy = await makeLink(owner, file.uuid);
        const quiet = await makeLink(owner, other.uuid);
        let limited = 0;
        for (let sent = 0; sent < 3_100 && !limited; sent += 100) {
            const statuses = await Promise.all(
                Array.from({ length: 100 }, async () => {
                    const res = await visit(busy.token);
                    await res.arrayBuffer();
                    return res.status;
                }),
            );
            limited = statuses.filter((status) => status === 429).length;
        }
        expect(limited).toBeGreaterThan(0);
        expect(await opens(quiet.token)).toBe(true);
        // Whoever holds the old address can't use up the new one.
        const renewed = await makeLink(owner, file.uuid, { rotate: true });
        expect(await opens(renewed.token)).toBe(true);
    }, 60_000);

    // -- Making, changing and taking back -----------------------------

    it('gives a signed-in account nothing beyond the link', async () => {
        const owner = await makeUser();
        const visitor = await makeUser();
        const file = await writeFile(owner, 'acl.txt');
        const reads = async () =>
            (await call(visitor, 'POST', '/stat', { uid: file.uuid }))
                .status === 200;

        await makeLink(owner, file.uuid);
        expect(await reads()).toBe(false);

        // The other kind is the other way round.
        await share(owner, file.uuid, { recipients: [{ anyone: true }] });
        expect(await reads()).toBe(true);

        await makeLink(owner, file.uuid);
        expect(await reads()).toBe(false);
    });

    it('ends the old address and expiry at once when the kind changes', async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'kind.txt');
        const first = await makeLink(owner, file.uuid, {
            expiresAt: Date.now() + HOUR,
        });
        expect(first.is_new).toBe(true);
        expect(await opens(first.token)).toBe(true);

        const account = await share(owner, file.uuid, {
            recipients: [{ anyone: true }],
            mode: 'write',
        });
        expect(account).toMatchObject({
            status: 'success',
            anyone: true,
            mode: 'write',
            is_new: true,
        });
        for (const field of ['url', 'requireAccount', 'expiresAt']) {
            expect(account).not.toHaveProperty(field);
        }
        await expectDead(first.token);

        const second = await makeLink(owner, file.uuid);
        expect(second).toMatchObject({ is_new: true, expiresAt: null });
        expect(second.token).not.toBe(first.token);
        await expectDead(first.token);
        expect(await opens(second.token)).toBe(true);
        const rows = await env.server.clients.db.read(
            'SELECT * FROM `share` WHERE `fsentry_id` = ?',
            [file.id],
        );
        expect(rows).toHaveLength(1);
    });

    it('keeps the address when shared again, and replaces it when rotated', async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'rotate.txt');
        const at = Date.now() + HOUR;
        const first = await makeLink(owner, file.uuid, { expiresAt: at });
        expect(await opens(first.token)).toBe(true);

        const again = await makeLink(owner, file.uuid);
        expect(again).toMatchObject({
            url: first.url,
            is_new: false,
            expiresAt: new Date(at).toISOString(),
        });
        const cleared = await makeLink(owner, file.uuid, { expiresAt: null });
        expect(cleared).toMatchObject({ url: first.url, expiresAt: null });
        // Held a moment ago with the old expiry.
        expect(await (await visit(first.token)).json()).toMatchObject({
            expiresAt: null,
        });

        const rotated = await makeLink(owner, file.uuid, { rotate: true });
        expect(rotated.is_new).toBe(false);
        expect(rotated.token).not.toBe(first.token);
        await expectDead(first.token);
        expect(await opens(rotated.token)).toBe(true);
    });

    it('settles two people making it at once on one address', async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'race.txt');
        const links = await Promise.all([
            makeLink(owner, file.uuid),
            makeLink(owner, file.uuid),
        ]);
        expect(links[0].url).toBe(links[1].url);
        expect(await opens(links[0].token)).toBe(true);
    });

    it('starts over once expired, and shows nowhere in the meantime', async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'again.txt');
        const first = await makeLink(owner, file.uuid, {
            expiresAt: Date.now() + HOUR,
        });
        const seen = async () => {
            const user = await env.server.stores.user.getById(owner.id);
            const [mine, item, apps, stat] = await Promise.all([
                call(owner, 'GET', '/share/shared-by-me?includeTotal=true'),
                call(owner, 'GET', `/share/shares?uid=${file.uuid}`),
                call(
                    owner,
                    'GET',
                    '/share/shared-by-me/apps?includeTotal=true',
                ),
                env.server.services.share.shareFlags(
                    makeActor({ user: user as never }),
                    [file],
                ),
            ]);
            return [
                mine.body.items.length,
                mine.body.total,
                item.body.items.length,
                apps.body.total,
                stat.get(file.uuid),
            ];
        };
        expect(await seen()).toEqual([1, 1, 1, 1, true]);
        later(HOUR);
        expect(await seen()).toEqual([0, 0, 0, 0, false]);

        const second = await makeLink(owner, file.uuid);
        expect(second).toMatchObject({ is_new: true, expiresAt: null });
        expect(second.token).not.toBe(first.token);
        await expectDead(first.token);
        expect(await seen()).toEqual([1, 1, 1, 1, true]);
    });

    it('settles two people renewing an expired one on one address', async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'renew-race.txt');
        const old = await makeLink(owner, file.uuid, {
            expiresAt: Date.now() + HOUR,
        });
        later(HOUR);
        const at = Date.now() + HOUR;
        const links = await Promise.all([
            makeLink(owner, file.uuid, { expiresAt: at }),
            makeLink(owner, file.uuid),
        ]);
        expect(links[0].url).toBe(links[1].url);
        expect(links[0].token).not.toBe(old.token);
        expect(links.filter((link) => link.is_new)).toHaveLength(1);
        expect(await makeLink(owner, file.uuid)).toMatchObject({
            url: links[0].url,
            expiresAt: new Date(at).toISOString(),
        });
    });

    it('is taken back at once, by item, by kind or by its uid', async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'back.txt');
        const byItem = await makeLink(owner, file.uuid);
        expect(await opens(byItem.token)).toBe(true);
        // The other kind isn't there to take.
        expect(
            (
                await revoke(owner, file.uuid, {
                    anyone: true,
                    requireAccount: true,
                })
            ).body.revoked,
        ).toBe(0);
        expect(await opens(byItem.token)).toBe(true);
        expect((await revoke(owner, file.uuid)).body.revoked).toBe(1);
        await expectDead(byItem.token);

        const byKind = await makeLink(owner, file.uuid);
        expect(await opens(byKind.token)).toBe(true);
        expect((await revoke(owner, file.uuid, LINK)).body.revoked).toBe(1);
        await expectDead(byKind.token);

        const byUid = await makeLink(owner, file.uuid);
        expect(await opens(byUid.token)).toBe(true);
        const { body } = await call(
            owner,
            'DELETE',
            `/share/shared-by-me/${byUid.uid}`,
        );
        expect(body.revoked).toBe(1);
        await expectDead(byUid.token);
    });

    it('is dropped when a peer says it was taken back', async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'peer.txt');
        const { token } = await makeLink(owner, file.uuid);
        expect(await opens(token)).toBe(true);
        // As another node's revoke arrives: the row is gone, this one holds it.
        await env.server.clients.db.write(
            'DELETE FROM `share` WHERE `fsentry_id` = ?',
            [file.id],
        );
        expect(await opens(token)).toBe(true);
        env.server.clients.event.emit(
            'outer.share.linksRevoked',
            { fsentryIds: [file.id], uuids: [file.uuid] },
            { from_outside: true },
        );
        await expectDead(token);
    });

    describe('on the other processes of a cluster', () => {
        const FORGET = 'pubsub.share.linksRevoked';
        /** What this process has told the others, as `run` goes on. */
        const toldBy = async (run: () => unknown) => {
            const publish = vi.spyOn(env.server.clients.redis, 'publish');
            try {
                await run();
                return publish.mock.calls
                    .map(([, message]) => JSON.parse(String(message)))
                    .filter(({ key }) => /linksRevoked/.test(key))
                    .map(({ key, data }) => ({ key, uuids: data.uuids }));
            } finally {
                publish.mockRestore();
            }
        };

        it('is dropped once, whichever cluster took it back', async () => {
            const owner = await makeUser();
            const file = await writeFile(owner, 'siblings.txt');
            const told = [{ key: FORGET, uuids: [file.uuid] }];
            await makeLink(owner, file.uuid);
            expect(
                await toldBy(() =>
                    makeLink(owner, file.uuid, { rotate: true }),
                ),
            ).toEqual(told);
            expect(await toldBy(() => revoke(owner, file.uuid))).toEqual(told);
            // The one process another cluster reaches passes it on.
            expect(
                await toldBy(() =>
                    env.server.clients.event.emit(
                        'outer.share.linksRevoked',
                        { fsentryIds: [file.id], uuids: [file.uuid] },
                        { from_outside: true },
                    ),
                ),
            ).toEqual(told);
        });

        it('is dropped when one of them took it back', async () => {
            const owner = await makeUser();
            const file = await writeFile(owner, 'sibling.txt');
            const { token } = await makeLink(owner, file.uuid);
            expect(await opens(token)).toBe(true);
            await env.server.clients.db.write(
                'DELETE FROM `share` WHERE `fsentry_id` = ?',
                [file.id],
            );
            expect(await opens(token)).toBe(true);
            const again = await toldBy(async () => {
                await env.server.clients.redis.publish(
                    'pubsub',
                    JSON.stringify({
                        key: FORGET,
                        data: { uuids: [file.uuid] },
                        meta: {},
                        source: 'another-process',
                    }),
                );
                await vi.waitFor(async () =>
                    expect(await opens(token)).toBe(false),
                );
            });
            // Only what this test sent.
            expect(again).toHaveLength(1);
            await expectDead(token);
        });
    });

    it('takes the expiry and the rotation of a call that also names people', async () => {
        const owner = await makeUser();
        const friend = await makeUser();
        const file = await writeFile(owner, 'mixed.txt');
        const first = await makeLink(owner, file.uuid);
        const at = Date.now() + HOUR;
        const { body } = await call(owner, 'POST', '/share', {
            recipients: [friend.username, LINK],
            items: [{ uid: file.uuid }],
            expiresAt: at,
            rotate: true,
        });
        expect(body).toMatchObject({
            status: 'success',
            results: [
                { status: 'success', recipient: friend.username },
                { status: 'success', expiresAt: new Date(at).toISOString() },
            ],
        });
        expect(body.results[0]).not.toHaveProperty('expiresAt');
        expect(body.results[1].url).not.toBe(first.url);
    });

    it.each(['expiresAt', 'rotate'])(
        'refuses `%s` when no link in the call takes it',
        async (option) => {
            const owner = await makeUser();
            const friend = await makeUser();
            const file = await writeFile(owner, 'named.txt');
            for (const recipients of [
                [friend.username],
                [{ anyone: true }],
                [friend.username, { anyone: true, requireAccount: true }],
            ]) {
                expect(
                    await call(owner, 'POST', '/share', {
                        recipients,
                        items: [{ uid: file.uuid }],
                        [option]:
                            option === 'rotate' ? true : Date.now() + HOUR,
                    }),
                ).toMatchObject({ status: 400, body: { code: 'bad_request' } });
            }
            const { body } = await call(
                owner,
                'GET',
                `/share/shares?uid=${file.uuid}`,
            );
            expect(body.items).toEqual([]);
        },
    );

    it('is made by the owner in person, on a plan, for reading', async () => {
        const free = await makeUser('free');
        const unpaid = await writeFile(free, 'free.txt');
        expect(await share(free, unpaid.uuid)).toMatchObject({
            code: 'subscription_required',
        });

        const owner = await makeUser();
        const file = await writeFile(owner, 'mine.txt');
        expect(await share(owner, file.uuid, { mode: 'write' })).toMatchObject({
            code: 'invalid_mode',
        });
        expect(
            await share(owner, file.uuid, { expiresAt: Date.now() - 1 }),
        ).toMatchObject({ code: 'bad_request' });
        const both = await call(owner, 'POST', '/share', {
            recipients: [{ anyone: true }, LINK],
            items: [{ uid: file.uuid }],
        });
        expect(both).toMatchObject({
            status: 400,
            body: { code: 'bad_request' },
        });

        const delegate = await makeUser();
        await call(owner, 'POST', '/share', {
            recipients: [delegate.username],
            items: [{ uid: file.uuid }],
            mode: 'manage',
        });
        expect(await share(delegate, file.uuid)).toMatchObject({
            status: 'error',
            code: 'forbidden',
        });

        const actor = makeActor({
            user: (await env.server.stores.user.getById(owner.id)) as never,
        });
        const app = await env.server.stores.app.create(
            {
                name: `link-app-${crypto.randomUUID().slice(0, 8)}`,
                title: 'Link app',
                index_url: `https://link-${crypto.randomUUID()}.test/`,
            },
            { ownerUserId: owner.id },
        );
        await runWithContext({ actor }, () =>
            env.server.services.permission.grantUserAppPermission(
                actor,
                app!.uid,
                `fs:${file.uuid}:write`,
            ),
        );
        const token = await env.server.services.auth.getUserAppToken(
            actor,
            app!.uid,
        );
        expect(await share({ token }, file.uuid)).toMatchObject({
            status: 'error',
            code: 'forbidden',
        });
        const rows = await env.server.clients.db.read(
            'SELECT * FROM `share` WHERE `fsentry_id` = ? AND `anyone` = 1',
            [file.id],
        );
        expect(rows).toEqual([]);
    });

    it("follows the owner's team on whether it may be made", async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'team.txt');
        installSeatStub(env.server as never, [owner.id], {
            policy: { publicLinks: false },
        });
        expect(await share(owner, file.uuid)).toMatchObject({
            status: 'error',
        });
    });

    // -- Who sees the address -----------------------------------------

    it('shows the address to the owner and nobody else', async () => {
        const owner = await makeUser();
        const delegate = await makeUser();
        const { dir, a } = await makeTree(owner);
        await call(owner, 'POST', '/share', {
            recipients: [delegate.username],
            items: [{ uid: dir.uuid }],
            mode: 'manage',
        });
        const { url } = await makeLink(owner, dir.uuid);
        type Row = Record<string, unknown>;
        const link = (body: { items: Row[] }) =>
            body.items.find((item) => item.anyone);

        const shown = {
            anyone: true,
            requireAccount: false,
            expiresAt: null,
            url,
        };
        for (const path of [
            '/share/shared-by-me',
            `/share/shares?uid=${dir.uuid}`,
            `/share/shares?uid=${a.uuid}`,
        ]) {
            const { body } = await call(owner, 'GET', path);
            expect(link(body), path).toMatchObject(shown);
        }

        const { body } = await call(
            delegate,
            'GET',
            `/share/shares?uid=${dir.uuid}`,
        );
        expect(link(body)).toMatchObject({
            anyone: true,
            requireAccount: false,
        });
        expect(JSON.stringify(body)).not.toContain(url!.split('/s/')[1]);
        expect(link(body)).not.toHaveProperty('url');
    });

    it('never puts the address in an event or a log', async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'quiet-log.txt');
        const events: Array<[string, unknown]> = [];
        const { event } = env.server.clients;
        const emit = event.emit.bind(event);
        const emitted = vi.spyOn(event, 'emit').mockImplementation(((
            key: string,
            data: unknown,
            meta: unknown,
        ) => {
            events.push([key, data]);
            return emit(key as never, data as never, meta as never);
        }) as never);
        const logged = (['log', 'info', 'warn', 'error'] as const).map(
            (level) => vi.spyOn(console, level),
        );
        const alarms = vi.spyOn(env.server.clients.alarm, 'create');
        const read = vi
            .spyOn(env.server.services.fs, 'readContent')
            .mockRejectedValue(new Error('storage is down'));
        try {
            const { token } = await makeLink(owner, file.uuid);
            const res = await visit(`${token}/file/${file.uuid}`);
            expect(res.status).toBe(500);
            await res.arrayBuffer();
            await vi.waitFor(() => expect(alarms).toHaveBeenCalled());
            await revoke(owner, file.uuid);
            await expectDead(token);

            const of = (key: string) =>
                events.filter(([name]) => name === key).map(([, data]) => data);
            const recipient = { kind: 'anyone', requireAccount: false };
            expect(of('share.granted')).toEqual([
                expect.objectContaining({ recipient, isNew: true }),
            ]);
            expect(of('share.withdrawn')).toEqual([
                expect.objectContaining({ recipient }),
            ]);

            const mac = token.split('.')[1]!;
            const said = [
                ...logged.flatMap((spy) => spy.mock.calls),
                ...alarms.mock.calls,
            ]
                .flat()
                .map((part) =>
                    part instanceof Error
                        ? String(part.stack)
                        : (JSON.stringify(part) ?? String(part)),
                )
                .join('\n');
            expect(said).toContain('[redacted]');
            expect(said).not.toContain(mac);
            expect(JSON.stringify(events)).not.toContain(mac);
        } finally {
            read.mockRestore();
            emitted.mockRestore();
            alarms.mockRestore();
            logged.forEach((spy) => spy.mockRestore());
        }
    });

    it('serves one page for every address, and never says which are live', async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'page.txt');
        const { token, url } = await makeLink(owner, file.uuid);
        expect(url).toBe(`${env.origin}/s/${token}`);
        const pages = await Promise.all(
            [url!, `${env.origin}/s/not-a-link`].map(async (address) => {
                const res = await fetch(address);
                return { res, html: await res.text() };
            }),
        );
        expect(pages[0]!.html).toBe(pages[1]!.html);
        for (const { res, html } of pages) {
            expect(res.status).toBe(200);
            expect(res.headers.get('content-type')).toContain('text/html');
            expect(res.headers.get('cache-control')).toBe('private, no-store');
            expect(res.headers.get('referrer-policy')).toBe('no-referrer');
            expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
            expect(res.headers.get('x-frame-options')).toBe('DENY');
            const csp = res.headers.get('content-security-policy')!;
            expect(csp).toContain("default-src 'none'");
            expect(csp).toContain(`connect-src ${env.apiOrigin}`);
            expect(csp).not.toContain('unsafe');
            expect(html).toContain('/dist/public-link.min.js');
        }
    });

    it('announces a new expiry or address, and never as a new share', async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'announced.txt');
        const heard: Array<Record<string, unknown>> = [];
        const note = (_key: string, data: unknown) => {
            const { entry, issuerUserId, ...said } = data as Record<
                string,
                unknown
            >;
            if ((entry as { uuid: string }).uuid !== file.uuid) return;
            expect(issuerUserId).toBe(owner.id);
            heard.push(said);
        };
        const { event } = env.server.clients;
        event.on('share.granted', note as never);
        try {
            const soon = Date.now() + 3_600_000;
            await makeLink(owner, file.uuid);
            await makeLink(owner, file.uuid);
            await makeLink(owner, file.uuid, { expiresAt: soon });
            await makeLink(owner, file.uuid, { expiresAt: soon });
            await makeLink(owner, file.uuid, { rotate: true });
            await makeLink(owner, file.uuid, { expiresAt: null });
            const granted = {
                recipient: { kind: 'anyone', requireAccount: false },
                mode: 'read',
            };
            expect(heard).toEqual([
                { ...granted, isNew: true, expiresAt: null },
                { ...granted, isNew: false, expiresAt: soon },
                { ...granted, isNew: false, expiresAt: soon, rotated: true },
                { ...granted, isNew: false, expiresAt: null },
            ]);

            // Links that need an account say what they always have.
            heard.length = 0;
            for (let i = 0; i < 2; i++) {
                await share(owner, file.uuid, {
                    recipients: [{ anyone: true }],
                });
            }
            expect(heard).toEqual([
                { recipient: { kind: 'anyone' }, mode: 'read', isNew: true },
            ]);
        } finally {
            event.off('share.granted', note as never);
        }
    });

    it('leaves a link that needs an account exactly as it was', async () => {
        const owner = await makeUser();
        const file = await writeFile(owner, 'account.txt');
        const wire = [
            'uid',
            'mode',
            'path',
            'name',
            'anyone',
            'is_new',
            'uid_entry',
            'is_dir',
            'issuer',
            'holder',
            'created_at',
            'issued_by_app',
            'inherited_from',
            'modified',
            'size',
            'recipient',
            'status',
        ].sort();
        for (const recipient of [
            { anyone: true },
            { anyone: true, requireAccount: true },
        ]) {
            const made = await share(owner, file.uuid, {
                recipients: [recipient],
            });
            expect(Object.keys(made).sort()).toEqual(wire);
            expect(made.recipient).toBe('anyone');
        }
        const { body } = await call(
            owner,
            'GET',
            `/share/shares?uid=${file.uuid}`,
        );
        expect(body.items).toHaveLength(1);
        for (const field of ['url', 'requireAccount', 'expiresAt']) {
            expect(body.items[0]).not.toHaveProperty(field);
        }
    });
});
