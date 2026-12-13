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

import MockRedis from 'ioredis-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    EVENTS_BROADCAST_DELIVERY_LIMIT,
    EVENTS_COALESCE_WINDOW_MS,
    EVENTS_KV_FILTER_EVALUATIONS_PER_EVENT,
    EVENTS_KV_MATCHED_SUBSCRIPTIONS_PER_EVENT,
    EVENTS_KV_VALUE_BYTES_PER_EVENT,
    EVENTS_KV_VALUE_MAX_BYTES,
    EVENTS_MATCHED_SUBSCRIPTIONS_PER_EVENT,
    EVENTS_SUBSCRIBE_LIMIT,
    EVENTS_UNSUBSCRIBE_LIMIT,
} from './limits.js';
import type { Actor } from '../../core/actor.js';
import { isHttpError } from '../../core/http/HttpError.js';
import {
    EventSubscriptionStore,
    valueWatchToken,
    type DurableSubscription,
} from '../../stores/events/EventSubscriptionStore.js';
import type { KvShareHandle } from '../../stores/events/KvShareHandleStore.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import type { UsageInput } from '../metering/types.js';
import type { IConfig } from '../../types.js';
import { EVENTS_COSTS } from './costs.js';
import { DEFAULT_FREE_SUBSCRIPTION } from '../metering/consts.js';
import type { ForwardEvent } from './forwardQueue.js';
import {
    EventsService,
    EVENTS_ACK_VERB,
    EVENTS_SUBSCRIBE_VERB,
    EVENTS_UNSUBSCRIBE_VERB,
    type DeliveryEnvelope,
    type EventSocket,
    type KvDispatchOptions,
    type SubscribeRequest,
} from './EventsService.js';
import { kvSharePermission } from '../kvShare/kvShares.js';
import { FILTER_EVALUATIONS_PER_EVENT } from './matcher.js';
import { SUBSCRIPTION_CACHE_TTL_MS } from './subscriptionCache.js';
import { kvAnchorToken } from './subjects.js';

/**
 * The hot path is a cost claim before it is a behaviour claim, so the Redis
 * client is counted rather than replaced: these tests assert how many commands
 * a dispatch spends, which a stubbed store could not tell us.
 */

// ioredis-mock keeps one keyspace per process, and the imperative rate-limit
// counters are process-global too — so identity is what isolates tests here.
let seq = 0;
let userId = 0;
let socketId = '';

let redis: InstanceType<typeof MockRedis.Cluster>;
let commands: string[];
let store: EventSubscriptionStore;
let service: EventsService;
let sent: Array<{ socket?: string; envelope: DeliveryEnvelope }>;
let delivered: DeliveryEnvelope[];
let metered: MeteredLine[];
let forwarded: ForwardedCall[];
let entries: Map<string, FSEntry>;
let eventBus: { on: ReturnType<typeof vi.fn>; emit: ReturnType<typeof vi.fn> };

/** The listener `onServerStart` registered for remote generation bumps. */
type GenerationBumpHandler = (
    key: string,
    data: unknown,
    meta: unknown,
) => void;
const remoteGenerationBumpHandler = (): GenerationBumpHandler | undefined =>
    eventBus.on.mock.calls.find(
        ([key]: [string]) => key === 'outer.pubsub.events.generationBumped',
    )?.[1] as GenerationBumpHandler | undefined;

const COUNTED = new Set([
    'exists',
    'smismember',
    'scard',
    'smembers',
    'sadd',
    'srem',
    'hset',
    'hdel',
    'hlen',
    'hvals',
    'incr',
    'expire',
    'get',
    'del',
    'pipeline',
]);

/** Count what actually crosses the client boundary, pipelines included. */
const countingRedis = (
    inner: InstanceType<typeof MockRedis.Cluster>,
): InstanceType<typeof MockRedis.Cluster> =>
    new Proxy(inner, {
        get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver);
            if (typeof property !== 'string' || typeof value !== 'function')
                return value;
            if (!COUNTED.has(property)) return value;

            if (property === 'pipeline')
                return (...args: unknown[]) => {
                    const pipeline = (
                        value as (...a: unknown[]) => Record<string, unknown>
                    ).apply(target, args);
                    const exec = pipeline.exec as () => Promise<unknown>;
                    pipeline.exec = () => {
                        commands.push('pipeline');
                        return exec.call(pipeline);
                    };
                    return pipeline;
                };

            return (...args: unknown[]) => {
                commands.push(property);
                return (value as (...a: unknown[]) => unknown).apply(
                    target,
                    args,
                );
            };
        },
    }) as InstanceType<typeof MockRedis.Cluster>;

const entry = (over: Partial<FSEntry> = {}): FSEntry =>
    ({
        uid: 'file-uid',
        uuid: 'file-uid',
        path: `/u${userId}/Documents/notes.txt`,
        userId,
        isDir: false,
        ...over,
    }) as FSEntry;

const actorFor = (id = userId): Actor =>
    ({
        user: { id, uuid: `user-${id}`, username: `u${id}` },
        effectiveApp: null,
    }) as unknown as Actor;

/** The same account, acting as an app — what a `puter.js` call inside one is. */
const appActorFor = (appUid: string, id = userId): Actor =>
    ({
        user: { id, uuid: `user-${id}`, username: `u${id}` },
        app: { uid: appUid, id: 1 },
        effectiveApp: { uid: appUid, id: 1 },
    }) as unknown as Actor;

/**
 * Paths the ACL says no to, and how loudly. The real check is exercised against
 * real grants in the integration suite; here access is data, so a test can say
 * "this went away" without staging a share.
 */
let denied: Map<string, 'hidden' | 'forbidden'>;

/** Holders a grant was revoked from, regardless of which node they ask about. */
let deniedHolders: Set<number>;

const aclService = () => ({
    check: async (actor: Actor, resource: { path: string }) =>
        !denied.has(resource.path) && !deniedHolders.has(actor.user?.id ?? -1),
    getSafeAclError: async (_actor: Actor, resource: { path: string }) =>
        denied.get(resource.path) === 'forbidden'
            ? {
                  status: 403,
                  message: 'Forbidden',
                  fields: { code: 'forbidden' },
              }
            : {
                  status: 404,
                  message: 'Subject does not exist',
                  fields: { code: 'subject_does_not_exist' },
              },
});

const userStore = {
    getById: async (id: number) => ({
        id,
        uuid: `user-${id}`,
        username: `u${id}`,
    }),
};

/** Share handles the kv resolver can be asked to resolve. */
let handles: Map<string, KvShareHandle>;

const kvShareHandleStore = {
    getByHandle: async (handle: string) => handles.get(handle) ?? null,
    predatesItsApp: async () => false,
    getLive: async (handle: string) => {
        const row = handles.get(handle);
        if (!row || row.revokedAt !== null) return null;
        return {
            row,
            ownerUuid: `user-${row.ownerUserId}`,
            ownerSuspended: false,
        };
    },
};

/** Apps the cross-app gate can be asked about, and what they share. */
let apps: Map<string, { uid: string; id: number; metadata?: unknown } | null>;

const appStore = {
    getByUid: async (uid: string) =>
        apps.has(uid) ? apps.get(uid) : { uid, id: 1, metadata: null },
};

/** Cross-app grants the holder has, as permission strings. */
let grants: Set<string>;
let permissionChecks: string[];

const permissionService = () => ({
    check: async (_actor: Actor, permission: string) => {
        permissionChecks.push(permission);
        return grants.has(permission);
    },
    registerImplicator: () => undefined,
});

/**
 * The counter delivery decisions are cached under. Held here so a test can move
 * it and watch the re-check happen again; what bumps it in production is any
 * grant or revoke.
 */
let permissionGeneration: number;

const permissionStore = {
    getCacheGeneration: async () => permissionGeneration,
};

/**
 * This suite is about session rows and what a dispatch spends on them, so the
 * region is already warm and holds no durable rows — the table and its cache
 * are covered against a real database in the durable suites.
 */
const durableSubscriptionStore = {
    warmRegion: async () => false,
    getBySubId: async () => null,
};

/** One buffered usage line, with the identity it was written as. */
interface MeteredLine {
    userUuid: string | undefined;
    appUid: string | null;
    usageType: string;
    usageAmount: number;
    costOverride?: number;
}

/** Whether the account being delivered to still has budget. */
let hasCredits: boolean;
let ownerPlan: string;
let ownerPlanFails: boolean;
let ownerPlanActors: Actor[];

/** One call the forward-queue stub recorded. */
interface ForwardedCall {
    regions: readonly string[];
    item: Omit<ForwardEvent, 'kind' | 'sessionOnly' | 'hop'>;
}

/**
 * Each service gets its own outbox. A delivery still in flight when a test ends
 * must land in that test's record, not in the next one's.
 */
const buildService = (
    config: IConfig,
): {
    service: EventsService;
    sent: Array<{ socket?: string; envelope: DeliveryEnvelope }>;
    delivered: DeliveryEnvelope[];
    metered: MeteredLine[];
    forwarded: ForwardedCall[];
    eventBus: { on: ReturnType<typeof vi.fn>; emit: ReturnType<typeof vi.fn> };
    jobs: { register: ReturnType<typeof vi.fn> };
} => {
    const outbox: Array<{ socket?: string; envelope: DeliveryEnvelope }> = [];
    const counted: DeliveryEnvelope[] = [];
    const lines: MeteredLine[] = [];
    const forwardedCalls: ForwardedCall[] = [];
    const bus = { on: vi.fn(), emit: vi.fn() };
    const jobs = { register: vi.fn() };
    const built = new EventsService(
        config,
        {
            redis,
            event: bus,
        } as never,
        {
            eventSubscription: store,
            durableSubscription: durableSubscriptionStore,
            fsEntry: fsEntryStore,
            user: userStore,
            app: appStore,
            permission: permissionStore,
            kvShareHandle: kvShareHandleStore,
        } as never,
        {
            jobs,
            eventForward: {
                // A deployment with no peers has nowhere to forward to, which
                // is what every test here is.
                region: 'local',
                isPeer: () => false,
                noteConnect: async () => undefined,
                noteDisconnect: async () => undefined,
                candidateRegion: async () => null,
                heldInRegion: async () => false,
                fanOut: async () => undefined,
                handOff: () => undefined,
                relayAck: () => undefined,
                announceWatch: () => undefined,
                forwardEvent: (
                    regions: readonly string[],
                    item: Omit<ForwardEvent, 'kind' | 'sessionOnly' | 'hop'>,
                ) => {
                    forwardedCalls.push({ regions, item });
                },
                announceGeneration: () => undefined,
            },
            socket: {
                send: vi.fn(async (spec: { socket?: string }, _key, data) => {
                    outbox.push({
                        socket: spec.socket,
                        envelope: data as DeliveryEnvelope,
                    });
                }),
            },
            acl: aclService(),
            permission: permissionService(),
            metering: {
                bufferIncrementUsages: (actor: Actor, usages: UsageInput[]) => {
                    for (const usage of usages)
                        lines.push({
                            userUuid: actor.user?.uuid,
                            appUid: actor.app?.uid ?? null,
                            ...usage,
                        });
                },
                hasAnyUsageCached: async () => hasCredits,
                getActorSubscription: async (actor: Actor) => {
                    ownerPlanActors.push(actor);
                    if (ownerPlanFails) throw new Error('policy unavailable');
                    return { id: ownerPlan };
                },
            },
        } as never,
    );
    built.onDelivered = (envelope) => counted.push(envelope);
    built.onServerStart();
    return {
        service: built,
        sent: outbox,
        delivered: counted,
        metered: lines,
        forwarded: forwardedCalls,
        eventBus: bus,
        jobs,
    };
};

const fsEntryStore = {
    getEntryByUuid: async (uid: string) => entries.get(`uid:${uid}`) ?? null,
    getEntryByPath: async (path: string) => entries.get(`path:${path}`) ?? null,
    getEntryById: async () => null,
    getAncestorChain: async (path: string) => ancestorChain(path),
};

const register = (node: FSEntry): FSEntry => {
    entries.set(`uid:${node.uid}`, node);
    entries.set(`path:${node.path}`, node);
    return node;
};

/** Existing ancestors of a path, deepest first — what `FSEntryStore` returns. */
const ancestorChain = (path: string): Array<{ uid: string; path: string }> => {
    const chain: Array<{ uid: string; path: string }> = [];
    let cursor = path;
    while (cursor.lastIndexOf('/') > 0) {
        cursor = cursor.slice(0, cursor.lastIndexOf('/'));
        const found = entries.get(`path:${cursor}`);
        if (found) chain.push({ uid: found.uid, path: found.path });
    }
    return chain;
};

/** Anchor the tests subscribe against, and the tree above the written file. */
const seedTree = (): { home: FSEntry; documents: FSEntry; file: FSEntry } => {
    const home = register(
        entry({ uid: `home-${seq}`, path: `/u${userId}`, isDir: true }),
    );
    const documents = register(
        entry({
            uid: `docs-${seq}`,
            path: `/u${userId}/Documents`,
            isDir: true,
        }),
    );
    const file = register(entry({ uid: `file-${seq}` }));
    return { home, documents, file };
};

const subscribe = async (subject: string, socket = socketId) =>
    (await service.subscribe(actorFor(), socket, { subject })).sub;

