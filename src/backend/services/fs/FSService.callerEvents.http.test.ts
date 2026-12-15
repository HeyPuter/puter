import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
} from 'vitest';
import {
    signEntry,
    signingConfigFromAppConfig,
} from '../../controllers/fs/legacyFsHelpers.js';
import type { UserRow } from '../../stores/user/UserStore.js';
import { setupPuterTestEnv, type PuterTestEnv } from '../../testUtil.js';

/** The events that stand for one request, whatever it touched. */
describe('FSService events for what a caller asked for', () => {
    let env: PuterTestEnv;
    let user: UserRow;
    let home: string;
    const seen: Array<{ key: string; data: Record<string, unknown> }> = [];
    const keys = ['fs.read.file', 'fs.remove.root', 'fs.copy.root'] as const;
    const note = (key: string, data: unknown) => {
        seen.push({ key, data: data as Record<string, unknown> });
    };
    const readUids = () =>
        seen.filter((e) => e.key === 'fs.read.file').map((e) => e.data.uid);

    beforeAll(async () => {
        env = await setupPuterTestEnv();
        const { username } = env.users.user;
        user = (await env.server.stores.user.getByUsername(username))!;
        home = `/${username}/Documents`;
    }, 120_000);

    afterAll(async () => {
        await env?.shutdown();
    });

    beforeEach(() => {
        seen.length = 0;
        for (const key of keys) env.server.clients.event.on(key, note);
    });

    afterEach(() => {
        for (const key of keys) env.server.clients.event.off(key, note);
    });

    const fs = () => env.server.services.fs;

    const writeFile = async (path: string, content = 'hello') =>
        (
            await fs().write(user.id, {
                fileMetadata: { path, size: Buffer.byteLength(content) },
                fileContent: Buffer.from(content),
            })
        ).fsEntry;

    const makeTree = async (name: string) => {
        const dir = await fs().mkdir(user.id, { path: `${home}/${name}` });
        await fs().mkdir(user.id, { path: `${dir.path}/inner` });
        await writeFile(`${dir.path}/a.txt`);
        await writeFile(`${dir.path}/inner/b.txt`);
        return dir;
    };

    const get = async (path: string, headers: Record<string, string> = {}) => {
        const res = await fetch(new URL(path, env.apiOrigin), {
            headers: {
                authorization: `Bearer ${env.users.user.token}`,
                ...headers,
            },
        });
        await res.arrayBuffer();
        return res.status;
    };

    it('announces a read from every route that serves a file', async () => {
        const file = await writeFile(`${home}/served.txt`);
        const query = `path=${encodeURIComponent(file.path)}`;

        expect(await get(`/fs/read?${query}`)).toBe(200);
        expect(await get(`/read?${query}`)).toBe(200);
        expect(await get(`/read?${query}`, { range: 'bytes=0-1' })).toBe(206);
        expect(readUids()).toEqual([file.uuid, file.uuid, file.uuid]);

        seen.length = 0;
        const port = new URL(env.apiOrigin).port;
        const { username, password } = env.users.user;
        const dav = await fetch(
            `http://dav.puter.localhost:${port}${file.path}`,
            {
                headers: {
                    authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
                },
            },
        );
        expect(dav.status).toBe(200);
        await dav.arrayBuffer();
        expect(readUids()).toEqual([file.uuid]);
    });

    it('announces a read through a signed link', async () => {
        const file = await writeFile(`${home}/signed.txt`);
        const { signature, expires } = signEntry(
            file,
            signingConfigFromAppConfig(env.server.services.fs['config']),
        );
        const res = await fetch(
            new URL(
                `/file?uid=${file.uuid}&expires=${expires}&signature=${signature}`,
                env.apiOrigin,
            ),
        );
        expect(res.status).toBe(200);
        await res.arrayBuffer();
        expect(readUids()).toEqual([file.uuid]);
    });

    it('announces an empty file, and not one the caller may not read', async () => {
        const empty = await fs().touch(user.id, { path: `${home}/empty.txt` });
        expect(await get(`/fs/read?uid=${empty.uuid}`)).toBe(200);
        expect(readUids()).toEqual([empty.uuid]);

        const { username } = env.users.other;
        const other = (await env.server.stores.user.getByUsername(username))!;
        const theirs = await fs().touch(other.id, {
            path: `/${username}/Documents/private.txt`,
        });
        expect(await get(`/fs/read?uid=${theirs.uuid}`)).not.toBe(200);
        expect(readUids()).toEqual([empty.uuid]);
    });

    it('stays silent for a read the server makes for itself', async () => {
        const file = await writeFile(`${home}/internal.txt`);
        const { body } = await fs().readContent(file);
        body.resume();
        expect(readUids()).toEqual([]);
    });

    it('serves the file when a listener fails', async () => {
        const broken = () => {
            throw new Error('listener');
        };
        env.server.clients.event.on('fs.read.file', broken);
        try {
            const file = await writeFile(`${home}/broken-listener.txt`);
            expect(await get(`/fs/read?uid=${file.uuid}`)).toBe(200);
        } finally {
            env.server.clients.event.off('fs.read.file', broken);
        }
    });

    it('announces a deleted or copied tree once', async () => {
        const dir = await makeTree('tree');
        const parent = await env.server.stores.fsEntry.getEntryByPath(home);
        const copy = await fs().copy(user.id, {
            source: dir,
            destinationParent: parent!,
            newName: 'tree copy',
        });
        await fs().remove(user.id, { entry: dir, recursive: true });

        expect(seen).toHaveLength(2);
        expect(seen[0]).toMatchObject({
            key: 'fs.copy.root',
            data: { source: { uuid: dir.uuid }, copy: { uuid: copy.uuid } },
        });
        expect(seen[1]).toMatchObject({
            key: 'fs.remove.root',
            data: { uid: dir.uuid, contentsOnly: false },
        });
    });

    it('says when a folder was only emptied, the Trash included', async () => {
        const dir = await makeTree('emptied');
        await fs().remove(user.id, {
            entry: dir,
            recursive: true,
            descendantsOnly: true,
        });
        const trash = (await env.server.stores.fsEntry.getEntryByPath(
            `/${user.username}/Trash`,
        ))!;
        await fs().remove(user.id, {
            entry: trash,
            recursive: true,
            descendantsOnly: true,
        });
        expect(seen.map((e) => [e.data.uid, e.data.contentsOnly])).toEqual([
            [dir.uuid, true],
            [trash.uuid, true],
        ]);
    });

    it('stays silent for a removal nobody asked for', async () => {
        const file = await writeFile(`${home}/repaired.txt`);
        await fs().remove(user.id, { entry: file, systemInitiated: true });
        expect(seen).toEqual([]);
    });
});
