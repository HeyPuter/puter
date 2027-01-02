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

/**
 * The call that leaves the platform, against a stub standing in for the events
 * dispatcher.
 *
 * What is pinned here is everything on this side of the wire: the internal
 * headers that get an invocation past the dispatcher, the body, the token it
 * carries and what that token is allowed to do, and what each answer does to
 * the delivery — settled, dropped, or held for longer each time until the
 * subscription stops. The runtime on the far side is exercised in
 * `workerRuntime.integration.test.ts`.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { v4 as uuidv4 } from 'uuid';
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
import {
    EVENTS_CONSECUTIVE_FAILURES,
    EVENTS_HANDLER_DEPTH,
    deliveryBackoffMs,
    limitFor,
} from './limits.js';
import type { Actor } from '../../core/actor.js';
import { runWithContext } from '../../core/context.js';
import { installSeatStub } from '../../testFixtures/seatStub.js';
import { setupPuterTestEnv, type PuterTestEnv } from '../../testUtil.js';
import type { IConfig } from '../../types.js';
import { EVENTS_BACKGROUND_PERMISSION } from './authorization.js';
import { ConsentSettles } from './consentSettles.js';
import {
    EVENTS_HANDLER_TOKEN_TTL_SECONDS,
    EVENTS_WORKER_SESSION_NAME,
    eventsInvokeKey,
    eventsWorkerScript,
    userHandlerScript,
} from './workerRuntime.js';
import { handlerSetHash } from './workerSource.js';
import {
    appHandlerScope,
    hashContent,
} from '../../stores/events/EventHandlerStore.js';
import type { WorkerInvocation } from './workerSeam.js';

const BOOT_TIMEOUT_MS = 120_000;
/**
 * Long enough that a busy machine doesn't time out a call and retry it. Twice
 * this has to stay under the first retry's 2 s backoff, see `heldForBackoff`.
 */
const INVOKE_TIMEOUT_MS = 900;
const HANDLER = 'ingestUpload';
const INTERNAL_SECRET = 'events-internal-secret';
const SOURCE =
    'async ({ event, ctx }) => { console.log(event.path, ctx.label); }';

interface StubCall {
    method: string;
    path: string;
    headers: Record<string, string | undefined> & { deployed?: string };
    body: {
        handler?: string;
        token?: string;
        event?: Record<string, unknown>;
        ctx?: Record<string, unknown>;
    };
}

let env: PuterTestEnv;
let userId: number;
let anchor: string;
let anchorUid: string;
let appUid: string;
let appToken: string;
let stub: http.Server;
let calls: StubCall[];
/** What the stub answers with, or `hang` for a handler that never does. */
let answer: number | 'hang' = 200;
/** Whether the stub's answer carries the handled header, as a real one would. */
let answerHandled = true;
/** Further headers on the stub's answer, such as the runtime's error code. */
let answerHeaders: Record<string, string> = {};
/**
 * Whether the stub reports the script missing until it sees the deployed
 * header.
 */
let dispatchMissing = false;
/**
 * Whether the stub answers as a script still bound to a rotated key until it
 * sees the deployed header.
 */
let staleKey = false;

const events = () => env.server.services.events;
const pending = () => env.server.stores.pendingDelivery;
const durable = () => env.server.stores.durableSubscription;

const readBody = async (req: http.IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
};

const startStub = async (): Promise<string> => {
    stub = http.createServer((req, res) => {
        void readBody(req).then((raw) => {
            const deployed = req.headers['x-puter-events-deployed'] as
                string | undefined;
            calls.push({
                method: req.method ?? '',
                path: req.url ?? '',
                headers: {
                    auth: req.headers['x-puter-internal-auth'] as string,
                    script: req.headers['x-puter-events-script'] as string,
                    app: req.headers['x-puter-events-app'] as string,
                    key: req.headers['x-puter-events-key'] as string,
                    holder: req.headers['x-puter-events-holder'] as string,
                    deployed,
                },
                body: JSON.parse(raw || '{}') as StubCall['body'],
            });
            if (answer === 'hang') return;
            // Stands in for the events dispatcher reporting a namespace miss
            // until the deploy-on-miss retry carries the deployed header.
            if (dispatchMissing && deployed !== '1') {
                res.writeHead(404, {
                    'x-puter-events-dispatch': 'missing',
                }).end();
                return;
            }
            if (staleKey && deployed !== '1') {
                res.writeHead(500, {
                    'x-puter-events-handled': '1',
                    'x-puter-events-error': 'bad-key',
                }).end();
                return;
            }
            // Stands in for the dispatcher forwarding a genuine answer from
            // the script, so it carries the marker a real one would — unless
            // a test is specifically simulating something that never reached one.
            res.writeHead(answer, {
                ...(answerHandled ? { 'x-puter-events-handled': '1' } : {}),
                ...answerHeaders,
            }).end();
        });
    });
    await new Promise<void>((resolve) =>
        stub.listen(0, '127.0.0.1', () => resolve()),
    );
    return `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
};

const subscribe = async (token: string = appToken): Promise<string> => {
    const response = await fetch(new URL('/events/subscribe', env.apiOrigin), {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
            subject: `fs:${anchor}`,
            delivery: 'single',
            handlerName: HANDLER,
            context: { label: 'ingest' },
        }),
    });
    const body = (await response.json()) as { subId: string };
    expect(response.status).toBe(200);
    return body.subId;
};

/** A `broadcast` subscription with a handler. */
const subscribeBroadcast = async (
    token: string = appToken,
): Promise<string> => {
    const response = await fetch(new URL('/events/subscribe', env.apiOrigin), {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
            subject: `fs:${anchor}`,
            delivery: 'broadcast',
            handlerName: HANDLER,
        }),
    });
    const body = (await response.json()) as { subId: string };
    expect(response.status).toBe(200);
    return body.subId;
};

/**
 * A second app, isolated from the shared fixture, for tests that revoke or
 * uninstall — so they don't take the rest of the suite's app down with them.
 */
const makeWorkerApp = async (): Promise<{
    appUid: string;
    appToken: string;
    actor: Actor;
}> => {
    const uid = `app-${uuidv4()}`;
    await env.server.clients.db.write(
        'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `owner_user_id`) VALUES (?, ?, ?, ?, ?)',
        [uid, uid, uid, `https://${uid}.example/`, userId],
    );
    const { actor } = await env.server.services.auth.authenticate(
        env.users.user.token,
    );
    await env.server.services.permission.grantUserAppPermission(
        actor!,
        uid,
        `fs:${anchorUid}:list`,
    );
    await env.server.services.permission.grantUserAppPermission(
        actor!,
        uid,
        EVENTS_BACKGROUND_PERMISSION,
    );
    const token = await env.server.services.auth.getUserAppToken(actor!, uid);
    await env.server.stores.eventHandler.publish({
        scope: appHandlerScope(uid),
        name: HANDLER,
        source: SOURCE,
    });
    return { appUid: uid, appToken: token, actor: actor! };
};