/**
 * Register rows straight into the store. The fan-out and filter caps need
 * hundreds of subscriptions, which is far past the per-minute budget on the
 * verb — and the verb is not what those tests are about.
 */
const seedSubscriptions = async (
    count: number,
    row: {
        token: string;
        anchorUid: string;
        anchorPath: string;
        match: string | null;
    },
): Promise<void> => {
    for (let i = 0; i < count; i++)
        await store.add({
            subId: `seed-${seq}-${i}`,
            socketId: `socket-${seq}-${i}`,
            holderUserId: userId,
            ownerUserId: userId,
            subject: 'fs:seeded',
            op: null,
            appUid: null,
            permission: 'list',
            ...row,
        });
};

const seedKvSubscriptions = async (
    count: number,
    options: {
        includeValue?: boolean;
        holderUserId?: number;
        match?: string;
        tag?: string;
    } = {},
): Promise<void> => {
    for (let i = 0; i < count; i++)
        await store.add({
            subId: `kv-seed-${seq}-${options.tag ?? 'default'}-${i}`,
            socketId: `kv-socket-${seq}-${options.tag ?? 'default'}-${i}`,
            holderUserId: options.holderUserId ?? userId,
            ownerUserId: userId,
            subject: `kv:${OWN_APP}:cart`,
            token: kvAnchorToken(`user-${userId}`, OWN_APP, 'cart'),
            anchorUid: OWN_APP,
            anchorPath: 'cart',
            match: options.match ?? null,
            op: null,
            appUid: OWN_APP,
            permission: 'list',
            ...(options.includeValue ? { includeValue: true } : {}),
        });
};

/** Dispatch as the FS write path does, with the ancestor walk as a thunk. */
const dispatch = async (node: FSEntry, key = 'fs.write.file' as const) =>
    service.dispatchFs(key, node, {
        actingUserId: userId,
        ancestors: async () => ancestorChain(node.path),
    });

/** Dispatch as the KV store's bus announcement does. */
const dispatchKv = async (
    keys: string[],
    options: {
        appUid?: string;
        op?: 'set' | 'del' | 'expire';
        values?: unknown[];
        noShareKeys?: string[];
    } = {},
    on: EventsService = service,
) =>
    on.dispatchKv({
        userId,
        namespace: `v1:user-${userId}:${options.appUid ?? OWN_APP}`,
        keys,
        op: options.op ?? 'set',
        ...(options.values ? { values: options.values } : {}),
        ...(options.noShareKeys ? { noShareKeys: options.noShareKeys } : {}),
    });

/** The app the KV tests act as, so "own namespace" has something to be. */
const OWN_APP = 'app-own';
const OTHER_APP = 'app-other';

const subscribeKv = async (subject: string, actor = appActorFor(OWN_APP)) =>
    (await service.subscribe(actor, socketId, { subject })).sub;

beforeEach(() => {
    seq++;
    userId = 1000 + seq;
    socketId = `socket-${seq}`;
    commands = [];
    entries = new Map();
    denied = new Map();
    deniedHolders = new Set();
    apps = new Map();
    grants = new Set();
    handles = new Map();
    permissionChecks = [];
    permissionGeneration = 1;
    hasCredits = true;
    ownerPlan = DEFAULT_FREE_SUBSCRIPTION;
    ownerPlanFails = false;
    ownerPlanActors = [];
    redis = countingRedis(new MockRedis.Cluster(['redis://localhost:7001']));
    store = new EventSubscriptionStore(
        {} as IConfig,
        { redis } as never,
        {} as never,
    );
    ({ service, sent, delivered, metered, forwarded, eventBus } = buildService({
        events: { enabled: true },
    } as IConfig));
});

afterEach(() => {
    vi.useRealTimers();
});

// -- The switch ------------------------------------------------------

describe('the feature switch', () => {
    it('is off when the config says nothing', () => {
        expect(buildService({} as IConfig).service.enabled).toBe(false);
    });

    it('refuses to subscribe with a stable code when off', async () => {
        const { service: off } = buildService({
            events: { enabled: false },
        } as IConfig);

        await expect(
            off.subscribe(actorFor(), socketId, { subject: 'fs:/u/x' }),
        ).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) && err.legacyCode === 'events_disabled',
        );
    });

    it('hands its table sweeps to the job scheduler and arms only the pending sweep itself', () => {
        const intervals = vi.spyOn(globalThis, 'setInterval');
        const timeouts = vi.spyOn(globalThis, 'setTimeout');
        let jobs: { register: ReturnType<typeof vi.fn> };
        try {
            ({ jobs } = buildService({ events: { enabled: true } } as IConfig));
            // The pending sweep is the region's queue, so every node runs it.
            expect(intervals.mock.calls.map(([, ms]) => ms)).toEqual([10_000]);
            expect(timeouts).not.toHaveBeenCalled();
        } finally {
            intervals.mockRestore();
            timeouts.mockRestore();
        }
        expect(
            jobs.register.mock.calls.map(([name, job]) => ({
                name,
                every: job.every,
                scope: job.scope,
                nearPrimary: job.nearPrimary ?? false,
                leaseMs: job.leaseMs,
            })),
        ).toEqual([
            {
                name: 'events.subscriptions.expirySweep',
                every: 60 * 60_000,
                scope: 'fleet',
                nearPrimary: true,
                leaseMs: 15 * 60_000,
            },
            {
                name: 'events.userHandlers.gc',
                every: 60 * 60_000,
                scope: 'fleet',
                nearPrimary: true,
                leaseMs: 15 * 60_000,
            },
            {
                name: 'events.subscriptions.creditSweep',
                every: 15 * 60_000,
                scope: 'fleet',
                nearPrimary: false,
                leaseMs: 10 * 60_000,
            },
        ]);
    });

    it('registers no job when off', () => {
        const { jobs } = buildService({
            events: { enabled: false },
        } as IConfig);
        expect(jobs.register).not.toHaveBeenCalled();
    });

    it('spends nothing at all on a dispatch when off', async () => {
        const { service: off } = buildService({
            events: { enabled: false },
        } as IConfig);
        const { file } = seedTree();

        await off.dispatchFs('fs.write.file', file, {
            ancestors: async () => {
                throw new Error('the tree must not be walked');
            },
        });

        expect(commands).toEqual([]);
    });
});

// -- Subscribing -----------------------------------------------------

describe('subscribing', () => {
    it('anchors on the node and reports where it landed', async () => {
        const { documents } = seedTree();

        const sub = await subscribe(`fs:/u${userId}/Documents`);

        expect(sub).toMatchObject({
            anchor: { uid: documents.uid, path: documents.path },
            match: null,
            op: null,
        });
    });

    it('ignores `targets` on a session subscription', async () => {
        seedTree();

        const { sub } = await service.subscribe(actorFor(), socketId, {
            subject: `fs:/u${userId}/Documents`,
            targets: ['worker', 'push'],
        } as SubscribeRequest);

        expect(sub.subId).toEqual(expect.any(String));
    });

    it('rejects a subject that resolves to nothing', async () => {
        await expect(subscribe('fs:/nowhere/at/all')).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) &&
                err.statusCode === 404 &&
                err.legacyCode === 'subject_does_not_exist',
        );
    });

    it('answers a node the caller cannot see as absent, not as refused', async () => {
        const { documents } = seedTree();
        denied.set(documents.path, 'hidden');

        await expect(subscribe(`fs:${documents.uid}`)).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) &&
                err.statusCode === 404 &&
                err.legacyCode === 'subject_does_not_exist',
        );
    });

    it('refuses a node the caller can see but not list', async () => {
        const { documents } = seedTree();
        denied.set(documents.path, 'forbidden');

        await expect(subscribe(`fs:${documents.uid}`)).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) &&
                err.statusCode === 403 &&
                err.legacyCode === 'forbidden',
        );
    });

    it('answers an anchor gone mid-subscribe with the subject it was sent, not where it was', async () => {
        const { documents } = seedTree();
        // Resolvable by path, gone by uid: deleted between the two reads.
        entries.delete(`uid:${documents.uid}`);

        await expect(subscribe('fs:~/Documents')).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) &&
                err.statusCode === 404 &&
                err.legacyCode === 'subject_does_not_exist' &&
                err.message === 'No such entry: fs:~/Documents',
        );
    });

    it('asks whether the caller may watch an anchor before saying it is gone', async () => {
        const { documents } = seedTree();
        denied.set(documents.path, 'forbidden');
        entries.delete(`uid:${documents.uid}`);

        await expect(subscribe('fs:~/Documents')).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) &&
                err.statusCode === 403 &&
                err.legacyCode === 'forbidden',
        );
    });

    it('stores the anchor`s owner, not the subscriber, as the keyspace', async () => {
        const { documents } = seedTree();
        const owner = userId + 500;
        register({ ...documents, userId: owner } as FSEntry);

        await subscribe(`fs:${documents.uid}`);

        await expect(store.userHasAny(owner)).resolves.toBe(true);
        await expect(store.userHasAny(userId)).resolves.toBe(false);
    });

    it('files the missing remainder as the filter', async () => {
        const { documents } = seedTree();

        const sub = await subscribe(`fs:/u${userId}/Documents/reports/*.csv`);

        expect(sub).toMatchObject({
            anchor: { uid: documents.uid },
            match: 'reports/*.csv',
        });
    });
});

describe('unsubscribing', () => {
    it('stops delivery', async () => {
        const { documents, file } = seedTree();
        const sub = await subscribe(`fs:${documents.uid}`);

        await service.unsubscribe(actorFor(), socketId, { subId: sub.subId });
        await dispatch(file);

        expect(sent).toEqual([]);
    });

    it('reports an id this socket never held as absent', async () => {
        seedTree();

        await expect(
            service.unsubscribe(actorFor(), socketId, { subId: 'not-mine' }),
        ).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) &&
                err.statusCode === 404 &&
                err.legacyCode === 'subscription_does_not_exist',
        );
    });

    it('removes a subscription that moved while it was being removed', async () => {
        const { home, documents } = seedTree();
        // A literal, not-yet-existing child: a path-form row anchored
        // exactly on `documents`, the same shape `anchorSettle` carries
        // forward when `documents` itself is later removed.
        const sub = await subscribe(`fs:${documents.path}/trigger`);
        // What the row would match after the climb below (`Documents/trigger`
        // relative to `home`) — a surviving row would be delivered this.
        const trigger = register(
            entry({ uid: `trigger-${seq}`, path: `${documents.path}/trigger` }),
        );

        const original = store.remove.bind(store);
        const removeSpy = vi
            .spyOn(store, 'remove')
            .mockImplementationOnce(async (row) => {
                // A carryForward climbing the row to `home` wins the race
                // right as this call is about to drop it at its old anchor.
                await store.reanchorSession(row, {
                    ...row,
                    token: `f#${home.uid}`,
                    anchorUid: home.uid,
                    anchorPath: home.path,
                    match: 'Documents/trigger',
                });
                return original(row);
            });

        try {
            await service.unsubscribe(actorFor(), socketId, {
                subId: sub.subId,
            });
        } finally {
            removeSpy.mockRestore();
        }

        await expect(store.listForSocket(userId, socketId)).resolves.toEqual(
            [],
        );
        await expect(
            store.getForTokens(userId, [`f#${home.uid}`]),
        ).resolves.toEqual([]);

        vi.useFakeTimers();
        try {
            await dispatch(trigger);
            await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);
            expect(sent).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });
});

// -- What a dispatch costs -------------------------------------------

describe('what a dispatch costs', () => {
    it('spends no redis command for a user with nothing subscribed', async () => {
        const { file } = seedTree();

        // First dispatch warms the answer; it is the ones after that the
        // product actually pays for.
        await dispatch(file);
        commands = [];

        for (let i = 0; i < 5; i++) await dispatch(file);

        expect(commands).toEqual([]);
    });

    it('spends one command, and no store read, on an unwatched token', async () => {
        const { documents } = seedTree();
        await subscribe(`fs:${documents.uid}`);
        const elsewhere = register(
            entry({ uid: `other-${seq}`, path: `/u${userId}/Other/file.txt` }),
        );
        await dispatch(elsewhere);
        commands = [];

        await dispatch(elsewhere);

        // One pipeline: the local membership test alongside the remote-watch
        // read, still one round trip.
        expect(commands).toEqual(['pipeline']);
        expect(sent).toEqual([]);
    });

    it('reads subscriptions only for the tokens that are watched', async () => {
        const { documents, file } = seedTree();
        await subscribe(`fs:${documents.uid}`);
        await dispatch(file);
        commands = [];

        await dispatch(file);

        // The membership + remote-watch pipeline, then one pipelined read of
        // the one hit.
        expect(commands).toEqual(['pipeline', 'pipeline']);
    });

    it('walks the tree only for a user who has subscriptions', async () => {
        const { file } = seedTree();
        const walk = vi.fn(async () => [{ uid: 'docs', path: '/docs' }]);

        await service.dispatchFs('fs.write.file', file, {
            ancestors: walk,
        });
        await service.dispatchFs('fs.write.file', file, {
            ancestors: walk,
        });

        expect(walk).not.toHaveBeenCalled();
    });

    it('notices a new subscription without being told to look again', async () => {
        vi.useFakeTimers();
        const { documents, file } = seedTree();
        await dispatch(file);

        await subscribe(`fs:${documents.uid}`);
        await dispatch(file);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(1);
    });
});

