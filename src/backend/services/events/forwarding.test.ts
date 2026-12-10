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
 * Two deployments, one replicated table, and everything that has to hold
 * between them.
 *
 * Each has its own Redis — pending deliveries, leases and connection counts are
 * region-local by construction and nothing here replicates them — and shares
 * only the presence row, which is the whole of what one deployment tells
 * another. Peers are simulated the way the broadcast tests do it: the outbound
 * call is intercepted at the transport and handed straight to the other
 * instance, so both sides of every exchange are real code.
 */

import MockRedis from 'ioredis-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONCURRENT_SLOT_TTL_MS } from '../../core/http/middleware/rateLimit.js';
import type { Actor } from '../../core/actor.js';
import { EventSubscriptionStore } from '../../stores/events/EventSubscriptionStore.js';
import { PendingDeliveryStore } from '../../stores/events/PendingDeliveryStore.js';
import {
    PresenceStore,
    presenceItemKey,
    PRESENCE_NO_APP,
} from '../../stores/events/PresenceStore.js';
import type { DurableSubscription } from '../../stores/events/types.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import type { IConfig } from '../../types.js';
import { EventForwardService } from './EventForwardService.js';
import {
    EventsService,
    handlerSocketRoom,
    type DeliveryEnvelope,
} from './EventsService.js';
import { appSocketRoom } from '../socket/SocketService.js';
import type {
    ForwardBatch,
    ForwardDelivery,
    ForwardEvent,
} from './forwardQueue.js';
import { fsAnchorToken } from './subjects.js';
import type {
    WorkerInvocation,
    WorkerInvocationOutcome,
} from './workerSeam.js';

// A fake meter, so the forward-path counters can be asserted on without a
// real OTel pipeline: every counter this module creates records its adds
// here instead of exporting them anywhere.
const { metricCalls } = vi.hoisted(() => ({
    metricCalls: [] as Array<{
        name: string;
        value: number;
        attributes: Record<string, unknown>;
    }>,
}));
vi.mock(import('@opentelemetry/api'), async (importOriginal) => ({
    ...(await importOriginal()),
    metrics: {
        getMeter: () => ({
            createCounter: (name: string) => ({
                add: (
                    value: number,
                    attributes: Record<string, unknown> = {},
                ) => {
                    metricCalls.push({ name, value, attributes });
                },
            }),
            createHistogram: (name: string) => ({
                record: (
                    value: number,
                    attributes: Record<string, unknown> = {},
                ) => {
                    metricCalls.push({ name, value, attributes });
                },
            }),
        }),
    },
}));

// -- The replicated table --------------------------------------------
//
// One item per (pair, region) now, not one item with a `regions` map field:
// each region's own key is the only thing it ever writes, so there is
// nothing for two regions to race over. `connectedAt` doubles as that item's
// compare-and-set token — the same thing the row-wide `version` did before,
// scoped to the one region a leave or a repair ever touches.

interface StoredItem {
    connectedAt: number;
    ttl: number;
}

let table: Map<string, StoredItem>;
let tableReads: number;
let tableWrites: number;
/** Which region wrote which item, for the one-writer-per-item rule. */
let itemWrites: Array<{ region: string; key: string }>;
/** Writes the table refuses before it takes any again. */
let refusedWrites: number;

/**
 * The reserved-item path, as the key-value store exposes it. Stubbed at the
 * store boundary so both regions share one table; the real path against the
 * real table is covered by the presence integration suite.
 *
 * A region with a `replica` reads and evaluates its conditions against that
 * lagging copy instead, and a write it makes replaces the whole item — the
 * last-writer-wins resolution a replicated table applies.
 */
const kvStub = (region: Region) => {
    const view = () => region.replica ?? table;
    const write = (key: string, item: StoredItem): void => {
        if (refusedWrites > 0) {
            refusedWrites--;
            throw new Error('table refused the write');
        }
        tableWrites++;
        itemWrites.push({ region: region.name, key });
        table.set(key, item);
        region.replica?.set(key, item);
    };
    return {
        queryReservedItems: async <T extends Record<string, unknown>>(
            prefix: string,
        ): Promise<T[]> => {
            tableReads++;
            const now = Date.now() / 1000;
            const items: T[] = [];
            for (const [key, item] of view().entries()) {
                if (!key.startsWith(prefix)) continue;
                if (item.ttl && item.ttl <= now) continue;
                items.push({
                    key,
                    connectedAt: item.connectedAt,
                } as unknown as T);
            }
            return items;
        },
        putReservedItem: async (
            key: string,
            attributes: Record<string, unknown>,
        ): Promise<void> => {
            write(key, {
                connectedAt: Number(attributes.connectedAt),
                ttl: Number(attributes.ttl),
            });
        },
        retireReservedItemIf: async (
            key: string,
            _condition: string,
            conditionValues: Record<string, unknown>,
        ): Promise<boolean> => {
            const item = view().get(key);
            if (!item || item.connectedAt !== conditionValues[':expected']) {
                tableWrites++;
                return false;
            }
            // 1, not 0: a falsy ttl reads as "no expiry" everywhere else here,
            // the same convention the real store follows.
            write(key, { ...item, ttl: 1 });
            return true;
        },
        refreshReservedItem: async (
            key: string,
            set: Record<string, unknown>,
            setIfAbsent: Record<string, unknown> = {},
        ): Promise<void> => {
            write(key, {
                connectedAt: Number(
                    view().get(key)?.connectedAt ?? setIfAbsent.connectedAt,
                ),
                ttl: Number(set.ttl),
            });
        },
    };
};

// -- Regions ----------------------------------------------------------

interface Region {
    name: string;
    redis: InstanceType<typeof MockRedis.Cluster>;
    presence: PresenceStore;
    pending: PendingDeliveryStore;
    subscriptions: EventSubscriptionStore;
    forward: EventForwardService;
    events: EventsService;
    socket: {
        send: ReturnType<typeof vi.fn>;
    };
    /** Every addressed POST this region made, whether or not it arrived. */
    posts: Array<{ peerId: string; batch: ForwardBatch }>;
    /** Rooms this region terminates a socket for. */
    rooms: Set<string>;
    sent: DeliveryEnvelope[];
    /** Usage lines this region wrote, by the holder they were billed to. */
    metered: Array<{ userId: number | undefined; usageType: string }>;
    invoked: WorkerInvocation[];
    alarms: ReturnType<typeof vi.fn>;
    /** Peers whose POSTs never come back — a timeout, not a refusal. */
    unreachable: Set<string>;
    failNext: Map<string, number>;
    handlers: Map<string, (key: string, data: unknown, meta: unknown) => void>;
    /** `outer.*` emits held here instead of reaching peers, when `deferBus`. */
    busQueue: Array<{ key: string; data: unknown; meta: object }>;
    deferBus: boolean;
    /** This region's lagging copy of the table, when a test gives it one. */
    replica?: Map<string, StoredItem>;
    /**
     * Runs once this region has answered a batch, before the sender reads the
     * reply.
     */
    afterReceive?: () => Promise<void>;
}

let regions: Map<string, Region>;
let seq = 0;
let userId = 0;
let rows: Map<string, DurableSubscription>;
let workerOutcome: WorkerInvocationOutcome;

const anchorUid = () => `docs-${seq}`;
const anchorPath = () => `/u${userId}/Documents`;
const ancestors = () => [{ uid: anchorUid(), path: anchorPath() }];

const entry = (over: Partial<FSEntry> = {}): FSEntry =>
    ({
        uid: `file-${seq}`,
        uuid: `file-${seq}`,
        path: `${anchorPath()}/notes.txt`,
        userId,
        isDir: false,
        ...over,
    }) as FSEntry;

/** An app whose rows run a handler in its events worker. */
const APP_UID = 'app-forwarded';

const actorFor = (
    appUid: string | null = null,
    holderUserId: number = userId,
): Actor =>
    ({
        user: {
            id: holderUserId,
            uuid: `user-${holderUserId}`,
            username: `u${holderUserId}`,
        },
        effectiveApp: appUid ? { uid: appUid } : null,
        app: appUid ? { uid: appUid } : null,
    }) as unknown as Actor;

const durableRow = (
    over: Partial<DurableSubscription> = {},
): DurableSubscription => ({
    durable: true,
    subId: `sub-${seq}-${over.subId ?? 'one'}`,
    holderUserId: userId,
    ownerUserId: userId,
    subject: `fs:${anchorPath()}`,
    token: fsAnchorToken(anchorUid()),
    anchorUid: anchorUid(),
    anchorPath: anchorPath(),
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
    createdAt: Math.floor(Date.now() / 1000),
    ...over,
});

