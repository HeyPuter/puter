import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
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
import type { Actor } from '../src/backend/core/actor.ts';
import { EVENTS_BACKGROUND_PERMISSION } from '../src/backend/services/events/authorization.ts';
import {
    EVENTS_COALESCE_WINDOW_MS,
    EVENTS_HANDLER_DEPTH,
    limitFor,
} from '../src/backend/services/events/limits.ts';
import type { ProjectedFsEvent } from '../src/backend/services/events/registry.ts';
import { FILE_METADATA_SCAN_TASK } from '../src/backend/services/fileMetadata/scanTask.ts';
import { appHandlerScope } from '../src/backend/stores/events/EventHandlerStore.ts';
import type { FSEntry } from '../src/backend/stores/fs/FSEntry.ts';
import {
    setupPuterTestEnv,
    type PuterTestEnv,
} from '../src/backend/testUtil.ts';
import type { IConfig } from '../src/backend/types.ts';

const fixture = (name: string) =>
    readFileSync(
        new URL(`./imageMetadata/testFixtures/${name}`, import.meta.url),
    );
const PHOTO = fixture('exif-only.jpg');
const SOCKET_ID = 'photo-socket';
const HANDLER = 'onPhoto';

/** What the events worker does for an event, given the handler's token. */
type Handler = (token: string) => Promise<void>;

let env: PuterTestEnv;
let worker: http.Server;
let handler: Handler = async () => {};
let owner: Actor;
let folder: string;
let delivered: ProjectedFsEvent[] = [];