describe('cross-process invalidation', () => {
    it('flips a cached "nothing subscribed" answer on a remote bump, no timer involved', async () => {
        vi.useFakeTimers();
        const { documents, file } = seedTree();
        await dispatch(file); // warms this process's cache to "nothing subscribed"

        // A subscription made on another process: the row lands straight in
        // the shared store, never through this process's `subscribe()` —
        // which is the only other thing that updates the local cache.
        await store.add({
            subId: 'remote-sub',
            socketId: 'remote-socket',
            holderUserId: userId,
            ownerUserId: userId,
            subject: `fs:${documents.uid}`,
            token: `f#${documents.uid}`,
            anchorUid: documents.uid,
            anchorPath: documents.path,
            match: null,
            op: null,
            appUid: null,
            permission: 'list',
        });
        const generation = await store.getGeneration(userId);

        const handler = remoteGenerationBumpHandler();
        expect(handler).toBeDefined();
        handler?.(
            'outer.pubsub.events.generationBumped',
            { userId, generation },
            { from_outside: true },
        );

        await dispatch(file);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(1);
    });

    it('ignores its own emit rather than re-checking what it already applied', async () => {
        const { file } = seedTree();
        await dispatch(file); // warms the cache to "nothing subscribed"
        commands = [];

        // No `from_outside`: this is what the local half of our own emit
        // looks like, and it must not force a redundant re-check.
        remoteGenerationBumpHandler()?.(
            'outer.pubsub.events.generationBumped',
            { userId, generation: 1 },
            {},
        );
        await dispatch(file);

        expect(commands).toEqual([]);
    });

    it('re-reads the table for a peer`s durable bump, but not for a session one', async () => {
        const cold = vi.spyOn(store, 'markRegionCold');
        const handler = remoteGenerationBumpHandler();

        handler?.(
            'outer.pubsub.events.generationBumped',
            { userId, generation: 1, durable: false },
            { from_outside: true },
        );
        expect(cold).not.toHaveBeenCalled();

        handler?.(
            'outer.pubsub.events.generationBumped',
            { userId, generation: 2, durable: true },
            { from_outside: true },
        );
        expect(cold).toHaveBeenCalledWith(userId);
    });

    it('leaves the region warm for a durable bump a sibling in this region fanned out', async () => {
        const cold = vi.spyOn(store, 'markRegionCold');

        remoteGenerationBumpHandler()?.(
            'outer.pubsub.events.generationBumped',
            { userId, generation: 3, durable: true },
            { from_outside: true, from_fanout: true },
        );

        expect(cold).not.toHaveBeenCalled();
    });

    it('invalidates on a remote bump regardless of the number it carries', async () => {
        vi.useFakeTimers();
        // `ev:g` is a region-local INCR: a peer's own counter can legitimately
        // sit behind whatever this process has already recorded (it is
        // counting something else entirely) — comparing the two would let a
        // real remote invalidation be ignored as "already applied". So a
        // `from_outside` bump forgets unconditionally instead; there is
        // nothing to order it against. Push this process's own recorded
        // generation ahead first, via genuine local activity, so a
        // number-comparing implementation would wrongly ignore the bump below.
        const { documents, file } = seedTree();
        for (let i = 0; i < 3; i++) {
            const sub = await subscribe(`fs:${documents.uid}`, `local-${i}`);
            await service.unsubscribe(actorFor(), `local-${i}`, {
                subId: sub.subId,
            });
        }

        await dispatch(file); // caches "nothing subscribed" at the higher generation

        await store.add({
            subId: 'behind-sub',
            socketId: 'behind-socket',
            holderUserId: userId,
            ownerUserId: userId,
            subject: `fs:${documents.uid}`,
            token: `f#${documents.uid}`,
            anchorUid: documents.uid,
            anchorPath: documents.path,
            match: null,
            op: null,
            appUid: null,
            permission: 'list',
        });

        remoteGenerationBumpHandler()?.(
            'outer.pubsub.events.generationBumped',
            { userId, generation: 1 }, // behind this process's own recorded generation
            { from_outside: true },
        );

        await dispatch(file);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(1);
    });

    it('self-heals on the TTL alone when no bump ever arrives', async () => {
        vi.useFakeTimers();
        // The backstop for a broadcast that never lands at all: nothing
        // invalidates this process's cache, so only the read-side TTL can
        // force it to look again.
        const { documents, file } = seedTree();
        await dispatch(file); // warms this process's cache to "nothing subscribed"

        await store.add({
            subId: 'unseen-sub',
            socketId: 'unseen-socket',
            holderUserId: userId,
            ownerUserId: userId,
            subject: `fs:${documents.uid}`,
            token: `f#${documents.uid}`,
            anchorUid: documents.uid,
            anchorPath: documents.path,
            match: null,
            op: null,
            appUid: null,
            permission: 'list',
        });

        await dispatch(file);
        expect(sent).toEqual([]); // no bump landed, so still cached stale

        vi.advanceTimersByTime(SUBSCRIPTION_CACHE_TTL_MS + 1);
        await dispatch(file);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(1);
    });
});

describe('a subscription another process ended', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('drops what it had queued for it', async () => {
        const { documents, file } = seedTree();
        const sub = await subscribe(`fs:${documents.uid}`);

        await dispatch(file);
        remoteGenerationBumpHandler()?.(
            'outer.pubsub.events.generationBumped',
            { userId, generation: 99, durable: false, ended: [sub.subId] },
            { from_outside: true },
        );
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toEqual([]);
        expect(metered).toEqual([]);
    });

    it('queues nothing more for it from a dispatch that still finds the row', async () => {
        const { documents, file } = seedTree();
        const sub = await subscribe(`fs:${documents.uid}`);

        remoteGenerationBumpHandler()?.(
            'outer.pubsub.events.generationBumped',
            { userId, generation: 99, durable: false, ended: [sub.subId] },
            { from_outside: true },
        );
        await dispatch(file);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toEqual([]);
    });

    it('keeps delivering to subscriptions it did not name', async () => {
        const { documents, file } = seedTree();
        const named = await subscribe(`fs:${documents.uid}`, `${socketId}-a`);
        const other = await subscribe(`fs:${documents.uid}`, `${socketId}-b`);

        await dispatch(file);
        remoteGenerationBumpHandler()?.(
            'outer.pubsub.events.generationBumped',
            { userId, generation: 99, durable: false, ended: [named.subId] },
            { from_outside: true },
        );
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent.map((s) => s.envelope.subId)).toEqual([other.subId]);
    });
});

describe('cold-region rebuild concurrency', () => {
    it('collapses concurrent misses on a cold region into one rebuild', async () => {
        const { file } = seedTree();
        let calls = 0;
        const warm = vi
            .spyOn(durableSubscriptionStore, 'warmRegion')
            .mockImplementation(async () => {
                calls++;
                await Promise.resolve();
                return false;
            });
        try {
            await Promise.all([dispatch(file), dispatch(file)]);
            expect(calls).toBe(1);
        } finally {
            warm.mockRestore();
        }
    });

    it('does not wedge future dispatches when a rebuild throws', async () => {
        vi.useFakeTimers();
        const { documents, file } = seedTree();
        const warm = vi
            .spyOn(durableSubscriptionStore, 'warmRegion')
            .mockRejectedValueOnce(new Error('boom'));
        try {
            // Not being able to tell must resolve as "nothing subscribed"
            // rather than hang, and must not leave the in-flight lookup
            // wedged for every dispatch after it.
            await expect(dispatch(file)).resolves.toBe(false);

            await subscribe(`fs:${documents.uid}`);
            await dispatch(file);
            await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

            expect(sent).toHaveLength(1);
        } finally {
            warm.mockRestore();
        }
    });
});

describe('a cold process cache', () => {
    /** A watcher made on another process, so this one's cache stays cold. */
    const addRemoteWatcher = (documents: FSEntry) =>
        store.add({
            subId: `remote-sub-${seq}`,
            socketId: 'remote-socket',
            holderUserId: userId,
            ownerUserId: userId,
            subject: `fs:${documents.uid}`,
            token: `f#${documents.uid}`,
            anchorUid: documents.uid,
            anchorPath: documents.path,
            match: null,
            op: null,
            appUid: null,
            permission: 'list',
        });

    it('answers a warm region in one pipeline, without consulting the table', async () => {
        const { file } = seedTree();
        await store.markRegionWarm(userId);
        const warm = vi.spyOn(durableSubscriptionStore, 'warmRegion');
        commands = [];
        try {
            await expect(dispatch(file)).resolves.toBe(false);
            expect(commands).toEqual(['pipeline']);
            expect(warm).not.toHaveBeenCalled();
        } finally {
            warm.mockRestore();
        }
    });

    it('sees a watcher in that same pipeline', async () => {
        vi.useFakeTimers();
        const { documents, file } = seedTree();
        await addRemoteWatcher(documents);
        await store.markRegionWarm(userId);
        const warm = vi.spyOn(durableSubscriptionStore, 'warmRegion');
        try {
            await dispatch(file);
            await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);
            expect(sent).toHaveLength(1);
            expect(warm).not.toHaveBeenCalled();
        } finally {
            warm.mockRestore();
        }
    });

    it('rebuilds a cold region, then answers from what the rebuild found', async () => {
        vi.useFakeTimers();
        const { documents, file } = seedTree();
        const warm = vi
            .spyOn(durableSubscriptionStore, 'warmRegion')
            .mockImplementation(async (ownerUserId: number) => {
                // A rebuild that finds rows the first look did not.
                await addRemoteWatcher(documents);
                await store.markRegionWarm(ownerUserId);
                return true;
            });
        try {
            await dispatch(file);
            await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);
            expect(warm).toHaveBeenCalledTimes(1);
            expect(sent).toHaveLength(1);
        } finally {
            warm.mockRestore();
        }
    });
});

// -- Matching --------------------------------------------------------