const makeRegion = (
    name: string,
    peers: string[],
    config: Partial<IConfig> = {},
    options: { deferBus?: boolean } = {},
): Region => {
    // A keyspace per region, because that is what a region is here: leases,
    // pending queues and connection counts are local by construction, and a
    // test that quietly shared them would prove the opposite of the claim.
    const redis = new MockRedis.Cluster(['redis://localhost:6379'], {
        redisOptions: { keyPrefix: `${name}-${seq}:` },
    });
    const region: Region = {
        name,
        redis,
        posts: [],
        rooms: new Set(),
        sent: [],
        metered: [],
        invoked: [],
        alarms: vi.fn(),
        unreachable: new Set(),
        failNext: new Map(),
        handlers: new Map(),
        busQueue: [],
        deferBus: options.deferBus === true,
    } as unknown as Region;

    const fullConfig = {
        events: { enabled: true },
        ...config,
    } as IConfig;

    const clients = {
        redis,
        alarm: { create: region.alarms },
        event: {
            on: (key: string, handler: unknown) => {
                region.handlers.set(
                    key,
                    handler as (
                        key: string,
                        data: unknown,
                        meta: unknown,
                    ) => void,
                );
            },
            // The broadcast channel, simulated: an `outer.*` emit reaches every
            // peer tagged `from_outside`, and never its own emitter — unless
            // `deferBus` holds it for `flushBus` to deliver later, the way the
            // real ~2 s batch delays it behind the addressed channel.
            emit: (key: string, data: unknown, meta: object) => {
                if (region.deferBus) {
                    region.busQueue.push({ key, data, meta });
                    return;
                }
                for (const other of regions.values()) {
                    if (other === region) continue;
                    other.handlers.get(key)?.(key, data, {
                        ...meta,
                        from_outside: true,
                    });
                }
            },
        },
    } as never;

    const presence = new PresenceStore(fullConfig, clients, {
        kv: kvStub(region),
    } as never);
    const pending = new PendingDeliveryStore(fullConfig, clients, {} as never);
    const subscriptions = new EventSubscriptionStore(
        fullConfig,
        clients,
        {} as never,
    );

    const socket = {
        has: (spec: { room?: string | number; socket?: string }) =>
            region.rooms.has(String(spec.room ?? spec.socket ?? '')),
        send: vi.fn(async (_spec: unknown, _key: string, data: unknown) => {
            region.sent.push(data as DeliveryEnvelope);
        }),
    };
    region.socket = socket;

    const broadcast = {
        get regionId() {
            return name;
        },
        get addressablePeers() {
            return peers;
        },
        postToPeer: async (peerId: string, _path: string, payload: unknown) => {
            const batch = payload as ForwardBatch;
            region.posts.push({ peerId, batch });
            const failures = region.failNext.get(peerId) ?? 0;
            if (failures > 0) region.failNext.set(peerId, failures - 1);
            if (region.unreachable.has(peerId) || failures > 0)
                throw new Error('peer did not answer');
            const target = regions.get(peerId);
            if (!target) throw new Error(`no such peer ${peerId}`);
            // The controller passes the peer the signature proved, not the
            // one the body names.
            const reply = await target.forward.receive(batch, name);
            await target.afterReceive?.();
            return reply;
        },
    };

    const services: Record<string, unknown> = {
        broadcast,
        socket,
        acl: {
            check: async () => true,
            getSafeAclError: async () => ({
                status: 404,
                message: 'Subject does not exist',
                fields: { code: 'subject_does_not_exist' },
            }),
        },
        notification: { notify: vi.fn(), deliverOverSocket: vi.fn() },
        metering: {
            bufferIncrementUsages: (
                actor: Actor,
                usages: Array<{ usageType: string }>,
            ) => {
                for (const usage of usages)
                    region.metered.push({
                        userId: actor.user?.id,
                        usageType: usage.usageType,
                    });
            },
            hasAnyUsageCached: async () => true,
        },
    };

    const stores = {
        kv: kvStub(region),
        presence,
        pendingDelivery: pending,
        eventSubscription: subscriptions,
        durableSubscription: {
            // A real rebuild off the shared `rows` table, not a stub that
            // always answers "already warm" — item 13's tests need a region
            // that actually goes cold and rebuilds from what another region
            // wrote.
            warmRegion: async (ownerUserId: number) => {
                const owned = [...rows.values()].filter(
                    (row) => row.ownerUserId === ownerUserId,
                );
                await subscriptions.rebuildDurable(ownerUserId, owned);
                return true;
            },
            getBySubId: async (subId: string) => rows.get(subId) ?? null,
            remove: async (row: DurableSubscription) => {
                rows.delete(row.subId);
                return { userId: row.holderUserId, generation: 1 };
            },
            suspend: async () => [{ userId, generation: 1 }],
            // Enough of the real store's write-through contract for
            // `subscribeDurable` to run against this harness: land the row in
            // the shared table and this region's cache, then bump.
            create: async (
                input: Record<string, unknown>,
            ): Promise<{
                row: DurableSubscription;
                bump: { userId: number; generation: number };
                reaped: [];
            }> => {
                const row = durableRow({
                    holderUserId: input.holderUserId as number,
                    ownerUserId: input.ownerUserId as number,
                    subject: input.subject as string,
                    token: input.token as string,
                    anchorUid: input.anchorUid as string,
                    anchorPath: input.anchorPath as string,
                    match: (input.match as string | null) ?? null,
                    op: (input.op as DurableSubscription['op']) ?? null,
                    appUid: (input.appUid as string | null) ?? null,
                    delivery: input.delivery as DurableSubscription['delivery'],
                    handlerName: (input.handlerName as string | null) ?? null,
                    context: (input.context as string | null) ?? null,
                    permission:
                        input.permission as DurableSubscription['permission'],
                    expiresAt: (input.expiresAt as number | null) ?? null,
                });
                rows.set(row.subId, row);
                await subscriptions.cacheDurable([row]);
                return {
                    row,
                    bump: {
                        userId: row.ownerUserId,
                        generation: await subscriptions.bumpGeneration(
                            row.ownerUserId,
                        ),
                    },
                    reaped: [],
                };
            },
        },
        fsEntry: {
            getEntryByUuid: async (uid: string) =>
                uid === anchorUid()
                    ? entry({ uid: anchorUid(), isDir: true })
                    : null,
            getEntryByPath: async () => null,
            getEntryById: async () => null,
            getAncestorChain: async () => ancestors(),
        },
        user: { getById: async (id: number) => ({ id, uuid: `user-${id}` }) },
        app: { getByUid: async (uid: string) => ({ uid, id: 1 }) },
        permission: { getCacheGeneration: async () => 1 },
    } as never;

    region.presence = presence;
    region.pending = pending;
    region.subscriptions = subscriptions;
    region.forward = new EventForwardService(
        fullConfig,
        clients,
        stores,
        services as never,
    );
    region.events = new EventsService(
        fullConfig,
        clients,
        stores,
        services as never,
    );
    services.eventForward = region.forward;
    services.events = region.events;

    region.events.worker = {
        invoke: async (invocation: WorkerInvocation) => {
            region.invoked.push(invocation);
            return { outcome: workerOutcome };
        },
    };
    region.forward.onServerStart();
    // The one listener `EventsService.onServerStart()` registers that these
    // tests need — the webhook backstop for a durable generation bump. The
    // rest of it (kv.mutated, permission wiring, sweep timers) is out of
    // scope here, and `services.permission` is not stubbed to support it.
    clients.event.on('outer.pubsub.events.generationBumped', ((
        _key: string,
        data: unknown,
        meta: unknown,
    ) => {
        if (!(meta as { from_outside?: boolean })?.from_outside) return;
        const { userId: bumpedUserId, durable } = (data ?? {}) as {
            userId?: number;
            durable?: boolean;
        };
        if (typeof bumpedUserId === 'number')
            region.events.invalidateUser(bumpedUserId, {
                rebuild: durable === true,
            });
    }) as (...args: never[]) => void);
    regions.set(name, region);
    return region;
};

// -- Helpers ----------------------------------------------------------

/** Reconstructs a pair's row from its per-region items, the way `read()` does. */
const rowFor = (
    appUid: string = PRESENCE_NO_APP,
): { regions: Record<string, number> } => {
    const prefix = presenceItemKey(`user-${userId}`, appUid, '');
    const now = Date.now() / 1000;
    const regions: Record<string, number> = {};
    for (const [key, item] of table.entries()) {
        if (!key.startsWith(prefix)) continue;
        if (item.ttl && item.ttl <= now) continue;
        regions[key.slice(prefix.length)] = item.connectedAt;
    }
    return { regions };
};

const register = async (
    region: Region,
    over: Partial<DurableSubscription> = {},
): Promise<DurableSubscription> => {
    const row = durableRow(over);
    rows.set(row.subId, row);
    await region.subscriptions.cacheDurable([row]);
    region.events.invalidateUser(userId);
    return row;
};

const dispatch = (region: Region, node = entry()): Promise<void> =>
    region.events.dispatchFs('fs.write.file', node, {
        actingUserId: userId,
        ancestors: async () => ancestors(),
    });

/**
 * A session (`onLocal`) row on the shared anchor, through the real subscribe
 * path.
 */
const subscribeSession = async (
    region: Region,
    opts: {
        holderUserId?: number;
        socketId?: string;
        appUid?: string | null;
    } = {},
): Promise<{ subId: string; socketId: string }> => {
    const socketId = opts.socketId ?? `socket-${seq}`;
    const { sub } = await region.events.subscribe(
        actorFor(opts.appUid ?? null, opts.holderUserId ?? userId),
        socketId,
        { subject: `fs:${anchorUid()}` },
    );
    return { subId: sub.subId, socketId };
};

const unsubscribeSession = (
    region: Region,
    subId: string,
    socketId: string,
    holderUserId = userId,
): Promise<void> =>
    region.events.unsubscribe(actorFor(null, holderUserId), socketId, {
        subId,
    });

/** Deliver whatever `outer.*` emits a `deferBus` region is holding. */
const flushBus = (region: Region): void => {
    const queued = region.busQueue;
    region.busQueue = [];
    for (const { key, data, meta } of queued)
        for (const other of regions.values()) {
            if (other === region) continue;
            other.handlers.get(key)?.(key, data, {
                ...meta,
                from_outside: true,
            });
        }
};

const posted = (region: Region, count = 1): Promise<void> =>
    vi.waitFor(
        () => expect(region.posts.length).toBeGreaterThanOrEqual(count),
        {
            timeout: 3_000,
            interval: 10,
        },
    );

const arrived = (region: Region, count = 1): Promise<void> =>
    vi.waitFor(() => expect(region.sent.length).toBeGreaterThanOrEqual(count), {
        timeout: 3_000,
        interval: 10,
    });

const quiet = (ms = 150): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

/** Move the clock past a lease without waiting out its window. */
const jump = (ms: number): void => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + ms);
};

const deliveriesIn = (region: Region): ForwardDelivery[] =>
    region.posts.flatMap((post) =>
        post.batch.items.filter(
            (item): item is ForwardDelivery => item.kind === 'delivery',
        ),
    );

beforeEach(() => {
    seq++;
    userId = 9000 + seq;
    table = new Map();
    tableReads = 0;
    tableWrites = 0;
    itemWrites = [];
    refusedWrites = 0;
    regions = new Map();
    rows = new Map();
    workerOutcome = 'deferred';
    metricCalls.length = 0;
    EventForwardService.LEAVE_DELAY_MIN_MS = 60;
    EventForwardService.LEAVE_DELAY_MAX_MS = 60;
});

afterEach(async () => {
    for (const region of regions.values())
        await region.forward.onServerPrepareShutdown();
    vi.useRealTimers();
});

// -- Presence transitions ---------------------------------------------