/** The reused `events:handlers` worker session for (userId, appUid), if any. */
const workerSessionFor = async (forAppUid: string) => {
    const rows = await env.server.stores.session.getByUserId(userId, {
        includeRevoked: true,
    });
    return rows.find(
        (row: {
            kind: string;
            app_uid: string;
            meta?: { worker_name?: string };
        }) =>
            row.kind === 'worker' &&
            row.app_uid === forAppUid &&
            row.meta?.worker_name === EVENTS_WORKER_SESSION_NAME,
    );
};

/** A durable KV subscription on the app's own namespace, targeting the worker. */
const subscribeKv = async (
    key: string,
    token: string = appToken,
): Promise<string> => {
    const response = await fetch(new URL('/events/subscribe', env.apiOrigin), {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
            subject: `kv:${key}`,
            delivery: 'single',
            handlerName: HANDLER,
        }),
    });
    const body = (await response.json()) as { subId: string };
    expect(response.status).toBe(200);
    return body.subId;
};

/** One write under the anchor, which is one delivery owed to the handler. */
const touch = async (name: string): Promise<void> => {
    await env.server.services.fs.touch(userId, { path: `${anchor}/${name}` });
};

/**
 * Retry `check` until it stops throwing, on real time.
 *
 * `vi.waitFor` advances the faked `Date` once per poll, which drains the very
 * backoff windows these tests measure — a loaded run reads a 2s hold as 0.5s.
 * `performance.now` and `setTimeout` are unfaked, so polling through them
 * leaves the clock exactly where `jump` put it.
 */
const waitUntil = async (
    check: () => unknown,
    { timeout = 5_000, interval = 25 } = {},
): Promise<void> => {
    const started = performance.now();
    for (;;) {
        try {
            await check();
            return;
        } catch (err) {
            if (performance.now() - started >= timeout) throw err;
            await new Promise((resolve) => setTimeout(resolve, interval));
        }
    }
};

const invoked = (count: number): Promise<void> =>
    waitUntil(() => expect(calls.length).toBeGreaterThanOrEqual(count));

/** Move time past whatever the failed delivery is being held for. */
const jump = (ms: number): void => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + ms);
};

/** How much longer the one in-flight delivery is being held. */
const heldForMs = async (subId: string): Promise<number> => {
    const [, score] = await env.server.clients.redis.zrange(
        `ev:ql:{${subId}}`,
        0,
        0,
        'WITHSCORES',
    );
    return Number(score) - Date.now();
};

/**
 * Wait until the delivery is held past its claim's own lease, which only a
 * failed attempt's backoff does. Needs the clock frozen with `jump`.
 */
const heldForBackoff = (subId: string): Promise<void> =>
    waitUntil(async () =>
        expect(await heldForMs(subId)).toBeGreaterThan(2 * INVOKE_TIMEOUT_MS),
    );

/**
 * Wait until this subscription has `count` failed attempts on record. The
 * counter moves only after the attempt's hold or gap marker is written, so it
 * can't be the in-flight claim's lease or another test's late attempt.
 */
const failuresRecorded = (subId: string, count: number): Promise<void> =>
    waitUntil(async () =>
        expect(await env.server.clients.redis.get(`ev:qf:{${subId}}`)).toBe(
            String(count),
        ),
    );

beforeAll(async () => {
    // Started first: the dispatcher's address is config, so it has to be known
    // before the server boots.
    calls = [];
    const dispatcherUrl = await startStub();

    env = await setupPuterTestEnv({
        events: {
            enabled: true,
            workerRuntime: true,
            invokeTimeoutMs: INVOKE_TIMEOUT_MS,
            dispatcherUrl,
            internalSecret: INTERNAL_SECRET,
            // Only reached by the deploy-on-miss test below, whose
            // `drivers.workers.create` is stubbed — a real deploy target
            // never sees this.
            workerNamespace: 'ev-test-ns',
        },
        // Seeded accounts carry no email, which the plan machinery reads as a
        // temporary account — and a temporary account holds no durable rows.
        unlimitedMetering: true,
    } as IConfig);

    const user = await env.server.stores.user.getByUsername(
        env.users.user.username,
    );
    userId = user!.id;
    anchor = `/${env.users.user.username}/invoker`;
    await env.server.services.fs.mkdir(userId, {
        path: anchor,
        createMissingParents: true,
    });
    anchorUid = (await env.server.stores.fsEntry.getEntryByPath(anchor))!.uid;

    appUid = `app-${uuidv4()}`;
    await env.server.clients.db.write(
        'INSERT INTO `apps` (`uid`, `name`, `title`, `index_url`, `owner_user_id`) VALUES (?, ?, ?, ?, ?)',
        [appUid, appUid, appUid, `https://${appUid}.example/`, userId],
    );
    const { actor } = await env.server.services.auth.authenticate(
        env.users.user.token,
    );
    await env.server.services.permission.grantUserAppPermission(
        actor!,
        appUid,
        `fs:${anchorUid}:list`,
    );
    await env.server.services.permission.grantUserAppPermission(
        actor!,
        appUid,
        EVENTS_BACKGROUND_PERMISSION,
    );
    appToken = await env.server.services.auth.getUserAppToken(actor!, appUid);
    await env.server.stores.eventHandler.publish({
        scope: appHandlerScope(appUid),
        name: HANDLER,
        source: SOURCE,
    });
}, BOOT_TIMEOUT_MS);

afterAll(async () => {
    await new Promise<void>((resolve) => stub?.close(() => resolve()));
    await env?.shutdown();
});

beforeEach(async () => {
    vi.useRealTimers();
    calls = [];
    answer = 200;
    answerHandled = true;
    answerHeaders = {};
    dispatchMissing = false;
    staleKey = false;
    await env.server.clients.db.write('DELETE FROM `event_subscriptions`', []);
    events().invalidateUser(userId);
    await env.server.stores.eventSubscription.markRegionCold(userId);
    await durable().warmRegion(userId);
});