describe('matching', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    const flush = () =>
        vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

    it('delivers a deep write to a subscription on the folder', async () => {
        const { documents, file } = seedTree();
        const sub = await subscribe(`fs:${documents.uid}`);

        await dispatch(file);
        await flush();

        expect(sent).toHaveLength(1);
        expect(sent[0].socket).toBe(socketId);
        expect(sent[0].envelope.subId).toBe(sub.subId);
        expect(sent[0].envelope.event).toMatchObject({
            op: 'write',
            uid: file.uid,
            path: file.path,
            self: true,
        });
    });

    it('drops an event whose op the subscription did not ask for', async () => {
        const { documents, file } = seedTree();
        await subscribe(`fs:${documents.uid}:remove`);

        await dispatch(file);
        await flush();

        expect(sent).toEqual([]);
    });

    it('stops delivering to a durable row the moment it expires', async () => {
        const { documents, file } = seedTree();
        const now = Math.floor(Date.now() / 1000);
        const row = (
            over: Partial<DurableSubscription>,
        ): DurableSubscription => ({
            subId: `durable-${seq}-${over.expiresAt}`,
            token: `f#${documents.uid}`,
            ownerUserId: userId,
            holderUserId: userId,
            subject: `fs:${documents.uid}`,
            anchorUid: documents.uid,
            anchorPath: documents.path,
            match: null,
            op: null,
            appUid: null,
            permission: 'list',
            durable: true,
            delivery: 'broadcast',
            handlerName: null,
            context: null,
            expiresAt: null,
            suspendedAt: null,
            suspendedReason: null,
            createdAt: now,
            ...over,
        });
        // Straight into the region cache, as a cold rebuild would leave them:
        // one still good for an hour, one that lapsed a minute ago and has not
        // been swept yet.
        await store.rebuildDurable(userId, [
            row({ expiresAt: now + 3600 }),
            row({ expiresAt: now - 60 }),
        ]);

        await dispatch(file);
        await flush();

        expect(sent.map((s) => s.envelope.subId)).toEqual([
            `durable-${seq}-${now + 3600}`,
        ]);
    });

    it('drops an event the match filter excludes', async () => {
        const { documents } = seedTree();
        await subscribe(`fs:/u${userId}/Documents/reports/*.csv`);
        const wrong = register(
            entry({
                uid: `wrong-${seq}`,
                path: `${documents.path}/reports/summary.txt`,
            }),
        );

        await dispatch(wrong);
        await flush();

        expect(sent).toEqual([]);
    });

    it('delivers what the match filter includes', async () => {
        const { documents } = seedTree();
        await subscribe(`fs:/u${userId}/Documents/reports/*.csv`);
        const right = register(
            entry({
                uid: `right-${seq}`,
                path: `${documents.path}/reports/summary.csv`,
            }),
        );

        await dispatch(right);
        await flush();

        expect(sent).toHaveLength(1);
    });

    it('marks a write by someone else as not the holder`s own', async () => {
        const { documents, file } = seedTree();
        await subscribe(`fs:${documents.uid}`);

        await service.dispatchFs('fs.write.file', file, {
            actingUserId: userId + 900,
            ancestors: async () => [
                { uid: documents.uid, path: documents.path },
            ],
        });
        await flush();

        expect(sent[0].envelope.event).toMatchObject({ self: false });
        // The subscription's holder is billed for their own delivery — never
        // the actor whose write happened to trigger it.
        expect(metered).toMatchObject([{ userUuid: `user-${userId}` }]);
    });

    it('stops delivering the moment the holder`s access goes', async () => {
        const { documents, file } = seedTree();
        await subscribe(`fs:${documents.uid}`);

        // The row is still there and still matches; only the answer to "may
        // this holder list the node" changed.
        denied.set(file.path, 'hidden');
        await dispatch(file);
        await flush();

        expect(sent).toEqual([]);
    });

    it('holds its answer across events, and re-asks when the generation moves', async () => {
        const { documents, file } = seedTree();
        await subscribe(`fs:${documents.uid}`);

        await dispatch(file);
        await flush();
        expect(sent).toHaveLength(1);

        // Access changing with nothing to announce it leaves the cached answer
        // standing, which is the trade a generation-keyed cache makes.
        denied.set(file.path, 'hidden');
        sent.length = 0;
        await dispatch(file);
        await flush();
        expect(sent).toHaveLength(1);

        // Any grant or revoke moves the counter, and the question is asked
        // again — with nothing delivered and nothing metered when it now fails.
        permissionGeneration++;
        sent.length = 0;
        delivered.length = 0;
        await dispatch(file);
        await flush();
        expect(sent).toEqual([]);
        expect(delivered).toEqual([]);
    });

    it('re-checks the node the event is about, not the anchor', async () => {
        const { documents } = seedTree();
        await subscribe(`fs:/u${userId}/Documents/**`);
        const reachable = register(
            entry({
                uid: `open-${seq}`,
                path: `${documents.path}/open/notes.txt`,
            }),
        );
        const closed = register(
            entry({
                uid: `closed-${seq}`,
                path: `${documents.path}/closed/secret.txt`,
            }),
        );
        denied.set(closed.path, 'hidden');

        await dispatch(reachable);
        await dispatch(closed);
        await flush();

        expect(
            sent.map((s) => (s.envelope.event as { uid: string }).uid),
        ).toEqual([reachable.uid]);
    });

    it('publishes nothing for an event with no registry entry', async () => {
        const { documents, file } = seedTree();
        await subscribe(`fs:${documents.uid}`);
        commands = [];

        await service.dispatchFs('fs.copy.node', file, {
            ancestors: async () => [
                { uid: documents.uid, path: documents.path },
            ],
        });
        await flush();

        expect(commands).toEqual([]);
        expect(sent).toEqual([]);
    });

    it('delivers what lands inside a folder subscribed before it existed', async () => {
        const { documents } = seedTree();
        const sub = await subscribe(`fs:${documents.path}/uploads`);
        expect(sub.match).toBe('uploads');

        register(
            entry({
                uid: `uploads-${seq}`,
                path: `${documents.path}/uploads`,
                isDir: true,
            }),
        );
        const inside = register(
            entry({
                uid: `inside-${seq}`,
                path: `${documents.path}/uploads/a.png`,
            }),
        );

        await dispatch(inside);
        await flush();

        expect(sent).toHaveLength(1);
        expect((sent[0].envelope.event as { path: string }).path).toBe(
            inside.path,
        );
    });

    it('does not reach a sibling that only shares the missing name as a prefix', async () => {
        const { documents } = seedTree();
        await subscribe(`fs:${documents.path}/uploads`);

        const sibling = register(
            entry({
                uid: `sibling-${seq}`,
                path: `${documents.path}/uploads-old/a.png`,
            }),
        );

        await dispatch(sibling);
        await flush();

        expect(sent).toEqual([]);
    });

    it('keeps a wildcard subject to the paths it names', async () => {
        const { documents } = seedTree();
        await subscribe(`fs:${documents.path}/rep*`);

        const file = register(
            entry({
                uid: `rep-${seq}`,
                path: `${documents.path}/reports/summary.csv`,
            }),
        );

        await dispatch(file);
        await flush();

        expect(sent).toEqual([]);
    });
});

// -- Coalescing ------------------------------------------------------

describe('coalescing', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    it('turns a burst of writes to one file into one delivery', async () => {
        const { documents, file } = seedTree();
        await subscribe(`fs:${documents.uid}`);

        for (let i = 0; i < 12; i++) await dispatch(file);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(1);
    });

    it('keeps two files apart', async () => {
        const { documents, file } = seedTree();
        const second = register(
            entry({
                uid: `second-${seq}`,
                path: `${documents.path}/other.txt`,
            }),
        );
        await subscribe(`fs:${documents.uid}`);

        for (let i = 0; i < 6; i++) {
            await dispatch(file);
            await dispatch(second);
        }
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(2);
        expect(
            sent.map((s) => (s.envelope.event as { uid: string }).uid).sort(),
        ).toEqual([file.uid, second.uid].sort());
    });

    it('counts exactly what it delivered', async () => {
        const { documents, file } = seedTree();
        await subscribe(`fs:${documents.uid}`);

        for (let i = 0; i < 9; i++) await dispatch(file);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(delivered).toHaveLength(sent.length);
        expect(delivered).toHaveLength(1);
        // Nine writes, one delivery, one line: what the coalescer collapses is
        // never billed for.
        expect(metered).toEqual([
            {
                userUuid: `user-${userId}`,
                appUid: null,
                usageType: 'events:delivery:broadcast',
                usageAmount: 1,
                costOverride: EVENTS_COSTS['events:delivery:broadcast'],
            },
        ]);
    });

    it('bills a filtered-out event to nobody', async () => {
        const { file } = seedTree();
        await subscribe(`fs:/u${userId}/Documents/*.md`);

        await dispatch(file);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(delivered).toEqual([]);
        expect(metered).toEqual([]);
    });

    it('bills a session subscription at the broadcast rate, to its holder', async () => {
        const { documents, file } = seedTree();
        await subscribe(`fs:${documents.uid}`);

        await dispatch(file);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(metered).toMatchObject([
            {
                userUuid: `user-${userId}`,
                usageType: 'events:delivery:broadcast',
            },
        ]);
    });

    it('does not bill a gap marker, which is a notice rather than a delivery', async () => {
        const { documents, file } = seedTree();
        await seedSubscriptions(EVENTS_MATCHED_SUBSCRIPTIONS_PER_EVENT + 5, {
            token: `f#${documents.uid}`,
            anchorUid: documents.uid,
            anchorPath: documents.path,
            match: null,
        });

        await dispatch(file);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        const gaps = sent.filter((s) => s.envelope.event.op === 'gap');
        expect(gaps).toHaveLength(5);
        expect(metered).toHaveLength(EVENTS_MATCHED_SUBSCRIPTIONS_PER_EVENT);
    });

    it('coalesces repeated gap markers into one per window', async () => {
        vi.useFakeTimers();
        const { documents } = seedTree();
        await seedSubscriptions(EVENTS_MATCHED_SUBSCRIPTIONS_PER_EVENT + 1, {
            token: `f#${documents.uid}`,
            anchorUid: documents.uid,
            anchorPath: documents.path,
            match: null,
        });

        // Three separate over-cap writes in the same window — coalesced,
        // this is one marker per subscription, not one per event.
        for (let i = 0; i < 3; i++) {
            const file = register(
                entry({
                    uid: `over-${seq}-${i}`,
                    path: `${documents.path}/n${i}.txt`,
                }),
            );
            await dispatch(file);
        }
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent.filter((s) => s.envelope.event.op === 'gap')).toHaveLength(
            1,
        );
    });

    it('stops delivering to a holder with nothing left to spend', async () => {
        const { documents, file } = seedTree();
        await subscribe(`fs:${documents.uid}`);
        hasCredits = false;

        await dispatch(file);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toEqual([]);
        expect(delivered).toEqual([]);
        expect(metered).toEqual([]);
    });
});

// -- Limits ----------------------------------------------------------