describe('what a connection writes', () => {
    it('writes once for the first, and nothing for the reconnects after it', async () => {
        const west = makeRegion('west', ['east']);
        makeRegion('east', ['west']);

        for (let i = 0; i < 5; i++)
            await west.forward.noteConnect(actorFor(), `tab-${i}`);

        expect(tableWrites).toBe(1);
        expect(rowFor()?.regions).toEqual({ west: expect.any(Number) });
    });

    it('writes nothing at all for a reload — a disconnect and a reconnect inside the window', async () => {
        const west = makeRegion('west', ['east']);
        makeRegion('east', ['west']);

        await west.forward.noteConnect(actorFor(), 'tab-1');
        const afterConnect = tableWrites;

        await west.forward.noteDisconnect(actorFor(), 'tab-1');
        await west.forward.noteConnect(actorFor(), 'tab-2');
        await quiet(150);

        expect(tableWrites).toBe(afterConnect);
        expect(rowFor()?.regions).toEqual({ west: expect.any(Number) });
    });

    it('takes the region out of the row once the last connection stays gone', async () => {
        const west = makeRegion('west', ['east']);
        makeRegion('east', ['west']);

        await west.forward.noteConnect(actorFor(), 'tab-1');
        await west.forward.noteDisconnect(actorFor(), 'tab-1');

        await vi.waitFor(() => expect(rowFor()?.regions).toEqual({}), {
            timeout: 2_000,
            interval: 10,
        });
    });

    it('holds the row while any connection remains', async () => {
        const west = makeRegion('west', ['east']);
        makeRegion('east', ['west']);

        await west.forward.noteConnect(actorFor(), 'tab-1');
        await west.forward.noteConnect(actorFor(), 'tab-2');
        await west.forward.noteDisconnect(actorFor(), 'tab-1');
        await quiet(150);

        expect(rowFor()?.regions).toEqual({ west: expect.any(Number) });
    });

    it('never writes on a timer — a session sits connected across many windows', async () => {
        const west = makeRegion('west', ['east']);
        makeRegion('east', ['west']);
        await west.forward.noteConnect(actorFor(), 'tab-1');
        expect(tableWrites).toBe(1);

        vi.useFakeTimers();
        // Several times over any refresh interval anyone would have chosen.
        await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
        vi.useRealTimers();

        expect(tableWrites).toBe(1);
        expect(rowFor()?.regions).toEqual({ west: expect.any(Number) });
    });

    it('skips the leaving write under a drain, where every socket goes at once', async () => {
        const west = makeRegion('west', ['east']);
        makeRegion('east', ['west']);
        await west.forward.noteConnect(actorFor(), 'tab-1');

        await west.forward.onServerPrepareShutdown();
        await west.forward.noteDisconnect(actorFor(), 'tab-1');
        await quiet(150);

        expect(tableWrites).toBe(1);
        expect(rowFor()?.regions).toEqual({ west: expect.any(Number) });
    });

    it('counts each app separately, because each has its own room', async () => {
        const west = makeRegion('west', ['east']);
        makeRegion('east', ['west']);

        await west.forward.noteConnect(actorFor('app-a'), 'tab-1');
        await west.forward.noteConnect(actorFor('app-b'), 'tab-2');

        expect(rowFor('app-a')?.regions).toEqual({ west: expect.any(Number) });
        expect(rowFor('app-b')?.regions).toEqual({ west: expect.any(Number) });
    });

    it('moves with the connection itself, not with what it subscribes to', async () => {
        const west = makeRegion('west', ['east']);
        makeRegion('east', ['west']);
        const handlers = new Map<string, () => void>();
        const socket = {
            id: 'socket-1',
            on: () => undefined,
            once: (event: string, handler: () => void) =>
                handlers.set(event, handler),
        };

        west.events.attachSocket(socket, actorFor());
        await vi.waitFor(() =>
            expect(rowFor()?.regions).toEqual({ west: expect.any(Number) }),
        );

        handlers.get('disconnect')?.();
        await vi.waitFor(() => expect(rowFor()?.regions).toEqual({}), {
            timeout: 2_000,
            interval: 10,
        });
    });

    it('takes no part in presence where nothing is configured to read it', async () => {
        const alone = makeRegion('west', []);

        await alone.forward.noteConnect(actorFor(), 'tab-1');
        await alone.forward.noteDisconnect(actorFor(), 'tab-1');
        await quiet(150);

        expect(tableWrites).toBe(0);
        expect(tableReads).toBe(0);
        expect(table.size).toBe(0);
    });

    it('writes nothing where events are switched off', async () => {
        const off = makeRegion('west', ['east'], {
            events: { enabled: false },
        } as Partial<IConfig>);

        await off.forward.noteConnect(actorFor(), 'tab-1');

        expect(tableWrites).toBe(0);
    });

    it('lets the next connection write the region in after a join the table refused', async () => {
        const east = makeRegion('east', ['west']);
        makeRegion('west', ['east']);

        refusedWrites = 1;
        await expect(
            east.forward.noteConnect(actorFor(), 'tab-1'),
        ).rejects.toThrow('table refused the write');
        expect(rowFor().regions).toEqual({});

        // A second tab for the same pair, while the first is still open.
        await east.forward.noteConnect(actorFor(), 'tab-2');

        expect(rowFor().regions).toEqual({ east: expect.any(Number) });
    });

    it('a flapping client across two nodes in one region writes at most one join per real transition', async () => {
        // Two independent service instances answering to the same region
        // name and sharing the same Redis keyspace (same name + seq, exactly
        // as `makeRegion` sets up two peers sharing one): a process-local
        // `#leaveTimers` map cannot cancel a leave scheduled by the other
        // process, which is why the region-shared pin — not that map — is
        // what has to gate the join write.
        const nodeA = makeRegion('east', ['west']);
        const nodeB = makeRegion('east', ['west']);
        makeRegion('west', ['east']);

        tableWrites = 0;
        // Connect on A, and flap to B before A's disconnect write would ever
        // land — B has no idea A scheduled anything.
        await nodeA.forward.noteConnect(actorFor(), 'tab-1');
        await nodeA.forward.noteDisconnect(actorFor(), 'tab-1');
        await nodeB.forward.noteConnect(actorFor(), 'tab-2');
        await nodeB.forward.noteDisconnect(actorFor(), 'tab-2');
        await nodeA.forward.noteConnect(actorFor(), 'tab-3');

        expect(tableWrites).toBe(1);
        expect(rowFor().regions).toEqual({ east: expect.any(Number) });
    });
});

// -- Forwarding -------------------------------------------------------

describe('a broadcast delivery', () => {
    it('makes no cross-region traffic at all when nobody is connected anywhere', async () => {
        const west = makeRegion('west', ['east']);
        makeRegion('east', ['west']);
        await register(west);

        await dispatch(west);
        await quiet(200);

        expect(west.posts).toEqual([]);
    });

    it('goes to the one region holding the socket, and only that one', async () => {
        const west = makeRegion('west', ['east', 'south']);
        const east = makeRegion('east', ['west', 'south']);
        makeRegion('south', ['west', 'east']);
        east.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');
        await register(west);

        await dispatch(west);
        await posted(west);
        await arrived(east);

        expect(west.posts).toHaveLength(1);
        expect(west.posts[0].peerId).toBe('east');
        expect(east.sent[0].event).toMatchObject({ op: 'write' });
    });

    it('stays put for a subscription tied to one connection, which is here', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        east.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');
        // A session row is addressed at the socket that made it, so another
        // region's tabs are not among its subscribers.
        await register(west, { socketId: 'socket-here', durable: undefined });

        await dispatch(west);
        await quiet(200);

        expect(west.posts).toEqual([]);
    });

    it('reaches every region a subscriber is connected in', async () => {
        const west = makeRegion('west', ['east', 'south']);
        const east = makeRegion('east', ['west', 'south']);
        const south = makeRegion('south', ['west', 'east']);
        east.rooms.add(String(userId));
        south.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');
        await south.forward.noteConnect(actorFor(), 'tab-1');
        await register(west);

        await dispatch(west);
        await posted(west, 2);

        expect(west.posts.map((post) => post.peerId).sort()).toEqual([
            'east',
            'south',
        ]);
    });

    it('carries a window of events in one request, not one request each', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        east.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');
        await register(west);

        // Distinct nodes, so nothing is coalesced away upstream.
        for (let i = 0; i < 6; i++)
            await dispatch(
                west,
                entry({ uid: `file-${i}`, path: `${anchorPath()}/n${i}.txt` }),
            );
        await posted(west);
        await quiet(200);

        expect(west.posts).toHaveLength(1);
        expect(west.posts[0].batch.items).toHaveLength(6);
    });

    it('reads presence once and then answers from what it already knows', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        east.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');
        await register(west);

        tableReads = 0;
        for (let i = 0; i < 8; i++)
            await dispatch(
                west,
                entry({ uid: `file-${i}`, path: `${anchorPath()}/n${i}.txt` }),
            );
        await posted(west);
        await quiet(200);

        expect(tableReads).toBe(1);
    });
});

describe('what a broadcast delivery bills', () => {
    /** Past the coalescing window, with the send and its meter settled. */
    const flushed = async (region: Region): Promise<void> => {
        await arrived(region);
        await quiet(100);
    };

    it('bills nothing when no connection anywhere could take it', async () => {
        const west = makeRegion('west', ['east']);
        makeRegion('east', ['west']);
        await register(west);

        await dispatch(west);
        await flushed(west);

        expect(west.sent).toHaveLength(1);
        expect(west.metered).toEqual([]);
    });

    it('bills one a connection on another node of this region takes', async () => {
        const west = makeRegion('west', ['east']);
        makeRegion('east', ['west']);
        // Counted for the region, but not on the node that sends.
        await west.forward.noteConnect(actorFor(), 'tab-1');
        await register(west);

        await dispatch(west);
        await flushed(west);

        expect(west.metered).toEqual([
            { userId, usageType: 'events:delivery:broadcast' },
        ]);
    });

    it('bills one only another region holds the socket for, once, where it was sent', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        east.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');
        await register(west);

        await dispatch(west);
        await flushed(west);
        await arrived(east);

        expect(west.metered).toHaveLength(1);
        expect(east.metered).toEqual([]);
    });

    it('bills nothing for a session row whose connection is gone', async () => {
        const west = makeRegion('west', ['east']);
        makeRegion('east', ['west']);
        await subscribeSession(west);

        await dispatch(west);
        await flushed(west);

        expect(west.metered).toEqual([]);
    });

    it('bills a session row while its connection is still here', async () => {
        const west = makeRegion('west', ['east']);
        makeRegion('east', ['west']);
        const { socketId } = await subscribeSession(west);
        west.rooms.add(socketId);

        await dispatch(west);
        await flushed(west);

        expect(west.metered).toHaveLength(1);
    });

    it('bills as it always has where nothing counts connections', async () => {
        const alone = makeRegion('west', []);
        await register(alone);

        await dispatch(alone);
        await flushed(alone);

        expect(alone.metered).toHaveLength(1);
    });
});

describe('a delivery the worker takes', () => {
    it('carries the mark through a forwarded delivery, to the socket', async () => {
        const east = makeRegion('east', ['west']);

        await east.events.deliverForwarded({
            kind: 'delivery',
            userId,
            appUid: null,
            subId: 'sub-marked',
            event: {
                id: 'e-marked',
                subject: anchorPath(),
                op: 'write',
                uid: 'node-1',
                path: `${anchorPath()}/notes.txt`,
                self: true,
                seq: 0,
                ts: 1,
            },
            skipHandler: true,
        });

        expect(east.sent[0]).toMatchObject({
            subId: 'sub-marked',
            skipHandler: true,
        });
    });

    it('fans an unmarked copy out while the worker also runs it', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        east.rooms.add(appSocketRoom(userId, APP_UID));
        await east.forward.noteConnect(actorFor(APP_UID), 'tab-1');
        await register(west, { appUid: APP_UID, handlerName: 'onWrite' });

        await dispatch(west);
        await posted(west);
        await arrived(east);

        expect(west.invoked).toHaveLength(1);
        expect(deliveriesIn(west)[0].skipHandler).toBeUndefined();
        expect(east.sent[0].skipHandler).toBeUndefined();
    });
});

// -- Lazy repair ------------------------------------------------------