const post = async (route: string, token: string, body: unknown) => {
    const response = await fetch(new URL(route, env.apiOrigin), {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${route}: ${await response.text()}`);
    return response.json();
};

const write = (name: string, content: Buffer, token = env.users.user.token) =>
    post('/fs/write', token, {
        fileMetadata: {
            path: `${folder}/${name}`,
            size: content.byteLength,
            contentType: 'image/jpeg',
            overwrite: true,
        },
        fileContent: content.toString('base64'),
        encoding: 'base64',
    });

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the events worker answers, running `handler` in its place. */
const startWorker = async (): Promise<string> => {
    worker = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const { token } = JSON.parse(String(Buffer.concat(chunks)));
        let status = 200;
        try {
            await handler(token);
        } catch (err) {
            console.error('handler failed', err);
            status = 500;
        }
        res.writeHead(status, { 'x-puter-events-handled': '1' }).end();
    });
    await new Promise<void>((resolve) =>
        worker.listen(0, '127.0.0.1', () => resolve()),
    );
    return `http://127.0.0.1:${(worker.address() as AddressInfo).port}`;
};

beforeAll(async () => {
    env = await setupPuterTestEnv({
        events: {
            enabled: true,
            workerRuntime: true,
            dispatcherUrl: await startWorker(),
            internalSecret: 'events-internal-secret',
        },
        fileLibrary: { metadata: true },
        unlimitedMetering: true,
    } as IConfig);
    const { auth, backgroundTasks, events, fileSearch } = env.server.services;
    owner = (await auth.authenticate(env.users.user.token)).actor!;
    await fileSearch.ensureLibrary(owner.user!.id!);
    await backgroundTasks.sweep();
    events.onDelivered = ({ event }) =>
        delivered.push(event as ProjectedFsEvent);
}, 120_000);

afterAll(async () => {
    await new Promise<void>((resolve) => worker?.close(() => resolve()));
    await env?.shutdown();
});

beforeEach(async () => {
    folder = `/${env.users.user.username}/photos-${randomUUID().slice(0, 8)}`;
    await env.server.services.fs.mkdir(owner.user!.id!, { path: folder });
    delivered = [];
});

afterEach(async () => {
    vi.restoreAllMocks();
    handler = async () => {};
    await env.server.services.events.reapSocket(owner.user!.id!, SOCKET_ID);
});

describe('details read from a photo', () => {
    /** The events about the folder so far, once no more are on their way. */
    const events = async () => {
        await wait(EVENTS_COALESCE_WINDOW_MS * 4);
        const seen = delivered;
        delivered = [];
        return seen.map(({ op, path }) => `${op} ${path.split('/').pop()}`);
    };

    beforeEach(async () => {
        await env.server.services.events.subscribe(owner, SOCKET_ID, {
            subject: `fs:${folder}`,
        });
    });

    it('are published once, as nobody`s own change', async () => {
        await write('a.jpg', PHOTO);
        await vi.waitFor(() =>
            expect(delivered.find(({ op }) => op === 'meta')).toMatchObject({
                path: `${folder}/a.jpg`,
                self: false,
                viaWorker: false,
            }),
        );
        expect((await events()).sort()).toEqual(['add a.jpg', 'meta a.jpg']);
    });

    it('are published again only when the new contents say something else', async () => {
        await write('a.jpg', PHOTO);
        await events();

        await write('a.jpg', PHOTO);
        expect(await events()).toEqual(['write a.jpg']);

        await write('a.jpg', fixture('all-blocks.jpg'));
        expect((await events()).sort()).toEqual(['meta a.jpg', 'write a.jpg']);
    });

    it('are not published for a file that has none', async () => {
        await write('a.jpg', Buffer.from('not a picture'));
        expect(await events()).toEqual(['add a.jpg']);
    });
});

describe('a handler that writes a picture for each change', () => {
    let runs = 0;
    let maxRuns: number;

    /** Run `each` for every `meta` event under the folder, as an app. */
    const handleWith = async (
        each: (name: string, token: string) => Promise<void>,
    ) => {
        runs = 0;
        handler = (token) => each(`made-${++runs}`, token);
        const { auth, metering, permission } = env.server.services;
        const appUid = `app-${randomUUID()}`;
        await env.server.clients.db.write(
            'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `owner_user_id`) VALUES (?, ?, ?, ?, ?)',
            [
                appUid,
                appUid,
                appUid,
                `https://${appUid}.example/`,
                owner.user!.id,
            ],
        );
        const { uid } = (await env.server.stores.fsEntry.getEntryByPath(
            folder,
        )) as FSEntry;
        for (const grant of [`fs:${uid}:write`, EVENTS_BACKGROUND_PERMISSION]) {
            await permission.grantUserAppPermission(owner, appUid, grant);
        }
        await env.server.stores.eventHandler.publish({
            scope: appHandlerScope(appUid),
            name: HANDLER,
            source: 'async ({ event }) => {}',
        });
        await post(
            '/events/subscribe',
            await auth.getUserAppToken(owner, appUid),
            {
                subject: `fs:${folder}:meta`,
                delivery: 'single',
                handlerName: HANDLER,
            },
        );
        const plan = await metering.getActorSubscription(owner);
        maxRuns = limitFor(EVENTS_HANDLER_DEPTH, plan.id);
    };

    /** The runs there were once none came for a while, or too many did. */
    const runsInAll = async () => {
        for (let last = -1, idle = 0; idle < 20 && runs <= maxRuns + 3; ) {
            await env.server.services.backgroundTasks.sweep();
            await wait(100);
            idle = runs === last ? idle + 1 : 0;
            last = runs;
        }
        return runs;
    };

    it('stops at the end of its chain', async () => {
        await handleWith((name, token) => write(`${name}.jpg`, PHOTO, token));
        await write('first.jpg', PHOTO);
        expect(await runsInAll()).toBe(maxRuns);
    });

    it('stops as well when it has a scan find them', async () => {
        await handleWith(async (name, token) => {
            await write(`${name}.txt`, PHOTO, token);
            await post('/fs/rename', token, {
                path: `${folder}/${name}.txt`,
                new_name: `${name}.jpg`,
            });
            await post('/fs/metadata/scan', token, { path: folder });
        });
        await write('first.jpg', PHOTO);
        expect(await runsInAll()).toBe(maxRuns);
    });

    it('starts again for a photo found later, and not by searching', async () => {
        const userId = owner.user!.id!;
        const secondsAgo = (hours: number) =>
            Math.floor(Date.now() / 1000) - hours * 60 * 60;
        const lastCheckedLongAgo = () =>
            env.server.clients.db.write(
                'UPDATE `fsentry_search_libraries` SET `checked_at` = ? WHERE `user_id` = ?',
                [secondsAgo(2) * 1000, userId],
            );
        await handleWith(async (name, token) => {
            await write(`${name}.txt`, PHOTO, token);
            await post('/fs/rename', token, {
                path: `${folder}/${name}.txt`,
                new_name: `${name}.jpg`,
            });
            await lastCheckedLongAgo();
            await post('/fs/search', token, {
                path: folder,
                nameContains: 'x',
            });
        });
        await write('first.jpg', PHOTO);
        // The check its search asks for leaves out what was just written.
        const checked = vi.spyOn(
            env.server.services.fileMetadata,
            'scanUnread',
        );
        expect(await runsInAll()).toBe(1);
        expect(checked).toHaveBeenCalled();

        await env.server.clients.db.write(
            'UPDATE `fsentries` SET `modified` = ? WHERE `path` = ?',
            [secondsAgo(1), `${folder}/made-1.jpg`],
        );
        await lastCheckedLongAgo();
        await env.server.services.backgroundTasks.invoke(
            'fileSearch.library',
            String(userId),
            { userId },
        );
        expect(await runsInAll()).toBe(2);
    });
});
