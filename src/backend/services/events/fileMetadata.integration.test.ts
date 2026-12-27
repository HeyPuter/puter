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
import {
    afterAll,
    afterEach,
    beforeAll,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import type { Actor } from '../../core/actor.js';
import { runWithContext } from '../../core/context.js';
import { setupPuterTestEnv, type PuterTestEnv } from '../../testUtil.js';
import type { IConfig } from '../../types.js';
import type { DeliveryEnvelope } from './EventsService.js';
import { EVENTS_COALESCE_WINDOW_MS } from './limits.js';
import type { ProjectedFsEvent } from './registry.js';

const SOCKET_ID = 'metadata-socket';

let env: PuterTestEnv;
let owner: { actor: Actor; id: number; username: string; token: string };
let guest: typeof owner;
let delivered: DeliveryEnvelope[] = [];

const events = () => env.server.services.events;

const actorFor = async (token: string): Promise<Actor> =>
    (await env.server.services.auth.authenticate(token)).actor!;

const post = async (route: string, token: string, body: unknown) => {
    const response = await fetch(new URL(route, env.apiOrigin), {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
};

const setMetadata = (
    paths: string[],
    changes: Record<string, unknown>,
    token = owner.token,
): Promise<{ items: Array<{ uid?: string; error?: unknown }> }> =>
    post('/fs/metadata/set', token, { paths, changes });

/** A folder of the owner's with files in it, and its uid. */
const makeFolder = async (files: string[] = []) => {
    const { fs } = env.server.services;
    const path = `/${owner.username}/meta-${randomUUID().slice(0, 8)}`;
    const folder = await fs.mkdir(owner.id, { path });
    for (const name of files) {
        await fs.touch(owner.id, { path: `${path}/${name}` });
    }
    return { path, uid: folder.uuid };
};

/** A file with contents, and a way to store what was read from them. */
const writeFile = async (path: string) => {
    const { s3Object } = env.server.stores;
    const { fs, fileMetadata } = env.server.services;
    const { fsEntry: entry } = await fs.write(owner.id, {
        fileMetadata: { path, size: 1, contentType: 'text/plain' },
        fileContent: 'x',
    });
    const etag = await s3Object.headObjectETag(
        s3Object.resolveBucket(entry.bucket),
        entry.uuid,
        s3Object.resolveRegion(entry.bucketRegion),
    );
    const store = (title: string) =>
        fileMetadata.setEmbedded(entry, { fields: { title } }, etag!);
    return { entry, store };
};

const subscribe = async (actor: Actor, subject: string) =>
    (await events().subscribe(actor, SOCKET_ID, { subject })).sub.subId;

const received = (subId: string) =>
    delivered
        .filter((envelope) => envelope.subId === subId)
        .map((envelope) => envelope.event as ProjectedFsEvent);

const quiet = () =>
    new Promise((resolve) =>
        setTimeout(resolve, EVENTS_COALESCE_WINDOW_MS * 3),
    );

beforeAll(async () => {
    env = await setupPuterTestEnv({
        events: { enabled: true },
        fileLibrary: { metadata: true },
    } as IConfig);
    const person = async ({ token }: { token: string }) => {
        const actor = await actorFor(token);
        const { id, username } = actor.user as { id: number; username: string };
        return { actor, id, username, token };
    };
    owner = await person(env.users.user);
    guest = await person(env.users.other);
    events().onDelivered = (envelope) => delivered.push(envelope);
}, 120_000);

afterAll(async () => {
    await env?.shutdown();
});

afterEach(async () => {
    vi.restoreAllMocks();
    for (const { id } of [owner, guest])
        await events().reapSocket(id, SOCKET_ID);
    delivered = [];
});

describe('a metadata change', () => {
    it('is one event for each file it changed', async () => {
        const { path } = await makeFolder(['a.txt', 'b.txt', 'c.txt']);
        const all = await subscribe(owner.actor, `fs:${path}`);
        const meta = await subscribe(owner.actor, `fs:${path}:meta`);
        const write = await subscribe(owner.actor, `fs:${path}:write`);

        const { items } = await setMetadata(
            [
                `${path}/a.txt`,
                `${path}/b.txt`,
                `${path}/a.txt`,
                `${path}/no.txt`,
            ],
            { status: 'draft' },
        );
        await quiet();

        const events = received(meta);
        expect(events.map((event) => event.path).sort()).toEqual([
            `${path}/a.txt`,
            `${path}/b.txt`,
        ]);
        const event = events.find(({ path: at }) => at === `${path}/a.txt`)!;
        expect(event).toEqual({
            id: expect.any(String),
            subject: `fs:${items[0].uid}:meta`,
            op: 'meta',
            uid: items[0].uid,
            path: `${path}/a.txt`,
            self: true,
            viaWorker: false,
            ts: expect.any(Number),
            seq: expect.any(Number),
        });
        expect(received(all)).toHaveLength(2);
        expect(received(write)).toEqual([]);
    });

    it('is none when the file already had those values', async () => {
        const { path } = await makeFolder(['a.txt']);
        await setMetadata([`${path}/a.txt`], { status: 'draft' });
        const sub = await subscribe(owner.actor, `fs:${path}`);

        await setMetadata([`${path}/a.txt`], { status: 'draft', other: null });
        await quiet();

        expect(received(sub)).toEqual([]);
    });

    it('names a folder like a file', async () => {
        const { path, uid } = await makeFolder();
        const sub = await subscribe(owner.actor, `fs:${uid}`);

        await setMetadata([path], { status: 'draft' });
        await quiet();

        expect(received(sub)).toMatchObject([{ op: 'meta', uid, path }]);
    });

    it('says when a worker made it', async () => {
        const { path } = await makeFolder(['a.txt']);
        const sub = await subscribe(owner.actor, `fs:${path}`);

        await setMetadata(
            [`${path}/a.txt`],
            { status: 'draft' },
            env.users.user.workerToken,
        );
        await quiet();

        expect(received(sub)).toMatchObject([{ self: true, viaWorker: true }]);
    });

    it('names a file by where it is, wherever it was read', async () => {
        const { path } = await makeFolder();
        const { entry, store } = await writeFile(`${path}/b.txt`);
        const sub = await subscribe(owner.actor, `fs:${path}:meta`);
        await env.server.services.fs.rename(owner.id, entry, 'c.txt');

        // Whoever's request it is read in has nothing to do with it.
        await runWithContext({ actor: owner.actor }, () => store('T'));
        await runWithContext({ actor: owner.actor }, () => store('T'));
        await quiet();

        expect(received(sub)).toMatchObject([
            { path: `${path}/c.txt`, self: false, viaWorker: false },
        ]);
    });

    it('is refused and unheard of while the owner isn`t on the list', async () => {
        const { path } = await makeFolder();
        const { entry, store } = await writeFile(`${path}/a.txt`);
        await subscribe(owner.actor, `fs:${path}`);
        const { config } = events() as unknown as { config: IConfig };
        const dispatch = vi.spyOn(events(), 'dispatchFs');
        config.fileLibrary!.userIds = [guest.id];
        try {
            const response = await fetch(
                new URL('/fs/metadata/set', env.apiOrigin),
                {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        authorization: `Bearer ${owner.token}`,
                    },
                    body: JSON.stringify({
                        paths: [entry.path],
                        changes: { rating: 1 },
                    }),
                },
            );
            expect(response.status).toBe(404);
            await store('T');
        } finally {
            config.fileLibrary!.userIds = undefined;
        }
        expect(dispatch).not.toHaveBeenCalled();
    });

    it('is published for what was written before a later batch failed', async () => {
        const names = Array.from({ length: 101 }, (_, i) => `${i}.txt`);
        const { path } = await makeFolder(names);
        const { fileMetadata, fsEntry } = env.server.stores;
        const entries = [
            ...(
                await fsEntry.getEntriesByPaths(
                    names.map((name) => `${path}/${name}`),
                )
            ).values(),
        ];
        const sub = await subscribe(owner.actor, `fs:${path}:meta`);
        const dispatch = vi.spyOn(events(), 'dispatchFs');
        const writeRows = fileMetadata.writeRows.bind(fileMetadata);
        vi.spyOn(fileMetadata, 'writeRows')
            .mockImplementationOnce(writeRows)
            .mockRejectedValueOnce(new Error('database went away'));
        const set = () =>
            env.server.services.fileMetadata.set(
                entries,
                new Map([['rating', { value: 4 }]]),
                owner.id,
            );

        await expect(set()).rejects.toThrow('database went away');
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(100));
        await set();
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(101));
        await quiet();

        expect(new Set(received(sub).map(({ uid }) => uid)).size).toBe(101);
    });

    it('is still made when it can`t be published', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { path } = await makeFolder(['a.txt']);
        await subscribe(owner.actor, `fs:${path}`);
        vi.spyOn(events(), 'dispatchFs').mockImplementation(() => {
            throw new Error('dispatcher is down');
        });

        const { items } = await setMetadata([`${path}/a.txt`], { rating: 3 });

        expect(items).toMatchObject([{ values: { rating: 3 } }]);
    });
});