describe('a row naming a region that holds nothing', () => {
    it('is corrected once, by the region it names', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        await east.forward.noteConnect(actorFor(), 'tab-1');
        // The socket goes without east ever reporting it — a node that died.
        east.rooms.clear();
        await east.presence.removeConnection(userId, PRESENCE_NO_APP, 'tab-1');
        await register(west);

        tableWrites = 0;
        await dispatch(west);
        await posted(west);

        await vi.waitFor(() => expect(rowFor()?.regions).toEqual({}), {
            timeout: 2_000,
            interval: 10,
        });
        expect(tableWrites).toBe(1);
    });

    it('is left alone when the region simply did not answer', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        await east.forward.noteConnect(actorFor(), 'tab-1');
        east.rooms.clear();
        await east.presence.removeConnection(userId, PRESENCE_NO_APP, 'tab-1');
        west.unreachable.add('east');
        await register(west);

        tableWrites = 0;
        await dispatch(west);
        await posted(west);
        await quiet(200);

        // A timeout says nothing about whether the socket is there.
        expect(tableWrites).toBe(0);
        expect(rowFor()?.regions).toEqual({ east: expect.any(Number) });
    });

    it('cannot be stormed by a busy subscription', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        await east.forward.noteConnect(actorFor(), 'tab-1');
        east.rooms.clear();
        await east.presence.removeConnection(userId, PRESENCE_NO_APP, 'tab-1');
        await register(west);

        tableWrites = 0;
        for (let i = 0; i < 10; i++) {
            await dispatch(
                west,
                entry({ uid: `file-${i}`, path: `${anchorPath()}/n${i}.txt` }),
            );
            await quiet(60);
        }
        await quiet(200);

        expect(tableWrites).toBe(1);
    });

    it('re-joins once its pin is released — a dead node recovers on its next connect', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        await east.forward.noteConnect(actorFor(), 'tab-1');
        const original = rowFor().regions.east;
        // The socket goes without east ever reporting it — a node that died
        // holding the join pin along with the row entry.
        east.rooms.clear();
        await east.presence.removeConnection(userId, PRESENCE_NO_APP, 'tab-1');
        await register(west);

        // West's forward reaches east, which retires its own item and
        // releases its pin along with it.
        await dispatch(west);
        await posted(west);
        await vi.waitFor(() => expect(rowFor().regions).toEqual({}));

        // East reconnects for real. With the pin released this is a fresh
        // join, not a skip: the pair is visible again without waiting for a
        // disconnect/reconnect cycle of its own to notice.
        east.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');

        expect(rowFor().regions.east).toEqual(expect.any(Number));
        expect(rowFor().regions.east).not.toBe(original);
    });

    it('is never written by the region forwarding to it, whose replica may be stale', async () => {
        const west = makeRegion('west', ['east']);
        // East's presence bump reaches west after its reply does, as it would
        // over the real channels.
        const east = makeRegion('east', ['west'], {}, { deferBus: true });
        await east.forward.noteConnect(actorFor(), 'tab-1');
        // East's sockets went without it ever reporting them.
        east.rooms.clear();
        await east.presence.removeConnection(userId, PRESENCE_NO_APP, 'tab-1');
        await register(west);

        // West's copy of the table stops at this point, and a socket arrives
        // in east as soon as east has answered west's forward.
        west.replica = new Map(table);
        east.afterReceive = async () => {
            east.afterReceive = undefined;
            east.rooms.add(String(userId));
            await east.forward.noteConnect(actorFor(), 'tab-2');
        };

        await dispatch(west);
        await posted(west);
        await quiet(200);

        expect(rowFor().regions.east).toEqual(expect.any(Number));
        expect(
            itemWrites.filter(
                (write) => !write.key.endsWith(`#${write.region}`),
            ),
        ).toEqual([]);
    });

    it('keeps a region whose socket arrives on another node while it checks', async () => {
        const west = makeRegion('west', ['east']);
        const eastA = makeRegion('east', ['west']);
        await eastA.forward.noteConnect(actorFor(), 'tab-1');
        eastA.rooms.clear();
        await eastA.presence.removeConnection(userId, PRESENCE_NO_APP, 'tab-1');
        // West's forwards land on this node.
        const eastB = makeRegion('east', ['west']);
        await register(west);

        // A socket connects on the other node right after this one read the
        // region's count at zero.
        const holds = eastB.presence.holdsConnection.bind(eastB.presence);
        let raced = false;
        vi.spyOn(eastB.presence, 'holdsConnection').mockImplementation(
            async (id: number, app: string) => {
                const held = await holds(id, app);
                if (!held && !raced) {
                    raced = true;
                    eastA.rooms.add(String(userId));
                    await eastA.forward.noteConnect(actorFor(), 'tab-2');
                }
                return held;
            },
        );

        await dispatch(west);
        await posted(west);
        await quiet(200);

        expect(rowFor().regions.east).toEqual(expect.any(Number));
    });

    it('is not repaired away while the region holding it is still inside its own disconnect window', async () => {
        EventForwardService.LEAVE_DELAY_MIN_MS = 10_000;
        EventForwardService.LEAVE_DELAY_MAX_MS = 10_000;
        try {
            const west = makeRegion('west', ['east']);
            const east = makeRegion('east', ['west']);
            east.rooms.add(String(userId));
            await east.forward.noteConnect(actorFor(), 'tab-1');
            await register(west);

            // The socket is gone and the disconnect is in flight, but still
            // inside its window: east expects the pair back, and has not
            // written itself out of the row for it.
            east.rooms.delete(String(userId));
            await east.forward.noteDisconnect(actorFor(), 'tab-1');

            tableWrites = 0;
            await dispatch(west);
            await posted(west);
            await arrived(east);

            expect(tableWrites).toBe(0);
            expect(rowFor()?.regions).toEqual({ east: expect.any(Number) });
        } finally {
            EventForwardService.LEAVE_DELAY_MIN_MS = 60;
            EventForwardService.LEAVE_DELAY_MAX_MS = 60;
        }
    });
});

// -- Dead nodes and the grace window ----------------------------------

describe('a region whose node goes away', () => {
    it('retires its item once the only sockets holding it stopped renewing', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        await east.forward.noteConnect(actorFor(), 'tab-1');
        // The node holding it dies: no disconnect, and no renewals after.
        await register(west);

        jump(CONCURRENT_SLOT_TTL_MS + 1_000);
        expect(await east.forward.heldInRegion(userId, null)).toBe(false);

        await dispatch(west);
        await posted(west);
        await vi.waitFor(() => expect(rowFor().regions).toEqual({}), {
            timeout: 2_000,
            interval: 10,
        });
    });

    it('stays held by a node still renewing, and leaves once that node`s socket goes', async () => {
        makeRegion('west', ['east']);
        const eastA = makeRegion('east', ['west']);
        const eastB = makeRegion('east', ['west']);
        // Node A dies holding its socket; node B's keeps renewing.
        await eastA.forward.noteConnect(actorFor(), 'tab-a');
        await eastB.forward.noteConnect(actorFor(), 'tab-b');

        jump(CONCURRENT_SLOT_TTL_MS / 2);
        await eastB.forward.touchPresence(userId, PRESENCE_NO_APP, 'tab-b');
        jump(CONCURRENT_SLOT_TTL_MS / 2 + 1_000);
        expect(await eastB.forward.heldInRegion(userId, null)).toBe(true);

        await eastB.forward.noteDisconnect(actorFor(), 'tab-b');

        await vi.waitFor(() => expect(rowFor().regions).toEqual({}), {
            timeout: 2_000,
            interval: 10,
        });
    });

    it('is not retired by another node while its own leave is inside the grace window', async () => {
        EventForwardService.LEAVE_DELAY_MIN_MS = 10_000;
        EventForwardService.LEAVE_DELAY_MAX_MS = 10_000;
        const west = makeRegion('west', ['east']);
        const eastA = makeRegion('east', ['west']);
        try {
            eastA.rooms.add(String(userId));
            await eastA.forward.noteConnect(actorFor(), 'tab-1');
            // West's forwards land on this node, which holds no leave timer.
            const eastB = makeRegion('east', ['west']);
            await register(west);

            eastA.rooms.clear();
            await eastA.forward.noteDisconnect(actorFor(), 'tab-1');

            tableWrites = 0;
            await dispatch(west);
            await posted(west);
            await quiet(200);
            expect(rowFor().regions).toEqual({ east: expect.any(Number) });

            // The tab comes back on the other node inside the window.
            eastB.rooms.add(String(userId));
            await eastB.forward.noteConnect(actorFor(), 'tab-2');

            expect(tableWrites).toBe(0);
            expect(rowFor().regions).toEqual({ east: expect.any(Number) });
        } finally {
            await eastA.forward.onServerPrepareShutdown();
            EventForwardService.LEAVE_DELAY_MIN_MS = 60;
            EventForwardService.LEAVE_DELAY_MAX_MS = 60;
        }
    });
});

// -- `single` across regions ------------------------------------------