describe('limits', () => {
    it('refuses subscribes past their per-minute budget', async () => {
        const { documents } = seedTree();

        // Each on its own socket, so the per-socket subscription cap is never
        // what trips first — only the per-user subscribe budget is.
        for (let i = 0; i < EVENTS_SUBSCRIBE_LIMIT.limit; i++)
            await subscribe(`fs:${documents.uid}`, `${socketId}-${i}`);

        await expect(
            subscribe(`fs:${documents.uid}`, `${socketId}-over`),
        ).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) &&
                err.statusCode === 429 &&
                err.legacyCode === 'too_many_requests',
        );
    });

    it('does not spend the subscribe budget on an unsubscribe miss', async () => {
        const { documents } = seedTree();

        // Every one of these is a 404, not a hit against the subscribe
        // budget — unsubscribe has its own, separate budget now.
        for (let i = 0; i < EVENTS_SUBSCRIBE_LIMIT.limit; i++) {
            try {
                await service.unsubscribe(actorFor(), socketId, {
                    subId: 'nope',
                });
            } catch {
                // Expected: 404, and only spent from the unsubscribe budget.
            }
        }

        await expect(subscribe(`fs:${documents.uid}`)).resolves.toMatchObject({
            subId: expect.any(String),
        });
    });

    it('refuses unsubscribes past their own per-minute budget', async () => {
        const { documents } = seedTree();
        const sub = await subscribe(`fs:${documents.uid}`);

        for (let i = 0; i < EVENTS_UNSUBSCRIBE_LIMIT.limit; i++) {
            try {
                await service.unsubscribe(actorFor(), socketId, {
                    subId: 'nope',
                });
            } catch {
                // Expected: a 404 that still spends the unsubscribe budget.
            }
        }

        await expect(
            service.unsubscribe(actorFor(), socketId, { subId: sub.subId }),
        ).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) &&
                err.statusCode === 429 &&
                err.legacyCode === 'too_many_requests',
        );
    });

    it('ends a subscription the caller holds even past the subscribe budget', async () => {
        const { documents } = seedTree();
        const sub = await subscribe(`fs:${documents.uid}`);

        // Burn through the rest of the subscribe budget with real subscribes
        // on other sockets — unsubscribe no longer shares this budget, so
        // this is the only way left to spend it.
        for (let i = 1; i < EVENTS_SUBSCRIBE_LIMIT.limit; i++)
            await subscribe(`fs:${documents.uid}`, `${socketId}-${i}`);

        await expect(
            subscribe(`fs:${documents.uid}`, `${socketId}-over`),
        ).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) &&
                err.statusCode === 429 &&
                err.legacyCode === 'too_many_requests',
        );

        await expect(
            service.unsubscribe(actorFor(), socketId, { subId: sub.subId }),
        ).resolves.toBeUndefined();
        expect(await store.listForSocket(userId, socketId)).toEqual([]);
    });

    it('is idempotent under a burst of concurrent duplicate unsubscribes', async () => {
        const { documents } = seedTree();
        const mine = await subscribe(`fs:${documents.uid}`);
        const otherSocket = `${socketId}-other`;
        await subscribe(`fs:${documents.uid}`, otherSocket);

        const attempts = 8;
        const results = await Promise.allSettled(
            Array.from({ length: attempts }, () =>
                service.unsubscribe(actorFor(), socketId, {
                    subId: mine.subId,
                }),
            ),
        );

        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(results.filter((r) => r.status === 'rejected')).toHaveLength(
            attempts - 1,
        );
        // The other socket's row on the same anchor is unharmed.
        expect(
            await store.listForSocket(userId, otherSocket),
        ).toHaveLength(1);
    });

    it('delivers to the fan-out cap and then says there was more', async () => {
        vi.useFakeTimers();
        const { documents, file } = seedTree();
        await seedSubscriptions(EVENTS_MATCHED_SUBSCRIPTIONS_PER_EVENT + 5, {
            token: `f#${documents.uid}`,
            anchorUid: documents.uid,
            anchorPath: documents.path,
            match: null,
        });

        await dispatch(file);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        // Fifty were delivered; the five that were cut are the five told so.
        const ops = sent.map((s) => s.envelope.event.op);
        expect(ops.filter((op) => op === 'write')).toHaveLength(
            EVENTS_MATCHED_SUBSCRIPTIONS_PER_EVENT,
        );
        expect(ops.filter((op) => op === 'gap')).toHaveLength(5);
        expect(
            sent.find((s) => s.envelope.event.op === 'gap')?.envelope.event,
        ).toMatchObject({ reason: 'matched_subscription_limit' });

        const gapped = new Set(
            sent
                .filter((s) => s.envelope.event.op === 'gap')
                .map((s) => s.envelope.subId),
        );
        const written = new Set(
            sent
                .filter((s) => s.envelope.event.op === 'write')
                .map((s) => s.envelope.subId),
        );
        expect([...gapped].some((id) => written.has(id))).toBe(false);
    });

    it('reads no more of a crowded token than one event can use', async () => {
        vi.useFakeTimers();
        const { documents, file } = seedTree();
        await seedSubscriptions(400, {
            token: `f#${documents.uid}`,
            anchorUid: documents.uid,
            anchorPath: documents.path,
            match: null,
        });
        const reads = vi.spyOn(store, 'getForTokens');

        await dispatch(file);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        const read = await reads.mock.results[0].value;
        expect(read.length).toBeLessThan(400);
        const ops = sent.map((s) => s.envelope.event.op);
        expect(ops.filter((op) => op === 'write')).toHaveLength(
            EVENTS_MATCHED_SUBSCRIPTIONS_PER_EVENT,
        );
        expect(ops.filter((op) => op === 'gap')).toHaveLength(
            EVENTS_MATCHED_SUBSCRIPTIONS_PER_EVENT,
        );
    });

    it('settles every row on a removed anchor, past what one event reads', async () => {
        const { documents } = seedTree();
        const token = `f#${documents.uid}`;
        await seedSubscriptions(300, {
            token,
            anchorUid: documents.uid,
            anchorPath: documents.path,
            match: null,
        });

        await service.dispatchFs('fs.remove.node', documents, {
            actingUserId: userId,
            ancestors: async () => ancestorChain(documents.path),
        });

        await expect(store.getForTokens(userId, [token])).resolves.toEqual([]);
    });

    it('finds a forwarded copy`s session rows behind any number of durable ones', async () => {
        vi.useFakeTimers();
        const { documents, file } = seedTree();
        const token = `f#${documents.uid}`;
        await store.cacheDurable(
            Array.from(
                { length: 300 },
                (_, i) =>
                    ({
                        durable: true,
                        subId: `durable-${seq}-${i}`,
                        holderUserId: userId,
                        ownerUserId: userId,
                        subject: `fs:${documents.path}`,
                        token,
                        anchorUid: documents.uid,
                        anchorPath: documents.path,
                        match: null,
                        op: null,
                        appUid: null,
                        permission: 'list',
                        delivery: 'broadcast',
                        handlerName: null,
                        context: null,
                        expiresAt: null,
                        suspendedAt: null,
                        suspendedReason: null,
                        createdAt: 0,
                    }) as DurableSubscription,
            ),
        );
        const sub = await subscribe(`fs:${documents.path}`);

        await service.dispatchFs('fs.write.file', file, {
            actingUserId: userId,
            ancestors: async () => ancestorChain(file.path),
            forwarded: true,
        });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent.map((s) => s.envelope.subId)).toEqual([sub.subId]);
    });

    it('never gaps a row whose grant was revoked', async () => {
        vi.useFakeTimers();
        const { documents, file } = seedTree();
        const revokedHolder = userId + 500;
        const count = EVENTS_MATCHED_SUBSCRIPTIONS_PER_EVENT + 5;

        for (let i = 0; i < count; i++)
            await store.add({
                subId: `revoked-${seq}-${i}`,
                socketId: `socket-${seq}-${i}`,
                // Last in, so it lands among the ones the cap cuts rather
                // than among the ones actually delivered.
                holderUserId: i === count - 1 ? revokedHolder : userId,
                ownerUserId: userId,
                subject: 'fs:seeded',
                token: `f#${documents.uid}`,
                anchorUid: documents.uid,
                anchorPath: documents.path,
                match: null,
                op: null,
                appUid: null,
                permission: 'list',
            });
        deniedHolders.add(revokedHolder);

        await dispatch(file);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        const gappedSubIds = new Set(
            sent
                .filter((s) => s.envelope.event.op === 'gap')
                .map((s) => s.envelope.subId),
        );
        // Cut for the cap, same as its neighbors — but the re-check refuses
        // it, so no marker goes to a holder the revocation already covers.
        expect(gappedSubIds).toHaveLength(4);
        expect(gappedSubIds.has(`revoked-${seq}-${count - 1}`)).toBe(false);
    });

    it('stops evaluating filters at the cap and says there was more', async () => {
        vi.useFakeTimers();
        const { documents } = seedTree();
        // Every one of these matches, so the pass would run to the end if the
        // cap did not stop it — and the marker names the cap that did.
        await seedSubscriptions(FILTER_EVALUATIONS_PER_EVENT + 20, {
            token: `f#${documents.uid}`,
            anchorUid: documents.uid,
            anchorPath: documents.path,
            match: 'reports/*.csv',
        });
        const file = register(
            entry({
                uid: `deep-${seq}`,
                path: `${documents.path}/reports/summary.csv`,
            }),
        );

        await dispatch(file);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(
            sent.filter((s) => s.envelope.event.op === 'write'),
        ).toHaveLength(EVENTS_MATCHED_SUBSCRIPTIONS_PER_EVENT);
        // 200 evaluated, 20 never reached: everything past the delivery cap is
        // told it missed something, itself capped.
        expect(sent.filter((s) => s.envelope.event.op === 'gap')).toHaveLength(
            EVENTS_MATCHED_SUBSCRIPTIONS_PER_EVENT,
        );
        expect(
            sent.find((s) => s.envelope.event.op === 'gap')?.envelope.event,
        ).toMatchObject({ reason: 'filter_evaluation_limit' });
    });

    it('drops a subscription past its delivery budget with a gap', async () => {
        vi.useFakeTimers();
        const { documents } = seedTree();
        const sub = await subscribe(`fs:${documents.uid}`);
        const over = EVENTS_BROADCAST_DELIVERY_LIMIT.limit + 1;

        // One window, one file each: coalescing folds repeats on a subject, so
        // spending the budget means distinct subjects rather than distinct
        // minutes — the budget is per subscription, not per subject.
        for (let i = 0; i < over; i++)
            await dispatch(
                register(
                    entry({
                        uid: `burst-${seq}-${i}`,
                        path: `${documents.path}/burst-${i}.txt`,
                    }),
                ),
            );
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(over);
        expect(sent.every((s) => s.envelope.subId === sub.subId)).toBe(true);
        expect(
            sent.filter((s) => s.envelope.event.op === 'write'),
        ).toHaveLength(EVENTS_BROADCAST_DELIVERY_LIMIT.limit);
        expect(
            sent.find((s) => s.envelope.event.op === 'gap')?.envelope.event,
        ).toMatchObject({ reason: 'delivery_rate_limit' });
    });

    describe('the delivery budget over a rolling minute', () => {
        const MINUTE = EVENTS_BROADCAST_DELIVERY_LIMIT.window;
        const LIMIT = EVENTS_BROADCAST_DELIVERY_LIMIT.limit;
        // A minute boundary, so a burst can sit at the end of one.
        const START = 30_000 * MINUTE;
        let burst = 0;

        /** Write `n` distinct files at once; what reached the subscription. */
        const writeFiles = async (
            folder: FSEntry,
            n: number,
        ): Promise<{ writes: number; gaps: number }> => {
            const before = sent.length;
            const tag = `b${burst++}`;
            for (let i = 0; i < n; i++)
                await dispatch(
                    register(
                        entry({
                            uid: `${tag}-${seq}-${i}`,
                            path: `${folder.path}/${tag}-${i}.txt`,
                        }),
                    ),
                );
            await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);
            const batch = sent.slice(before);
            return {
                writes: batch.filter((s) => s.envelope.event.op === 'write')
                    .length,
                gaps: batch.filter((s) => s.envelope.event.op === 'gap').length,
            };
        };

        it('refuses a burst across a minute boundary, then delivers once it has passed', async () => {
            vi.useFakeTimers();
            vi.setSystemTime(START + 59_000);
            const { documents } = seedTree();
            await subscribe(`fs:${documents.uid}`);

            expect(await writeFiles(documents, LIMIT)).toEqual({
                writes: LIMIT,
                gaps: 0,
            });
            // The next minute, but the burst is still inside the last 60 s.
            vi.setSystemTime(START + 118_000);
            expect(await writeFiles(documents, 2)).toEqual({
                writes: 0,
                gaps: 2,
            });
            vi.setSystemTime(START + 123_000);
            expect(await writeFiles(documents, 2)).toEqual({
                writes: 2,
                gaps: 0,
            });
        });

        it('frees what leaves the minute, and refusals spend nothing', async () => {
            vi.useFakeTimers();
            vi.setSystemTime(START);
            const { documents } = seedTree();
            await subscribe(`fs:${documents.uid}`);
            const half = LIMIT / 2;

            expect(await writeFiles(documents, half)).toEqual({
                writes: half,
                gaps: 0,
            });
            vi.setSystemTime(START + 30_000);
            expect(await writeFiles(documents, half - 1)).toEqual({
                writes: half - 1,
                gaps: 0,
            });
            // Flushed together: one fits, the rest are refused.
            expect(await writeFiles(documents, 5)).toEqual({
                writes: 1,
                gaps: 4,
            });
            // The first half has left the minute; the second hasn't.
            vi.setSystemTime(START + 64_000);
            expect(await writeFiles(documents, half + 1)).toEqual({
                writes: half,
                gaps: 1,
            });
        });
    });
});

// -- The socket surface ----------------------------------------------

describe('the socket surface', () => {
    const fakeSocket = (): EventSocket & {
        fire: (event: string, ...args: unknown[]) => void;
    } => {
        const handlers = new Map<string, (...args: never[]) => void>();
        return {
            id: socketId,
            on: (event, listener) => handlers.set(event, listener),
            once: (event, listener) => handlers.set(event, listener),
            fire: (event, ...args) =>
                (
                    handlers.get(event) as
                        ((...a: unknown[]) => void) | undefined
                )?.(...args),
        };
    };

    it('acks a subscribe with the subscription it made', async () => {
        const { documents } = seedTree();
        const socket = fakeSocket();
        service.attachSocket(socket, actorFor());

        const ack = vi.fn();
        socket.fire(
            EVENTS_SUBSCRIBE_VERB,
            { subject: `fs:${documents.uid}` },
            ack,
        );
        await vi.waitFor(() => expect(ack).toHaveBeenCalled());

        expect(ack.mock.calls[0][0]).toMatchObject({
            ok: true,
            sub: { subject: `fs:${documents.uid}` },
        });
    });

    it('acks a failure with a code rather than throwing at the socket', async () => {
        const socket = fakeSocket();
        service.attachSocket(socket, actorFor());

        const ack = vi.fn();
        socket.fire(EVENTS_SUBSCRIBE_VERB, { subject: 'not-a-subject' }, ack);
        await vi.waitFor(() => expect(ack).toHaveBeenCalled());

        expect(ack.mock.calls[0][0]).toEqual({
            ok: false,
            error: expect.objectContaining({ code: 'invalid_subject' }),
        });
    });

    it('acks an unsubscribe', async () => {
        const { documents } = seedTree();
        const socket = fakeSocket();
        service.attachSocket(socket, actorFor());
        const sub = await subscribe(`fs:${documents.uid}`);

        const ack = vi.fn();
        socket.fire(EVENTS_UNSUBSCRIBE_VERB, { subId: sub.subId }, ack);
        await vi.waitFor(() => expect(ack).toHaveBeenCalled());

        expect(ack.mock.calls[0][0]).toEqual({ ok: true });
    });

    it('answers an ack for a subscription the caller does not hold', async () => {
        const socket = fakeSocket();
        service.attachSocket(socket, actorFor());

        const ack = vi.fn();
        socket.fire(
            EVENTS_ACK_VERB,
            { subId: 'app#someone-elses', id: '1-0' },
            ack,
        );
        await vi.waitFor(() => expect(ack).toHaveBeenCalled());

        expect(ack.mock.calls[0][0]).toEqual({
            ok: false,
            error: expect.objectContaining({
                code: 'subscription_does_not_exist',
            }),
        });
    });

    it('addresses deliveries at the socket that asked for them', async () => {
        vi.useFakeTimers();
        const { documents, file } = seedTree();
        await subscribe(`fs:${documents.uid}`, 'socket-one');
        await subscribe(`fs:${documents.uid}`, 'socket-two');

        await dispatch(file);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent.map((s) => s.socket).sort()).toEqual([
            'socket-one',
            'socket-two',
        ]);
    });

    it('reaps what a socket held when it disconnects', async () => {
        const { documents, file } = seedTree();
        const socket = fakeSocket();
        service.attachSocket(socket, actorFor());
        await subscribe(`fs:${documents.uid}`, socket.id);

        socket.fire('disconnect');
        await vi.waitFor(async () =>
            expect(await store.userHasAny(userId)).toBe(false),
        );
        await dispatch(file);

        expect(sent).toEqual([]);
    });

    it('clears its refresh timer on disconnect rather than leaking one per socket', async () => {
        vi.useFakeTimers();
        const { documents } = seedTree();
        const socket = fakeSocket();
        service.attachSocket(socket, actorFor());
        const before = vi.getTimerCount();

        await subscribe(`fs:${documents.uid}`, socket.id);
        expect(vi.getTimerCount()).toBe(before + 1);

        socket.fire('disconnect');
        await vi.waitFor(async () =>
            expect(await store.userHasAny(userId)).toBe(false),
        );

        expect(vi.getTimerCount()).toBe(before);
    });
});

// -- The write path is never the subscriber's problem ----------------

describe('failure containment', () => {
    it('swallows a store that cannot answer', async () => {
        const { file } = seedTree();
        vi.spyOn(store, 'userHasAny').mockRejectedValue(new Error('down'));

        // Not being able to tell resolves as "nothing subscribed".
        await expect(dispatch(file)).resolves.toBe(false);
        expect(sent).toEqual([]);
    });

    it('swallows a socket that cannot be reached', async () => {
        vi.useFakeTimers();
        const { documents, file } = seedTree();
        await subscribe(`fs:${documents.uid}`);
        (
            service as unknown as {
                services: { socket: { send: ReturnType<typeof vi.fn> } };
            }
        ).services.socket.send.mockRejectedValue(new Error('no socket'));

        // The row still matched and was routed; the socket failure is caught
        // asynchronously downstream of the return.
        await expect(dispatch(file)).resolves.toBe(true);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);
        expect(delivered).toHaveLength(1);
    });
});

