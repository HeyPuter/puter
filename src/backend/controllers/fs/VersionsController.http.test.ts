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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeActor } from '../../core/actor.js';
import { FULL_API_ACCESS } from '../../services/permission/consts.js';
import { VersionedS3 } from '../../stores/fs/versionedS3TestUtil.js';
import {
    createTestUser,
    setupPuterTestEnv,
    type PuterTestEnv,
    type TestUserCredentials,
} from '../../testUtil.js';
import type { IConfig } from '../../types.js';

describe('/fs/versions', () => {
    let env: PuterTestEnv;

    beforeAll(async () => {
        env = await setupPuterTestEnv({
            fileLibrary: { versions: true },
            // A plan that keeps versions unless told otherwise.
            unlimitedMetering: true,
        } as IConfig);
        new VersionedS3().install(env.server);
    }, 180_000);

    afterAll(async () => {
        await env?.shutdown();
    });

    const post = async (route: string, token: string, body: unknown) => {
        const res = await fetch(new URL(route, env.apiOrigin), {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(body),
        });
        const text = await res.text();
        return {
            status: res.status,
            json: JSON.parse(text || 'null') as Record<string, unknown>,
        };
    };

    const get = (
        route: string,
        token: string,
        params: Record<string, string>,
        headers: Record<string, string> = {},
    ) => {
        const url = new URL(route, env.apiOrigin);
        for (const [name, value] of Object.entries(params)) {
            url.searchParams.set(name, value);
        }
        return fetch(url, {
            headers: {
                ...(token ? { authorization: `Bearer ${token}` } : {}),
                ...headers,
            },
        });
    };
    const readVersion = (
        token: string,
        params: Record<string, string>,
        headers?: Record<string, string>,
    ) => get('/fs/versions/read', token, params, headers);

    const makeUser = async () => {
        const user = await createTestUser(env.server, {
            username: `fsv${Math.random().toString(36).slice(2, 9)}`,
            password: 'puter-test-user-password',
        });
        const { id } = (await env.server.stores.user.getByUsername(
            user.username,
        ))!;
        await env.server.services.versionHistory.setKept(id, 1000);
        return { ...user, id };
    };

    const write = async (token: string, path: string, content: string) => {
        const { status } = await post('/fs/write', token, {
            fileMetadata: {
                path,
                size: content.length,
                contentType: 'text/html',
                overwrite: true,
            },
            fileContent: content,
        });
        expect(status).toBe(200);
    };

    /** A file with an `old` and a `new` version. */
    const setup = async () => {
        const owner = await makeUser();
        const path = `/${owner.username}/Documents/${uuidv4()}.html`;
        await write(owner.token, path, 'old');
        await write(owner.token, path, 'new');
        const { json: entry } = await post('/stat', owner.token, { path });
        const { json: list } = await post('/fs/versions', owner.token, {
            path,
        });
        const [current, old] = list.items as Array<{ id: string }>;
        return {
            owner,
            path,
            uid: entry.uid as string,
            current: current!.id,
            old: old!.id,
        };
    };

    const share = async (
        owner: TestUserCredentials,
        uid: string,
        mode: string,
    ) => {
        const recipient = await makeUser();
        const { status } = await post('/share', owner.token, {
            recipients: [recipient.username],
            items: [{ uid }],
            mode,
        });
        expect(status).toBe(200);
        return recipient;
    };

    const tokenFor = async (
        user: TestUserCredentials,
        uid: string,
        mode: string,
    ) => {
        const { json } = await post('/auth/create-access-token', user.token, {
            permissions: [`fs:${uid}:${mode}`],
        });
        return json.token as string;
    };

    const appTokenFor = async (
        user: TestUserCredentials,
        uid: string,
        mode?: string,
    ) => {
        const row = (await env.server.stores.user.getByUsername(
            user.username,
        ))!;
        const name = `fsv-${uuidv4()}`;
        const app = await (
            env.server.stores.app.create as unknown as (
                fields: Record<string, unknown>,
                options: { ownerUserId: number },
            ) => Promise<{ uid: string }>
        )(
            { name, title: name, index_url: `https://${name}.test/` },
            { ownerUserId: row.id },
        );
        if (mode) {
            const grant = await post('/auth/grant-user-app', user.token, {
                app_uid: app.uid,
                permission: `fs:${uid}:${mode}`,
            });
            expect(grant.status).toBe(200);
        }
        const { json } = await post('/auth/get-user-app-token', user.token, {
            app_uid: app.uid,
        });
        return json.token as string;
    };

    it('lists, reads and restores, by path or uid', async () => {
        const { owner, path, uid, current, old } = await setup();

        const listed = await post('/fs/versions', owner.token, { uid });
        expect(listed.status).toBe(200);
        expect(listed.json).toEqual({
            items: [
                {
                    id: current,
                    modified: expect.any(Number),
                    size: 3,
                    isCurrent: true,
                    user: { username: owner.username },
                    archived: false,
                },
                expect.objectContaining({ id: old, isCurrent: false }),
            ],
        });

        for (const ref of [{ path }, { uid }] as Record<string, string>[]) {
            const read = await readVersion(owner.token, {
                ...ref,
                version: old,
            });
            expect(read.status).toBe(200);
            expect(await read.text()).toBe('old');
            // puter.js returns the Blob itself only for this type.
            expect(read.headers.get('content-type')).toBe(
                'application/octet-stream',
            );
            expect(read.headers.get('x-content-type-options')).toBe('nosniff');
        }
        const part = await readVersion(
            owner.token,
            { path, version: old },
            { range: 'bytes=1-' },
        );
        expect(part.status).toBe(206);
        expect(await part.text()).toBe('ld');

        const restored = await post('/fs/versions/restore', owner.token, {
            path,
            version: old,
        });
        expect(restored.status).toBe(200);
        const { json: siblings } = await post('/fs/readdir', owner.token, {
            path: path.slice(0, path.lastIndexOf('/')),
        });
        const inListing = (
            siblings as unknown as Array<Record<string, unknown>>
        ).find((entry) => entry.uid === uid)!;
        expect(Object.keys(restored.json).sort()).toEqual(
            Object.keys(inListing).sort(),
        );
        expect(restored.json).toMatchObject({
            uid,
            path,
            size: 3,
            isDir: false,
            isShared: false,
            type: inListing.type,
            thumbnail: null,
        });
        const live = await get('/fs/read', owner.token, { path });
        expect(await live.text()).toBe('old');
    }, 60_000);

    it('pages with a cursor', async () => {
        const { owner, path, current, old } = await setup();
        const page = (body: Record<string, unknown>) =>
            post('/fs/versions', owner.token, { path, limit: 1, ...body });

        const first = await page({});
        expect(first.json.items).toMatchObject([{ id: current }]);
        const second = await page({ cursor: first.json.cursor });
        expect(second.json.items).toMatchObject([{ id: old }]);
        expect(second.json).not.toHaveProperty('cursor');
        expect((await page({ cursor: 'nope' })).status).toBe(400);
        expect((await page({ limit: 0 })).status).toBe(400);
    }, 60_000);

    it('needs write access, whoever is asking', async () => {
        const { owner, uid, old } = await setup();
        const attempt = async (token: string) => [
            (await post('/fs/versions', token, { uid })).status,
            (await readVersion(token, { uid, version: old })).status,
            (await post('/fs/versions/restore', token, { uid, version: old }))
                .status,
        ];

        const refused = {
            stranger: (await makeUser()).token,
            'read share': (await share(owner, uid, 'read')).token,
            'read token': await tokenFor(owner, uid, 'read'),
            'read app': await appTokenFor(owner, uid, 'read'),
            'app without a grant': await appTokenFor(owner, uid),
        };
        for (const [who, token] of Object.entries(refused)) {
            // Reported as missing to whoever can't see the file at all.
            for (const status of await attempt(token)) {
                expect([403, 404], who).toContain(status);
            }
        }
        const allowed = {
            'write share': (await share(owner, uid, 'write')).token,
            'write token': await tokenFor(owner, uid, 'write'),
            'write app': await appTokenFor(owner, uid, 'write'),
            'API token': owner.apiToken,
        };
        for (const [who, token] of Object.entries(allowed)) {
            expect(await attempt(token), who).toEqual([200, 200, 200]);
        }
    }, 120_000);

    it('names whoever it was shared with who wrote or restored it', async () => {
        const { owner, uid, path, old } = await setup();
        const recipient = await share(owner, uid, 'write');

        // This route stores a shared file under its owner's id.
        const signed = await post('/sign', recipient.token, {
            items: [{ uid, action: 'write' }],
        });
        const [signature] = signed.json.signatures as Array<{
            write_url: string;
        }>;
        const form = new FormData();
        form.append('file', new Blob(['theirs']), 'x.html');
        const target = new URL(signature!.write_url);
        const wrote = await fetch(
            new URL(target.pathname + target.search, env.apiOrigin),
            {
                method: 'POST',
                headers: { authorization: `Bearer ${recipient.token}` },
                body: form,
            },
        );
        expect(wrote.status, await wrote.text()).toBe(200);
        const { status } = await post('/fs/versions/restore', recipient.token, {
            uid,
            version: old,
        });
        expect(status).toBe(200);

        const { json } = await post('/fs/versions', owner.token, { path });
        expect(json.items).toMatchObject([
            {
                size: 3,
                isCurrent: true,
                user: { username: recipient.username },
            },
            { size: 6, user: { username: recipient.username } },
            { size: 3, user: { username: owner.username } },
            { size: 3, user: null },
        ]);
    }, 60_000);

    it('refuses what it cannot answer', async () => {
        const { owner, path, old } = await setup();
        const { token } = owner;
        const missing = await readVersion(token, { path, version: uuidv4() });
        expect(missing.status).toBe(404);
        expect(await missing.json()).toMatchObject({
            code: 'version_not_found',
        });
        expect((await readVersion(token, { path })).status).toBe(400);
        const versionless = await post('/fs/versions/restore', token, { path });
        expect(versionless.status).toBe(400);
        const list = (name: string) =>
            post('/fs/versions', token, { path: `/${owner.username}${name}` });
        expect((await list('/Documents')).status).toBe(400);
        expect((await list('/Documents/none.txt')).json).toMatchObject({
            code: 'subject_does_not_exist',
        });
        const anonymous = await readVersion('', { path, version: old });
        expect(anonymous.status).toBe(401);
    }, 60_000);

    it('says and sets how many are kept, for the account itself only', async () => {
        const { token, username } = await makeUser();
        const settings = async (as: string, body?: unknown) => {
            if (body) return post('/fs/versions/settings', as, body);
            const res = await get('/fs/versions/settings', as, {});
            return { status: res.status, json: await res.json() };
        };
        expect(await settings(token)).toEqual({
            status: 200,
            json: { keep: 1000, maxKeep: 1000 },
        });
        expect(await settings(token, { keep: 1 })).toEqual({
            status: 200,
            json: { keep: 1, maxKeep: 1000 },
        });
        for (const body of [{}, { keep: '1' }, { keep: null }, { keep: -1 }]) {
            expect(await settings(token, body)).toMatchObject({
                status: 400,
                json: { code: 'bad_request' },
            });
        }

        const row = await env.server.stores.user.getByUsername(username);
        const full = await env.server.services.auth.createAccessToken(
            makeActor({ user: row! }),
            [[FULL_API_ACCESS]],
        );
        for (const other of [full, '']) {
            expect((await settings(other)).status).toBeGreaterThan(400);
            expect((await settings(other, { keep: 0 })).status).toBeGreaterThan(
                400,
            );
        }
        expect((await settings(token)).json).toMatchObject({ keep: 1 });
    });

    it('is not there while the switch is off', async () => {
        const { owner, path, old } = await setup();
        const { config } = env.server.services.fileVersion as unknown as {
            config: { fileLibrary: { versions: boolean } };
        };
        config.fileLibrary.versions = false;
        try {
            const body = { path, version: old };
            const read = await readVersion(owner.token, body);
            for (const { status, json } of [
                await post('/fs/versions', owner.token, body),
                await post('/fs/versions/restore', owner.token, body),
                await post('/fs/versions/settings', owner.token, { keep: 0 }),
                { status: read.status, json: await read.json() },
            ]) {
                expect(status).toBe(404);
                expect(json).toMatchObject({ code: 'not_enabled' });
            }
        } finally {
            config.fileLibrary.versions = true;
        }
    }, 60_000);

    it('writes over a file only while it has the uid given', async () => {
        const { owner, path, uid } = await setup();
        const fileMetadata = (expectedUid: string) => ({
            path,
            size: 3,
            contentType: 'text/html',
            overwrite: true,
            expectedUid,
        });
        for (const [route, body] of [
            [
                '/fs/write',
                (uuid: string) => ({
                    fileMetadata: fileMetadata(uuid),
                    fileContent: 'two',
                }),
            ],
            [
                '/fs/batchWrite',
                (uuid: string) => [
                    { fileMetadata: fileMetadata(uuid), fileContent: 'two' },
                ],
            ],
            [
                '/fs/startWrite',
                (uuid: string) => ({ fileMetadata: fileMetadata(uuid) }),
            ],
            [
                '/fs/startBatchWrite',
                (uuid: string) => [{ fileMetadata: fileMetadata(uuid) }],
            ],
        ] as const) {
            const refused = await post(route, owner.token, body(uuidv4()));
            expect([route, refused.status, refused.json.code]).toEqual([
                route,
                409,
                'write_target_changed',
            ]);
            const { status } = await post(route, owner.token, body(uid));
            expect([route, status]).toEqual([route, 200]);
        }
    });
});