describe('a delivery owed to exactly one consumer', () => {
    const single = (region: Region) =>
        register(region, {
            delivery: 'single',
            handlerName: 'onWrite',
        });

    it('takes the emitting region`s own socket before any other', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        west.rooms.add(String(userId));
        east.rooms.add(String(userId));
        await west.forward.noteConnect(actorFor(), 'tab-1');
        await east.forward.noteConnect(actorFor(), 'tab-1');
        await single(west);

        await dispatch(west);
        await arrived(west);

        // Deliveries only: its own connect announces presence to peers.
        expect(deliveriesIn(west)).toEqual([]);
        expect(west.sent[0]).toMatchObject({ ackRequired: true });
    });

    it('takes a socket on another node of the emitting region before any other region', async () => {
        const west = makeRegion('west', ['east']);
        const eastA = makeRegion('east', ['west']);
        const eastB = makeRegion('east', ['west']);
        west.rooms.add(String(userId));
        await west.forward.noteConnect(actorFor(), 'tab-1');
        eastB.rooms.add(String(userId));
        await eastB.forward.noteConnect(actorFor(), 'tab-1');
        await single(eastA);

        await dispatch(eastA);
        // Addressed at the room, which reaches whichever node holds it.
        await arrived(eastA);

        expect(eastA.sent[0]).toMatchObject({ ackRequired: true });
        expect(eastA.posts).toEqual([]);
        expect(eastA.invoked).toEqual([]);
    });

    it('hands off to the most recently connected region when it holds none', async () => {
        const west = makeRegion('west', ['east', 'south']);
        const east = makeRegion('east', ['west', 'south']);
        const south = makeRegion('south', ['west', 'east']);
        east.rooms.add(String(userId));
        south.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');
        await quiet(5);
        await south.forward.noteConnect(actorFor(), 'tab-1');
        const row = await single(west);

        await dispatch(west);
        await posted(west);
        await arrived(south);

        expect(west.posts[0].peerId).toBe('south');
        const carried = deliveriesIn(west)[0];
        expect(carried).toMatchObject({
            subId: row.subId,
            ackRequired: true,
            origin: 'west',
        });
        expect(typeof carried.ackId).toBe('string');
        expect(south.sent[0]).toMatchObject({
            ackRequired: true,
            origin: 'west',
        });
    });

    it('keeps every trace of the delivery in the region that emitted it', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        east.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');
        const row = await single(west);

        await dispatch(west);
        await posted(west);
        await arrived(east);

        const held = async (region: Region) =>
            (await region.redis.keys('*')).filter((key: string) =>
                key.includes(row.subId),
            );
        expect((await held(west)).length).toBeGreaterThan(0);
        expect(await held(east)).toEqual([]);
    });

    it('settles on an ack the client gave to whichever region it reached', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        east.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');
        const row = await single(west);

        await dispatch(west);
        await posted(west);
        await arrived(east);

        const envelope = east.sent[0];
        await east.events.ackDelivery(actorFor(), {
            subId: row.subId,
            id: envelope.ackId,
            origin: envelope.origin,
        });
        // The relay rides the same addressed channel the delivery did.
        await vi.waitFor(
            async () => expect(await west.pending.depth(row.subId)).toBe(0),
            { timeout: 3_000, interval: 20 },
        );
        expect(east.posts.at(-1)?.batch.items[0]).toMatchObject({
            kind: 'ack',
            subId: row.subId,
        });
    });

    it('sends a decline home, and the emitting region runs the worker', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        const room = appSocketRoom(userId, APP_UID);
        east.rooms.add(room);
        await east.forward.noteConnect(actorFor(APP_UID), 'tab-1');
        workerOutcome = 'settled';
        const row = await register(west, {
            appUid: APP_UID,
            delivery: 'single',
            handlerName: 'onWrite',
        });
        east.rooms.add(handlerSocketRoom(room, row.subId));

        await dispatch(west);
        await posted(west);
        await arrived(east);
        expect(west.invoked).toEqual([]);

        const envelope = east.sent[0];
        await east.events.declineDelivery(actorFor(APP_UID), {
            subId: row.subId,
            id: envelope.ackId,
            origin: envelope.origin,
            reason: 'no_handler',
        });

        await vi.waitFor(() => expect(west.invoked).toHaveLength(1), {
            timeout: 3_000,
            interval: 20,
        });
        expect(east.invoked).toEqual([]);
        expect(east.posts.at(-1)?.batch.items[0]).toMatchObject({
            kind: 'nack',
            subId: row.subId,
            reason: 'no_handler',
        });
    });

    it('is declined home by a region where no connection runs its handler', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        east.rooms.add(appSocketRoom(userId, APP_UID));
        await east.forward.noteConnect(actorFor(APP_UID), 'tab-1');
        workerOutcome = 'settled';
        const row = await register(west, {
            appUid: APP_UID,
            delivery: 'single',
            handlerName: 'onWrite',
        });

        await dispatch(west);
        await posted(west);

        await vi.waitFor(() => expect(west.invoked).toHaveLength(1), {
            timeout: 3_000,
            interval: 20,
        });
        // No client there saw it, so none can also be running it.
        expect(east.sent).toEqual([]);
        expect(deliveriesIn(west)[0]).toMatchObject({ toHandlers: true });
        expect(east.posts.at(-1)?.batch.items[0]).toMatchObject({
            kind: 'nack',
            subId: row.subId,
            reason: 'no_handler',
        });
        await vi.waitFor(
            async () => expect(await west.pending.depth(row.subId)).toBe(0),
            { timeout: 3_000, interval: 20 },
        );
    });

    it('reaches the region whose client runs the handler after a nearer one without it declines', async () => {
        const west = makeRegion('west', ['east', 'south']);
        const east = makeRegion('east', ['west', 'south']);
        const south = makeRegion('south', ['west', 'east']);
        const room = appSocketRoom(userId, APP_UID);
        south.rooms.add(room);
        await south.forward.noteConnect(actorFor(APP_UID), 'tab-s');
        await quiet(5);
        east.rooms.add(room);
        await east.forward.noteConnect(actorFor(APP_UID), 'tab-e');
        workerOutcome = 'settled';
        const row = await register(west, {
            appUid: APP_UID,
            delivery: 'single',
            handlerName: 'onWrite',
        });
        // South's handler connection is on another of its nodes.
        await south.presence.addHandlerSocket(userId, 'tab-s', [
            { appUid: APP_UID, subId: row.subId },
        ]);

        await dispatch(west);
        await arrived(south);

        expect(deliveriesIn(west).map((item) => item.subId)).toEqual([
            row.subId,
            row.subId,
        ]);
        expect(west.posts.map((post) => post.peerId)).toEqual([
            'east',
            'south',
        ]);
        expect(east.sent).toEqual([]);
        expect(south.socket.send.mock.calls[0][0]).toEqual({
            room: handlerSocketRoom(room, row.subId),
        });

        const envelope = south.sent[0];
        await south.events.ackDelivery(actorFor(APP_UID), {
            subId: row.subId,
            id: envelope.ackId,
            origin: envelope.origin,
        });
        await vi.waitFor(
            async () => expect(await west.pending.depth(row.subId)).toBe(0),
            { timeout: 3_000, interval: 20 },
        );
        expect(west.invoked).toEqual([]);
        expect(south.sent).toHaveLength(1);
        expect(west.metered).toHaveLength(1);
    });

    it('runs the worker once after every region with the app open declines', async () => {
        const west = makeRegion('west', ['east', 'south']);
        const east = makeRegion('east', ['west', 'south']);
        const south = makeRegion('south', ['west', 'east']);
        const room = appSocketRoom(userId, APP_UID);
        for (const region of [east, south]) {
            region.rooms.add(room);
            await region.forward.noteConnect(actorFor(APP_UID), 'tab-1');
        }
        workerOutcome = 'settled';
        const row = await register(west, {
            appUid: APP_UID,
            delivery: 'single',
            handlerName: 'onWrite',
        });

        await dispatch(west);

        await vi.waitFor(() => expect(west.invoked).toHaveLength(1), {
            timeout: 3_000,
            interval: 20,
        });
        expect(deliveriesIn(west)).toHaveLength(2);
        expect(east.sent).toEqual([]);
        expect(south.sent).toEqual([]);
        await vi.waitFor(
            async () => expect(await west.pending.depth(row.subId)).toBe(0),
            { timeout: 3_000, interval: 20 },
        );
        await quiet(100);
        expect(west.invoked).toHaveLength(1);
    });

    it('never settles a lease in the region the client happened to reach', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        east.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');
        const row = await single(west);

        await dispatch(west);
        await posted(west);
        await arrived(east);

        await east.events.ackDelivery(actorFor(), {
            subId: row.subId,
            id: east.sent[0].ackId,
            origin: 'west',
        });

        expect(await east.pending.depth(row.subId)).toBe(0);
    });

    it('gives the handler what the socket candidate could not take', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        east.rooms.add(appSocketRoom(userId, APP_UID));
        await east.forward.noteConnect(actorFor(APP_UID), 'tab-1');
        workerOutcome = 'settled';
        const row = await register(west, {
            appUid: APP_UID,
            delivery: 'single',
            handlerName: 'onWrite',
        });

        await dispatch(west);
        await posted(west);

        // Neither candidate acked, so the leases lapse and the handler takes
        // what the sockets would not.
        for (let attempt = 0; attempt < 3; attempt++) {
            jump(61_000);
            await west.events.sweepPending();
        }

        expect(west.invoked.length).toBeGreaterThan(0);
        expect(west.invoked[0].subId).toBe(row.subId);
    });
});

// -- Overflow ---------------------------------------------------------

describe('a forward queue that cannot keep up', () => {
    it('replaces what it shed with a marker, and says so', async () => {
        EventForwardService.MAX_QUEUED = 2;
        try {
            const west = makeRegion('west', ['east']);
            const east = makeRegion('east', ['west']);
            east.rooms.add(String(userId));
            await east.forward.noteConnect(actorFor(), 'tab-1');
            const row = await register(west);

            for (let i = 0; i < 6; i++)
                west.forward.handOff('east', {
                    holderUserId: userId,
                    appUid: null,
                    subId: row.subId,
                    event: {
                        id: `ev-${i}`,
                        subject: `fs:${anchorPath()}`,
                        op: 'write',
                        uid: `file-${i}`,
                        path: `${anchorPath()}/n${i}.txt`,
                        self: true,
                        seq: 0,
                        ts: Date.now(),
                    },
                });

            await posted(west);
            await arrived(east, 2);

            expect(west.alarms).toHaveBeenCalledWith(
                'events_forward_overflow',
                expect.any(String),
                expect.objectContaining({ peerId: 'east' }),
                'info',
                { channel: 'platform' },
            );
            // One marker for the one subscription that lost events, with the
            // newest delivery still behind it: a shed never eats the queue.
            expect(
                east.sent.filter((envelope) => envelope.event.op === 'gap'),
            ).toHaveLength(1);
            expect(
                east.sent.some((envelope) => envelope.event.id === 'ev-5'),
            ).toBe(true);
        } finally {
            EventForwardService.MAX_QUEUED = 5_000;
        }
    });

    it('sends its marker unmarked even when the shed copies skipped the client handler', async () => {
        EventForwardService.MAX_QUEUED = 2;
        try {
            const west = makeRegion('west', ['east']);
            const east = makeRegion('east', ['west']);
            east.rooms.add(String(userId));
            await east.forward.noteConnect(actorFor(), 'tab-1');
            const row = await register(west);

            for (let i = 0; i < 6; i++)
                west.forward.handOff('east', {
                    holderUserId: userId,
                    appUid: null,
                    subId: row.subId,
                    event: {
                        id: `ev-${i}`,
                        subject: `fs:${anchorPath()}`,
                        op: 'write',
                        uid: `file-${i}`,
                        path: `${anchorPath()}/n${i}.txt`,
                        self: true,
                        seq: 0,
                        ts: Date.now(),
                    },
                    skipHandler: true,
                });

            await posted(west);
            await arrived(east, 2);

            const gaps = east.sent.filter(
                (envelope) => envelope.event.op === 'gap',
            );
            expect(gaps).toHaveLength(1);
            expect(gaps[0].skipHandler).toBeUndefined();
        } finally {
            EventForwardService.MAX_QUEUED = 5_000;
        }
    });
});

const handOffWrite = (region: Region, subId: string, id: string): void =>
    region.forward.handOff('east', {
        holderUserId: userId,
        appUid: null,
        subId,
        event: {
            id,
            subject: `fs:${anchorPath()}`,
            op: 'write',
            uid: `file-${id}`,
            path: `${anchorPath()}/${id}.txt`,
            self: true,
            seq: 0,
            ts: Date.now(),
        },
    });

const received = (region: Region): string[] =>
    region.sent.map((envelope) => `${envelope.subId}:${envelope.event.op}`);