describe('the call an owed delivery makes', () => {
    it('posts the handler, the event and the context to the app`s worker', async () => {
        await subscribe();

        await touch('note.txt');
        await invoked(1);

        const call = calls[0];
        expect(call.method).toBe('POST');
        expect(call.path).toBe('/invoke');
        expect(call.body.handler).toBe(HANDLER);
        expect(call.body.ctx).toEqual({ label: 'ingest' });
        expect(Object.keys(call.body.event ?? {}).sort()).toEqual([
            'id',
            'op',
            'path',
            'self',
            'seq',
            'subject',
            'ts',
            'uid',
            'viaWorker',
        ]);
        expect(call.body.event).toMatchObject({
            path: `${anchor}/note.txt`,
            // `touch()` calls the service directly, with no request actor in
            // context — an unknown actor is never "self".
            self: false,
        });
    });

    it('gets past the dispatcher with the internal secret and a derived key', async () => {
        await subscribe();

        await touch('headers.txt');
        await invoked(1);

        const { headers } = calls[0];
        expect(headers.auth).toBe(INTERNAL_SECRET);
        expect(headers.app).toBe(appUid);

        const script = eventsWorkerScript(
            handlerSetHash(
                await env.server.stores.eventHandler.setForApp(
                    appHandlerScope(appUid),
                ),
            ),
            // No `workers.internetExposedUrl` in this test's config.
            '',
        );
        expect(headers.script).toBe(script);
        expect(headers.key).toBe(eventsInvokeKey(INTERNAL_SECRET, script));
        // Derived per script, so what reaches a worker is never the secret
        // that reaches the dispatcher.
        expect(headers.key).not.toContain(INTERNAL_SECRET);
    });

    it('carries a token that acts as the app does for the subscriber, not a grant of its own', async () => {
        await subscribe();

        await touch('token.txt');
        await invoked(1);

        const token = calls[0].body.token;
        expect(typeof token).toBe('string');

        const { actor } = await env.server.services.auth.authenticate(token!);
        expect(actor!.user?.id).toBe(userId);
        expect(actor!.effectiveApp?.uid).toBe(appUid);
        // A worker session, the same shape `puter.workers.*` gets — not an
        // access token minted with a one-off set of permissions.
        expect(actor!.session?.kind).toBe('worker');

        const permission = env.server.services.permission;
        await expect(
            permission.check(actor!, `fs:${anchorUid}:list`),
        ).resolves.toBe(true);
        // The app was never granted write on the anchor, so this is still
        // false — but for the ordinary reason (no such grant), not because
        // the token is capped at whatever mode the subscription was made
        // under.
        await expect(
            permission.check(actor!, `fs:${anchorUid}:write`),
        ).resolves.toBe(false);
        // The app's `events:background` grant has nothing to do with this
        // subscription's own anchor, and the token still carries it: it is
        // the app's whole standing for this user, not a slice of it.
        await expect(
            permission.check(actor!, EVENTS_BACKGROUND_PERMISSION),
        ).resolves.toBe(true);

        // Short-lived, since every delivery mints its own; the session row is
        // still what revokes it.
        const decoded = env.server.services.token.verify('auth', token!) as {
            iat: number;
            exp?: number;
        };
        expect(decoded.exp! - decoded.iat).toBe(
            EVENTS_HANDLER_TOKEN_TTL_SECONDS,
        );
    });

    it('mints the same app identity for a row on the app`s own kv namespace', async () => {
        await subscribeKv('widget');

        const actor = (await env.server.services.auth.authenticate(appToken))
            .actor!;
        await runWithContext({ actor }, () =>
            env.server.drivers.kvStore.set({ key: 'widget', value: 'x' }),
        );
        await invoked(1);

        const token = calls[0].body.token!;
        const tokenActor = (await env.server.services.auth.authenticate(token))
            .actor!;
        expect(tokenActor.effectiveApp?.uid).toBe(appUid);
        // Not scoped to the kv row that triggered this delivery: the same
        // app identity also reaches the anchor an unrelated fs subscription
        // was made under.
        await expect(
            env.server.services.permission.check(
                tokenActor,
                `fs:${anchorUid}:list`,
            ),
        ).resolves.toBe(true);
    });

    it('mints nothing once the background consent is gone, and finishes the settle', async () => {
        const subId = await subscribe();
        const { actor } = await env.server.services.auth.authenticate(
            env.users.user.token,
        );

        try {
            await env.server.services.permission.revokeUserAppPermission(
                actor!,
                appUid,
                EVENTS_BACKGROUND_PERMISSION,
            );
            // The revocation settle takes the row out of service on its own,
            // but it is a best-effort listener — put the row back so what is
            // under test is the delivery path with the consent already gone.
            await waitUntil(async () =>
                expect(
                    (await durable().getBySubId(subId))?.suspendedAt,
                ).not.toBeNull(),
            );
            await env.server.clients.db.write(
                'UPDATE `event_subscriptions` SET `suspended_at` = NULL, ' +
                    '`suspended_reason` = NULL WHERE `sub_id` = ?',
                [subId],
            );
            events().invalidateUser(userId);
            await env.server.stores.eventSubscription.markRegionCold(userId);
            await durable().warmRegion(userId);

            await touch('revoked.txt');

            // Nothing was invoked, and the delivery ended the row the way the
            // revocation settle would have, backlog included.
            await waitUntil(async () =>
                expect(
                    (await durable().getBySubId(subId))?.suspendedReason,
                ).toBe('permission_revoked'),
            );
            await waitUntil(async () =>
                expect(await pending().depth(subId)).toBe(0),
            );
            expect(calls).toEqual([]);
        } finally {
            await env.server.services.permission.grantUserAppPermission(
                actor!,
                appUid,
                EVENTS_BACKGROUND_PERMISSION,
            );
        }
    });

    it('keeps the row when the consent check fails rather than answers', async () => {
        const subId = await subscribe();
        const permission = env.server.services.permission;
        const check = permission.check.bind(permission);
        const failing = vi
            .spyOn(permission, 'check')
            .mockImplementation(async (actor, asked) => {
                if (asked === EVENTS_BACKGROUND_PERMISSION)
                    throw new Error('permission lookup unavailable');
                return check(actor, asked);
            });
        try {
            await touch('unchecked.txt');
            // The delivery reached the check that failed.
            await waitUntil(() =>
                expect(
                    failing.mock.calls.some(
                        ([, asked]) => asked === EVENTS_BACKGROUND_PERMISSION,
                    ),
                ).toBe(true),
            );
            // Long enough for a settle to have run, had one started.
            await new Promise((resolve) => setTimeout(resolve, 200));
        } finally {
            failing.mockRestore();
        }

        expect(calls).toEqual([]);
        expect((await durable().getBySubId(subId))?.suspendedAt).toBeNull();
        expect(await pending().depth(subId)).toBe(1);
    });

    it('keeps the row when only a stale cached answer says the consent is gone', async () => {
        const subId = await subscribe();
        const redis = env.server.clients.redis;
        const app = await env.server.stores.app.getByUid(appUid);
        // What a node that cached this app's grants before the consent was
        // given still holds: every grant but that one.
        const grants = `perms:u2a:${userId}:${app!.id}`;
        const beforeConsent = (
            await env.server.stores.permission.listUserAppPermsFromPrimary(
                userId,
                app!.id,
            )
        ).filter((row) => row.permission !== EVENTS_BACKGROUND_PERMISSION);
        const forgetScans = async () => {
            for (const key of await redis.keys('permission-scan:*'))
                await redis.del(key);
        };
        const permission = env.server.services.permission;
        const check = vi.spyOn(permission, 'check');
        const primaryRead = vi.spyOn(
            env.server.stores.permission,
            'listUserAppPermsFromPrimary',
        );
        try {
            await redis.del(`${grants}:deleted`);
            await redis.set(grants, JSON.stringify(beforeConsent), 'EX', 300);
            await forgetScans();

            await touch('stale-consent.txt');
            // The delivery asked for the consent and was told no.
            await waitUntil(async () => {
                const asked = check.mock.calls.findIndex(
                    ([, perm]) => perm === EVENTS_BACKGROUND_PERMISSION,
                );
                expect(asked).toBeGreaterThanOrEqual(0);
                expect(await check.mock.results[asked].value).toBe(false);
            });
            // Long enough for a settle to have run, had one started.
            await new Promise((resolve) => setTimeout(resolve, 300));

            expect(calls).toEqual([]);
            expect((await durable().getBySubId(subId))?.suspendedAt).toBeNull();
            expect(await pending().depth(subId)).toBe(1);
            // Kept because the no was asked again past the caches.
            expect(primaryRead).toHaveBeenCalled();
        } finally {
            check.mockRestore();
            primaryRead.mockRestore();
            await redis.del(grants);
            await forgetScans();
        }
    });

    it('defers instead of ending the row once the settle budget is spent', async () => {
        const subId = await subscribe();
        const { actor } = await env.server.services.auth.authenticate(
            env.users.user.token,
        );
        const spent = vi
            .spyOn(ConsentSettles.prototype, 'begin')
            .mockReturnValue('spent');
        const alarm = vi.spyOn(env.server.clients.alarm, 'create');
        const primaryRead = vi.spyOn(
            env.server.stores.permission,
            'listUserAppPermsFromPrimary',
        );

        try {
            await env.server.services.permission.revokeUserAppPermission(
                actor!,
                appUid,
                EVENTS_BACKGROUND_PERMISSION,
            );
            // As in the test above: undo the listener's settle so the
            // delivery path is what meets the withdrawn consent.
            await waitUntil(async () =>
                expect(
                    (await durable().getBySubId(subId))?.suspendedAt,
                ).not.toBeNull(),
            );
            await env.server.clients.db.write(
                'UPDATE `event_subscriptions` SET `suspended_at` = NULL, ' +
                    '`suspended_reason` = NULL WHERE `sub_id` = ?',
                [subId],
            );
            events().invalidateUser(userId);
            await env.server.stores.eventSubscription.markRegionCold(userId);
            await durable().warmRegion(userId);
            primaryRead.mockClear();

            await touch('over-budget.txt');

            await waitUntil(() =>
                expect(
                    alarm.mock.calls.some(
                        ([id]) => id === 'events_consent_settle_budget',
                    ),
                ).toBe(true),
            );
            // Long enough for a settle to have run, had one started.
            await new Promise((resolve) => setTimeout(resolve, 300));

            expect(calls).toEqual([]);
            expect((await durable().getBySubId(subId))?.suspendedAt).toBeNull();
            expect(await pending().depth(subId)).toBe(1);
            // Spent: not even the fresh read.
            expect(primaryRead).not.toHaveBeenCalled();
        } finally {
            spent.mockRestore();
            alarm.mockRestore();
            primaryRead.mockRestore();
            await env.server.services.permission.grantUserAppPermission(
                actor!,
                appUid,
                EVENTS_BACKGROUND_PERMISSION,
            );
        }
    });

    it("holds a delivery while the holder's team blocks the app", async () => {
        const subId = await subscribe();
        const restore = installSeatStub(env.server, [userId], {
            policy: { apps: { mode: 'block', uids: [appUid] } },
        });
        const mint = vi.spyOn(env.server.services.auth, 'createWorkerAppToken');
        try {
            await touch('blocked-app.txt');
            await waitUntil(async () =>
                expect(await pending().depth(subId)).toBe(1),
            );
            // Long enough for a delivery to have gone out.
            await new Promise((resolve) => setTimeout(resolve, 300));

            expect(calls).toEqual([]);
            expect(mint).not.toHaveBeenCalled();
            expect((await durable().getBySubId(subId))?.suspendedAt).toBeNull();
        } finally {
            mint.mockRestore();
            restore();
        }
    });

    it('settles the delivery when the handler takes it', async () => {
        const subId = await subscribe();

        await touch('settled.txt');
        await invoked(1);

        await waitUntil(async () =>
            expect(await pending().depth(subId)).toBe(0),
        );
    });
});