describe('who hears of it', () => {
    const share = async (uid: string, mode: string) => {
        const grant = `fs:${uid}:${mode}`;
        const { permission } = env.server.services;
        await permission.grantUserUserPermission(
            owner.actor,
            guest.username,
            grant,
        );
        return () =>
            permission.revokeUserUserPermission(
                owner.actor,
                guest.username,
                grant,
            );
    };

    it('is a person the folder is shared with, until it no longer is', async () => {
        const { path, uid } = await makeFolder(['a.txt']);
        const unshare = await share(uid, 'list');
        const sub = await subscribe(guest.actor, `fs:${uid}:meta`);

        await setMetadata([`${path}/a.txt`], { rating: 1 });
        await quiet();
        const name = path.split('/').pop();
        expect(received(sub)).toMatchObject([
            {
                op: 'meta',
                path: `/${owner.username}/${uid}/${name}/a.txt`,
                self: false,
            },
        ]);

        await unshare();
        delivered = [];
        await setMetadata([`${path}/a.txt`], { rating: 2 });
        await quiet();
        expect(received(sub)).toEqual([]);
    });

    it('is nobody metadata is off for', async () => {
        const { path, uid } = await makeFolder(['a.txt']);
        await share(uid, 'list');
        const theirs = await subscribe(guest.actor, `fs:${uid}`);
        const own = await subscribe(owner.actor, `fs:${uid}`);
        const { config } = events() as unknown as { config: IConfig };
        config.fileLibrary!.userIds = [owner.id];
        try {
            await setMetadata([`${path}/a.txt`], { rating: 1 });
            await env.server.services.fs.touch(owner.id, {
                path: `${path}/b.txt`,
            });
            await quiet();
        } finally {
            config.fileLibrary!.userIds = undefined;
        }

        const ops = (subId: string) => received(subId).map(({ op }) => op);
        expect(ops(own).sort()).toEqual(['add', 'meta']);
        expect(ops(theirs)).toEqual(['add']);
    });

    it('is nobody without access', async () => {
        const { uid } = await makeFolder();

        await expect(
            subscribe(guest.actor, `fs:${uid}:meta`),
        ).rejects.toMatchObject({
            statusCode: 404,
            legacyCode: 'subject_does_not_exist',
        });
    });

    it('is an app only for as long as it has access', async () => {
        const { path, uid } = await makeFolder(['a.txt']);
        const { auth, permission } = env.server.services;
        const appUid = `app-${randomUUID()}`;
        await env.server.clients.db.write(
            'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `owner_user_id`) VALUES (?, ?, ?, ?, ?)',
            [appUid, appUid, appUid, `https://${appUid}.example/`, owner.id],
        );
        const grant = `fs:${uid}:list`;
        await permission.grantUserAppPermission(owner.actor, appUid, grant);
        const app = await actorFor(
            await auth.getUserAppToken(owner.actor, appUid),
        );
        const sub = await subscribe(app, `fs:${path}:meta`);

        await setMetadata([`${path}/a.txt`], { rating: 1 });
        await quiet();
        expect(received(sub)).toHaveLength(1);

        await permission.revokeUserAppPermission(owner.actor, appUid, grant);
        delivered = [];
        await setMetadata([`${path}/a.txt`], { rating: 2 });
        await quiet();
        expect(received(sub)).toEqual([]);
    });
});