describe('a forward batch that never arrives', () => {
    const connected = async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        east.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');
        return { west, east };
    };

    it('leaves a marker for each subscription that lost a delivery, and re-sends nothing', async () => {
        const { west, east } = await connected();
        const row = await register(west);
        west.failNext.set('east', 1);

        for (let i = 0; i < 3; i++) handOffWrite(west, row.subId, `ev-${i}`);

        await posted(west, 2);
        await arrived(east);
        await quiet(100);

        expect(west.posts[0].batch.items).toHaveLength(3);
        expect(east.sent).toHaveLength(1);
        expect(east.sent[0].subId).toBe(row.subId);
        expect(east.sent[0].event).toMatchObject({
            op: 'gap',
            reason: 'backlog_overflow',
        });
        expect(west.alarms).not.toHaveBeenCalledWith(
            'events_forward_overflow',
            expect.anything(),
            expect.anything(),
            expect.anything(),
            expect.anything(),
        );
    });

    it('reports a loss that outlasts several sends with the first batch after the peer answers again', async () => {
        const { west, east } = await connected();
        const one = await register(west);
        const two = await register(west, { subId: 'two' });
        west.unreachable.add('east');

        for (let i = 0; i < 3; i++) handOffWrite(west, one.subId, `ev-${i}`);
        await posted(west, 2);
        await quiet(100);
        const whileDown = west.posts.length;
        await quiet(100);
        expect(west.posts).toHaveLength(whileDown);

        handOffWrite(west, two.subId, 'still-down');
        await posted(west, whileDown + 2);
        await quiet(100);

        west.unreachable.delete('east');
        handOffWrite(west, two.subId, 'after');
        await arrived(east, 3);
        await quiet(100);

        expect(received(east)).toEqual([
            `${one.subId}:gap`,
            `${two.subId}:gap`,
            `${two.subId}:write`,
        ]);
    });

    it('sends each subscription one marker even when hundreds are owed', async () => {
        const { west, east } = await connected();
        const rows: DurableSubscription[] = [];
        for (let i = 0; i < 450; i++)
            rows.push(await register(west, { subId: `s${i}` }));
        west.unreachable.add('east');

        for (const row of rows) handOffWrite(west, row.subId, row.subId);
        await quiet(300);

        west.unreachable.delete('east');
        west.failNext.set('east', 1);
        handOffWrite(west, rows[400].subId, 'again');
        await quiet(150);
        for (let round = 0; round < 3; round++) {
            handOffWrite(west, rows[0].subId, `drain-${round}`);
            await quiet(80);
        }

        expect(
            east.sent.filter(
                (envelope) =>
                    envelope.subId === rows[400].subId &&
                    envelope.event.op === 'gap',
            ),
        ).toHaveLength(1);
    });

    it('owes a peer that never answers at most one queue bound of markers', async () => {
        EventForwardService.MAX_QUEUED = 2;
        try {
            const { west, east } = await connected();
            const rows = await Promise.all(
                ['one', 'two', 'three'].map((subId) =>
                    register(west, { subId }),
                ),
            );
            west.unreachable.add('east');

            for (const row of rows) handOffWrite(west, row.subId, row.subId);
            await posted(west, 2);
            await quiet(150);

            west.unreachable.delete('east');
            handOffWrite(west, rows[0].subId, 'after');
            await arrived(east);
            await quiet(100);

            expect(
                east.sent.filter((envelope) => envelope.event.op === 'gap'),
            ).toHaveLength(2);
        } finally {
            EventForwardService.MAX_QUEUED = 5_000;
        }
    });

    it('keeps a shed marker that rode the failed batch, and sends one marker per subscription', async () => {
        EventForwardService.MAX_QUEUED = 2;
        try {
            const { west, east } = await connected();
            const one = await register(west);
            const two = await register(west, { subId: 'two' });
            west.failNext.set('east', 1);

            handOffWrite(west, one.subId, 'a0');
            handOffWrite(west, two.subId, 'b0');
            handOffWrite(west, two.subId, 'b1');

            await posted(west, 2);
            await quiet(150);

            expect(west.posts[0].batch.items).toHaveLength(3);
            expect(received(east).sort()).toEqual(
                [`${one.subId}:gap`, `${two.subId}:gap`].sort(),
            );
        } finally {
            EventForwardService.MAX_QUEUED = 5_000;
        }
    });

    it('stops sending once a peer that never answers has nothing new to carry', async () => {
        const { west, east } = await connected();
        const row = await register(west);
        west.unreachable.add('east');

        for (let round = 0; round < 4; round++) {
            for (let i = 0; i < 3; i++)
                handOffWrite(west, row.subId, `ev-${round}-${i}`);
            await quiet(40);
        }
        await quiet(150);
        const settledPosts = west.posts.length;
        await quiet(150);

        expect(west.posts).toHaveLength(settledPosts);
        expect(settledPosts).toBeLessThanOrEqual(8);
        for (const post of west.posts)
            expect(
                post.batch.items.filter(
                    (item) =>
                        item.kind === 'delivery' && item.event.op === 'gap',
                ).length,
            ).toBeLessThanOrEqual(1);

        west.unreachable.delete('east');
        handOffWrite(west, row.subId, 'after');
        await arrived(east, 2);
        await quiet(100);

        expect(received(east)).toEqual([
            `${row.subId}:gap`,
            `${row.subId}:write`,
        ]);
    });
});

// -- Generation propagation -------------------------------------------

describe('presence moving in another region', () => {
    it('invalidates what this one cached about it', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        await register(west);

        expect(await west.forward.regionsFor(userId, null)).toEqual([]);
        const reads = tableReads;

        east.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');

        expect(await west.forward.regionsFor(userId, null)).toEqual(['east']);
        expect(tableReads).toBeGreaterThan(reads);
    });
});

describe('isOnline', () => {
    it('is true for a socket on this node, in this region or in a peer region', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        await register(west);
        expect(await west.forward.isOnline(userId, null)).toBe(false);

        east.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');
        expect(await east.forward.isOnline(userId, null)).toBe(true);
        expect(await west.forward.isOnline(userId, null)).toBe(true);
        expect(await west.forward.isOnline(userId, 'app-other')).toBe(false);
    });
});

// -- Decommissioned regions --------------------------------------------

describe('a row naming a region that is not a peer', () => {
    it('never offers it as a candidate, and leaves its item to the region it names', async () => {
        const west = makeRegion('west', ['east']);
        makeRegion('east', ['west']);
        await register(west);

        // A region added after west last loaded its peer list: its item is
        // live, and only it may retire it.
        table.set(presenceItemKey(`user-${userId}`, PRESENCE_NO_APP, 'north'), {
            connectedAt: Date.now(),
            ttl: Math.floor(Date.now() / 1000) + 999,
        });

        expect(await west.forward.regionsFor(userId, null)).toEqual([]);
        await quiet(50);
        expect(rowFor().regions.north).toEqual(expect.any(Number));
        expect(itemWrites).toEqual([]);
    });

    it('still offers a peer alongside a non-peer name in the same row', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        east.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');
        await register(west);

        table.set(presenceItemKey(`user-${userId}`, PRESENCE_NO_APP, 'ghost'), {
            connectedAt: Date.now() + 1, // sorts ahead of 'east' by recency
            ttl: Math.floor(Date.now() / 1000) + 999,
        });

        expect(await west.forward.regionsFor(userId, null)).toEqual(['east']);
    });
});

// -- Bounded concurrency on the inbound side ---------------------------

describe('receiving a batch', () => {
    it('emits deliveries in the order the batch carries them', async () => {
        // A subscription's events reach its socket in the order they were
        // emitted. Applying the batch concurrently would let every later
        // event overtake one slow delivery on the way out.
        const east = makeRegion('east', ['west']);

        const delivered: string[] = [];
        vi.spyOn(east.events, 'deliverForwarded').mockImplementation(
            async (item: ForwardDelivery) => {
                if (item.subId === 'first')
                    await new Promise((resolve) => setTimeout(resolve, 50));
                delivered.push(item.subId);
            },
        );

        await east.forward.receive(
            {
                from: 'west',
                items: ['first', 'second', 'third'].map((subId) => ({
                    kind: 'delivery' as const,
                    userId,
                    appUid: null,
                    subId,
                    event: {
                        id: `e-${subId}`,
                        subject: 'fs:/u7/Documents',
                        op: 'write',
                        uid: 'node-1',
                        path: '/u7/Documents/notes.txt',
                        self: true,
                        seq: 0,
                        ts: 1,
                    },
                })),
            },
            'west',
        );

        expect(delivered).toEqual(['first', 'second', 'third']);
    });

    it('does not let one slow settle stall the rest of the batch', async () => {
        const east = makeRegion('east', ['west']);

        const settled: string[] = [];
        vi.spyOn(east.events, 'settleRelayedAck').mockImplementation(
            async (_holderUserId: number, subId: string) => {
                if (subId === 'slow')
                    await new Promise((resolve) => setTimeout(resolve, 200));
                settled.push(subId);
            },
        );

        const batch: ForwardBatch = {
            from: 'west',
            items: [
                { kind: 'ack', userId, subId: 'slow', entryId: 'e-slow' },
                ...Array.from({ length: 8 }, (_, i) => ({
                    kind: 'ack' as const,
                    userId,
                    subId: `fast-${i}`,
                    entryId: `e-${i}`,
                })),
            ],
        };

        const startedAt = Date.now();
        await east.forward.receive(batch, 'west');
        const elapsedMs = Date.now() - startedAt;

        // Bounded by the one slow settle running alongside the rest, not by
        // nine settles run one after another.
        expect(elapsedMs).toBeLessThan(200 + 150);
        expect(settled.filter((id) => id !== 'slow')).toHaveLength(8);
        // The fast settles all finished while the slow one was still
        // in flight, proving they ran concurrently rather than queued
        // behind it.
        expect(settled.at(-1)).toBe('slow');
    });
});

describe('receiving queued deliveries that only a handler connection takes', () => {
    const queued = (subId: string): ForwardDelivery => ({
        kind: 'delivery',
        userId,
        appUid: APP_UID,
        subId,
        event: {
            id: `e-${subId}`,
            subject: 'fs:/u7/Documents',
            op: 'write',
            uid: 'node-1',
            path: '/u7/Documents/notes.txt',
            self: true,
            seq: 0,
            ts: 1,
        },
        ackRequired: true,
        ackId: `entry-${subId}`,
        origin: 'west',
        toHandlers: true,
    });
    const plain = (subId: string): ForwardDelivery => ({
        kind: 'delivery',
        userId,
        appUid: APP_UID,
        subId,
        event: queued(subId).event,
    });
    const handlerRoom = (subId: string) =>
        handlerSocketRoom(appSocketRoom(userId, APP_UID), subId);
    /** A connection on another node of east that runs the handler. */
    const handledElsewhere = (east: Region, subId: string, socketId = 'tab-1') =>
        east.presence.addHandlerSocket(userId, socketId, [
            { appUid: APP_UID, subId },
        ]);

    it("sends what this region's record names a handler connection for, and declines the rest", async () => {
        const east = makeRegion('east', ['west']);
        const nack = vi
            .spyOn(east.forward, 'relayNack')
            .mockImplementation(() => {});
        await handledElsewhere(east, 'h-0');
        east.rooms.add(handlerRoom('h-2'));

        await east.forward.receive(
            {
                from: 'west',
                items: [
                    queued('h-0'),
                    queued('h-1'),
                    queued('h-2'),
                    queued('h-3'),
                    plain('plain'),
                ],
            },
            'west',
        );

        // Still sent in the batch's order, and each empty room declined.
        expect(east.sent.map((envelope) => envelope.subId)).toEqual([
            'h-0',
            'h-2',
            'plain',
        ]);
        expect(east.socket.send.mock.calls[0][0]).toEqual({
            room: handlerRoom('h-0'),
        });
        expect(nack.mock.calls.map((call) => call[2])).toEqual(['h-1', 'h-3']);
        expect(nack.mock.calls.every((call) => call[4] === 'no_handler')).toBe(
            true,
        );
    });

    it('looks a room up once however many of its deliveries the batch carries', async () => {
        const east = makeRegion('east', ['west']);
        await handledElsewhere(east, 'same');
        const lookup = vi.spyOn(east.presence, 'holdsHandler');

        await east.forward.receive(
            {
                from: 'west',
                items: [queued('same'), queued('same'), queued('same')],
            },
            'west',
        );

        expect(lookup).toHaveBeenCalledTimes(1);
        expect(east.sent).toHaveLength(3);
    });

    it('declines what it could not look up', async () => {
        const east = makeRegion('east', ['west']);
        const nack = vi
            .spyOn(east.forward, 'relayNack')
            .mockImplementation(() => {});
        await handledElsewhere(east, 'h-0');
        vi.spyOn(east.presence, 'holdsHandler').mockRejectedValue(
            new Error('redis down'),
        );

        await east.forward.receive(
            { from: 'west', items: [queued('h-0')] },
            'west',
        );

        expect(east.sent).toEqual([]);
        expect(nack).toHaveBeenCalledTimes(1);
    });

    it('never looks anything up for a batch without such a delivery', async () => {
        const east = makeRegion('east', ['west']);
        const lookup = vi.spyOn(east.presence, 'holdsHandler');

        await east.forward.receive(
            { from: 'west', items: [plain('a'), plain('b')] },
            'west',
        );

        expect(lookup).not.toHaveBeenCalled();
        expect(east.sent).toHaveLength(2);
    });
});