it('sends only the projected shape, never an internal row', async () => {
    vi.useFakeTimers();
    const { documents, file } = seedTree();
    await subscribe(`fs:${documents.uid}`);

    await dispatch(file);
    await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

    expect(Object.keys(sent[0].envelope).sort()).toEqual(['event', 'subId']);
    expect(Object.keys(sent[0].envelope.event).sort()).toEqual([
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
    expect(sent[0].envelope.event).not.toHaveProperty('userId');
});

// -- KV subjects -----------------------------------------------------

describe('asking a kv subscription for the value', () => {
    it('is recorded on the row and reported in the view', async () => {
        const { sub } = await service.subscribe(
            appActorFor(OWN_APP),
            socketId,
            {
                subject: `kv:${OWN_APP}:cart`,
                includeValue: true,
            },
        );
        expect(sub.includeValue).toBe(true);

        const plain = await subscribeKv(`kv:${OWN_APP}:cart`);
        expect(plain.includeValue).toBe(false);
    });

    it('is refused on anything but a kv subject', async () => {
        const { documents } = seedTree();
        await expect(
            service.subscribe(actorFor(), socketId, {
                subject: `fs:${documents.path}`,
                includeValue: true,
            }),
        ).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) && err.legacyCode === 'invalid_include_value',
        );
    });

    it('is a flag, not a string', async () => {
        await expect(
            service.subscribe(appActorFor(OWN_APP), socketId, {
                subject: `kv:${OWN_APP}:cart`,
                includeValue: 'yes',
            }),
        ).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) && err.legacyCode === 'invalid_include_value',
        );
    });
});

describe('resolving a kv subject', () => {
    it('anchors an exact key on the key itself, with no filter', async () => {
        const sub = await subscribeKv(`kv:${OWN_APP}:cart`);

        expect(sub).toMatchObject({
            subject: `kv:${OWN_APP}:cart`,
            anchor: { uid: OWN_APP, path: 'cart' },
            match: null,
            op: null,
        });
    });

    it('anchors a widened key on the prefix the `*` landed on', async () => {
        const sub = await subscribeKv(`kv:${OWN_APP}:cart:*`);

        expect(sub.anchor).toEqual({ uid: OWN_APP, path: 'cart:' });
        expect(sub.match).toBeNull();
    });

    it('backs the anchor off to a delimiter and files the rest as a filter', async () => {
        const sub = await subscribeKv(`kv:${OWN_APP}:user:12*`);

        expect(sub.anchor).toEqual({ uid: OWN_APP, path: 'user:' });
        expect(sub.match).toBe('user:12*');
    });

    it('expands a two-segment subject against the acting app', async () => {
        const sub = await subscribeKv('kv:cart');

        expect(sub.subject).toBe(`kv:${OWN_APP}:cart`);
        expect(sub.anchor.uid).toBe(OWN_APP);
    });

    it('reads a third segment as the key, not as sugar', async () => {
        // `kv:orders:pending` names app `orders`, which is what makes the wire
        // form unambiguous — and why a key with a `:` in it is written out.
        const sub = await subscribeKv('kv:orders:pending', actorFor());

        expect(sub.subject).toBe('kv:orders:pending');
        expect(sub.anchor).toEqual({ uid: 'orders', path: 'pending' });
    });

    it('expands against the global namespace when there is no app', async () => {
        const sub = await subscribeKv('kv:cart', actorFor());

        expect(sub.subject).toBe('kv:os-global:cart');
        expect(sub.anchor.uid).toBe('os-global');
    });

    it('refuses a pattern the grammar cannot enumerate from a key', async () => {
        for (const subject of [`kv:${OWN_APP}:ca*rt`, `kv:${OWN_APP}:cart?`])
            await expect(subscribeKv(subject)).rejects.toSatisfy(
                (err: unknown) =>
                    isHttpError(err) && err.legacyCode === 'invalid_kv_pattern',
            );
    });

    it('keys two users of one app under different tokens, and delivers to only one', async () => {
        vi.useFakeTimers();
        const mine = await subscribeKv(`kv:${OWN_APP}:cart`);
        const otherId = userId + 500;
        const theirs = (
            await service.subscribe(
                appActorFor(OWN_APP, otherId),
                `socket-${otherId}`,
                { subject: `kv:${OWN_APP}:cart` },
            )
        ).sub;

        expect(mine.subId).not.toBe(theirs.subId);
        await expect(
            store.watchedTokens(userId, [`k#user-${otherId}#${OWN_APP}#cart`]),
        ).resolves.toEqual([]);

        // Same app, same key, two different users: each write reaches only
        // the subscriber whose own namespace it landed in.
        await dispatchKv(['cart']);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);
        expect(sent.map((one) => one.envelope.subId)).toEqual([mine.subId]);

        sent.length = 0;
        await service.dispatchKv({
            userId: otherId,
            namespace: `v1:user-${otherId}:${OWN_APP}`,
            keys: ['cart'],
            op: 'set',
        });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);
        expect(sent.map((one) => one.envelope.subId)).toEqual([theirs.subId]);
    });
});

describe('delivering a kv change', () => {
    it('delivers an exact key and nothing under it', async () => {
        vi.useFakeTimers();
        const sub = await subscribeKv(`kv:${OWN_APP}:cart`);

        await dispatchKv(['cart']);
        await dispatchKv(['cart:items']);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(1);
        expect(sent[0].envelope.subId).toBe(sub.subId);
        expect(sent[0].envelope.event).toMatchObject({
            subject: `kv:${OWN_APP}:cart`,
            op: 'set',
            key: 'cart',
        });
    });

    it('delivers everything under a widened prefix, at any depth', async () => {
        vi.useFakeTimers();
        await subscribeKv(`kv:${OWN_APP}:cart:*`);

        await dispatchKv(['cart:items', 'cart:a:b:c', 'basket:x']);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(
            sent.map((one) => (one.envelope.event as { key: string }).key),
        ).toEqual(['cart:items', 'cart:a:b:c']);
    });

    it('applies a trailing-star filter with no delimiter to stop it', async () => {
        vi.useFakeTimers();
        await subscribeKv(`kv:${OWN_APP}:user:12*`);

        await dispatchKv(['user:12', 'user:1234', 'user:12:deep', 'user:99']);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(
            sent.map((one) => (one.envelope.event as { key: string }).key),
        ).toEqual(['user:12', 'user:1234', 'user:12:deep']);
    });

    it('reaches a subscription past the segment cap through its filter', async () => {
        vi.useFakeTimers();
        await subscribeKv(`kv:${OWN_APP}:a:b:c:d:e:f:g`);

        await dispatchKv(['a:b:c:d:e:f:g', 'a:b:c:d:e:f:h']);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(1);
        expect(sent[0].envelope.event).toMatchObject({ key: 'a:b:c:d:e:f:g' });
    });

    it('carries the op the mutation reported', async () => {
        vi.useFakeTimers();
        await subscribeKv(`kv:${OWN_APP}:cart`);

        await dispatchKv(['cart'], { op: 'del' });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent[0].envelope.event).toMatchObject({ op: 'del' });
    });

    const subscribeKvForValue = async (subject: string) =>
        (
            await service.subscribe(appActorFor(OWN_APP), socketId, {
                subject,
                includeValue: true,
            })
        ).sub;

    const eventFor = (subId: string) =>
        sent.find((one) => one.envelope.subId === subId)?.envelope.event as
            Record<string, unknown> | undefined;

    it('hands the value to the row that asked for it and to no other', async () => {
        vi.useFakeTimers();
        const asking = await subscribeKvForValue(`kv:${OWN_APP}:cart`);
        const silent = await subscribeKv(`kv:${OWN_APP}:cart`);

        await dispatchKv(['cart'], { values: [{ items: [1, 2] }] });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(2);
        expect(eventFor(asking.subId)).toMatchObject({
            key: 'cart',
            value: { items: [1, 2] },
        });
        expect(eventFor(silent.subId)).not.toHaveProperty('value');
    });

    it('aligns values with keys across a batch', async () => {
        vi.useFakeTimers();
        await subscribeKvForValue(`kv:${OWN_APP}:cart:*`);

        await dispatchKv(['cart:a', 'cart:b'], { values: ['A', 'B'] });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(
            sent.map((one) => one.envelope.event as Record<string, unknown>),
        ).toMatchObject([
            { key: 'cart:a', value: 'A' },
            { key: 'cart:b', value: 'B' },
        ]);
    });

    it('carries null for a deletion and nothing for an expire', async () => {
        vi.useFakeTimers();
        const sub = await subscribeKvForValue(`kv:${OWN_APP}:cart`);

        await dispatchKv(['cart'], { op: 'del', values: [null] });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);
        expect(eventFor(sub.subId)).toHaveProperty('value', null);

        sent.length = 0;
        await dispatchKv(['cart'], { op: 'expire' });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);
        expect(eventFor(sub.subId)).toMatchObject({ op: 'expire' });
        expect(eventFor(sub.subId)).not.toHaveProperty('value');
    });

    it('leaves out a value too large to inline', async () => {
        vi.useFakeTimers();
        const sub = await subscribeKvForValue(`kv:${OWN_APP}:cart`);

        await dispatchKv(['cart'], {
            values: ['x'.repeat(EVENTS_KV_VALUE_MAX_BYTES + 1)],
        });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(eventFor(sub.subId)).toMatchObject({ op: 'set', key: 'cart' });
        expect(eventFor(sub.subId)).not.toHaveProperty('value');
    });

    it('carries the value a peer region forwarded', async () => {
        vi.useFakeTimers();
        const sub = await subscribeKvForValue(`kv:${OWN_APP}:cart`);

        const item: ForwardEvent = {
            kind: 'event',
            family: 'kv',
            ownerUserId: userId,
            actingUserId: userId,
            id: 'ev-remote',
            ts: 1_700_000_000,
            sessionOnly: true,
            hop: 1,
            kv: {
                userUuid: `user-${userId}`,
                appUid: OWN_APP,
                kvKey: 'cart',
                op: 'set',
                value: { from: 'afar' },
            },
        };
        await expect(service.dispatchForwarded(item)).resolves.toMatchObject({
            matched: true,
        });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(eventFor(sub.subId)).toMatchObject({
            id: 'ev-remote',
            value: { from: 'afar' },
        });
    });

    it('delivers 128 free-tier KV listeners with their requested values', async () => {
        vi.useFakeTimers();
        await seedKvSubscriptions(128, { includeValue: true });

        await dispatchKv(['cart'], { values: ['kept'] });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(128);
        expect(sent.every((one) => one.envelope.event.value === 'kept')).toBe(
            true,
        );
        // No cap can bind at this size, so the owner's plan isn't looked up.
        expect(ownerPlanActors).toEqual([]);
    });

    it('keeps values on the delivered free-tier KV listeners and gaps the 129th', async () => {
        vi.useFakeTimers();
        await seedKvSubscriptions(129, { includeValue: true });

        await dispatchKv(['cart'], { values: ['kept'] });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        const deliveries = sent.filter(
            (one) => one.envelope.event.op === 'set',
        );
        const gaps = sent.filter((one) => one.envelope.event.op === 'gap');
        expect(deliveries).toHaveLength(128);
        expect(gaps).toHaveLength(1);
        expect(
            deliveries.every((one) => one.envelope.event.value === 'kept'),
        ).toBe(true);
        expect(ownerPlanActors).toEqual([
            expect.objectContaining({
                user: expect.objectContaining({
                    id: userId,
                    uuid: `user-${userId}`,
                }),
            }),
        ]);
    });

    it('uses the namespace owner tier, rather than listeners, for KV fan-out', async () => {
        vi.useFakeTimers();
        ownerPlan = 'paid-plan';
        await seedKvSubscriptions(
            EVENTS_KV_MATCHED_SUBSCRIPTIONS_PER_EVENT.limit,
            { includeValue: true, holderUserId: userId + 500 },
        );

        await dispatchKv(['cart'], { values: ['paid-owner'] });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(
            EVENTS_KV_MATCHED_SUBSCRIPTIONS_PER_EVENT.limit,
        );
        // A small value fits the byte budget on every delivery.
        expect(
            sent.every((one) => one.envelope.event.value === 'paid-owner'),
        ).toBe(true);
    });

    it('stops inlining a value once its deliveries spend the byte budget', async () => {
        vi.useFakeTimers();
        ownerPlan = 'paid-plan';
        // Two bytes of quotes bring the serialized value to the cap exactly.
        const large = 'x'.repeat(EVENTS_KV_VALUE_MAX_BYTES - 2);
        const fits =
            EVENTS_KV_VALUE_BYTES_PER_EVENT / EVENTS_KV_VALUE_MAX_BYTES;
        await seedKvSubscriptions(fits + 20, { includeValue: true });

        await dispatchKv(['cart'], { values: [large] });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        // Past the budget a delivery keeps the key and loses only the value.
        expect(sent).toHaveLength(fits + 20);
        expect(sent.every((one) => one.envelope.event.op === 'set')).toBe(
            true,
        );
        expect(
            sent.filter((one) => 'value' in one.envelope.event),
        ).toHaveLength(fits);

        // The next change starts a new budget.
        sent.length = 0;
        await dispatchKv(['cart'], { values: ['small'] });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);
        expect(sent).toHaveLength(fits + 20);
        expect(
            sent.every((one) => one.envelope.event.value === 'small'),
        ).toBe(true);
    });

    it('gaps the paid-tier KV listener past the owner`s cap', async () => {
        vi.useFakeTimers();
        ownerPlan = 'paid-plan';
        await seedKvSubscriptions(
            EVENTS_KV_MATCHED_SUBSCRIPTIONS_PER_EVENT.limit + 1,
        );

        await dispatchKv(['cart']);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(
            sent.filter((one) => one.envelope.event.op === 'set'),
        ).toHaveLength(EVENTS_KV_MATCHED_SUBSCRIPTIONS_PER_EVENT.limit);
        expect(
            sent.filter((one) => one.envelope.event.op === 'gap'),
        ).toHaveLength(1);
    });

    it('uses the free KV limit when owner policy lookup fails', async () => {
        vi.useFakeTimers();
        ownerPlanFails = true;
        await seedKvSubscriptions(129);

        await dispatchKv(['cart']);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(
            sent.filter((one) => one.envelope.event.op === 'set'),
        ).toHaveLength(
            EVENTS_KV_MATCHED_SUBSCRIPTIONS_PER_EVENT.bySubscription[
                DEFAULT_FREE_SUBSCRIPTION
            ],
        );
    });

    it('keeps a forwarded value on the deliveries made when the KV filter evaluation stops early', async () => {
        vi.useFakeTimers();
        await seedKvSubscriptions(128, { includeValue: true });
        await seedKvSubscriptions(
            EVENTS_KV_FILTER_EVALUATIONS_PER_EVENT.bySubscription[
                DEFAULT_FREE_SUBSCRIPTION
            ] -
                128 +
                1,
            { includeValue: true, match: 'elsewhere', tag: 'filtered-out' },
        );

        await service.dispatchForwarded({
            kind: 'event',
            family: 'kv',
            ownerUserId: userId,
            id: 'ev-forwarded-overflow',
            ts: 1_700_000_000,
            sessionOnly: true,
            hop: 1,
            kv: {
                userUuid: `user-${userId}`,
                appUid: OWN_APP,
                kvKey: 'cart',
                op: 'set',
                value: 'forwarded-re-read',
            },
        });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        const deliveries = sent.filter(
            (one) => one.envelope.event.op === 'set',
        );
        expect(deliveries).toHaveLength(128);
        expect(
            deliveries.every(
                (one) => one.envelope.event.value === 'forwarded-re-read',
            ),
        ).toBe(true);
    });

    describe('shared by several holders', () => {
        const valueOf = (subIdPart: string) =>
            sent.filter(
                (one) =>
                    one.envelope.subId.includes(subIdPart) &&
                    one.envelope.event.op === 'set',
            );

        it('serves the owner`s rows first and every holder before anyone`s second row', async () => {
            vi.useFakeTimers();
            ownerPlan = 'paid-plan';
            const crowd = userId + 600;
            const quiet = userId + 700;
            await seedKvSubscriptions(
                EVENTS_KV_MATCHED_SUBSCRIPTIONS_PER_EVENT.limit + 50,
                { includeValue: true, holderUserId: crowd, tag: 'crowd' },
            );
            await seedKvSubscriptions(1, {
                includeValue: true,
                holderUserId: quiet,
                tag: 'quiet',
            });
            await seedKvSubscriptions(1, { includeValue: true, tag: 'owner' });

            await dispatchKv(['cart'], { values: ['shared'] });
            await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

            const delivered = sent.filter(
                (one) => one.envelope.event.op === 'set',
            );
            expect(delivered).toHaveLength(
                EVENTS_KV_MATCHED_SUBSCRIPTIONS_PER_EVENT.limit,
            );
            for (const tag of ['-owner-', '-quiet-']) {
                expect(valueOf(tag)).toHaveLength(1);
                expect(valueOf(tag)[0].envelope.event.value).toBe('shared');
            }
            expect(
                delivered.every((one) => one.envelope.event.value === 'shared'),
            ).toBe(true);
        });

        it('keeps the owner first even past the filter-check limit', async () => {
            vi.useFakeTimers();
            const filters =
                EVENTS_KV_FILTER_EVALUATIONS_PER_EVENT.bySubscription[
                    DEFAULT_FREE_SUBSCRIPTION
                ];
            await seedKvSubscriptions(filters, {
                includeValue: true,
                holderUserId: userId + 600,
                match: 'elsewhere',
                tag: 'crowd',
            });
            await seedKvSubscriptions(1, { includeValue: true, tag: 'owner' });

            await dispatchKv(['cart'], { values: ['first'] });
            await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

            expect(valueOf('-owner-')).toHaveLength(1);
            expect(valueOf('-owner-')[0].envelope.event.value).toBe('first');
        });

        it('starts each event`s turns at a different holder, so none is always past the cap', async () => {
            vi.useFakeTimers();
            const holders = 200;
            for (let i = 0; i < holders; i++)
                await seedKvSubscriptions(1, {
                    holderUserId: userId + 1000 + i,
                    tag: `holder${i}`,
                });
            const cap =
                EVENTS_KV_MATCHED_SUBSCRIPTIONS_PER_EVENT.bySubscription[
                    DEFAULT_FREE_SUBSCRIPTION
                ];

            const reached = new Set<string>();
            const random = vi.spyOn(Math, 'random');
            try {
                for (const start of [0, cap / holders]) {
                    random.mockReturnValue(start);
                    sent.length = 0;
                    await dispatchKv(['cart']);
                    await vi.advanceTimersByTimeAsync(
                        EVENTS_COALESCE_WINDOW_MS + 1,
                    );
                    const delivered = sent.filter(
                        (one) => one.envelope.event.op === 'set',
                    );
                    expect(delivered).toHaveLength(cap);
                    for (const one of delivered)
                        reached.add(one.envelope.subId);
                }
            } finally {
                random.mockRestore();
            }
            expect(reached.size).toBe(holders);
        });
    });

    it('leaves another app`s namespace alone', async () => {
        vi.useFakeTimers();
        await subscribeKv(`kv:${OWN_APP}:cart`);

        await dispatchKv(['cart'], { appUid: OTHER_APP });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toEqual([]);
    });

    it('tells a subscriber the change was theirs only when they made it', async () => {
        vi.useFakeTimers();
        await subscribeKv(`kv:${OWN_APP}:cart`);
        const write = (options: KvDispatchOptions) =>
            service.dispatchKv(
                {
                    userId,
                    namespace: `v1:user-${userId}:${OWN_APP}`,
                    keys: ['cart'],
                    op: 'set',
                },
                options,
            );

        // One window each: writes to one key inside a window coalesce.
        for (const options of [
            { actingUserId: userId },
            { actingUserId: userId + 1 },
            {},
            { actingUserId: userId, viaWorker: true },
        ]) {
            await write(options);
            await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);
        }

        expect(
            sent.map(({ envelope }) => {
                const { self, viaWorker } = envelope.event as {
                    self: boolean;
                    viaWorker: boolean;
                };
                return { self, viaWorker };
            }),
        ).toEqual([
            { self: true, viaWorker: false },
            { self: false, viaWorker: false },
            { self: false, viaWorker: false },
            { self: true, viaWorker: true },
        ]);
    });

    it('sends only the projected shape', async () => {
        vi.useFakeTimers();
        await subscribeKv(`kv:${OWN_APP}:cart`);

        await dispatchKv(['cart']);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(Object.keys(sent[0].envelope.event).sort()).toEqual([
            'id',
            'key',
            'op',
            'self',
            'seq',
            'subject',
            'ts',
            'viaWorker',
        ]);
    });
});