describe('what each answer does to the delivery', () => {
    it('drops one the handler refused, and says so with a gap marker', async () => {
        answer = 400;
        const subId = await subscribe();

        await touch('refused.txt');
        await invoked(1);

        // It counted: a refusal is still a handler that did not work. Counted
        // only once the marker is in, so it is also what says the answer was
        // handled — the depth alone reads 1 while the event is still leased.
        await failuresRecorded(subId, 1);

        // The event is gone and a marker stands in its place, so the
        // subscription learns there was one rather than reading silence.
        expect(await pending().depth(subId)).toBe(1);
        answer = 200;
        const claimed = await pending().claim(subId, { leaseMs: 0 });
        expect(claimed?.event).toMatchObject({
            op: 'gap',
            reason: 'handler_rejected',
        });
    });

    it('holds a 4xx with no handled marker for retry, without counting it', async () => {
        // Nothing said this reached the script — an edge 404, a WAF — so it
        // is neither the handler's refusal nor its failure.
        answer = 404;
        answerHandled = false;
        const subId = await subscribe();
        jump(0);

        await touch('unmarked.txt');
        await invoked(1);

        await heldForBackoff(subId);
        expect(await pending().depth(subId)).toBe(1);
        expect(
            await env.server.clients.redis.get(`ev:qf:{${subId}}`),
        ).toBeNull();
    });

    it('does not count a run a Puter API failure ended, and waits as long as it asked', async () => {
        answer = 500;
        answerHeaders = {
            'x-puter-events-error': 'platform-error',
            'retry-after': '30',
        };
        const subId = await subscribe();
        jump(0);

        await touch('platform.txt');
        await invoked(1);

        await waitUntil(async () =>
            expect(await heldForMs(subId)).toBe(30_000),
        );
        expect(
            await env.server.clients.redis.get(`ev:qf:{${subId}}`),
        ).toBeNull();
    });

    it('never suspends a subscription for Puter`s own failures', async () => {
        answer = 502;
        answerHandled = false;
        const subId = await subscribe();
        jump(0);

        await touch('outage.txt');
        for (
            let attempt = 1;
            attempt <= EVENTS_CONSECUTIVE_FAILURES + 1;
            attempt++
        ) {
            await invoked(attempt);
            await heldForBackoff(subId);
            jump(deliveryBackoffMs(attempt) + 50);
            await events().sweepPending();
        }

        await invoked(EVENTS_CONSECUTIVE_FAILURES + 2);
        expect((await durable().getBySubId(subId))?.suspendedAt).toBeNull();
        expect(
            await env.server.clients.redis.get(`ev:qf:{${subId}}`),
        ).toBeNull();
    });

    it('holds one it could not answer, for longer each time', async () => {
        answer = 500;
        const subId = await subscribe();
        // Freeze the clock so every hold is read against the same instant it
        // was written from.
        jump(0);

        await touch('failing.txt');
        await invoked(1);

        const waits: number[] = [];
        for (
            let attempt = 1;
            attempt < EVENTS_CONSECUTIVE_FAILURES;
            attempt++
        ) {
            await failuresRecorded(subId, attempt);
            waits.push(await heldForMs(subId));

            // Nothing may take it while it is held.
            await events().sweepPending();
            expect(calls).toHaveLength(attempt);

            jump(deliveryBackoffMs(attempt) + 50);
            await events().sweepPending();
            await invoked(attempt + 1);
        }

        // Exact, not a window: the clock only moves where `jump` moves it, so
        // a loaded run reads the same holds a quiet one does.
        expect(waits).toEqual([2_000, 4_000, 8_000, 16_000]);

        // The fifth failure in a row is the one that stops it.
        await waitUntil(async () =>
            expect((await durable().getBySubId(subId))?.suspendedReason).toBe(
                'failures',
            ),
        );
        expect(calls).toHaveLength(EVENTS_CONSECUTIVE_FAILURES);
    });

    it('tells the developer their handler stopped working', async () => {
        answer = 503;
        const notify = vi.spyOn(env.server.services.notification, 'notify');
        const subId = await subscribe();

        await touch('notified.txt');
        for (
            let attempt = 1;
            attempt < EVENTS_CONSECUTIVE_FAILURES;
            attempt++
        ) {
            await failuresRecorded(subId, attempt);
            jump(deliveryBackoffMs(attempt) + 50);
            await events().sweepPending();
        }

        await waitUntil(() =>
            expect(notify).toHaveBeenCalledWith(
                [userId],
                expect.objectContaining({ handler: HANDLER }),
                expect.objectContaining({ type: 'app.events.suspended' }),
            ),
        );
        expect((await durable().getBySubId(subId))?.suspendedAt).not.toBeNull();
        notify.mockRestore();
    });

    it('takes a handler that never answers as one that could not', async () => {
        answer = 'hang';
        const subId = await subscribe();

        await touch('hanging.txt');
        await invoked(1);

        // Still owed, and held rather than dropped: nobody said no.
        await failuresRecorded(subId, 1);
        expect(await heldForMs(subId)).toBeGreaterThan(0);
        expect(await pending().depth(subId)).toBe(1);
        answer = 200;
    });

    it('takes a handler that is too busy as one that could not', async () => {
        answer = 429;
        const subId = await subscribe();

        await touch('busy.txt');
        await invoked(1);

        await failuresRecorded(subId, 1);
        expect(await heldForMs(subId)).toBeGreaterThan(0);
        expect(await pending().depth(subId)).toBe(1);
    });
});