// -- Observability ------------------------------------------------------

describe('presence write metrics', () => {
    it('counts each table write by op, and labels it with nothing else', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);

        await east.forward.noteConnect(actorFor(), 'tab-1');
        await east.forward.noteDisconnect(actorFor(), 'tab-1');
        await vi.waitFor(() => expect(rowFor().regions).toEqual({}));

        await east.forward.noteConnect(actorFor(), 'tab-2');
        east.rooms.clear();
        await east.presence.removeConnection(userId, PRESENCE_NO_APP, 'tab-2');
        await register(west);
        await dispatch(west);
        await posted(west);
        await vi.waitFor(() => expect(rowFor().regions).toEqual({}));

        await east.forward.touchPresence(userId, PRESENCE_NO_APP, 'tab-3');

        const writes = metricCalls.filter(
            (call) => call.name === 'events.presence.write',
        );
        expect(writes.map((call) => call.attributes.op)).toEqual([
            'join',
            'leave',
            'join',
            'retire',
            'refresh',
        ]);
        for (const call of writes)
            expect(Object.keys(call.attributes)).toEqual(['op']);
    });
});

describe('forward-path metrics', () => {
    it('counts a broadcast fan-out as sent, and the receiving region as received', async () => {
        const west = makeRegion('west', ['east', 'south']);
        const east = makeRegion('east', ['west', 'south']);
        makeRegion('south', ['west', 'east']);
        east.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');
        await register(west);

        await dispatch(west);
        await posted(west);
        await arrived(east);

        const sent = metricCalls.filter(
            (call) => call.name === 'events.forward.sent',
        );
        expect(sent).toContainEqual({
            name: 'events.forward.sent',
            value: 1,
            attributes: { from: 'west', to: 'east', class: 'broadcast' },
        });

        const received = metricCalls.filter(
            (call) => call.name === 'events.forward.received',
        );
        expect(received).toContainEqual({
            name: 'events.forward.received',
            value: 1,
            attributes: { from: 'west', to: 'east' },
        });
    });

    it('counts a single hand-off as sent, class single', async () => {
        const west = makeRegion('west', ['east', 'south']);
        const east = makeRegion('east', ['west', 'south']);
        const south = makeRegion('south', ['west', 'east']);
        east.rooms.add(String(userId));
        south.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');
        await quiet(5);
        await south.forward.noteConnect(actorFor(), 'tab-1');
        await register(west, {
            delivery: 'single',
            handlerName: 'onWrite',
        });

        await dispatch(west);
        await posted(west);
        await arrived(south);

        const sent = metricCalls.filter(
            (call) => call.name === 'events.forward.sent',
        );
        expect(sent).toContainEqual({
            name: 'events.forward.sent',
            value: 1,
            attributes: { from: 'west', to: 'south', class: 'single' },
        });
        expect(metricCalls).toContainEqual({
            name: 'events.single.attempt',
            value: 1,
            attributes: { target: 'remote-socket', result: 'sent' },
        });
    });

    it("counts a single attempt landing on this region's own socket", async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        west.rooms.add(String(userId));
        east.rooms.add(String(userId));
        await west.forward.noteConnect(actorFor(), 'tab-1');
        await east.forward.noteConnect(actorFor(), 'tab-1');
        await register(west, {
            delivery: 'single',
            handlerName: 'onWrite',
        });

        await dispatch(west);
        await arrived(west);

        expect(metricCalls).toContainEqual({
            name: 'events.single.attempt',
            value: 1,
            attributes: { target: 'local-socket', result: 'sent' },
        });
    });

    it('counts a single attempt that reaches the handler', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west']);
        east.rooms.add(appSocketRoom(userId, APP_UID));
        await east.forward.noteConnect(actorFor(APP_UID), 'tab-1');
        workerOutcome = 'settled';
        await register(west, {
            appUid: APP_UID,
            delivery: 'single',
            handlerName: 'onWrite',
        });

        await dispatch(west);
        await posted(west);

        for (let attempt = 0; attempt < 3; attempt++) {
            jump(61_000);
            await west.events.sweepPending();
        }

        expect(metricCalls).toContainEqual({
            name: 'events.single.attempt',
            value: 1,
            attributes: { target: 'worker', result: 'settled' },
        });
    });
});

// -- Cross-region session subscriptions (item 2) -----------------------

/** Session forwarding is on by default, so this is the ordinary config. */
const forwardCfg = { events: { enabled: true } } as Partial<IConfig>;

describe('a kv value crossing to another region', () => {
    const APP = 'app-cart';

    const subscribeKv = async (
        region: Region,
        socketId: string,
        includeValue?: true,
    ) =>
        (
            await region.events.subscribe(actorFor(), socketId, {
                subject: `kv:${APP}:cart`,
                ...(includeValue ? { includeValue } : {}),
            })
        ).sub.subId;

    const write = (region: Region) =>
        region.events.dispatchKv({
            userId,
            namespace: `v1:user-${userId}:${APP}`,
            keys: ['cart'],
            op: 'set',
            values: [{ items: 3 }],
        });

    /** The raw events a region forwarded, in order. */
    const eventsIn = (region: Region): ForwardEvent[] =>
        region.posts.flatMap((post) =>
            post.batch.items.filter(
                (item): item is ForwardEvent => item.kind === 'event',
            ),
        );

    /** Let `region` post past `before`, then let what it queued land. */
    const announced = async (region: Region, before = 0): Promise<void> => {
        await posted(region, before + 1);
        await quiet(100);
    };

    it('goes nowhere a row did not ask for it', async () => {
        const west = makeRegion('west', ['east'], forwardCfg);
        const east = makeRegion('east', ['west'], forwardCfg);
        await subscribeKv(east, 'socket-plain');
        await announced(east);

        await write(west);
        await posted(west);
        await arrived(east);

        expect(eventsIn(west)).toHaveLength(1);
        expect(eventsIn(west)[0].kv).not.toHaveProperty('value');
        expect(east.sent[0].event).not.toHaveProperty('value');
    });

    it('goes to a region holding a row that asked for it', async () => {
        const west = makeRegion('west', ['east'], forwardCfg);
        const east = makeRegion('east', ['west'], forwardCfg);
        await subscribeKv(east, 'socket-valued', true);
        await announced(east);

        await write(west);
        await posted(west);
        await arrived(east);

        expect(eventsIn(west)[0].kv).toMatchObject({ value: { items: 3 } });
        expect(east.sent[0].event).toMatchObject({ value: { items: 3 } });
    });

    it('stops once the last row asking for it is unsubscribed', async () => {
        const west = makeRegion('west', ['east'], forwardCfg);
        const east = makeRegion('east', ['west'], forwardCfg);
        const valued = await subscribeKv(east, 'socket-valued', true);
        await subscribeKv(east, 'socket-plain');
        await announced(east);
        const before = east.posts.length;

        await east.events.unsubscribe(actorFor(), 'socket-valued', {
            subId: valued,
        });
        await announced(east, before);
        await write(west);
        await posted(west);

        expect(eventsIn(west)).toHaveLength(1);
        expect(eventsIn(west)[0].kv).not.toHaveProperty('value');
    });

    it('stops once the connection holding it is reaped', async () => {
        const west = makeRegion('west', ['east'], forwardCfg);
        const east = makeRegion('east', ['west'], forwardCfg);
        await subscribeKv(east, 'socket-valued', true);
        await subscribeKv(east, 'socket-plain');
        await announced(east);
        const before = east.posts.length;

        await east.events.reapSocket(userId, 'socket-valued');
        await announced(east, before);
        await write(west);
        await posted(west);

        expect(eventsIn(west)[0].kv).not.toHaveProperty('value');
    });

    it('keeps going while another row there still asks for it', async () => {
        const west = makeRegion('west', ['east'], forwardCfg);
        const east = makeRegion('east', ['west'], forwardCfg);
        const valued = await subscribeKv(east, 'socket-valued', true);
        await subscribeKv(east, 'socket-also-valued', true);
        await announced(east);

        await east.events.unsubscribe(actorFor(), 'socket-valued', {
            subId: valued,
        });
        await quiet(100);
        await write(west);
        await posted(west);

        expect(eventsIn(west)[0].kv).toMatchObject({ value: { items: 3 } });
    });

    it('carries who wrote it, so `self` and `viaWorker` hold on the far side', async () => {
        const west = makeRegion('west', ['east'], forwardCfg);
        const east = makeRegion('east', ['west'], forwardCfg);
        await subscribeKv(east, 'socket-writer');
        await announced(east);

        await west.events.dispatchKv(
            {
                userId,
                namespace: `v1:user-${userId}:${APP}`,
                keys: ['cart'],
                op: 'set',
            },
            { actingUserId: userId + 1, viaWorker: true },
        );
        await posted(west);
        await arrived(east);

        expect(eventsIn(west)[0]).toMatchObject({
            actingUserId: userId + 1,
            viaWorker: true,
        });
        expect(east.sent[0].event).toMatchObject({
            self: false,
            viaWorker: true,
        });
    });
});