describe('what a kv dispatch costs', () => {
    it('spends no redis command for a user with nothing subscribed', async () => {
        await dispatchKv(['cart']);
        commands = [];

        for (let i = 0; i < 5; i++) await dispatchKv(['cart']);

        expect(commands).toEqual([]);
    });

    it('spends nothing at all when the switch is off', async () => {
        const { service: off } = buildService({
            events: { enabled: false },
        } as IConfig);

        await dispatchKv(['cart'], {}, off);

        expect(commands).toEqual([]);
    });

    it('spends one command, and no store read, on an unwatched key', async () => {
        await subscribeKv(`kv:${OWN_APP}:cart`);
        await dispatchKv(['elsewhere']);
        commands = [];

        await dispatchKv(['elsewhere']);

        // One pipeline: the local membership test alongside the remote-watch
        // read, still one round trip.
        expect(commands).toEqual(['pipeline']);
        expect(sent).toEqual([]);
    });

    it('asks about a whole batch of keys in one membership test', async () => {
        await subscribeKv(`kv:${OWN_APP}:cart:*`);
        const keys = Array.from({ length: 20 }, (_, i) => `cart:${i}`);
        await dispatchKv(keys);
        commands = [];

        await dispatchKv(keys);

        expect(commands).toEqual(['pipeline', 'pipeline']);
    });
});

describe('the cross-app kv gate', () => {
    const grantRead = (app: string) => grants.add(`app-data:${app}:kv:read`);

    const crossAppService = () =>
        buildService({
            events: { enabled: true, crossAppKv: true },
        } as IConfig);

    it('is off unless the config turns it on', () => {
        expect(service.crossAppKvEnabled).toBe(false);
        expect(crossAppService().service.crossAppKvEnabled).toBe(true);
    });

    it('refuses a cross-app subject with a stable code while off', async () => {
        await expect(subscribeKv(`kv:${OTHER_APP}:cart`)).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) &&
                err.legacyCode === 'events_cross_app_disabled',
        );
    });

    it('asks nothing at all for the app`s own namespace', async () => {
        ({ service, sent, delivered } = {
            ...crossAppService(),
            delivered: [],
        } as never);
        vi.useFakeTimers();

        await subscribeKv(`kv:${OWN_APP}:cart`);
        await dispatchKv(['cart']);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(1);
        expect(permissionChecks).toEqual([]);
    });

    it('asks nothing for a user acting on their own data', async () => {
        ({ service, sent } = crossAppService());
        vi.useFakeTimers();

        await subscribeKv(`kv:${OTHER_APP}:cart`, actorFor());
        await dispatchKv(['cart'], { appUid: OTHER_APP });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(1);
        expect(permissionChecks).toEqual([]);
    });

    it('delivers to an app the user granted', async () => {
        ({ service, sent } = crossAppService());
        grantRead(OTHER_APP);
        vi.useFakeTimers();

        await subscribeKv(`kv:${OTHER_APP}:cart`);
        await dispatchKv(['cart'], { appUid: OTHER_APP });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(1);
        expect(permissionChecks).toContain(`app-data:${OTHER_APP}:kv:read`);
    });

    it('refuses an app the user never granted', async () => {
        ({ service } = crossAppService());

        await expect(subscribeKv(`kv:${OTHER_APP}:cart`)).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) && err.legacyCode === 'forbidden',
        );
    });

    it('answers an app that is not there as absent', async () => {
        ({ service } = crossAppService());
        grantRead('app-gone');
        apps.set('app-gone', null);

        await expect(subscribeKv('kv:app-gone:cart')).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) && err.legacyCode === 'subject_does_not_exist',
        );
    });

    it('refuses an app that opted out of sharing', async () => {
        ({ service } = crossAppService());
        grantRead(OTHER_APP);
        apps.set(OTHER_APP, {
            uid: OTHER_APP,
            id: 1,
            metadata: { share_app_data: false },
        });

        await expect(subscribeKv(`kv:${OTHER_APP}:cart`)).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) && err.legacyCode === 'forbidden',
        );
    });

    it('shares an app with no metadata at all — sharing is opt-out', async () => {
        ({ service } = crossAppService());
        grantRead(OTHER_APP);
        apps.set(OTHER_APP, { uid: OTHER_APP, id: 1 });

        await expect(
            subscribeKv(`kv:${OTHER_APP}:cart`),
        ).resolves.toMatchObject({ anchor: { uid: OTHER_APP } });
    });

    it('stops delivering the moment the grant goes', async () => {
        ({ service, sent } = crossAppService());
        grantRead(OTHER_APP);
        vi.useFakeTimers();
        await subscribeKv(`kv:${OTHER_APP}:cart`);

        grants.clear();
        await dispatchKv(['cart'], { appUid: OTHER_APP });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toEqual([]);
    });

    it('stops delivering the moment the target stops sharing', async () => {
        ({ service, sent } = crossAppService());
        grantRead(OTHER_APP);
        vi.useFakeTimers();
        await subscribeKv(`kv:${OTHER_APP}:cart`);

        // Nothing bumps the permission generation here, which is why the KV
        // re-check does not lean on the cross-event cache.
        apps.set(OTHER_APP, {
            uid: OTHER_APP,
            id: 1,
            metadata: { share_app_data: false },
        });
        await dispatchKv(['cart'], { appUid: OTHER_APP });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toEqual([]);
    });

    it('withholds a private key from a granted cross-app row', async () => {
        ({ service, sent } = crossAppService());
        grantRead(OTHER_APP);
        vi.useFakeTimers();
        await subscribeKv(`kv:${OTHER_APP}:cart`);
        permissionChecks.length = 0;

        await dispatchKv(['cart'], {
            appUid: OTHER_APP,
            noShareKeys: ['cart'],
        });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toEqual([]);
        expect(permissionChecks).toEqual([]);
    });

    it('withholds only the private key from a mixed batch', async () => {
        ({ service, sent } = crossAppService());
        grantRead(OTHER_APP);
        vi.useFakeTimers();
        await subscribeKv(`kv:${OTHER_APP}:cart:*`);

        await dispatchKv(['cart:a', 'cart:b'], {
            appUid: OTHER_APP,
            noShareKeys: ['cart:a'],
        });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(1);
        expect(sent[0].envelope.event).toMatchObject({ key: 'cart:b' });
    });

    it('still delivers a private key to the app`s own namespace', async () => {
        ({ service, sent } = crossAppService());
        vi.useFakeTimers();
        const asking = (
            await service.subscribe(appActorFor(OWN_APP), socketId, {
                subject: `kv:${OWN_APP}:cart`,
                includeValue: true,
            })
        ).sub;

        await dispatchKv(['cart'], {
            noShareKeys: ['cart'],
            values: ['secret'],
        });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(1);
        expect(sent[0].envelope.subId).toBe(asking.subId);
        expect(sent[0].envelope.event).toMatchObject({
            key: 'cart',
            value: 'secret',
        });
    });

    it('still delivers a private key to a user acting on their own data', async () => {
        ({ service, sent } = crossAppService());
        vi.useFakeTimers();
        await subscribeKv(`kv:${OTHER_APP}:cart`, actorFor());

        await dispatchKv(['cart'], {
            appUid: OTHER_APP,
            noShareKeys: ['cart'],
        });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(1);
    });

    it('leaks no extra field onto the wire for a private key', async () => {
        ({ service, sent } = crossAppService());
        vi.useFakeTimers();
        await subscribeKv(`kv:${OWN_APP}:cart`);

        await dispatchKv(['cart'], { noShareKeys: ['cart'] });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(Object.keys(sent[0].envelope.event).sort()).toEqual([
            'id',
            'key',
            'op',
            'self',
            'seq',
            'subject',
            'ts',
            'viaWorker',
        ]);
    });

    it('withholds a private key a peer forwarded from a cross-app session row', async () => {
        ({ service, sent } = crossAppService());
        grantRead(OTHER_APP);
        vi.useFakeTimers();
        await subscribeKv(`kv:${OTHER_APP}:cart`);

        const item: ForwardEvent = {
            kind: 'event',
            family: 'kv',
            ownerUserId: userId,
            actingUserId: userId,
            id: 'ev-remote-private',
            ts: 1_700_000_000,
            sessionOnly: true,
            hop: 1,
            kv: {
                userUuid: `user-${userId}`,
                appUid: OTHER_APP,
                kvKey: 'cart',
                op: 'set',
                value: 'secret',
                noShare: true,
            },
        };
        await service.dispatchForwarded(item);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toEqual([]);
    });

    it('sends no value to a peer whose rows did not ask for one', async () => {
        await store.noteRemoteWatch(
            userId,
            kvAnchorToken(`user-${userId}`, OWN_APP, 'cart'),
            'east',
            'add',
        );

        await dispatchKv(['cart'], { values: [{ items: 3 }] });

        expect(forwarded).toHaveLength(1);
        expect(forwarded[0].regions).toEqual(['east']);
        expect(forwarded[0].item.kv).not.toHaveProperty('value');
    });

    it('sends the value only to the peers whose rows asked for it', async () => {
        const token = kvAnchorToken(`user-${userId}`, OWN_APP, 'cart');
        for (const region of ['east', 'south'])
            await store.noteRemoteWatch(userId, token, region, 'add');
        await store.noteRemoteWatch(
            userId,
            valueWatchToken(token),
            'east',
            'add',
        );

        await dispatchKv(['cart'], { values: [{ items: 3 }] });

        const to = (region: string) =>
            forwarded.find((call) => call.regions.includes(region));
        expect(forwarded).toHaveLength(2);
        expect(to('east')?.regions).toEqual(['east']);
        expect(to('east')?.item.kv).toMatchObject({ value: { items: 3 } });
        expect(to('south')?.item.kv).not.toHaveProperty('value');
    });

    it('marks a private key on the way to a peer region', async () => {
        vi.useFakeTimers();
        // A remote watcher is what makes `dispatchKv` forward at all.
        await store.noteRemoteWatch(
            userId,
            kvAnchorToken(`user-${userId}`, OWN_APP, 'cart'),
            'other-region',
            'add',
        );

        await dispatchKv(['cart'], { noShareKeys: ['cart'] });

        expect(forwarded).toHaveLength(1);
        expect(forwarded[0].item.kv).toMatchObject({ noShare: true });
    });
});