describe('a broadcast delivery with a handler', () => {
    it('runs the worker and sends the clients an unmarked copy', async () => {
        const send = vi.spyOn(env.server.services.socket, 'send');
        try {
            await subscribeBroadcast();

            await touch('broadcast.txt');
            await invoked(1);

            expect(calls).toHaveLength(1);
            const copies = send.mock.calls.filter(
                ([, channel]) => channel === 'events.delivery',
            );
            expect(copies.length).toBeGreaterThan(0);
            for (const [, , envelope] of copies)
                expect(
                    (envelope as { skipHandler?: true }).skipHandler,
                ).toBeUndefined();
        } finally {
            send.mockRestore();
        }
    });

    it('marks the copy and calls no worker for an event as deep as the plan lets a chain go', async () => {
        const send = vi.spyOn(env.server.services.socket, 'send');
        try {
            // Created before the subscription exists, so this write itself
            // does not also dispatch at depth 0.
            const path = `${anchor}/deep-broadcast.txt`;
            await touch('deep-broadcast.txt');
            await subscribeBroadcast();

            const { actor } = await env.server.services.auth.authenticate(
                env.users.user.token,
            );
            const plan =
                await env.server.services.metering.getActorSubscription(actor!);
            const maxDepth = limitFor(EVENTS_HANDLER_DEPTH, plan.id);
            const entry =
                (await env.server.stores.fsEntry.getEntryByPath(path))!;

            await events().dispatchFs('fs.write.file', entry, {
                handlerDepth: maxDepth,
                ancestors: () => env.server.services.fs.getAncestorChain(path),
            });

            await waitUntil(() =>
                expect(send).toHaveBeenCalledWith(
                    expect.anything(),
                    'events.delivery',
                    expect.objectContaining({ skipHandler: true }),
                ),
            );
            expect(calls).toEqual([]);
        } finally {
            send.mockRestore();
        }
    });
});

describe('with no events worker to address', () => {
    it('counts the same as a handler that could not answer', async () => {
        const subId = await subscribe();
        // Unpublished after the fact: the app's set now hashes to nothing, so
        // there is no script to name and nowhere to send the delivery.
        await env.server.stores.eventHandler.remove(
            appHandlerScope(appUid),
            HANDLER,
        );

        try {
            await touch('unresolved.txt');
            for (
                let attempt = 1;
                attempt < EVENTS_CONSECUTIVE_FAILURES;
                attempt++
            ) {
                await failuresRecorded(subId, attempt);
                jump(deliveryBackoffMs(attempt) + 50);
                await events().sweepPending();
            }

            await waitUntil(async () =>
                expect(
                    (await durable().getBySubId(subId))?.suspendedReason,
                ).toBe('failures'),
            );
            // Nothing was ever called: there was nowhere to call.
            expect(calls).toEqual([]);
        } finally {
            await env.server.stores.eventHandler.publish({
                scope: appHandlerScope(appUid),
                name: HANDLER,
                source: SOURCE,
            });
        }
    });

    it('drops the deploy for a suspended owner rather than addressing it', async () => {
        const subId = await subscribe();
        await env.server.clients.db.write(
            'UPDATE user SET suspended = 1 WHERE id = ?',
            [userId],
        );
        await env.server.stores.user.invalidateById(userId);

        try {
            await touch('suspended-owner.txt');
            // Not just the claim's lease: un-suspending the owner while the
            // attempt is still in flight would let it address and call out.
            await failuresRecorded(subId, 1);
            expect(await heldForMs(subId)).toBeGreaterThan(0);
            expect(await pending().depth(subId)).toBe(1);
            // A suspended owner is nobody to address: nothing was called.
            expect(calls).toEqual([]);
        } finally {
            await env.server.clients.db.write(
                'UPDATE user SET suspended = 0 WHERE id = ?',
                [userId],
            );
            await env.server.stores.user.invalidateById(userId);
        }
    });
});

