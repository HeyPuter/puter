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

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import { VersionedS3 } from '../../stores/fs/versionedS3TestUtil.js';
import {
    createTestUser,
    setupPuterTestEnv,
    type PuterTestEnv,
    type TestUserCredentials,
} from '../../testUtil.js';
import type { IConfig, IFileLibraryConfig } from '../../types.js';

type User = TestUserCredentials & { id: number; home: string };
type Json = Record<string, unknown>;

/** Every part is on, but only for the accounts listed. */
describe('a file library for chosen accounts', () => {
    let env: PuterTestEnv;
    let userIds: number[];

    beforeAll(async () => {
        env = await setupPuterTestEnv({
            fileLibrary: {
                metadata: true,
                versions: true,
                publicLinks: true,
                userIds: [],
            },
            unlimitedMetering: true,
        } as IConfig);
        new VersionedS3().install(env.server);
        vi.spyOn(
            env.server.services.metering,
            'getActorSubscription',
        ).mockResolvedValue({ id: 'business' } as never);
        // Read on every use, so tests change the list in place.
        userIds = (
            env.server.services.fileVersion as unknown as {
                config: { fileLibrary: IFileLibraryConfig };
            }
        ).config.fileLibrary.userIds!;
    }, 180_000);

    afterAll(async () => {
        await env?.shutdown();
    });

    // -- Helpers ----------------------------------------------------------

    const makeUser = async (listed: boolean): Promise<User> => {
        const user = await createTestUser(env.server, {
            username: `fla${randomUUID().slice(0, 8)}`,
            password: 'puter-test-user-password',
        });
        const row = await env.server.stores.user.getByUsername(user.username);
        if (listed) userIds.push(row!.id);
        return { ...user, id: row!.id, home: `/${user.username}` };
    };
    const takeOff = (user: User) => {
        userIds.splice(userIds.indexOf(user.id), 1);
    };

    const post = async (route: string, user: User, body: unknown) => {
        const res = await fetch(new URL(route, env.apiOrigin), {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${user.token}`,
            },
            body: JSON.stringify(body),
        });
        const text = await res.text();
        return { status: res.status, json: JSON.parse(text || 'null') as Json };
    };
    const ok = async (route: string, user: User, body: unknown) => {
        const { status, json } = await post(route, user, body);
        expect(status, `${route} ${JSON.stringify(json)}`).toBe(200);
        return json;
    };
    const expectNotEnabled = async (route: string, user: User, body: unknown) =>
        expect(await post(route, user, body), route).toMatchObject({
            status: 404,
            json: { code: 'not_enabled' },
        });

    const write = async (user: User, path: string, content = 'x') => {
        await ok('/fs/write', user, {
            fileMetadata: {
                path,
                size: content.length,
                contentType: 'text/plain',
                overwrite: true,
                createMissingParents: true,
            },
            fileContent: content,
        });
        return (await env.server.stores.fsEntry.getEntryByPath(path))!;
    };
    const setTitle = async (user: User, entry: FSEntry, title: string) => {
        const { items } = await ok('/fs/metadata/set', user, {
            uids: [entry.uuid],
            changes: { title },
        });
        expect(items).toMatchObject([{ values: { title } }]);
    };
    const shareWith = async (
        owner: User,
        path: string,
        recipient: User,
        mode: string,
    ) => {
        const json = await ok('/share', owner, {
            recipients: [recipient.username],
            items: [{ path }],
            mode,
        });
        expect(json.status, JSON.stringify(json)).toBe('success');
    };
    const makeLink = async (owner: User, entry: FSEntry) => {
        const { json } = await post('/share', owner, {
            recipients: [{ anyone: true, requireAccount: false }],
            items: [{ uid: entry.uuid }],
            mode: 'read',
        });
        return (json.results as Json[])[0]!;
    };
    const tokenOf = (link: Json) => String(link.url).split('/s/')[1]!;
    const visit = async (token: string) => {
        const res = await fetch(
            new URL(`/share/public/${token}`, env.apiOrigin),
        );
        await res.arrayBuffer();
        return res.status;
    };
    /** Names a search finds, once the index has caught up. */
    const found = async (user: User, body: Json) => {
        const search = () => ok('/fs/search', user, { where: {}, ...body });
        await search();
        await env.server.services.backgroundTasks.sweep();
        const { items } = await search();
        return (items as Array<{ name: string }>)
            .map(({ name }) => name)
            .sort();
    };
    const hasLibraryRow = async (user: User) =>
        (await env.server.stores.fileSearch.getLibraries([user.id])).has(
            user.id,
        );

    // -- Each part --------------------------------------------------------

    it('has metadata and filtered search for those listed', async () => {
        const [listed, unlisted] = [
            await makeUser(true),
            await makeUser(false),
        ];
        const entry = await write(listed, `${listed.home}/Documents/a.txt`);
        await setTitle(listed, entry, 'Harbour');
        expect(
            await ok('/fs/metadata/get', listed, { uid: entry.uuid }),
        ).toMatchObject({ values: { title: 'Harbour' } });
        expect(await found(listed, { where: { title: 'Harbour' } })).toEqual([
            'a.txt',
        ]);
        await ok('/fs/search/counts', listed, { where: {} });

        const path = `${unlisted.home}/Documents/a.txt`;
        await write(unlisted, path);
        await expectNotEnabled('/fs/metadata/get', unlisted, { path });
        await expectNotEnabled('/fs/metadata/set', unlisted, {
            paths: [path],
            changes: { title: 'x' },
        });
        await expectNotEnabled('/fs/metadata/scan', unlisted, {
            path: unlisted.home,
        });
        await expectNotEnabled('/fs/search', unlisted, { where: {} });
        await expectNotEnabled('/fs/search/counts', unlisted, { where: {} });
        // As they were: the search by name, and listings.
        expect(await ok('/fs/search', unlisted, { query: 'a.txt' })).toEqual([
            expect.objectContaining({ path }),
        ]);
        const list = await ok('/fs/readdir', unlisted, {
            path: `${unlisted.home}/Documents`,
            customMetadata: true,
        });
        expect(list).toHaveLength(1);
        expect((list as unknown as Json[])[0]).not.toHaveProperty(
            'customMetadata',
        );
        expect(await hasLibraryRow(unlisted)).toBe(false);
    });

    it('has versions for those listed', async () => {
        const versions = async (user: User) => {
            const path = `${user.home}/Documents/v.txt`;
            await write(user, path, 'old');
            await write(user, path, 'new');
            return { path };
        };
        const [listed, unlisted] = [
            await makeUser(true),
            await makeUser(false),
        ];
        const { items } = await ok(
            '/fs/versions',
            listed,
            await versions(listed),
        );
        expect(items).toHaveLength(2);
        await expectNotEnabled(
            '/fs/versions',
            unlisted,
            await versions(unlisted),
        );
    });

    it('has links without an account for those listed', async () => {
        const [listed, unlisted] = [
            await makeUser(true),
            await makeUser(false),
        ];
        const link = await makeLink(
            listed,
            await write(listed, `${listed.home}/Documents/l.txt`),
        );
        expect(await visit(tokenOf(link))).toBe(200);

        const entry = await write(unlisted, `${unlisted.home}/Documents/l.txt`);
        expect(await makeLink(unlisted, entry)).toMatchObject({
            status: 'error',
            code: 'not_enabled',
        });
        // The link for signed-in accounts is another matter.
        const { json } = await post('/share', unlisted, {
            recipients: [{ anyone: true }],
            items: [{ uid: entry.uuid }],
            mode: 'read',
        });
        expect(json.status, JSON.stringify(json)).toBe('success');
    });

    // -- Files of someone else --------------------------------------------

    it('goes by the owner for a file seen by someone listed', async () => {
        const viewer = await makeUser(true);
        const [listed, former] = [await makeUser(true), await makeUser(true)];
        for (const owner of [listed, former]) {
            const folder = `${owner.home}/Documents/set`;
            const file = await write(
                owner,
                `${folder}/${owner === listed ? 'in' : 'out'}.txt`,
            );
            await setTitle(owner, file, 'Harbour');
            await shareWith(owner, folder, viewer, 'write');
        }
        await setTitle(
            viewer,
            await write(viewer, `${viewer.home}/Documents/own.txt`),
            'Harbour',
        );
        const everything = { where: { title: 'Harbour' }, includeTotal: true };
        expect(await found(viewer, everything)).toEqual([
            'in.txt',
            'out.txt',
            'own.txt',
        ]);

        takeOff(former);
        const folder = `${former.home}/Documents/set`;
        const path = `${folder}/out.txt`;
        await expectNotEnabled('/fs/metadata/get', viewer, { path });
        await expectNotEnabled('/fs/metadata/scan', viewer, { path: folder });
        await expectNotEnabled('/fs/versions', viewer, { path });
        await expectNotEnabled('/fs/search', viewer, { path: folder });
        const set = await ok('/fs/metadata/set', viewer, {
            paths: [path, `${listed.home}/Documents/set/in.txt`],
            changes: { creator: 'Ann Lee' },
        });
        expect(set.items).toEqual([
            { path, error: { code: 'not_enabled', message: 'Not found' } },
            expect.objectContaining({
                values: { title: 'Harbour', creator: 'Ann Lee' },
            }),
        ]);
        const stat = await ok('/fs/stat', viewer, {
            path,
            customMetadata: true,
        });
        expect(stat).not.toHaveProperty('customMetadata');
        const list = await ok('/fs/readdir', viewer, {
            path: folder,
            customMetadata: true,
            cursor: null,
        });
        expect((list.items as Json[])[0]).not.toHaveProperty('customMetadata');

        expect(await found(viewer, everything)).toEqual(['in.txt', 'own.txt']);
        expect(await ok('/fs/search', viewer, everything)).toMatchObject({
            total: 2,
        });
        expect(
            await ok('/fs/search/counts', viewer, {
                where: { title: 'Harbour' },
            }),
        ).toMatchObject({ total: 2 });
    });

    it('goes by the owner for a file written by someone unlisted', async () => {
        const [owner, writer] = [await makeUser(true), await makeUser(false)];
        const folder = `${owner.home}/Documents/desk`;
        const path = `${folder}/memo.txt`;
        // Only a library has its owner's own versions attributed.
        await found(owner, {});
        await write(owner, path, 'first');
        await shareWith(owner, folder, writer, 'write');

        await write(writer, path, 'second');
        await write(writer, `${folder}/added.txt`);
        await vi.waitFor(async () =>
            expect(await found(owner, { path: folder })).toEqual([
                'added.txt',
                'memo.txt',
            ]),
        );
        const { items } = await ok('/fs/versions', owner, { path });
        expect(items).toEqual([
            expect.objectContaining({ user: { username: writer.username } }),
            expect.objectContaining({ user: { username: owner.username } }),
        ]);
        // They still have no library features of their own, here or anywhere.
        await expectNotEnabled('/fs/versions', writer, { path });
        await expectNotEnabled('/fs/metadata/get', writer, { path });
    });

    it('copies metadata only between owners who both have it', async () => {
        const [listed, former] = [await makeUser(true), await makeUser(true)];
        const [mine, theirs] = await Promise.all(
            [listed, former].map(async (user) => {
                const folder = `${user.home}/Documents/set`;
                await setTitle(
                    user,
                    await write(user, `${folder}/a.txt`),
                    'Harbour',
                );
                return folder;
            }),
        );
        await shareWith(former, theirs!, listed, 'write');
        await shareWith(listed, mine!, former, 'write');
        const copiedValues = async (by: User, source: string, to: User) => {
            const name = `${randomUUID()}`;
            await ok('/copy', by, {
                source,
                destination: `${to.home}/Documents`,
                new_name: name,
            });
            const copy = await env.server.stores.fsEntry.getEntryByPath(
                `${to.home}/Documents/${name}/a.txt`,
            );
            const rows = await env.server.stores.fileMetadata.getRows([
                copy!.id,
            ]);
            return rows.get(copy!.id)?.custom;
        };
        expect(await copiedValues(listed, theirs!, listed)).toEqual({
            title: 'Harbour',
        });
        takeOff(former);
        expect(await copiedValues(listed, theirs!, listed)).toBeUndefined();
        expect(await copiedValues(former, mine!, former)).toBeUndefined();
    });

    // -- Taking an account off --------------------------------------------

    it('stops for an account taken off the list, and deletes nothing', async () => {
        const owner = await makeUser(true);
        const path = `${owner.home}/Documents/kept.txt`;
        const entry = await write(owner, path, 'old');
        await write(owner, path, 'new');
        await setTitle(owner, entry, 'Harbour');
        const token = tokenOf(await makeLink(owner, entry));
        expect(await visit(token)).toBe(200);
        const sharedByMe = async () => {
            const res = await fetch(
                new URL('/share/shared-by-me?includeTotal=true', env.apiOrigin),
                { headers: { authorization: `Bearer ${owner.token}` } },
            );
            return (await res.json()) as { items: unknown[]; total: number };
        };
        expect(await sharedByMe()).toMatchObject({ total: 1 });

        takeOff(owner);
        expect(await visit(token)).toBe(404);
        // None of its versions are deleted while it is off.
        expect(
            await env.server.services.versionHistory.keptBy([owner.id]),
        ).toEqual(new Map([[owner.id, Infinity]]));
        expect(await sharedByMe()).toEqual({ items: [], total: 0 });
        // Making the library queued a check, which hasn't run yet.
        const compare = vi.spyOn(env.server.stores.fileSearch, 'compareOwned');
        await env.server.services.backgroundTasks.sweep();
        expect(compare.mock.calls.map(([userId]) => userId)).not.toContain(
            owner.id,
        );

        userIds.push(owner.id);
        expect(await visit(token)).toBe(200);
        expect(await ok('/fs/metadata/get', owner, { path })).toMatchObject({
            values: { title: 'Harbour' },
        });
        expect((await ok('/fs/versions', owner, { path })).items).toHaveLength(
            2,
        );
    });
});