describe('cross-user kv handles', () => {
    const PREFIX = 'workspace:abc:';
    let handle: string;
    let guestId: number;
    let permission: string;

    const handleService = () =>
        buildService({
            events: { enabled: true, kvHandles: true },
        } as IConfig);

    /** A live handle over the dispatching user's namespace, held by a guest. */
    const mintHandle = (
        overrides: Partial<KvShareHandle> = {},
    ): KvShareHandle => {
        const row: KvShareHandle = {
            handle,
            ownerUserId: userId,
            granteeUserId: guestId,
            appUid: OWN_APP,
            keyPrefix: PREFIX,
            permission,
            label: null,
            notify: false,
            createdAt: 0,
            revokedAt: null,
            revokedBy: null,
            ...overrides,
        };
        handles.set(row.handle, row);
        return row;
    };

    const subscribeAsGuest = (subject: string, on = service) =>
        on.subscribe(actorFor(guestId), socketId, { subject });

    beforeEach(() => {
        handle = `kvh-${userId}`;
        guestId = userId + 500;
        permission = kvSharePermission(`user-${userId}`, OWN_APP, PREFIX);
        ({ service, sent, delivered } = {
            ...handleService(),
            delivered: [],
        } as never);
        grants.add(permission);
    });

    it('is off unless the config turns it on', async () => {
        mintHandle();
        const { service: off } = buildService({
            events: { enabled: true },
        } as IConfig);
        expect(off.kvHandlesEnabled).toBe(false);
        expect(service.kvHandlesEnabled).toBe(true);

        await expect(subscribeAsGuest(`kv:${handle}:*`, off)).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) &&
                err.legacyCode === 'events_kv_handles_disabled',
        );
    });

    it('anchors where the owner`s own equivalent subject would', async () => {
        mintHandle();
        const guest = (await subscribeAsGuest(`kv:${handle}:*`)).sub;
        const owner = await subscribeKv(`kv:${OWN_APP}:${PREFIX}*`);

        // The socket set is keyed by the holder, and these two are different
        // people watching one anchor.
        const [guestRow] = await store.listForSocket(guestId, socketId);
        const [ownerRow] = await store.listForSocket(userId, socketId);
        expect(guestRow?.subId).toBe(guest.subId);
        expect(ownerRow?.subId).toBe(owner.subId);

        expect(guestRow?.token).toBe(ownerRow?.token);
        expect(guestRow?.token).toBe(
            kvAnchorToken(`user-${userId}`, OWN_APP, PREFIX),
        );
        // Keyed on the owner, because that is all a write knows about itself.
        expect(guestRow?.ownerUserId).toBe(userId);
        expect(guestRow?.holderUserId).toBe(guestId);
    });

    it('never hands the grantee the owner`s identity', async () => {
        mintHandle();
        const { sub } = await subscribeAsGuest(`kv:${handle}:messages:*`);

        const wire = JSON.stringify(sub);
        expect(sub.subject).toBe(`kv:${handle}:messages:*`);
        expect(wire).not.toContain(`user-${userId}`);
        expect(wire).not.toContain(`u${userId}`);
    });

    /** The handle at `read`, the lowest level that carries values. */
    const mintReadHandle = () =>
        mintHandle({
            permission: kvSharePermission(
                `user-${userId}`,
                OWN_APP,
                PREFIX,
                'read',
            ),
        });

    it('hands a guest the value when it asked, keyed relative to the handle', async () => {
        mintReadHandle();
        vi.useFakeTimers();
        const asking = (
            await service.subscribe(actorFor(guestId), socketId, {
                subject: `kv:${handle}:*`,
                includeValue: true,
            })
        ).sub;
        const silent = (await subscribeAsGuest(`kv:${handle}:*`)).sub;
        expect(asking.includeValue).toBe(true);

        await dispatchKv([`${PREFIX}title`], { values: ['hello'] });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        const byId = new Map(
            sent.map((one) => [one.envelope.subId, one.envelope.event]),
        );
        expect(byId.get(asking.subId)).toMatchObject({
            subject: `kv:${handle}:title`,
            key: 'title',
            value: 'hello',
        });
        expect(byId.get(silent.subId)).not.toHaveProperty('value');
    });

    it('holds the value back from a guest whose share is at watch', async () => {
        mintHandle();
        vi.useFakeTimers();
        const { sub } = await service.subscribe(actorFor(guestId), socketId, {
            subject: `kv:${handle}:*`,
            includeValue: true,
        });

        await dispatchKv([`${PREFIX}title`], { values: ['hello'] });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(1);
        expect(sent[0].envelope.subId).toBe(sub.subId);
        expect(sent[0].envelope.event).toMatchObject({ key: 'title' });
        expect(sent[0].envelope.event).not.toHaveProperty('value');
    });

    it('delivers every key under the granted region', async () => {
        mintHandle();
        vi.useFakeTimers();
        const { sub } = await subscribeAsGuest(`kv:${handle}:*`);

        await dispatchKv([`${PREFIX}messages:1`, `${PREFIX}title`]);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent.map((out) => out.envelope.subId)).toEqual([
            sub.subId,
            sub.subId,
        ]);
        // The write was the owner's, and the grantee is somebody else.
        expect(sent[0].envelope.event).toMatchObject({ self: false });
    });

    it('withholds a private key from the grantee, value and all', async () => {
        mintReadHandle();
        vi.useFakeTimers();
        const { sub } = await service.subscribe(actorFor(guestId), socketId, {
            subject: `kv:${handle}:*`,
            includeValue: true,
        });

        await dispatchKv([`${PREFIX}token`, `${PREFIX}title`], {
            noShareKeys: [`${PREFIX}token`],
            values: ['secret', 'hello'],
        });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toHaveLength(1);
        expect(sent[0].envelope.subId).toBe(sub.subId);
        expect(sent[0].envelope.event).toMatchObject({
            key: 'title',
            value: 'hello',
        });
        expect(JSON.stringify(sent)).not.toContain('secret');
    });

    it('withholds a private key from a grantee running as the namespace app', async () => {
        mintHandle();
        vi.useFakeTimers();
        await service.subscribe(appActorFor(OWN_APP, guestId), socketId, {
            subject: `kv:${handle}:*`,
            includeValue: true,
        });

        await dispatchKv([`${PREFIX}token`], {
            noShareKeys: [`${PREFIX}token`],
            values: ['secret'],
        });
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toEqual([]);
    });

    it('leaves a key outside the granted region alone', async () => {
        mintHandle();
        vi.useFakeTimers();
        await subscribeAsGuest(`kv:${handle}:*`);

        await dispatchKv(['workspace:other:messages:1']);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toEqual([]);
    });

    it('narrows to a sub-region under the handle', async () => {
        mintHandle();
        vi.useFakeTimers();
        await subscribeAsGuest(`kv:${handle}:messages:*`);

        await dispatchKv([`${PREFIX}title`]);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);
        expect(sent).toEqual([]);

        await dispatchKv([`${PREFIX}messages:1`]);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);
        expect(sent).toHaveLength(1);
    });

    it('asks once per subscription however many events arrive', async () => {
        mintHandle();
        vi.useFakeTimers();
        await subscribeAsGuest(`kv:${handle}:*`);
        permissionChecks.length = 0;

        for (let i = 0; i < 5; i++) {
            await dispatchKv([`${PREFIX}messages:${i}`]);
            await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);
        }

        expect(sent).toHaveLength(5);
        // The handle is the granted root, so nothing under it can vary the
        // answer — one evaluation covers the lot until a generation moves.
        expect(
            permissionChecks.filter((asked) => asked === permission),
        ).toEqual([permission]);
    });

    it('stops delivering when the grant is gone', async () => {
        mintHandle();
        vi.useFakeTimers();
        await subscribeAsGuest(`kv:${handle}:*`);

        grants.delete(permission);
        permissionGeneration++;
        await dispatchKv([`${PREFIX}messages:1`]);
        await vi.advanceTimersByTimeAsync(EVENTS_COALESCE_WINDOW_MS + 1);

        expect(sent).toEqual([]);
    });

    it.each([
        ['an unknown handle', () => undefined],
        ['a revoked handle', () => mintHandle({ revokedAt: 1 })],
        [
            'a handle whose grant the caller does not hold',
            () => {
                mintHandle();
                grants.delete(permission);
            },
        ],
    ])('answers %s as absent', async (_case, setUp) => {
        setUp();
        await expect(subscribeAsGuest(`kv:${handle}:*`)).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) &&
                err.statusCode === 404 &&
                err.legacyCode === 'subject_does_not_exist',
        );
    });

    it('refuses a key that reads as leaving the region', async () => {
        mintHandle();
        await expect(
            subscribeAsGuest(`kv:${handle}:..:secrets`),
        ).rejects.toSatisfy(
            (err: unknown) =>
                isHttpError(err) && err.legacyCode === 'invalid_kv_handle_key',
        );
    });
});