describe("what withdrawing an app's standing does to its worker session", () => {
    it('revokes the session once background consent is withdrawn', async () => {
        const app = await makeWorkerApp();
        await subscribe(app.appToken);
        await touch('consent-revoked.txt');
        await invoked(1);
        const token = calls[0].body.token!;
        expect((await workerSessionFor(app.appUid))?.revoked_at).toBeNull();

        await env.server.services.permission.revokeUserAppPermission(
            app.actor,
            app.appUid,
            EVENTS_BACKGROUND_PERMISSION,
        );

        await waitUntil(async () =>
            expect(
                (await workerSessionFor(app.appUid))?.revoked_at,
            ).not.toBeNull(),
        );
        await expect(
            env.server.services.auth.authenticate(token),
        ).resolves.toMatchObject({
            reauth: { reason: 'session_revoked' },
        });
    });

    it('revokes the session when the app is uninstalled wholesale', async () => {
        const app = await makeWorkerApp();
        await subscribe(app.appToken);
        await touch('uninstalled.txt');
        await invoked(1);
        const token = calls[0].body.token!;
        expect((await workerSessionFor(app.appUid))?.revoked_at).toBeNull();

        await env.server.services.permission.revokeUserAppAll(
            app.actor,
            app.appUid,
        );

        await waitUntil(async () =>
            expect(
                (await workerSessionFor(app.appUid))?.revoked_at,
            ).not.toBeNull(),
        );
        await expect(
            env.server.services.auth.authenticate(token),
        ).resolves.toMatchObject({
            reauth: { reason: 'session_revoked' },
        });
    });

    it('leaves the session alone when an unrelated grant is revoked', async () => {
        const app = await makeWorkerApp();
        await subscribe(app.appToken);
        await touch('unrelated-grant.txt');
        await invoked(1);
        const token = calls[0].body.token!;

        await env.server.services.permission.revokeUserAppPermission(
            app.actor,
            app.appUid,
            `fs:${anchorUid}:list`,
        );
        // Best-effort and async — nothing to wait *for* on the "stays alive"
        // side, so give the listener a beat before asserting the negative.
        await new Promise((resolve) => setTimeout(resolve, 200));

        expect((await workerSessionFor(app.appUid))?.revoked_at).toBeNull();
        await expect(
            env.server.services.auth.authenticate(token),
        ).resolves.toMatchObject({ actor: expect.anything() });
    });

    it('mints a fresh session on the next delivery after a re-grant', async () => {
        const app = await makeWorkerApp();
        await subscribe(app.appToken);
        await touch('regrant-before.txt');
        await invoked(1);
        const staleToken = calls[0].body.token!;
        const staleRow = await workerSessionFor(app.appUid);

        await env.server.services.permission.revokeUserAppPermission(
            app.actor,
            app.appUid,
            EVENTS_BACKGROUND_PERMISSION,
        );
        await waitUntil(async () =>
            expect(
                (await workerSessionFor(app.appUid))?.revoked_at,
            ).not.toBeNull(),
        );

        await env.server.services.permission.grantUserAppPermission(
            app.actor,
            app.appUid,
            EVENTS_BACKGROUND_PERMISSION,
        );

        // The withdrawn consent settled the durable row along with the
        // session, so a fresh subscribe is needed to get another delivery.
        calls.length = 0;
        await subscribe(app.appToken);
        await touch('regrant-after.txt');
        await invoked(1);

        const freshToken = calls[0].body.token!;
        expect(freshToken).not.toBe(staleToken);
        const freshRow = await workerSessionFor(app.appUid);
        expect(freshRow?.uuid).not.toBe(staleRow?.uuid);
        expect(freshRow?.revoked_at).toBeNull();
        await expect(
            env.server.services.auth.authenticate(freshToken),
        ).resolves.toMatchObject({ actor: expect.anything() });
    });
});

describe('deploying on a dispatcher miss', () => {
    it('deploys the app`s own script itself and settles once the dispatcher sees it', async () => {
        dispatchMissing = true;
        // Standing in for the real deploy target (Cloudflare or a local
        // worker runtime) — this test pins the retry protocol, not the
        // deploy mechanics, which `workerDeploy.test.ts` already covers.
        const createSpy = vi
            .spyOn(env.server.drivers.workers, 'create')
            .mockResolvedValue({ success: true, errors: [] });

        try {
            const subId = await subscribe();
            await touch('deploy-on-miss.txt');
            await invoked(2);

            expect(createSpy).toHaveBeenCalledTimes(1);
            expect(calls[0].headers.deployed).toBeUndefined();
            expect(calls[1].headers.deployed).toBe('1');
            await waitUntil(async () =>
                expect(await pending().depth(subId)).toBe(0),
            );
        } finally {
            createSpy.mockRestore();
        }
    });
});

describe('redeploying a script whose key rotated', () => {
    it('redeploys it, settles on the retry, and counts nothing against the handler', async () => {
        staleKey = true;
        const createSpy = vi
            .spyOn(env.server.drivers.workers, 'create')
            .mockResolvedValue({ success: true, errors: [] });

        try {
            const subId = await subscribe();
            await touch('rotated-key.txt');
            await invoked(2);

            expect(createSpy).toHaveBeenCalledTimes(1);
            expect(calls[1].headers.deployed).toBe('1');
            await waitUntil(async () =>
                expect(await pending().depth(subId)).toBe(0),
            );
            expect(
                await env.server.clients.redis.get(`ev:qf:{${subId}}`),
            ).toBeNull();
        } finally {
            createSpy.mockRestore();
        }
    });
});