describe('a session subscription in another region', () => {
    it('delivers a write committed in the region that has no rows', async () => {
        const west = makeRegion('west', ['east'], forwardCfg);
        const east = makeRegion('east', ['west'], forwardCfg);

        await subscribeSession(east);
        // The `watch` announce reaching west over the 25 ms queue.
        await posted(east);

        await dispatch(west);

        await arrived(east);
        expect(east.sent[0].event).toMatchObject({
            op: 'write',
            self: true,
            viaWorker: false,
        });
        expect(west.sent).toEqual([]);
    });

    it('carries a server-side write as one on the far side', async () => {
        const west = makeRegion('west', ['east'], forwardCfg);
        const east = makeRegion('east', ['west'], forwardCfg);
        await subscribeSession(east);
        await posted(east);

        await west.events.dispatchFs('fs.write.file', entry(), {
            actingUserId: userId,
            viaWorker: true,
            ancestors: async () => ancestors(),
        });

        await arrived(east);
        expect(east.sent[0].event).toMatchObject({
            self: true,
            viaWorker: true,
        });
    });

    it('delivers to a subscriber who is not the writer', async () => {
        const west = makeRegion('west', ['east'], forwardCfg);
        const east = makeRegion('east', ['west'], forwardCfg);
        const holderUserId = userId + 1;

        await subscribeSession(east, { holderUserId });
        await posted(east);

        // `actingUserId` defaults to the anchor's owner — the shared-file
        // case, where the holder is someone else entirely.
        await dispatch(west);

        await arrived(east);
        expect(east.sent[0].event).toMatchObject({ self: false });
    });

    it('sends nothing to a region that never announced the token', async () => {
        const west = makeRegion('west', ['east'], forwardCfg);
        makeRegion('east', ['west'], forwardCfg);

        await dispatch(west);
        await quiet(150);

        expect(west.posts).toEqual([]);
    });

    it('stops forwarding once the last session row goes', async () => {
        const west = makeRegion('west', ['east'], forwardCfg);
        const east = makeRegion('east', ['west'], forwardCfg);

        const { subId, socketId } = await subscribeSession(east);
        await posted(east);
        const afterAnnounce = east.posts.length;

        await unsubscribeSession(east, subId, socketId);
        await vi.waitFor(() =>
            expect(east.posts.length).toBeGreaterThan(afterAnnounce),
        );

        await dispatch(west);
        await quiet(150);

        expect(west.posts).toEqual([]);
        const remoteAfter = await west.subscriptions.watchedFor(userId, [
            fsAnchorToken(anchorUid()),
        ]);
        expect(remoteAfter.remote.size).toBe(0);
    });

    it('does not deliver a durable row twice when one shares the anchor with a session row', async () => {
        const west = makeRegion('west', ['east'], forwardCfg);
        const east = makeRegion('east', ['west'], forwardCfg);
        east.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');
        const durable = await register(west);
        const { subId: sessionSubId } = await subscribeSession(east);
        await posted(east);

        await dispatch(west);
        await arrived(east, 2);

        const subIds = east.sent.map((envelope) => envelope.subId);
        expect(subIds.filter((id) => id === durable.subId)).toHaveLength(1);
        expect(subIds.filter((id) => id === sessionSubId)).toHaveLength(1);
    });

    it('prunes a token the peer no longer holds', async () => {
        const west = makeRegion('west', ['east'], forwardCfg);
        makeRegion('east', ['west'], forwardCfg);
        const token = fsAnchorToken(anchorUid());
        // A stale entry, written by hand rather than through a real
        // subscribe: east never actually holds a session row for it.
        await west.subscriptions.noteRemoteWatch(userId, token, 'east', 'add');

        await dispatch(west);
        await posted(west);

        await vi.waitFor(async () => {
            const { remote } = await west.subscriptions.watchedFor(userId, [
                token,
            ]);
            expect(remote.size).toBe(0);
        });
    });

    it('ignores an item kind it does not recognize, and still applies the ones it does', async () => {
        const east = makeRegion('east', ['west'], forwardCfg);

        await expect(
            east.forward.receive(
                {
                    from: 'west',
                    items: [
                        { kind: 'from-the-future' } as never,
                        {
                            kind: 'bump',
                            userId,
                            generation: 1,
                            scope: 'subscription',
                            durable: true,
                        },
                    ],
                },
                'west',
            ),
        ).resolves.toEqual({});
    });

    it('records watch and session-forward metrics', async () => {
        const west = makeRegion('west', ['east'], forwardCfg);
        const east = makeRegion('east', ['west'], forwardCfg);
        metricCalls.length = 0;

        await subscribeSession(east);
        await posted(east);

        await dispatch(west);
        await arrived(east);

        expect(metricCalls).toContainEqual(
            expect.objectContaining({
                name: 'events.forward.sent',
                attributes: expect.objectContaining({ class: 'watch' }),
            }),
        );
        expect(metricCalls).toContainEqual(
            expect.objectContaining({
                name: 'events.forward.sent',
                attributes: expect.objectContaining({ class: 'session' }),
            }),
        );
        expect(metricCalls).toContainEqual(
            expect.objectContaining({
                name: 'events.session.forward',
                attributes: expect.objectContaining({ result: 'matched' }),
            }),
        );
    });

    it('does nothing when session forwarding is turned off, even with a matching announce', async () => {
        const west = makeRegion('west', ['east'], forwardCfg);
        const east = makeRegion('east', ['west'], {
            events: { enabled: true, forwardSession: false },
        } as Partial<IConfig>);

        await subscribeSession(east);
        await quiet(80);

        await dispatch(west);
        await quiet(150);

        // East never announced (its own forwarding is off), so west has
        // nothing in its remote-watch index to forward against.
        expect(west.posts).toEqual([]);
    });

    it('attributes a watch to the peer that signed it, not the one the body names', async () => {
        // Peers that share a webhook secret would otherwise be able to write
        // each other's region into this one's remote-watch index.
        const east = makeRegion('east', ['west'], forwardCfg);
        const token = fsAnchorToken(anchorUid());

        await east.forward.receive(
            {
                from: 'south',
                items: [{ kind: 'watch', userId, token, op: 'add' }],
            },
            'west',
        );

        const { remote } = await east.subscriptions.watchedFor(userId, [token]);
        expect(remote.get(token)).toEqual(['west']);
    });

    it('writes no remote-watch entry on a region that has it turned off', async () => {
        const west = makeRegion('west', ['east'], {
            events: { enabled: true, forwardSession: false },
        } as Partial<IConfig>);
        const east = makeRegion('east', ['west'], forwardCfg);
        const token = fsAnchorToken(anchorUid());

        await subscribeSession(east);
        await posted(east);

        const { remote } = await west.subscriptions.watchedFor(userId, [token]);
        expect(remote.size).toBe(0);
        expect(await west.subscriptions.userHasAny(userId)).toBe(false);
    });
});

// -- The first seconds after a cross-region durable subscribe (item 13) --

describe('a durable row created in another region', () => {
    it('reaches a peer before the batched bus does', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west'], {}, { deferBus: true });
        east.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');

        // West marks itself warm-and-empty before the row exists to find.
        await dispatch(west);

        await east.events.subscribeDurable(actorFor(), {
            subject: `fs:${anchorUid()}`,
        });
        // A tick for the 25 ms addressed queue — the bus stays held.
        await quiet(80);

        await dispatch(west);

        await arrived(east);
        expect(east.sent[0].event).toMatchObject({ op: 'write' });
    });

    it('still learns about the row when the addressed send fails', async () => {
        const west = makeRegion('west', ['east']);
        const east = makeRegion('east', ['west'], {}, { deferBus: true });
        east.unreachable.add('west');
        east.rooms.add(String(userId));
        await east.forward.noteConnect(actorFor(), 'tab-1');

        await dispatch(west);

        await east.events.subscribeDurable(actorFor(), {
            subject: `fs:${anchorUid()}`,
        });
        await quiet(80);

        await dispatch(west);
        await quiet(150);
        expect(west.sent).toEqual([]);

        // The backstop: the ~2 s all-peers webhook finally lands.
        flushBus(east);
        await dispatch(west);

        await arrived(east);
        expect(east.sent[0].event).toMatchObject({ op: 'write' });
    });

    it('also fans a presence generation bump onto the addressed channel', async () => {
        const west = makeRegion('west', ['east']);
        makeRegion('east', ['west']);
        metricCalls.length = 0;

        await west.forward.noteConnect(actorFor(), 'tab-1');

        expect(metricCalls).toContainEqual(
            expect.objectContaining({
                name: 'events.forward.sent',
                attributes: expect.objectContaining({ class: 'bump' }),
            }),
        );
    });
});


describe('notification dismissals across connected pages', () => {
    const config = { events: { enabled: true, notificationsFoldIn: true } } as Partial<IConfig>;
    const appUid = 'notification-app';
    const input = (uid = 'one') => ({
        userId, userUuid: `user-${userId}`, uid,
        type: 'app.message', audience: 'app-user', appUid,
        value: {}, createdAt: Date.now(), dismissed: true as const,
    });

    it('reaches local and remote session pages without content or a forwarding loop', async () => {
        const west = makeRegion('west', ['east'], config);
        const east = makeRegion('east', ['west'], config);
        for (const [region, socket] of [[west, 'local'], [east, 'remote']] as const) {
            await region.events.subscribe(actorFor(appUid), socket, { subject: 'notif:app-user' });
        }
        await posted(east);
        await quiet(100);
        await west.events.dispatchNotif({ ...input(), value: { title: 'private' } });
        await arrived(west);
        await arrived(east);
        for (const region of [west, east]) {
            expect(region.sent).toHaveLength(1);
            expect(region.sent[0].event).toMatchObject({ op: 'dismiss', uid: 'one', appUid });
            expect(region.sent[0].event).not.toHaveProperty('notification');
        }
        expect(east.sent[0].event.id).toBe(west.sent[0].event.id);
        const forwarded = west.posts.flatMap((p) => p.batch.items)
            .find((item): item is ForwardEvent => item.kind === 'event');
        expect(forwarded?.notif?.value).toEqual({});
        expect(east.posts.flatMap((p) => p.batch.items).filter((i) => i.kind === 'event')).toEqual([]);
    });

    it('keeps separate dismissed ids in the same coalescing window', async () => {
        const region = makeRegion('west', [], config);
        await region.events.subscribe(actorFor(appUid), 'local', { subject: 'notif:app-user' });
        await region.events.dispatchNotif(input('one'));
        await region.events.dispatchNotif(input('two'));
        await arrived(region, 2);
        expect(region.sent.map((item) => 'uid' in item.event && item.event.uid)).toEqual(['one', 'two']);
    });

    it('does not deliver another app, account audience or another user to an app page', async () => {
        const region = makeRegion('west', [], config);
        await region.events.subscribe(actorFor(appUid), 'local', { subject: 'notif:app-user' });
        await region.events.dispatchNotif({ ...input(), appUid: 'other-app' });
        await region.events.dispatchNotif({ ...input(), audience: 'account' });
        await region.events.dispatchNotif({ ...input(), userId: userId + 1, userUuid: 'other-user' });
        await quiet(350);
        expect(region.sent).toEqual([]);
    });

    it('also forwards postings through the same session path', async () => {
        const west = makeRegion('west', ['east'], config);
        const east = makeRegion('east', ['west'], config);
        await east.events.subscribe(actorFor(appUid), 'remote', { subject: 'notif:app-user' });
        await posted(east);
        await quiet(100);
        const { dismissed, ...postedInput } = input();
        await west.events.dispatchNotif({ ...postedInput, value: { title: 'Hello' } });
        await arrived(east);
        expect(east.sent[0].event).toMatchObject({ op: 'post', uid: 'one', notification: { title: 'Hello' } });
    });
});