describe('handlers whose writes run handlers', () => {
    const callsFor = (forAppUid: string): StubCall[] =>
        calls.filter((call) => call.headers.app === forAppUid);

    const nextCall = async (
        forAppUid: string,
        seen: number,
    ): Promise<StubCall> => {
        await waitUntil(() =>
            expect(callsFor(forAppUid)).toHaveLength(seen + 1),
        );
        return callsFor(forAppUid)[seen];
    };

    const depthOf = (token: string): number | undefined =>
        (
            env.server.services.token.verify('auth', token) as {
                handler_depth?: number;
            }
        ).handler_depth;

    /** The actor a handler's writes are made as, from the token it was handed. */
    const actorOf = async (token: string): Promise<Actor> =>
        (await env.server.services.auth.authenticate(token)).actor!;

    it('hands each run a token one run deeper than the write that invoked it', async () => {
        const worker = await makeWorkerApp();
        await subscribe(worker.appToken);

        await touch('first.txt');
        const first = await nextCall(worker.appUid, 0);
        expect(depthOf(first.body.token!)).toBe(1);
        expect((await actorOf(first.body.token!)).handlerDepth).toBe(1);

        await runWithContext({ actor: await actorOf(first.body.token!) }, () =>
            touch('second.txt'),
        );
        const second = await nextCall(worker.appUid, 1);
        expect(depthOf(second.body.token!)).toBe(2);
    });

    it('counts a key-value write the same way', async () => {
        const worker = await makeWorkerApp();
        await subscribeKv('depth', worker.appToken);

        await runWithContext({ actor: await actorOf(worker.appToken) }, () =>
            env.server.drivers.kvStore.set({ key: 'depth', value: 1 }),
        );
        const first = await nextCall(worker.appUid, 0);
        expect(depthOf(first.body.token!)).toBe(1);

        await runWithContext({ actor: await actorOf(first.body.token!) }, () =>
            env.server.drivers.kvStore.set({ key: 'depth', value: 2 }),
        );
        const second = await nextCall(worker.appUid, 1);
        expect(depthOf(second.body.token!)).toBe(2);
    });

    describe('a token the handler mints with its own', () => {
        const lifetimeOf = (token: string) =>
            env.server.services.token.verify('auth', token) as {
                iat: number;
                exp?: number;
            };

        const mint = async (
            token: string,
            path: string,
            body: Record<string, unknown>,
        ): Promise<string> => {
            const response = await fetch(new URL(path, env.apiOrigin), {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    authorization: `Bearer ${token}`,
                },
                body: JSON.stringify(body),
            });
            expect(response.status).toBe(200);
            const { token: minted } = (await response.json()) as {
                token?: string;
            };
            expect(typeof minted).toBe('string');
            return minted!;
        };

        it('keeps an app token for its own app as deep, and expiring with it', async () => {
            const worker = await makeWorkerApp();
            await subscribe(worker.appToken);

            await touch('sign-first.txt');
            const first = await nextCall(worker.appUid, 0);
            const handlerToken = first.body.token!;
            const minted = await mint(handlerToken, '/sign', {
                app_uid: worker.appUid,
                items: [{ path: `${anchor}/sign-first.txt` }],
            });
            expect(depthOf(minted)).toBe(1);
            expect(lifetimeOf(minted).exp).toBe(lifetimeOf(handlerToken).exp);

            await runWithContext({ actor: await actorOf(minted) }, () =>
                touch('sign-second.txt'),
            );
            const second = await nextCall(worker.appUid, 1);
            expect(depthOf(second.body.token!)).toBe(2);
        });

        it('keeps an access token as deep, at the lifetime asked for', async () => {
            const worker = await makeWorkerApp();
            await subscribe(worker.appToken);

            await touch('access-first.txt');
            const first = await nextCall(worker.appUid, 0);
            const minted = await mint(
                first.body.token!,
                '/auth/create-access-token',
                { permissions: [`fs:${anchorUid}:list`], expiresIn: '24h' },
            );
            expect(depthOf(minted)).toBe(1);
            const { iat, exp } = lifetimeOf(minted);
            expect(exp! - iat).toBe(24 * 60 * 60);

            await runWithContext({ actor: await actorOf(minted) }, () =>
                touch('access-second.txt'),
            );
            const second = await nextCall(worker.appUid, 1);
            expect(depthOf(second.body.token!)).toBe(2);
        });

        it('leaves one minted outside a handler without a depth or an expiry', async () => {
            const worker = await makeWorkerApp();
            const minted = await mint(worker.appToken, '/sign', {
                app_uid: worker.appUid,
                items: [{ path: `${anchor}/outside.txt` }],
            });
            expect(depthOf(minted)).toBeUndefined();
            expect(lifetimeOf(minted).exp).toBeUndefined();
            expect((await actorOf(minted)).handlerDepth).toBeUndefined();
        });
    });

    it('runs no handler for an event as deep as the plan lets a chain go', async () => {
        const worker = await makeWorkerApp();
        const path = `${anchor}/deep.txt`;
        await touch('deep.txt');
        const subId = await subscribe(worker.appToken);

        const plan = await env.server.services.metering.getActorSubscription(
            worker.actor,
        );
        const maxDepth = limitFor(EVENTS_HANDLER_DEPTH, plan.id);
        const entry = (await env.server.stores.fsEntry.getEntryByPath(path))!;
        // Awaited until the event is queued; the drain runs on its own.
        const dispatchAt = (handlerDepth: number) =>
            events().dispatchFs('fs.write.file', entry, {
                handlerDepth,
                ancestors: () => env.server.services.fs.getAncestorChain(path),
            });

        await dispatchAt(maxDepth - 1);
        const last = await nextCall(worker.appUid, 0);
        expect(depthOf(last.body.token!)).toBe(maxDepth);

        await dispatchAt(maxDepth);
        // Dropped, not held for a retry that could never run, and not counted
        // as the handler failing.
        await waitUntil(async () =>
            expect(await pending().depth(subId)).toBe(0),
        );
        expect(callsFor(worker.appUid)).toHaveLength(1);
        await expect(
            env.server.clients.redis.get(`ev:qf:{${subId}}`),
        ).resolves.toBeNull();
    });
});

describe('a handler in a user scope', () => {
    const USER_SOURCE =
        'async ({ event, ctx }) => { console.log("user", event.path, ctx.label); }';
    const userName = `@${hashContent(USER_SOURCE)}`;
    let holderUuid: string;
    let createSpy: ReturnType<typeof vi.spyOn>;
    let meterSpy: ReturnType<typeof vi.spyOn>;

    const setFlag = (on: boolean): void => {
        (
            events() as unknown as { config: IConfig }
        ).config.events!.userHandlers = on;
    };
    const userScope = () => ({ appUid, holder: userId });
    const userScript = () =>
        userHandlerScript(
            { name: userName, sourceHash: hashContent(USER_SOURCE) },
            '',
        );

    const post = async (path: string, body: object) => {
        const response = await fetch(new URL(path, env.apiOrigin), {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${appToken}`,
            },
            body: JSON.stringify(body),
        });
        return {
            status: response.status,
            body: (await response.json()) as Record<string, unknown>,
        };
    };
    /** A single-delivery row bound to a handler published by its own source. */
    const inlineRow = async (source = USER_SOURCE): Promise<string> => {
        const created = await post('/events/subscribe', {
            subject: `fs:${anchor}`,
            delivery: 'single',
            handlerSource: source,
            context: { label: 'user' },
        });
        expect(created.status).toBe(200);
        return String(created.body.subId);
    };
    const invocationFor = (subId: string): WorkerInvocation => ({
        subId,
        holderUserId: userId,
        appUid,
        handlerName: userName,
        handlerScope: 'user',
        event: {
            subject: 'schedule:s1',
            op: 'tick',
            id: 's1:1',
            scheduleId: 's1',
            scheduledFor: 1,
            missed: 0,
            attempt: 1,
        },
        context: null,
        handlerDepth: 0,
    });

    beforeAll(async () => {
        holderUuid = (await env.server.stores.user.getById(userId))!.uuid;
    });
    beforeEach(async () => {
        setFlag(true);
        await env.server.stores.eventHandler.deleteUserScope(appUid, userId);
        // Eager and on-miss deploys have no deploy target in this suite.
        createSpy = vi
            .spyOn(env.server.drivers.workers, 'create')
            .mockResolvedValue({ success: true, errors: [] });
        meterSpy = vi.spyOn(
            env.server.services.metering,
            'bufferIncrementUsages',
        );
    });
    afterEach(async () => {
        createSpy.mockRestore();
        meterSpy.mockRestore();
        setFlag(false);
        await env.server.stores.eventHandler.deleteUserScope(appUid, userId);
    });

    it('addresses the handler`s own script and names its holder', async () => {
        const subId = await inlineRow();
        await touch('user-scope.txt');
        await invoked(1);

        const call = calls[0];
        expect(call.headers.script).toBe(userScript());
        expect(call.headers.holder).toBe(holderUuid);
        expect(call.headers.key).toBe(
            eventsInvokeKey(INTERNAL_SECRET, userScript()),
        );
        expect(call.body.handler).toBe(userName);
        await waitUntil(async () =>
            expect(await pending().depth(subId)).toBe(0),
        );
    });

    it('sends no holder for an app-scope row', async () => {
        await subscribe();
        await touch('app-scope.txt');
        await invoked(1);
        expect(calls[0].headers.holder).toBeUndefined();
    });

    it('keeps a user row and an app row of the same name on their own scope`s handler', async () => {
        await env.server.stores.eventHandler.publish({
            scope: userScope(),
            name: HANDLER,
            source: USER_SOURCE,
        });
        const created = await post('/events/subscribe', {
            subject: `fs:${anchor}`,
            delivery: 'single',
            handlerName: HANDLER,
            handlerScope: 'user',
        });
        expect(created.status).toBe(200);
        await touch('same-name-user.txt');
        await invoked(1);
        // One at a time: a second row firing alongside would go as a batch.
        expect(
            (
                await post('/events/unsubscribe', {
                    subId: String(created.body.subId),
                })
            ).status,
        ).toBe(200);
        await subscribe();
        await touch('same-name-app.txt');
        await invoked(2);

        const appScript = eventsWorkerScript(
            handlerSetHash(
                await env.server.stores.eventHandler.setForApp(
                    appHandlerScope(appUid),
                ),
            ),
            '',
        );
        const mine = userHandlerScript(
            { name: HANDLER, sourceHash: hashContent(USER_SOURCE) },
            '',
        );
        expect(mine).not.toBe(appScript);
        expect(calls[0].headers).toMatchObject({
            script: mine,
            holder: holderUuid,
        });
        expect(calls[1].headers.script).toBe(appScript);
        expect(calls[1].headers.holder).toBeUndefined();
    });

    it('suspends a row whose handler left its holder`s set, and tells the holder only', async () => {
        const notify = vi.spyOn(env.server.services.notification, 'notify');
        const subId = await inlineRow();
        // Gone without the removal path that would suspend its rows.
        await env.server.stores.eventHandler.deleteUserScope(appUid, userId);

        await touch('missing.txt');
        await waitUntil(async () =>
            expect((await durable().getBySubId(subId))?.suspendedReason).toBe(
                'handler_not_found',
            ),
        );
        expect(calls).toEqual([]);
        expect(notify).toHaveBeenCalledWith(
            [userId],
            expect.objectContaining({ handler: userName }),
            expect.objectContaining({
                type: 'app.events.handler_suspended',
                appUid,
            }),
        );
        expect(notify).not.toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            expect.objectContaining({ type: 'app.events.suspended' }),
        );
        notify.mockRestore();
    });

    it('does not suspend a schedule run whose replica read lags the publish', async () => {
        const subId = await inlineRow();
        const store = env.server.stores.eventHandler;
        const real = store.setForApp.bind(store);
        // The replica has not seen the insert; the primary has.
        const lagging = vi
            .spyOn(store, 'setForApp')
            .mockImplementation(async (scope, options) =>
                options?.replica
                    ? [{ name: 'other', sourceHash: 'a'.repeat(64) }]
                    : real(scope, options),
            );
        try {
            const result = await events().invokeForSchedule(
                invocationFor(subId),
            );
            expect(result).toMatchObject({ outcome: 'settled' });
            expect((await durable().getBySubId(subId))?.suspendedAt).toBeNull();
            expect(calls[0].headers.script).toBe(userScript());
        } finally {
            lagging.mockRestore();
        }
    });

    it('reads a cold user scope from the replica only, once, for a delivery', async () => {
        await inlineRow();
        // Eager deploy at publish has finished with the primary by now.
        await new Promise((resolve) => setTimeout(resolve, 300));
        const redis = env.server.clients.redis;
        const key = `eventHandlers:uset:${appUid}:${userId}`;
        await redis.del(key, `${key}:r`);
        const db = env.server.clients.db;
        const primary = vi.spyOn(db, 'pread');
        const replica = vi.spyOn(db, 'read');
        const handlerReads = (spy: typeof primary) =>
            spy.mock.calls.filter(([sql]) =>
                String(sql).includes('event_user_handlers'),
            ).length;

        await touch('cold-user-scope.txt');
        await invoked(1);

        expect(handlerReads(primary)).toBe(0);
        expect(handlerReads(replica)).toBe(1);
        primary.mockRestore();
        replica.mockRestore();
    });

    it('resumes a suspended row when the name is published again', async () => {
        const subId = await inlineRow();
        await env.server.stores.eventHandler.deleteUserScope(appUid, userId);
        await touch('gone.txt');
        await waitUntil(async () =>
            expect((await durable().getBySubId(subId))?.suspendedReason).toBe(
                'handler_not_found',
            ),
        );

        expect(
            (
                await post('/events/handlers/publish', {
                    scope: 'user',
                    name: userName,
                    source: USER_SOURCE,
                })
            ).status,
        ).toBe(200);
        expect((await durable().getBySubId(subId))?.suspendedAt).toBeNull();
    });

    it('does not address a holder that is suspended, and leaves the row owed', async () => {
        const subId = await inlineRow();
        await env.server.clients.db.write(
            'UPDATE user SET suspended = 1 WHERE id = ?',
            [userId],
        );
        await env.server.stores.user.invalidateById(userId);
        try {
            await touch('suspended-holder.txt');
            await failuresRecorded(subId, 1);
            expect(calls).toEqual([]);
            expect(await pending().depth(subId)).toBe(1);
            expect((await durable().getBySubId(subId))?.suspendedAt).toBeNull();
        } finally {
            await env.server.clients.db.write(
                'UPDATE user SET suspended = 0 WHERE id = ?',
                [userId],
            );
            await env.server.stores.user.invalidateById(userId);
        }
    });

    it('deploys the holder`s script on a dispatcher miss, as that holder', async () => {
        dispatchMissing = true;
        await inlineRow();
        await touch('miss.txt');
        await invoked(2);

        expect(calls[0].headers.deployed).toBeUndefined();
        expect(calls[1].headers.deployed).toBe('1');
        // Once for the eager deploy at publish, once for the miss.
        const deployed = createSpy.mock.calls.filter(
            ([args]) =>
                (args as { workerName: string }).workerName === userScript(),
        );
        expect(deployed.length).toBeGreaterThanOrEqual(1);
    });

    describe('with the flag off', () => {
        it('leaves the delivery owed: nothing is called, suspended or billed', async () => {
            const subId = await inlineRow();
            setFlag(false);
            meterSpy.mockClear();

            await touch('flag-off.txt');
            await new Promise((resolve) => setTimeout(resolve, 400));

            expect(calls).toEqual([]);
            expect(await pending().depth(subId)).toBe(1);
            expect((await durable().getBySubId(subId))?.suspendedAt).toBeNull();
            expect(meterSpy).not.toHaveBeenCalled();
        });

        it('answers unavailable from the invoker and for a schedule run', async () => {
            const subId = await inlineRow();
            setFlag(false);
            const invocation = invocationFor(subId);

            const worker = events().worker as unknown as {
                run: (i: WorkerInvocation) => Promise<unknown>;
            };
            expect(await worker.run(invocation)).toEqual({
                outcome: 'unavailable',
            });
            expect(await events().invokeForSchedule(invocation)).toEqual({
                outcome: 'unavailable',
            });
            expect(calls).toEqual([]);
            expect((await durable().getBySubId(subId))?.suspendedAt).toBeNull();
        });

        it('leaves an app-scope row alone', async () => {
            setFlag(false);
            await subscribe();
            await touch('app-row-flag-off.txt');
            await invoked(1);
            expect(calls[0].headers.script).toMatch(/^evw-/);
        });
    });

    it('runs a schedule invocation of a user scope with its holder', async () => {
        const subId = await inlineRow();
        const result = await events().invokeForSchedule(invocationFor(subId));
        expect(result).toMatchObject({ outcome: 'settled' });
        expect(calls[0].headers.script).toBe(userScript());
        expect(calls[0].headers.holder).toBe(holderUuid);
    });
});
