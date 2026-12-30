import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    onTestFinished,
    vi,
} from 'vitest';
import murmurhash from 'murmurhash';
import type { Actor } from '../../core/actor.ts';
import { SYSTEM_ACTOR, makeActor as resolveActor } from '../../core/actor.ts';
import { PuterServer } from '../../server.ts';
import { testJobContext } from '../jobs/jobsTestUtil.ts';
import {
    bucketTag,
    IncrNotAppliedError,
} from '../../stores/metering/MeteringBufferStore.ts';
import { actorMonthRecord, setupTestServer } from '../../testUtil.ts';
import type { IConfig } from '../../types.ts';
import {
    DEFAULT_FREE_SUBSCRIPTION,
    DEFAULT_STORAGE_RESERVE_SHARE,
    ORG_SEAT_FREE_SUBSCRIPTION,
    UNLIMITED_SUBSCRIPTION,
    DEFAULT_TEMP_SUBSCRIPTION,
    GLOBAL_APP_KEY,
    METRICS_V2_PREFIX,
    OTHER_USAGE_TYPE,
    PERIOD_ESCAPE,
    POLICY_PREFIX,
    USAGE_DETAIL_SHARD_COUNT,
    isFreeSubscription,
    subscriptionOverride,
} from './consts.ts';
import { subscriptionSatisfies } from './enforcement.ts';
import type { MeteringService } from './MeteringService.ts';
import type { CreditHold, UsageInput } from './types.ts';
import { detailShardOf } from './usageDetail.ts';
import { toMicroCents } from './utils.ts';

/** A month before `OCTOBER_MONTH_ISO`. */
const SEPTEMBER_MONTH_ISO = '2026-09-25T12:00:00Z';
const OCTOBER_MONTH_ISO = '2026-10-15T12:00:00Z';

const escape = (usageType: string) => usageType.replace(/\./g, PERIOD_ESCAPE);

/** `MeteringService`'s own month string — real clock, whatever it is now. */
const currentMonthString = (): string => {
    const now = new Date();
    return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
};

/**
 * How many `incr` calls one buffered write of `types` costs against the actor's
 * own usage item(s): one totals write plus one per distinct detail shard the
 * types hash to.
 */
const usageWriteCalls = (types: string[]): number =>
    1 + new Set(types.map((t) => detailShardOf(t))).size;

/** `MeteringService`'s private `globalUsageKey`, replicated for assertions. */
const globalUsageKeyFor = (
    userId: string,
    appId: string,
    month: string,
    shardCount: number,
): string =>
    `${METRICS_V2_PREFIX}:puter:${murmurhash.v3(`${userId}:${appId}`) % shardCount}:${month}`;

/** `MeteringService`'s private `appUsageKey`, replicated for assertions. */
const appUsageKeyFor = (
    appId: string,
    userId: string,
    month: string,
    shardCount: number,
): string =>
    `${METRICS_V2_PREFIX}:app:${appId}:${murmurhash.v3(`${appId}${userId}`) % shardCount}:${month}`;

describe('MeteringService', () => {
    let server: PuterServer;
    let target: MeteringService;
    let originalShardCount: number;

    // Resolvers and extra policies are stored on private fields of the service
    // and there's no public reset. Tests that register hooks pollute later
    // tests, so we snapshot the originals once and restore after each test.
    type Internals = {
        subscriptionResolvers: unknown[];
        defaultSubscriptionResolvers: unknown[];
        extraPolicies: unknown[];
        pendingAuxPromises: Set<Promise<unknown>>;
    };
    let internals: Internals;
    let snapshot: {
        subs: unknown[];
        defs: unknown[];
        pols: unknown[];
    };

    beforeAll(async () => {
        server = await setupTestServer();
        target = server.services.metering;
        // Smaller shard count makes getGlobalUsage cheap in tests; the
        // production value (10000) means ~100 batchGet round-trips per call.
        originalShardCount = (target.constructor as typeof MeteringService)
            .GLOBAL_SHARD_COUNT;
        (target.constructor as typeof MeteringService).GLOBAL_SHARD_COUNT = 4;
        (target.constructor as typeof MeteringService).APP_SHARD_COUNT = 4;

        internals = target as unknown as Internals;
        snapshot = {
            subs: [...internals.subscriptionResolvers],
            defs: [...internals.defaultSubscriptionResolvers],
            pols: [...internals.extraPolicies],
        };

        // Usage counters accumulate in a buffer that a background loop writes
        // onward. Stop that loop so tests settle it explicitly and never race
        // a cycle firing mid-assertion.
        await server.stores.meteringBuffer.onServerShutdown();
    });

    afterEach(async () => {
        internals.subscriptionResolvers.length = 0;
        internals.subscriptionResolvers.push(...snapshot.subs);
        internals.defaultSubscriptionResolvers.length = 0;
        internals.defaultSubscriptionResolvers.push(...snapshot.defs);
        internals.extraPolicies.length = 0;
        internals.extraPolicies.push(...snapshot.pols);

        // Drain this test's fire-and-forget aux writes so none of them land
        // during the next test's window and get caught by its incr spy.
        await Promise.allSettled([...internals.pendingAuxPromises]);
    });

    afterAll(async () => {
        (target.constructor as typeof MeteringService).GLOBAL_SHARD_COUNT =
            originalShardCount;
        (target.constructor as typeof MeteringService).APP_SHARD_COUNT =
            originalShardCount;
        await server?.shutdown();
    });

    // Each test uses a fresh user so KV state from one test never leaks into
    // the next. Email present → registered-user policy; absent → temp.
    let actor: Actor;
    let nextUserId = 1;
    const makeUser = (
        overrides: Partial<Actor['user']> = {},
    ): Actor['user'] => ({
        id: nextUserId++,
        uuid: `meter-user-${Math.random().toString(36).slice(2)}`,
        username: 'meter-user',
        email: 'meter@test.com',
        ...overrides,
    });
    const makeActor = (overrides: Partial<Actor> = {}): Actor => ({
        user: makeUser(),
        ...overrides,
    });
    beforeEach(() => {
        actor = makeActor();
    });

    // Aux KV writes inside increment paths are fire-and-forget; this helper
    // polls until the assertion passes so tests stay deterministic without
    // arbitrary sleeps.
    const waitFor = (fn: () => unknown | Promise<unknown>) =>
        vi.waitFor(fn, { timeout: 2000, interval: 10 });

    /** Counts reads of `uuid`'s addons record from here on. */
    const watchAddonsReads = (uuid: string) => {
        const key = `${POLICY_PREFIX}:actor:${uuid}:addons`;
        const getSpy = vi.spyOn(server.stores.kv, 'get');
        return {
            count: () =>
                getSpy.mock.calls.filter(([args]) => args.key === key).length,
            restore: () => getSpy.mockRestore(),
        };
    };

    // ── Subscriptions ────────────────────────────────────────────────

    describe('getActorSubscription', () => {
        it('returns the registered-user free policy for a user with email', async () => {
            const policy = await target.getActorSubscription(actor);
            expect(policy.id).toBe(DEFAULT_FREE_SUBSCRIPTION);
            expect(policy.monthUsageAllowance).toBeGreaterThan(0);
        });

        it('returns the temp policy for a user without email', async () => {
            const tempActor: Actor = {
                user: makeUser({ email: null }),
            };
            const policy = await target.getActorSubscription(tempActor);
            expect(policy.id).toBe(DEFAULT_TEMP_SUBSCRIPTION);
        });

        it('runs the default resolvers in the order they asked for, not the order they arrived', async () => {
            const seatLike = {
                id: 'seat-like',
                monthUsageAllowance: toMicroCents(1),
                monthlyStorageAllowance: 1024,
            };
            const domainLike = {
                id: 'domain-like',
                monthUsageAllowance: toMicroCents(5),
                monthlyStorageAllowance: 2048,
            };
            target.registerPolicy(seatLike);
            target.registerPolicy(domainLike);

            // Registered first, as the extension layer is: it still loses.
            target.registerDefaultSubscriptionResolver(
                async () => 'domain-like',
            );
            target.registerDefaultSubscriptionResolver(
                async () => 'seat-like',
                {
                    priority: 10,
                },
            );

            const policy = await target.getActorSubscription(actor);
            expect(policy.id).toBe('seat-like');
        });

        it('calls a plan nobody bought a default, however generous it is', async () => {
            const generous = {
                id: 'generous-default',
                monthUsageAllowance: toMicroCents(5),
                monthlyStorageAllowance: 1024,
            };
            target.registerPolicy(generous);
            target.registerDefaultSubscriptionResolver(
                async () => 'generous-default',
            );

            const defaulted = makeActor();
            expect(await target.getActorSubscription(defaulted)).toMatchObject({
                id: 'generous-default',
            });
            expect(
                (await target.getActorSubscriptionStatus(defaulted)).paid,
            ).toBe(false);
        });

        it('calls the same plan paid once something subscribed the actor to it', async () => {
            const generous = {
                id: 'bought-plan',
                monthUsageAllowance: toMicroCents(5),
                monthlyStorageAllowance: 1024,
            };
            target.registerPolicy(generous);
            target.registerSubscriptionResolver(async () => 'bought-plan');

            const subscribed = makeActor();
            expect(await target.getActorSubscription(subscribed)).toMatchObject(
                {
                    id: 'bought-plan',
                },
            );
            expect(
                (await target.getActorSubscriptionStatus(subscribed)).paid,
            ).toBe(true);
        });

        it('counts unlimited as paid, so a deployment that turned it on keeps its caps', async () => {
            const cfg = (
                target as unknown as { config: Record<string, unknown> }
            ).config;
            const saved = cfg.unlimitedMetering;
            cfg.unlimitedMetering = true;
            try {
                const anyone = makeActor();
                expect((await target.getActorSubscription(anyone)).id).toBe(
                    UNLIMITED_SUBSCRIPTION,
                );
                expect(
                    (await target.getActorSubscriptionStatus(anyone)).paid,
                ).toBe(true);
            } finally {
                cfg.unlimitedMetering = saved;
            }
        });

        it('calls it a default when the explicit id names no registered policy', async () => {
            const fallback = {
                id: 'registered-default',
                monthUsageAllowance: toMicroCents(5),
                monthlyStorageAllowance: 1024,
            };
            target.registerPolicy(fallback);
            target.registerDefaultSubscriptionResolver(
                async () => 'registered-default',
            );
            // As an extension that failed to load would name.
            target.registerSubscriptionResolver(async () => 'ghost-plan');

            const actorOnGhost = makeActor();
            expect((await target.getActorSubscription(actorOnGhost)).id).toBe(
                'registered-default',
            );
            expect(
                await target.getActorSubscriptionStatus(actorOnGhost),
            ).toMatchObject({ paid: false, unregistered: true });
        });

        it('says when a default names no registered policy', async () => {
            const statusOf = (actor: Actor) =>
                target.getActorSubscriptionStatus(actor);
            expect(await statusOf(makeActor())).toMatchObject({
                unregistered: false,
            });
            target.registerDefaultSubscriptionResolver(
                async () => 'ghost-default',
            );
            expect(await statusOf(makeActor())).toMatchObject({
                paid: false,
                unregistered: true,
            });
        });

        it('calls a free plan unpaid even when it was subscribed to', async () => {
            target.registerSubscriptionResolver(
                async () => ORG_SEAT_FREE_SUBSCRIPTION,
            );
            const seat = makeActor();
            expect((await target.getActorSubscriptionStatus(seat)).paid).toBe(
                false,
            );
        });

        it('counts a plan registered as free as free wherever free-ness is asked', async () => {
            target.registerPolicy({
                id: 'registered-free',
                monthUsageAllowance: toMicroCents(1),
                monthlyStorageAllowance: 1024,
                free: true,
            });
            target.registerSubscriptionResolver(async () => 'registered-free');

            const holder = makeActor();
            expect((await target.getActorSubscription(holder)).id).toBe(
                'registered-free',
            );
            expect((await target.getActorSubscriptionStatus(holder)).paid).toBe(
                false,
            );
            expect(isFreeSubscription('registered-free')).toBe(true);
            expect(subscriptionSatisfies('registered-free', true)).toBe(false);
            expect(
                subscriptionOverride(
                    { [DEFAULT_FREE_SUBSCRIPTION]: 7 },
                    'registered-free',
                ),
            ).toBe(7);
        });

        it('lets a provisional answer win, but only for the fallback window', async () => {
            target.registerPolicy({
                id: 'provisional-plan',
                monthUsageAllowance: toMicroCents(1),
                monthlyStorageAllowance: 1024,
            });
            target.registerPolicy({
                id: 'later-default',
                monthUsageAllowance: toMicroCents(5),
                monthlyStorageAllowance: 1024,
            });
            const first = vi.fn(async () => ({
                id: 'provisional-plan',
                provisional: true,
            }));
            target.registerDefaultSubscriptionResolver(first, { priority: 10 });
            target.registerDefaultSubscriptionResolver(
                async () => 'later-default',
            );

            const status = await target.getActorSubscriptionStatus(actor);
            expect(status.policy.id).toBe('provisional-plan');
            expect(status.provisional).toBe(true);

            const { SUBSCRIPTION_FALLBACK_CACHE_MS: fallbackMs } =
                target.constructor as typeof MeteringService;
            const now = Date.now();
            const dateNow = vi.spyOn(Date, 'now');
            try {
                dateNow.mockReturnValue(now + fallbackMs + 1);
                await target.getActorSubscription(actor);
                expect(first).toHaveBeenCalledTimes(2);
            } finally {
                dateNow.mockRestore();
            }
        });

        it('uses the first non-empty subscription resolver', async () => {
            const customPolicy = {
                id: 'custom-paid',
                monthUsageAllowance: toMicroCents(10),
                monthlyStorageAllowance: 1024 * 1024 * 1024,
            };
            target.registerPolicy(customPolicy);
            const stub = vi.fn(async () => 'custom-paid');
            target.registerSubscriptionResolver(stub);

            const policy = await target.getActorSubscription(actor);
            expect(policy.id).toBe('custom-paid');
            expect(stub).toHaveBeenCalledWith(actor);
        });

        // Resolvers are asked concurrently, but the answer must be the one
        // asking them one at a time, in order, would give.
        describe('concurrent resolvers', () => {
            const lookupFailedFor = (who: Actor) =>
                (
                    target as unknown as {
                        subscriptionCache: Map<
                            string,
                            { lookupFailed: boolean }
                        >;
                    }
                ).subscriptionCache.get(who.user!.uuid as string)?.lookupFailed;
            const sleep = (ms: number) =>
                new Promise((resolve) => setTimeout(resolve, ms));

            it('starts every resolver in both lists before any answers', async () => {
                const started: string[] = [];
                let release!: () => void;
                const gate = new Promise<null>((resolve) => {
                    release = () => resolve(null);
                });
                target.registerDefaultSubscriptionResolver(async () => {
                    started.push('default');
                    return gate;
                });
                target.registerSubscriptionResolver(async () => {
                    started.push('first');
                    return gate;
                });
                target.registerSubscriptionResolver(async () => {
                    started.push('second');
                    return null;
                });

                const pending = target.getActorSubscription(actor);
                expect(started).toEqual(['default', 'first', 'second']);
                release();
                expect((await pending).id).toBe(DEFAULT_FREE_SUBSCRIPTION);
            });

            it('keeps the earlier resolver`s answer when a later one settles first', async () => {
                for (const id of ['slow-plan', 'fast-plan'])
                    target.registerPolicy({
                        id,
                        monthUsageAllowance: toMicroCents(10),
                        monthlyStorageAllowance: 1024,
                    });
                target.registerSubscriptionResolver(async () => {
                    await sleep(20);
                    return 'slow-plan';
                });
                target.registerSubscriptionResolver(async () => 'fast-plan');

                expect((await target.getActorSubscription(actor)).id).toBe(
                    'slow-plan',
                );
                expect(lookupFailedFor(actor)).toBe(false);
            });

            it('counts a failure ahead of the winner as a failed lookup', async () => {
                target.registerPolicy({
                    id: 'after-failure',
                    monthUsageAllowance: toMicroCents(10),
                    monthlyStorageAllowance: 1024,
                });
                const warn = vi
                    .spyOn(console, 'warn')
                    .mockImplementation(() => {});
                try {
                    target.registerSubscriptionResolver(async () => {
                        await sleep(10);
                        throw new Error('store down');
                    });
                    target.registerSubscriptionResolver(
                        async () => 'after-failure',
                    );

                    expect((await target.getActorSubscription(actor)).id).toBe(
                        'after-failure',
                    );
                    expect(lookupFailedFor(actor)).toBe(true);
                    expect(warn).toHaveBeenCalledWith(
                        '[metering] subscription resolver failed',
                        expect.any(Error),
                    );
                } finally {
                    warn.mockRestore();
                }
            });

            it('ignores failures after the winner, with no warning or unhandled rejection', async () => {
                target.registerPolicy({
                    id: 'early-winner',
                    monthUsageAllowance: toMicroCents(10),
                    monthlyStorageAllowance: 1024,
                });
                const unhandled = vi.fn();
                process.on('unhandledRejection', unhandled);
                const warn = vi
                    .spyOn(console, 'warn')
                    .mockImplementation(() => {});
                try {
                    target.registerSubscriptionResolver(async () => {
                        await sleep(10);
                        return 'early-winner';
                    });
                    target.registerSubscriptionResolver(async () => {
                        throw new Error('later, async');
                    });
                    target.registerSubscriptionResolver(() => {
                        throw new Error('later, sync');
                    });

                    expect((await target.getActorSubscription(actor)).id).toBe(
                        'early-winner',
                    );
                    expect(lookupFailedFor(actor)).toBe(false);
                    await sleep(20);
                    expect(warn).not.toHaveBeenCalledWith(
                        '[metering] subscription resolver failed',
                        expect.anything(),
                    );
                    expect(unhandled).not.toHaveBeenCalled();
                } finally {
                    warn.mockRestore();
                    process.off('unhandledRejection', unhandled);
                }
            });
        });

        it('falls through to the default resolver when the primary returns nothing', async () => {
            const customDefault = {
                id: 'custom-default',
                monthUsageAllowance: toMicroCents(2),
                monthlyStorageAllowance: 1024 * 1024 * 1024,
            };
            target.registerPolicy(customDefault);
            target.registerSubscriptionResolver(async () => null);
            target.registerDefaultSubscriptionResolver(
                async () => 'custom-default',
            );
            const policy = await target.getActorSubscription(actor);
            expect(policy.id).toBe('custom-default');
        });

        describe('a default plan with minimums', () => {
            const atLeast = {
                monthUsageAllowance: toMicroCents(100),
                storageBytes: 1024 ** 4,
            };
            const policyOf = async (
                plan: Parameters<typeof target.registerPolicy>[0],
                { bought = false } = {},
            ) => {
                target.registerPolicy(plan);
                target.registerDefaultSubscriptionResolver(async () => ({
                    id: bought ? DEFAULT_FREE_SUBSCRIPTION : plan.id,
                    atLeast,
                }));
                if (bought)
                    target.registerSubscriptionResolver(async () => plan.id);
                return target.getActorSubscription(actor);
            };
            const plan = (id: string, dollars: number, rest = {}) =>
                ({
                    id,
                    monthUsageAllowance: toMicroCents(dollars),
                    monthlyStorageAllowance: 1024,
                    ...rest,
                }) as Parameters<typeof target.registerPolicy>[0];

            it('raises its own allowance, which the budget is counted from', async () => {
                expect(await policyOf(plan('least-default', 5))).toMatchObject({
                    id: 'least-default',
                    monthUsageAllowance: atLeast.monthUsageAllowance,
                    atLeast,
                });
                expect(
                    (await target.getAllowedUsage(actor)).monthUsageAllowance,
                ).toBe(toMicroCents(100));
            });

            it('raises a bought plan that gives less, and keeps it bought', async () => {
                expect(
                    await policyOf(plan('least-small', 9), { bought: true }),
                ).toMatchObject({
                    id: 'least-small',
                    monthUsageAllowance: toMicroCents(100),
                });
                expect(
                    (await target.getActorSubscriptionStatus(actor)).paid,
                ).toBe(true);
            });

            it('leaves a bought plan that gives more', async () => {
                const policy = await policyOf(plan('least-big', 200), {
                    bought: true,
                });
                expect(policy.monthUsageAllowance).toBe(toMicroCents(200));
            });

            it('gives nothing to a plan without allowance, and no limit to an unmetered one', async () => {
                const none = await policyOf(
                    plan('least-none', 0, { noAllowance: true }),
                );
                expect(none.monthUsageAllowance).toBe(0);
                expect(none.atLeast).toBeUndefined();
                target.invalidateActorSubscription(actor.user.uuid!);
                const unmetered = await policyOf(plan('least-unmetered', 0), {
                    bought: true,
                });
                expect(unmetered.monthUsageAllowance).toBe(0);
            });
        });

        // A resolver can name a policy nobody registered — an extension that
        // failed to load, or a plan renamed on one side only. Every caller
        // reads fields straight off the result, so handing back a policy is
        // the difference between a downgrade and a 500 on every gated route.
        it('falls back to a free policy when a resolver names an unregistered plan', async () => {
            target.registerSubscriptionResolver(async () => 'ghost-plan');

            const policy = await target.getActorSubscription(actor);
            expect(policy.id).toBe(DEFAULT_FREE_SUBSCRIPTION);
            expect(policy.monthUsageAllowance).toBeGreaterThan(0);
        });

        it('falls back when the default resolver names one too', async () => {
            target.registerSubscriptionResolver(async () => 'ghost-plan');
            target.registerDefaultSubscriptionResolver(
                async () => 'ghost-default',
            );

            const tempActor: Actor = { user: makeUser({ email: null }) };
            const policy = await target.getActorSubscription(tempActor);
            expect(policy.id).toBe(DEFAULT_TEMP_SUBSCRIPTION);
        });

        // Rate and concurrency gates resolve the subscription on every gated
        // request, and a resolver may reach a remote store to answer. Without
        // the cache, adding a tiered limit to a hot route would add a round
        // trip to that route.
        it('resolves once per actor within the cache window', async () => {
            const stub = vi.fn(async () => null);
            target.registerSubscriptionResolver(stub);

            await target.getActorSubscription(actor);
            await target.getActorSubscription(actor);
            await target.getActorSubscription(actor);

            expect(stub).toHaveBeenCalledTimes(1);
        });

        it('caches per actor, not globally', async () => {
            const other: Actor = { user: makeUser({ email: null }) };
            const stub = vi.fn(async () => null);
            target.registerSubscriptionResolver(stub);

            expect((await target.getActorSubscription(actor)).id).toBe(
                DEFAULT_FREE_SUBSCRIPTION,
            );
            expect((await target.getActorSubscription(other)).id).toBe(
                DEFAULT_TEMP_SUBSCRIPTION,
            );
            expect(stub).toHaveBeenCalledTimes(2);
        });

        it('re-resolves after the entry is invalidated', async () => {
            const stub = vi.fn(async () => null);
            target.registerSubscriptionResolver(stub);

            await target.getActorSubscription(actor);
            expect(stub).toHaveBeenCalledTimes(1);

            // What a purchase or cancellation calls, so a new plan applies
            // to the very next request rather than at the end of the window.
            target.invalidateActorSubscription(actor.user!.uuid as string);

            await target.getActorSubscription(actor);
            expect(stub).toHaveBeenCalledTimes(2);
        });

        it('announces an invalidation so other nodes drop their copy too', async () => {
            const seen = vi.fn();
            server.clients.event.on(
                'outer.pubsub.metering.subscription-changed',
                seen,
            );

            target.invalidateActorSubscription('some-user-uuid');

            // `outer.pubsub.*` is the channel that reaches sibling nodes and
            // peer clusters — a local-only drop would leave every other node
            // serving the old tier until its entry expired.
            expect(seen).toHaveBeenCalledWith(
                'outer.pubsub.metering.subscription-changed',
                { userUuid: 'some-user-uuid' },
                expect.anything(),
            );
            server.clients.event.off(
                'outer.pubsub.metering.subscription-changed',
                seen,
            );
        });

        it('does not cache a resolver result that predates invalidation', async () => {
            let finishLookup!: () => void;
            const blocked = new Promise<void>((resolve) => {
                finishLookup = resolve;
            });
            const resolver = vi.fn(async () => {
                await blocked;
                return null;
            });
            target.registerDefaultSubscriptionResolver(resolver);

            const pending = target.getActorSubscription(actor);
            target.invalidateActorSubscription(actor.user.uuid!);
            finishLookup();
            await pending;

            await target.getActorSubscription(actor);
            expect(resolver).toHaveBeenCalledTimes(2);
        });

        it('drops its own copy when another node announces a change', async () => {
            const stub = vi.fn(async () => null);
            target.registerSubscriptionResolver(stub);

            await target.getActorSubscription(actor);
            expect(stub).toHaveBeenCalledTimes(1);

            // What arrives on a node that did not handle the purchase.
            server.clients.event.emit(
                'outer.pubsub.metering.subscription-changed',
                { userUuid: actor.user!.uuid as string },
                {},
            );
            await vi.waitFor(async () => {
                await target.getActorSubscription(actor);
                expect(stub).toHaveBeenCalledTimes(2);
            });
        });

        it('re-resolves once the cache window has passed', async () => {
            const stub = vi.fn(async () => null);
            target.registerSubscriptionResolver(stub);

            await target.getActorSubscription(actor);
            const cacheMs = (
                target.constructor as unknown as {
                    SUBSCRIPTION_CACHE_MS: number;
                }
            ).SUBSCRIPTION_CACHE_MS;
            const now = Date.now();
            vi.spyOn(Date, 'now').mockReturnValue(now + cacheMs + 1);
            await target.getActorSubscription(actor);
            vi.mocked(Date.now).mockRestore();

            expect(stub).toHaveBeenCalledTimes(2);
        });

        // An actor built from a few row fields can't be resolved by email, so
        // its answer must not stand in for the account's plan.
        it('never caches an answer resolved without the email, but serves one from the cache', async () => {
            target.registerPolicy({
                id: 'by-email',
                monthUsageAllowance: toMicroCents(5),
                monthlyStorageAllowance: 1024 * 1024 * 1024,
            });
            const stub = vi.fn(async (a: Actor) =>
                a.user.email ? 'by-email' : null,
            );
            target.registerDefaultSubscriptionResolver(stub);
            const { email: _email, ...partialUser } = actor.user;
            const partial: Actor = { user: partialUser };

            expect((await target.getActorSubscription(partial)).id).toBe(
                DEFAULT_TEMP_SUBSCRIPTION,
            );
            expect((await target.getActorSubscription(actor)).id).toBe(
                'by-email',
            );
            expect((await target.getActorSubscription(partial)).id).toBe(
                'by-email',
            );
            expect(stub).toHaveBeenCalledTimes(2);
        });

        // Resolvers key on `id` too.
        it('never caches an answer resolved without a numeric id, but serves one from the cache', async () => {
            target.registerPolicy({
                id: 'by-id',
                monthUsageAllowance: toMicroCents(5),
                monthlyStorageAllowance: 1024 * 1024 * 1024,
            });
            const stub = vi.fn(async (a: Actor) =>
                typeof a.user.id === 'number' ? 'by-id' : null,
            );
            target.registerDefaultSubscriptionResolver(stub);
            const { id: _id, ...partialUser } = actor.user;
            const partial: Actor = { user: partialUser };

            expect((await target.getActorSubscription(partial)).id).toBe(
                DEFAULT_FREE_SUBSCRIPTION,
            );
            expect((await target.getActorSubscription(actor)).id).toBe('by-id');
            // From the full actor's cache entry; the partial call wrote none.
            expect((await target.getActorSubscription(partial)).id).toBe(
                'by-id',
            );
            expect(stub).toHaveBeenCalledTimes(2);
        });

        // `email` is checked for presence, not truth: a temp user (`null`)
        // is a real answer, unlike an actor missing the field entirely.
        it('caches an email: null actor same as any other', async () => {
            const stub = vi.fn(async () => null);
            target.registerSubscriptionResolver(stub);
            const tempActor: Actor = { user: makeUser({ email: null }) };

            await target.getActorSubscription(tempActor);
            await target.getActorSubscription(tempActor);

            expect(stub).toHaveBeenCalledTimes(1);
        });

        it('keeps a fresh successful answer over a failure that resolves after it', async () => {
            target.registerPolicy({
                id: 'concurrent-paid',
                monthUsageAllowance: toMicroCents(10),
                monthlyStorageAllowance: 1024 * 1024 * 1024,
            });
            let releaseFailure!: () => void;
            let releaseSuccess!: () => void;
            const failureGate = new Promise<void>((r) => {
                releaseFailure = r;
            });
            const successGate = new Promise<void>((r) => {
                releaseSuccess = r;
            });
            const stub = vi
                .fn<(a: Actor) => Promise<string | null>>()
                .mockImplementationOnce(async () => {
                    await failureGate;
                    throw new Error('store unavailable');
                })
                .mockImplementationOnce(async () => {
                    await successGate;
                    return 'concurrent-paid';
                });
            target.registerSubscriptionResolver(stub);

            // Two concurrent cache misses for the same actor.
            const failing = target.getActorSubscription(actor);
            const succeeding = target.getActorSubscription(actor);

            // The good answer lands and caches first...
            releaseSuccess();
            expect((await succeeding).id).toBe('concurrent-paid');
            // ...then the failed one finishes after it, and must not
            // replace what already cached.
            releaseFailure();
            expect((await failing).id).toBe('concurrent-paid');

            expect((await target.getActorSubscription(actor)).id).toBe(
                'concurrent-paid',
            );
            expect(stub).toHaveBeenCalledTimes(2);
        });

        it('caches the fallback from a failed resolver only briefly', async () => {
            target.registerPolicy({
                id: 'flaky-paid',
                monthUsageAllowance: toMicroCents(10),
                monthlyStorageAllowance: 1024 * 1024 * 1024,
            });
            const stub = vi
                .fn<() => Promise<string | null>>()
                .mockRejectedValueOnce(new Error('store unavailable'))
                .mockResolvedValue('flaky-paid');
            target.registerSubscriptionResolver(stub);

            expect((await target.getActorSubscription(actor)).id).toBe(
                DEFAULT_FREE_SUBSCRIPTION,
            );
            // Reused for the short window rather than re-asked per request.
            expect((await target.getActorSubscription(actor)).id).toBe(
                DEFAULT_FREE_SUBSCRIPTION,
            );
            expect(stub).toHaveBeenCalledTimes(1);

            const { SUBSCRIPTION_FALLBACK_CACHE_MS: fallbackMs } =
                target.constructor as typeof MeteringService;
            expect(fallbackMs).toBeLessThan(
                (target.constructor as typeof MeteringService)
                    .SUBSCRIPTION_CACHE_MS,
            );
            const now = Date.now();
            vi.spyOn(Date, 'now').mockReturnValue(now + fallbackMs + 1);
            try {
                expect((await target.getActorSubscription(actor)).id).toBe(
                    'flaky-paid',
                );
            } finally {
                vi.mocked(Date.now).mockRestore();
            }
            expect(stub).toHaveBeenCalledTimes(2);
        });

        it('rejects an actor with no user uuid', async () => {
            await expect(
                target.getActorSubscription({
                    user: { uuid: '' },
                }),
            ).rejects.toMatchObject({ statusCode: 403 });
        });
    });

    // ── Addons ───────────────────────────────────────────────────────

    describe('getActorSubscriptionStatus', () => {
        it('answers a resolved plan as not provisional', async () => {
            target.registerPolicy({
                id: 'status-paid',
                monthUsageAllowance: toMicroCents(5),
                monthlyStorageAllowance: 1024,
            });
            target.registerSubscriptionResolver(async () => 'status-paid');

            const status = await target.getActorSubscriptionStatus(actor);
            expect(status).toMatchObject({
                policy: { id: 'status-paid' },
                paid: true,
                provisional: false,
            });
        });

        it('marks the fallback a failed resolver causes as provisional, cached or not', async () => {
            target.registerSubscriptionResolver(async () => {
                throw new Error('store down');
            });

            const first = await target.getActorSubscriptionStatus(actor);
            expect(first).toMatchObject({
                policy: { id: DEFAULT_FREE_SUBSCRIPTION },
                paid: false,
                provisional: true,
            });
            const again = await target.getActorSubscriptionStatus(actor);
            expect(again.provisional).toBe(true);
            // The plain read still answers with the fallback.
            expect((await target.getActorSubscription(actor)).id).toBe(
                DEFAULT_FREE_SUBSCRIPTION,
            );
        });

        const pastFallbackWindow = async (run: () => Promise<void>) => {
            const { SUBSCRIPTION_FALLBACK_CACHE_MS: fallbackMs } =
                target.constructor as typeof MeteringService;
            const now = Date.now();
            const dateNow = vi.spyOn(Date, 'now');
            try {
                dateNow.mockReturnValue(now + fallbackMs + 1);
                await run();
            } finally {
                dateNow.mockRestore();
            }
        };

        for (const [label, defaultAnswer] of [
            ['throws', () => Promise.reject(new Error('store down'))],
            [
                'answers provisionally',
                async () => ({
                    id: 'status-default',
                    provisional: true,
                }),
            ],
        ] as const) {
            it(`keeps an explicit plan, but asks again soon, when a default ${label}`, async () => {
                target.registerPolicy({
                    id: 'status-default',
                    monthUsageAllowance: toMicroCents(1),
                    monthlyStorageAllowance: 1024,
                });
                target.registerPolicy({
                    id: 'status-explicit',
                    monthUsageAllowance: toMicroCents(5),
                    monthlyStorageAllowance: 1024,
                });
                target.registerDefaultSubscriptionResolver(
                    defaultAnswer as never,
                    { priority: 10 },
                );
                const explicit = vi.fn(async () => 'status-explicit');
                target.registerSubscriptionResolver(explicit);

                expect(
                    await target.getActorSubscriptionStatus(actor),
                ).toMatchObject({
                    policy: { id: 'status-explicit' },
                    paid: true,
                    provisional: false,
                });
                // The default may have guaranteed more than the plan gives.
                await pastFallbackWindow(async () => {
                    await target.getActorSubscription(actor);
                });
                expect(explicit).toHaveBeenCalledTimes(2);
            });
        }

        it('marks a default that wins after another default threw as provisional', async () => {
            target.registerDefaultSubscriptionResolver(
                async () => {
                    throw new Error('store down');
                },
                { priority: 10 },
            );
            const status = await target.getActorSubscriptionStatus(actor);
            expect(status.provisional).toBe(true);
        });

        it('marks a provisional answer with no plan as provisional', async () => {
            target.registerSubscriptionResolver(async () => ({
                id: null,
                provisional: true,
            }));
            const status = await target.getActorSubscriptionStatus(actor);
            expect(status).toMatchObject({
                policy: { id: DEFAULT_FREE_SUBSCRIPTION },
                provisional: true,
            });
        });

        it('marks an answer for an actor missing a keyed field as provisional', async () => {
            const { id: _id, ...partialUser } = actor.user;
            const status = await target.getActorSubscriptionStatus({
                user: partialUser,
            });
            expect(status.provisional).toBe(true);
        });
    });

    describe('getActorAddons / updateAddonCredit', () => {
        it('returns an empty addon map for a fresh user', async () => {
            const addons = await target.getActorAddons(actor);
            expect(addons).toEqual({});
        });

        it('updateAddonCredit increments purchasedCredits', async () => {
            await target.updateAddonCredit(actor.user.uuid!, 1000);
            const addons = await target.getActorAddons(actor);
            expect(addons.purchasedCredits).toBe(1000);

            await target.updateAddonCredit(actor.user.uuid!, 500);
            const updated = await target.getActorAddons(actor);
            expect(updated.purchasedCredits).toBe(1500);
        });

        it('updateAddonCredit throws without a userId', async () => {
            await expect(target.updateAddonCredit('', 100)).rejects.toThrow();
        });

        it('reads both addon records consistently when asked', async () => {
            await target.updateAddonCredit(actor.user.uuid!, 1000);
            await server.stores.kv.incr({
                key: `${POLICY_PREFIX}:actor:${actor.user.uuid}:addonsConsumed`,
                pathAndAmountMap: { consumedPurchaseCredits: 400 },
            });
            const getSpy = vi.spyOn(server.stores.kv, 'get');

            const addons = await target.getActorAddons(actor, {
                consistentRead: true,
            });

            expect(addons).toMatchObject({
                purchasedCredits: 1000,
                consumedPurchaseCredits: 400,
            });
            expect(getSpy).toHaveBeenCalledTimes(2);
            for (const [args] of getSpy.mock.calls) {
                expect(args).toMatchObject({ consistentRead: true });
            }
            getSpy.mockRestore();
        });

        it('rejects getActorAddons for an actor with no user uuid', async () => {
            await expect(
                target.getActorAddons({ user: { uuid: '' } }),
            ).rejects.toMatchObject({ statusCode: 403 });
        });
    });

    // ── incrementUsage ───────────────────────────────────────────────

    describe('incrementUsage', () => {
        it('records cost, units, and count for a single usage type', async () => {
            const cost = 250;
            const result = await target.incrementUsage(
                actor,
                'kv:read',
                4,
                cost,
            );
            expect(result.total).toBe(cost);
            const record = result['kv:read'];
            expect(record).toMatchObject({ cost, units: 4, count: 1 });
        });

        it('escapes dots in usage type names so KV nested paths do not collide', async () => {
            await target.incrementUsage(actor, 'driver.foo.bar', 2, 100);
            const { usage } =
                await target.getActorCurrentMonthUsageDetails(actor);
            // Returned shape uses the escaped key (raw KV layout).
            const record = (usage as Record<string, unknown>)[
                escape('driver.foo.bar')
            ];
            expect(record).toMatchObject({ cost: 100, units: 2, count: 1 });
        });

        it('settles the allowance without waiting for the detail write', async () => {
            const totalsKey = `${METRICS_V2_PREFIX}:actor:${actor.user.uuid}:${currentMonthString()}`;
            let releaseDetail!: () => void;
            const detailGate = new Promise<void>((resolve) => {
                releaseDetail = resolve;
            });
            const buffer = server.stores.meteringBuffer;
            const original = buffer.incr.bind(buffer);
            let settled = false;
            const spy = vi
                .spyOn(buffer, 'incr')
                .mockImplementation(async (input) => {
                    if (input.key.includes(':detail:')) await detailGate;
                    if (
                        input.key === totalsKey &&
                        'allowanceUsed' in input.pathAndAmountMap
                    ) {
                        settled = true;
                    }
                    return original(input);
                });
            try {
                const pending = target.incrementUsage(actor, 'kv:read', 2, 50);
                await waitFor(() => expect(settled).toBe(true));
                releaseDetail();
                const result = await pending;
                expect(result['kv:read']).toMatchObject({ cost: 50, units: 2 });
            } finally {
                releaseDetail();
                spy.mockRestore();
            }
        });

        it('accumulates across calls', async () => {
            await target.incrementUsage(actor, 'kv:read', 1, 10);
            const second = await target.incrementUsage(actor, 'kv:read', 3, 20);
            expect(second.total).toBe(30);
            expect(second['kv:read']).toMatchObject({
                cost: 30,
                units: 4,
                count: 2,
            });
        });

        it.each([
            ['zero amount', 'kv:read', 0],
            ['empty usage type', '', 1],
        ])('skips when %s', async (_label, type, amount) => {
            const result = await target.incrementUsage(actor, type, amount, 5);
            expect(result).toEqual({ total: 0 });

            const { usage } =
                await target.getActorCurrentMonthUsageDetails(actor);
            expect(usage.total ?? 0).toBe(0);
        });

        it('normalizes a negative usageAmount to 1', async () => {
            const result = await target.incrementUsage(
                actor,
                'kv:read',
                -5,
                10,
            );
            expect(result['kv:read']).toMatchObject({ units: 1 });
        });

        it.each([
            ['infinite', Number.POSITIVE_INFINITY],
            ['NaN', Number.NaN],
        ])('counts an %s usageAmount as one unit', async (_label, amount) => {
            const result = await target.incrementUsage(
                actor,
                'kv:read',
                amount,
                10,
            );
            expect(result['kv:read']).toMatchObject({ units: 1, cost: 10 });
        });

        it('normalizes a negative costOverride to 1 and raises an alarm', async () => {
            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');
            const result = await target.incrementUsage(
                actor,
                'kv:read',
                1,
                -42,
            );
            expect(result['kv:read']).toMatchObject({ cost: 1, units: 1 });
            expect(alarmSpy).toHaveBeenCalledWith(
                expect.stringContaining('negative cost'),
                expect.stringContaining(actor.user!.email!),
                expect.objectContaining({ usageType: 'kv:read' }),
                'info',
                { channel: 'billing' },
            );
            alarmSpy.mockRestore();
        });

        it('treats a missing costOverride as zero cost', async () => {
            const result = await target.incrementUsage(actor, 'kv:read', 2);
            expect(result.total).toBe(0);
            expect(result['kv:read']).toMatchObject({
                cost: 0,
                units: 2,
                count: 1,
            });
        });

        it('writes the per-actor / per-app aux record', async () => {
            const appActor: Actor = resolveActor({
                user: makeUser(),
                app: { uid: 'my-app', id: 1 },
            });
            await target.incrementUsage(appActor, 'kv:read', 1, 100);
            await waitFor(async () => {
                const u = await target.getActorCurrentMonthAppUsageDetails(
                    appActor,
                    'my-app',
                );
                expect(u.total).toBe(100);
            });
        });

        it('consumes purchased credits once monthly allowance is exceeded', async () => {
            const overActor: Actor = { user: makeUser() };
            const sub = await target.getActorSubscription(overActor);
            await target.updateAddonCredit(overActor.user.uuid!, 5_000_000);

            // Spend the entire monthly allowance — no overage yet.
            await target.incrementUsage(
                overActor,
                'kv:read',
                1,
                sub.monthUsageAllowance,
            );
            // First overage of 1_000_000 micro-cents should pull from credits.
            await target.incrementUsage(overActor, 'kv:read', 1, 1_000_000);

            await waitFor(async () => {
                const addons = await target.getActorAddons(overActor);
                expect(addons.consumedPurchaseCredits).toBe(1_000_000);
            });
        });

        it('charges the allowance first and records the split on the month record', async () => {
            const overActor: Actor = { user: makeUser() };
            const sub = await target.getActorSubscription(overActor);
            await target.updateAddonCredit(overActor.user.uuid!, 5_000_000);

            // One increment that straddles the boundary: the allowance part
            // lands in `allowanceUsed`, only the rest draws down credit.
            await target.incrementUsage(
                overActor,
                'kv:read',
                1,
                sub.monthUsageAllowance + 1_000_000,
            );

            await waitFor(async () => {
                const { usage } =
                    await target.getActorCurrentMonthUsageDetails(overActor);
                expect(usage.allowanceUsed).toBe(sub.monthUsageAllowance);
                expect(usage.total).toBe(sub.monthUsageAllowance + 1_000_000);
                const addons = await target.getActorAddons(overActor);
                expect(addons.consumedPurchaseCredits).toBe(1_000_000);
            });
        });

        it('reads addons once while no purchased credit is left, again after a grant', async () => {
            const spender: Actor = { user: makeUser() };
            const sub = await target.getActorSubscription(spender);
            const addonsReads = watchAddonsReads(spender.user.uuid!);
            try {
                await target.incrementUsage(spender, 'kv:read', 1, 10);
                await target.incrementUsage(spender, 'kv:read', 1, 10);
                expect(addonsReads.count()).toBe(1);

                // A grant drops it, and the next overage draws on the grant.
                await target.updateAddonCredit(spender.user.uuid!, 5_000_000);
                await target.incrementUsage(
                    spender,
                    'kv:read',
                    1,
                    sub.monthUsageAllowance,
                );
                expect(addonsReads.count()).toBe(2);
            } finally {
                addonsReads.restore();
            }
            await waitFor(async () => {
                const addons = await target.getActorAddons(spender);
                expect(addons.consumedPurchaseCredits).toBe(20);
            });
        });

        it('reads addons on every increment while purchased credit is left', async () => {
            const holder: Actor = { user: makeUser() };
            await target.updateAddonCredit(holder.user.uuid!, 5_000_000);
            const addonsReads = watchAddonsReads(holder.user.uuid!);
            try {
                await target.incrementUsage(holder, 'kv:read', 1, 10);
                await target.incrementUsage(holder, 'kv:read', 1, 10);
                expect(addonsReads.count()).toBe(2);
            } finally {
                addonsReads.restore();
            }
        });

        it.each([
            [
                'on this node',
                (uuid: string) => target.updateAddonCredit(uuid, 5_000_000),
            ],
            [
                'by another node',
                async (uuid: string) => {
                    await server.stores.kv.incr({
                        key: `${POLICY_PREFIX}:actor:${uuid}:addons`,
                        pathAndAmountMap: { purchasedCredits: 5_000_000 },
                    });
                    server.clients.event.emit(
                        'outer.pubsub.metering.credits-changed',
                        { userUuid: uuid },
                        {},
                    );
                },
            ],
        ])(
            'draws overage from a top-up made %s once a stale first read after it catches up',
            async (_label, grant) => {
                const buyer: Actor = { user: makeUser() };
                const uuid = buyer.user.uuid!;
                const sub = await target.getActorSubscription(buyer);
                // Allowance spent with no purchased credit left.
                await target.incrementUsage(
                    buyer,
                    'kv:read',
                    1,
                    sub.monthUsageAllowance,
                );

                await grant(uuid);

                // The first addons read after the grant comes from a replica
                // that hasn't seen it yet, so the record isn't there.
                const addonsKey = `${POLICY_PREFIX}:actor:${uuid}:addons`;
                const realGet = server.clients.dynamo.get.bind(
                    server.clients.dynamo,
                );
                let lagging = true;
                const replicaLag = vi
                    .spyOn(server.clients.dynamo, 'get')
                    .mockImplementation(async (...args) => {
                        const response = await realGet(...args);
                        if (!lagging || args[1].key !== addonsKey)
                            return response;
                        lagging = false;
                        return { ...response, Item: undefined };
                    });
                try {
                    await target.incrementUsage(buyer, 'kv:read', 1, 1_000_000);
                    await target.incrementUsage(buyer, 'kv:read', 1, 1_000_000);
                } finally {
                    replicaLag.mockRestore();
                }
                expect(lagging).toBe(false);

                await waitFor(async () => {
                    const addons = await target.getActorAddons(buyer);
                    expect(addons.consumedPurchaseCredits).toBe(1_000_000);
                });
                expect(await target.hasAnyUsageCached(buyer)).toBe(true);
            },
        );
    });

    // ── overuse alarm ────────────────────────────────────────────────

    describe('overuse alarm', () => {
        const wasOveruseAlarmed = (alarmSpy: ReturnType<typeof vi.spyOn>) =>
            alarmSpy.mock.calls.some(
                (call) =>
                    typeof call[0] === 'string' &&
                    call[0].includes('usage exceeded'),
            );

        it('does not alarm when a single large request crosses the limit in one shot', async () => {
            const bigActor: Actor = { user: makeUser() };
            const sub = await target.getActorSubscription(bigActor);
            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');

            // Previous usage was 0 (under the allowance) — one big request that
            // blows straight past several multiples is legitimate, not abuse.
            await target.incrementUsage(
                bigActor,
                'ai:chat',
                1,
                sub.monthUsageAllowance * 5,
            );

            expect(wasOveruseAlarmed(alarmSpy)).toBe(false);
            alarmSpy.mockRestore();
        });

        it('does not alarm on further usage past the limit until the next multiple is crossed', async () => {
            const overActor: Actor = { user: makeUser() };
            const sub = await target.getActorSubscription(overActor);

            // Take them just over the allowance (into the 1x–2x band).
            await target.incrementUsage(
                overActor,
                'ai:chat',
                1,
                sub.monthUsageAllowance,
            );

            // A small further expense stays within the same band — no new
            // multiple crossed, so it shouldn't page.
            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');
            await target.incrementUsage(overActor, 'ai:chat', 1, 1_000);

            expect(wasOveruseAlarmed(alarmSpy)).toBe(false);
            alarmSpy.mockRestore();
        });

        it('alarms when a whole multiple of the allowance is crossed while already over', async () => {
            const overActor: Actor = { user: makeUser() };
            const sub = await target.getActorSubscription(overActor);

            // First expense takes them to the limit (1x) — no alarm yet.
            await target.incrementUsage(
                overActor,
                'ai:chat',
                1,
                sub.monthUsageAllowance,
            );

            // Spy only on the expense that crosses into 2x while already over.
            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');
            await target.incrementUsage(
                overActor,
                'ai:chat',
                1,
                sub.monthUsageAllowance,
            );

            expect(alarmSpy).toHaveBeenCalledWith(
                // The account is named by email — what someone reading the
                // alert needs to look it up.
                expect.stringContaining(overActor.user!.email!),
                expect.stringContaining('exceeded their credits'),
                expect.objectContaining({ totalUsage: expect.any(Number) }),
                // Low-urgency page, not a chat-only record.
                'warning',
            );
            alarmSpy.mockRestore();
        });

        it('does not alarm while purchased credits still cover the overage', async () => {
            const creditActor: Actor = { user: makeUser() };
            const sub = await target.getActorSubscription(creditActor);
            await target.updateAddonCredit(
                creditActor.user.uuid!,
                5_000_000_000,
            );

            // Cross to 2x — would page if not for the credits covering it.
            await target.incrementUsage(
                creditActor,
                'ai:chat',
                1,
                sub.monthUsageAllowance,
            );

            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');
            await target.incrementUsage(
                creditActor,
                'ai:chat',
                1,
                sub.monthUsageAllowance,
            );

            expect(wasOveruseAlarmed(alarmSpy)).toBe(false);
            alarmSpy.mockRestore();
        });

        it('does not alarm while the actor is spending down purchased credit', async () => {
            const creditActor: Actor = { user: makeUser() };
            const sub = await target.getActorSubscription(creditActor);
            // Three allowances' worth of purchased credit on top of the monthly
            // allowance — a total budget of 4x the allowance.
            await target.updateAddonCredit(
                creditActor.user.uuid!,
                sub.monthUsageAllowance * 3,
            );

            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');
            // Burn through the entire budget (allowance + all purchased credit).
            // A user actively spending paid-for credit must never page, and even
            // landing exactly at the budget shouldn't yet.
            await target.incrementUsage(
                creditActor,
                'ai:chat',
                1,
                sub.monthUsageAllowance * 3,
            );
            await target.incrementUsage(
                creditActor,
                'ai:chat',
                1,
                sub.monthUsageAllowance,
            );

            expect(wasOveruseAlarmed(alarmSpy)).toBe(false);
            alarmSpy.mockRestore();
        });

        it('does not page the moment purchased credit runs dry between allowance marks', async () => {
            // Regression: the alarm used to count allowance multiples from zero
            // and only gate on the credit being gone, so the first expense after
            // a user's purchased credit ran out would page even though they had
            // just been spending credit they paid for. The purchased credit must
            // shift the baseline the multiples are measured from.
            //
            // The registered-user free allowance is 50e6 micro-cents. Purchased
            // credit of 75e6 (1.5x) makes the full budget run dry at 125e6 —
            // between the 2x (100e6) and 3x (150e6) allowance marks — so a small
            // expense just past it crosses a from-zero multiple (old: pages)
            // without crossing a net-of-credit multiple (new: quiet).
            const creditActor: Actor = { user: makeUser() };
            const sub = await target.getActorSubscription(creditActor);
            expect(sub.monthUsageAllowance).toBe(50_000_000);
            await target.updateAddonCredit(creditActor.user.uuid!, 75_000_000);

            // Burn the allowance + all credit and a bit beyond, one legit jump.
            await target.incrementUsage(creditActor, 'ai:chat', 1, 140_000_000);

            // A small further expense crosses the 3x-from-zero mark but is still
            // well within (credit + 2x allowance) — it must stay quiet.
            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');
            await target.incrementUsage(creditActor, 'ai:chat', 1, 15_000_000);

            expect(wasOveruseAlarmed(alarmSpy)).toBe(false);
            alarmSpy.mockRestore();
        });

        it('alarms once usage reaches purchased credit + 2x the monthly allowance', async () => {
            const creditActor: Actor = { user: makeUser() };
            const sub = await target.getActorSubscription(creditActor);
            const credit = sub.monthUsageAllowance * 3;
            await target.updateAddonCredit(creditActor.user.uuid!, credit);

            // Consume the allowance + all purchased credit and land one band
            // past the budget in a single jump — legitimate, so no alarm yet.
            await target.incrementUsage(
                creditActor,
                'ai:chat',
                1,
                sub.monthUsageAllowance * 4,
            );

            // The next allowance-sized expense crosses into 2x-past-the-credit
            // and is what should finally page.
            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');
            await target.incrementUsage(
                creditActor,
                'ai:chat',
                1,
                sub.monthUsageAllowance,
            );

            expect(alarmSpy).toHaveBeenCalledWith(
                expect.stringContaining('usage exceeded'),
                expect.stringContaining('exceeded their credits'),
                expect.objectContaining({ purchasedCredits: credit }),
                'warning',
            );
            alarmSpy.mockRestore();
        });

        it('counts owed overdraft as budget, but not spend past it', async () => {
            const owingActor: Actor = { user: makeUser() };
            const allowance = (await target.getActorSubscription(owingActor))
                .monthUsageAllowance;
            await target.incrementUsage(owingActor, 'ai:chat', 1, allowance);

            const headroom = await target.getUsageHeadroom(owingActor, {
                versioned: true,
            });
            const hold = await target.reserveCredits(
                owingActor,
                allowance * 3,
                {
                    within: { ...headroom, overdraft: allowance * 3 },
                },
            );
            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');
            for (let i = 0; i < 3; i++) {
                await target.incrementUsage(
                    owingActor,
                    'ai:chat',
                    1,
                    allowance,
                );
            }
            await (hold as CreditHold).release();
            expect(
                (
                    await target.getActorAddons(owingActor, {
                        consistentRead: true,
                    })
                ).overdrawn,
            ).toBe(allowance * 3);
            expect(wasOveruseAlarmed(alarmSpy)).toBe(false);

            // Nothing backs this one, so it is dropped rather than owed.
            await target.incrementUsage(owingActor, 'ai:chat', 1, allowance);
            expect(alarmSpy).toHaveBeenCalledWith(
                expect.stringContaining('usage exceeded'),
                expect.stringContaining('(2x their monthly credits)'),
                expect.objectContaining({ overdrawn: allowance * 3 }),
                'warning',
            );
            alarmSpy.mockRestore();
        });

        it('does not count credit that repays owed spend twice', async () => {
            const owingActor: Actor = { user: makeUser() };
            const allowance = (await target.getActorSubscription(owingActor))
                .monthUsageAllowance;
            await target.incrementUsage(owingActor, 'ai:chat', 1, allowance);
            const headroom = await target.getUsageHeadroom(owingActor, {
                versioned: true,
            });
            const hold = await target.reserveCredits(
                owingActor,
                allowance * 2,
                {
                    within: { ...headroom, overdraft: allowance * 2 },
                },
            );
            await target.incrementUsage(
                owingActor,
                'ai:chat',
                1,
                allowance * 2,
            );
            await (hold as CreditHold).release();
            // Dropped, which takes net usage to 2x.
            await target.incrementUsage(owingActor, 'ai:chat', 1, allowance);

            await target.updateAddonCredit(owingActor.user.uuid!, allowance);
            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');
            // Repays `allowance` of the debt; net usage stays at 2x.
            await target.incrementUsage(owingActor, 'ai:chat', 1, 1_000);

            expect(
                (
                    await target.getActorAddons(owingActor, {
                        consistentRead: true,
                    })
                ).overdrawn,
            ).toBe(allowance);
            expect(wasOveruseAlarmed(alarmSpy)).toBe(false);
            alarmSpy.mockRestore();
        });

        it('does not count owed spend the allowance pays off as new usage', async () => {
            const policy = {
                id: 'overuse-allowance-raise',
                monthUsageAllowance: 50_000_000,
                monthlyStorageAllowance: 1024 * 1024 * 1024,
            };
            target.registerPolicy(policy);
            target.registerSubscriptionResolver(async () => policy.id);
            const owingActor: Actor = { user: makeUser() };
            const allowance = policy.monthUsageAllowance;
            await target.incrementUsage(owingActor, 'ai:chat', 1, allowance);
            const headroom = await target.getUsageHeadroom(owingActor, {
                versioned: true,
            });
            const hold = await target.reserveCredits(
                owingActor,
                allowance * 2,
                {
                    within: { ...headroom, overdraft: allowance * 2 },
                },
            );
            await target.incrementUsage(
                owingActor,
                'ai:chat',
                1,
                allowance * 2,
            );
            await (hold as CreditHold).release();
            // Dropped, which takes net usage to 3x.
            await target.incrementUsage(
                owingActor,
                'ai:chat',
                1,
                allowance * 2,
            );

            // A plan change doubles the allowance, and its headroom pays off
            // half the debt. Net usage stays at 2x the new allowance.
            await target.setMonthAllowance(
                owingActor.user.uuid!,
                policy.id,
                allowance * 2,
            );
            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');
            await target.incrementUsage(owingActor, 'ai:chat', 1, 1_000);

            expect(
                (
                    await target.getActorAddons(owingActor, {
                        consistentRead: true,
                    })
                ).overdrawn,
            ).toBe(allowance);
            expect(wasOveruseAlarmed(alarmSpy)).toBe(false);
            alarmSpy.mockRestore();
        });
    });

    // ── batchIncrementUsages ─────────────────────────────────────────

    describe('batchIncrementUsages', () => {
        it('aggregates multiple usages into a single actor record', async () => {
            const result = await target.batchIncrementUsages(actor, [
                { usageType: 'kv:read', usageAmount: 2, costOverride: 100 },
                { usageType: 'kv:write', usageAmount: 1, costOverride: 50 },
                { usageType: 'kv:read', usageAmount: 3, costOverride: 30 },
            ]);
            expect(result.total).toBe(180);
            expect(result['kv:read']).toMatchObject({
                cost: 130,
                units: 5,
                count: 2,
            });
            expect(result['kv:write']).toMatchObject({
                cost: 50,
                units: 1,
                count: 1,
            });
        });

        it('returns zero for an empty list', async () => {
            const result = await target.batchIncrementUsages(actor, []);
            expect(result).toEqual({ total: 0 });
        });

        it('returns zero for a system actor and writes nothing', async () => {
            const result = await target.batchIncrementUsages(SYSTEM_ACTOR, [
                { usageType: 'kv:read', usageAmount: 1, costOverride: 100 },
            ]);
            expect(result).toEqual({ total: 0 });
        });

        it('skips items with missing fields but still writes the rest', async () => {
            const result = await target.batchIncrementUsages(actor, [
                { usageType: 'kv:read', usageAmount: 1, costOverride: 10 },
                { usageType: '', usageAmount: 1, costOverride: 999 },
                { usageType: 'kv:write', usageAmount: 0, costOverride: 999 },
                { usageType: 'kv:write', usageAmount: 2, costOverride: 20 },
            ]);
            expect(result.total).toBe(30);
            expect(result['kv:read']).toMatchObject({ count: 1, units: 1 });
            expect(result['kv:write']).toMatchObject({ count: 1, units: 2 });
        });

        it('returns zero and writes nothing when every item is skipped', async () => {
            const incrSpy = vi.spyOn(server.stores.meteringBuffer, 'incr');
            const auxSpy = vi.spyOn(server.stores.meteringBuffer, 'incrAux');
            const result = await target.batchIncrementUsages(actor, [
                { usageType: '', usageAmount: 1, costOverride: 10 },
                { usageType: 'kv:write', usageAmount: 0, costOverride: 20 },
            ]);
            expect(result).toEqual({ total: 0 });
            expect(incrSpy).not.toHaveBeenCalled();
            expect(auxSpy).not.toHaveBeenCalled();
            incrSpy.mockRestore();
            auxSpy.mockRestore();
        });

        /** Turns the per-app aggregate on for the running test. */
        const trackAppAggregate = () => {
            const ctor = target.constructor as typeof MeteringService;
            ctor.TRACK_APP_AGGREGATE = true;
            onTestFinished(() => {
                ctor.TRACK_APP_AGGREGATE = false;
            });
        };

        it('writes no per-app aggregate while tracking it is off', async () => {
            const appActor: Actor = resolveActor({
                ...actor,
                app: { uid: 'untracked-app' },
            });
            const auxSpy = vi.spyOn(server.stores.meteringBuffer, 'incrAux');
            await target.incrementUsage(appActor, 'kv:read', 1, 10);
            const keys = auxSpy.mock.calls.map(([input]) => input.key);
            expect(
                keys.some((key) => key.startsWith(`${METRICS_V2_PREFIX}:app:`)),
            ).toBe(false);
            auxSpy.mockRestore();
        });

        // The per-app aggregate is what an app's developer reads. Usage with no
        // app behind it belongs to nobody there, and writing it anyway costs a
        // record per shard on every increment — which, now that ordinary
        // traffic is metered, is most of them.
        it('writes no per-app aggregate for an actor with no app', async () => {
            trackAppAggregate();
            const auxSpy = vi.spyOn(server.stores.meteringBuffer, 'incrAux');
            await target.batchIncrementUsages(actor, [
                { usageType: 'egress:bytes', usageAmount: 10, costOverride: 1 },
            ]);
            const keys = auxSpy.mock.calls.map(([input]) => input.key);
            expect(
                keys.some((key) => key.startsWith(`${METRICS_V2_PREFIX}:app:`)),
            ).toBe(false);
            auxSpy.mockRestore();
        });

        it('still writes the per-app aggregate for an app actor', async () => {
            trackAppAggregate();
            const appActor: Actor = resolveActor({
                ...actor,
                app: { uid: 'batch-app' },
            });
            await target.batchIncrementUsages(appActor, [
                { usageType: 'egress:bytes', usageAmount: 10, costOverride: 1 },
            ]);
            await server.stores.meteringBuffer.flushCycle();

            const ctor = target.constructor as typeof MeteringService;
            const appKey = appUsageKeyFor(
                'batch-app',
                appActor.user!.uuid!,
                currentMonthString(),
                ctor.APP_SHARD_COUNT,
            );
            const { res } = await server.stores.kv.get({ key: appKey });
            expect(res).toMatchObject({ total: expect.any(Number) });
        });

        it('writes the global and per-app aggregates as {total} only, once per call', async () => {
            trackAppAggregate();
            const appActor: Actor = resolveActor({
                ...actor,
                app: { uid: 'agg-app' },
            });
            const ctor = target.constructor as typeof MeteringService;
            const month = currentMonthString();
            const globalKey = globalUsageKeyFor(
                appActor.user!.uuid!,
                'agg-app',
                month,
                ctor.GLOBAL_SHARD_COUNT,
            );
            const appKey = appUsageKeyFor(
                'agg-app',
                appActor.user!.uuid!,
                month,
                ctor.APP_SHARD_COUNT,
            );

            const auxSpy = vi.spyOn(server.stores.meteringBuffer, 'incrAux');
            await target.incrementUsage(appActor, 'kv:read', 1, 10);
            await server.stores.meteringBuffer.flushCycle();

            const globalCalls = auxSpy.mock.calls.filter(
                ([input]) => input.key === globalKey,
            );
            const appCalls = auxSpy.mock.calls.filter(
                ([input]) => input.key === appKey,
            );
            expect(globalCalls).toHaveLength(1);
            expect(appCalls).toHaveLength(1);
            auxSpy.mockRestore();

            const { res: globalRes } = await server.stores.kv.get({
                key: globalKey,
            });
            const { res: appRes } = await server.stores.kv.get({
                key: appKey,
            });
            // Shared shards accumulate across the whole suite, so only the
            // shape — total only, nothing per-type — is asserted here.
            expect(Object.keys(globalRes as object)).toEqual(['total']);
            expect(Object.keys(appRes as object)).toEqual(['total']);
        });
    });

    // ── bufferIncrementUsages ────────────────────────────────────────

    describe('bufferIncrementUsages', () => {
        it('writes nothing until the buffer is flushed', async () => {
            target.bufferIncrementUsages(actor, [
                {
                    usageType: 'egress:bytes',
                    usageAmount: 100,
                    costOverride: 5,
                },
            ]);
            const before = await target.getActorCurrentMonthUsageDetails(actor);
            expect(before.usage.total ?? 0).toBe(0);

            await target.flushBufferedUsages();

            const after = await target.getActorCurrentMonthUsageDetails(actor);
            expect(after.usage.total).toBe(5);
            expect(after.usage[escape('egress:bytes')]).toMatchObject({
                units: 100,
                cost: 5,
            });
        });

        it('collapses an actor’s buffered usage into one write per type', async () => {
            for (let i = 0; i < 5; i++) {
                target.bufferIncrementUsages(actor, [
                    {
                        usageType: 'egress:bytes',
                        usageAmount: 10,
                        costOverride: 2,
                    },
                    {
                        usageType: 'storage:read:ops',
                        usageAmount: 1,
                        costOverride: 1,
                    },
                ]);
            }
            const incrSpy = vi.spyOn(server.stores.meteringBuffer, 'incr');
            await target.flushBufferedUsages();
            // One usage write (pre-cutover) or one totals + per-shard detail
            // write (from the cutover on) for all ten buffered events, plus
            // the settle write that records the allowance/credit split.
            expect(incrSpy).toHaveBeenCalledTimes(
                usageWriteCalls(['egress:bytes', 'storage:read:ops']) + 1,
            );
            incrSpy.mockRestore();

            const { usage } =
                await target.getActorCurrentMonthUsageDetails(actor);
            expect(usage[escape('egress:bytes')]).toMatchObject({
                units: 50,
                cost: 10,
                // One write stands in for all five requests.
                count: 1,
            });
            expect(usage[escape('storage:read:ops')]).toMatchObject({
                units: 5,
                cost: 5,
            });
        });

        it('keeps actors and their apps in separate buckets', async () => {
            const other = makeActor();
            const appActor: Actor = resolveActor({
                ...actor,
                app: { uid: 'app-1' },
            });
            target.bufferIncrementUsages(actor, [
                { usageType: 'egress:bytes', usageAmount: 10, costOverride: 1 },
            ]);
            target.bufferIncrementUsages(appActor, [
                { usageType: 'egress:bytes', usageAmount: 20, costOverride: 2 },
            ]);
            target.bufferIncrementUsages(other, [
                { usageType: 'egress:bytes', usageAmount: 40, costOverride: 4 },
            ]);
            await target.flushBufferedUsages();

            const mine = await target.getActorCurrentMonthUsageDetails(actor);
            const theirs = await target.getActorCurrentMonthUsageDetails(other);
            expect(mine.usage.total).toBe(3);
            expect(theirs.usage.total).toBe(4);
            await waitFor(async () => {
                const appUsage =
                    await target.getActorCurrentMonthAppUsageDetails(
                        appActor,
                        'app-1',
                    );
                expect(appUsage.total).toBe(2);
            });
        });

        it('ignores the system actor, empty lists, and unusable entries', async () => {
            const incrSpy = vi.spyOn(server.stores.meteringBuffer, 'incr');
            target.bufferIncrementUsages(SYSTEM_ACTOR, [
                { usageType: 'egress:bytes', usageAmount: 1, costOverride: 1 },
            ]);
            target.bufferIncrementUsages(actor, []);
            target.bufferIncrementUsages(actor, [
                { usageType: '', usageAmount: 5, costOverride: 5 },
                { usageType: 'egress:bytes', usageAmount: 0, costOverride: 5 },
            ]);
            await target.flushBufferedUsages();
            expect(incrSpy).not.toHaveBeenCalled();
            incrSpy.mockRestore();
        });

        // A cycle holds a bucket for every actor active in the window. Firing
        // them all into one tick is how a flush becomes a latency spike for
        // everything else on those connections.
        it('paces the writes rather than releasing every bucket at once', async () => {
            const concurrency = (target.constructor as typeof MeteringService)
                .USAGE_FLUSH_CONCURRENCY;
            let inFlight = 0;
            let peak = 0;
            const spy = vi
                .spyOn(server.stores.meteringBuffer, 'incr')
                .mockImplementation(async () => {
                    inFlight++;
                    peak = Math.max(peak, inFlight);
                    await new Promise((resolve) => setTimeout(resolve, 1));
                    inFlight--;
                    return { res: { total: 0 }, exact: false };
                });

            try {
                for (let i = 0; i < concurrency * 3; i++) {
                    target.bufferIncrementUsages(makeActor(), [
                        {
                            usageType: 'egress:bytes',
                            usageAmount: 1,
                            costOverride: 1,
                        },
                    ]);
                }
                await target.flushBufferedUsages();
                // Per bucket: the usage write(s) plus the allowance settle.
                expect(spy).toHaveBeenCalledTimes(
                    concurrency * 3 * (usageWriteCalls(['egress:bytes']) + 1),
                );
                // A bucket's detail write overlaps its allowance settle.
                expect(peak).toBeLessThanOrEqual(concurrency * 2);
            } finally {
                spy.mockRestore();
            }
        });

        it('joins a cycle already running instead of stacking another', async () => {
            let started = 0;
            const spy = vi
                .spyOn(server.stores.meteringBuffer, 'incr')
                .mockImplementation(async () => {
                    started++;
                    await new Promise((resolve) => setTimeout(resolve, 20));
                    return { res: { total: 0 }, exact: false };
                });

            try {
                target.bufferIncrementUsages(actor, [
                    {
                        usageType: 'egress:bytes',
                        usageAmount: 1,
                        costOverride: 1,
                    },
                ]);
                await Promise.all([
                    target.flushBufferedUsages(),
                    target.flushBufferedUsages(),
                    target.flushBufferedUsages(),
                ]);
                // One cycle ran (usage write(s) + allowance settle), not three.
                expect(started).toBe(usageWriteCalls(['egress:bytes']) + 1);
            } finally {
                spy.mockRestore();
            }
        });

        it('flushes early once too many actors are buffered', async () => {
            const limit = (target.constructor as typeof MeteringService)
                .USAGE_BUFFER_LIMIT;
            (target.constructor as typeof MeteringService).USAGE_BUFFER_LIMIT =
                2;
            try {
                for (const each of [makeActor(), makeActor()]) {
                    target.bufferIncrementUsages(each, [
                        {
                            usageType: 'egress:bytes',
                            usageAmount: 1,
                            costOverride: 1,
                        },
                    ]);
                }
                await waitFor(() => {
                    expect(
                        (
                            target as unknown as {
                                usageBuffer: Map<string, unknown>;
                            }
                        ).usageBuffer.size,
                    ).toBe(0);
                });
            } finally {
                (
                    target.constructor as typeof MeteringService
                ).USAGE_BUFFER_LIMIT = limit;
            }
        });

        it('drains on prepare-shutdown, while the layers it writes through are up', async () => {
            target.bufferIncrementUsages(actor, [
                {
                    usageType: 'egress:bytes',
                    usageAmount: 4_096,
                    costOverride: 512,
                },
            ]);

            // Prepare runs before any teardown, while connections are still open.
            await target.onServerPrepareShutdown();

            expect(
                (target as unknown as { usageBuffer: Map<string, unknown> })
                    .usageBuffer.size,
            ).toBe(0);
            const { usage } =
                await target.getActorCurrentMonthUsageDetails(actor);
            expect(usage[escape('egress:bytes')]).toMatchObject({
                units: 4_096,
                cost: 512,
            });
        });

        const internalsOf = () =>
            target as unknown as { usageBuffer: Map<string, unknown> };
        const egress = (cost: number): UsageInput[] => [
            { usageType: 'egress:bytes', usageAmount: 1, costOverride: cost },
        ];
        /** Usage whose caller counts its calls, as KV's does. */
        const counted = (cost: number): UsageInput[] => [
            {
                usageType: 'kv:read',
                usageAmount: 1,
                costOverride: cost,
                count: 1,
            },
        ];

        it('counts calls for callers that count them, and flushes otherwise', async () => {
            for (let i = 0; i < 3; i++) {
                target.bufferIncrementUsages(actor, egress(1));
                target.bufferIncrementUsages(actor, counted(1));
            }
            await target.flushBufferedUsages();
            const { usage } =
                await target.getActorCurrentMonthUsageDetails(actor);
            expect(usage[escape('egress:bytes')]).toMatchObject({
                cost: 3,
                count: 1,
            });
            expect(usage[escape('kv:read')]).toMatchObject({
                cost: 3,
                count: 3,
            });
        });

        it('flushes on its own once the interval is up', async () => {
            target.bufferIncrementUsages(actor, egress(3));
            await vi.waitFor(
                async () => {
                    const { usage } =
                        await target.getActorCurrentMonthUsageDetails(actor);
                    expect(usage.total).toBe(3);
                },
                { timeout: 5000, interval: 50 },
            );
            expect(internalsOf().usageBuffer.size).toBe(0);
        });

        it('flushes early once too many increments are buffered', async () => {
            const service = target.constructor as typeof MeteringService;
            const limit = service.USAGE_BUFFER_INCREMENT_LIMIT;
            service.USAGE_BUFFER_INCREMENT_LIMIT = 3;
            try {
                for (let i = 0; i < 3; i++) {
                    target.bufferIncrementUsages(actor, counted(1));
                }
                await waitFor(async () => {
                    const { usage } =
                        await target.getActorCurrentMonthUsageDetails(actor);
                    expect(usage[escape('kv:read')]).toMatchObject({
                        cost: 3,
                        count: 3,
                    });
                });
            } finally {
                service.USAGE_BUFFER_INCREMENT_LIMIT = limit;
            }
        });

        it('makes a new actor wait for room while the buffer is full', async () => {
            const service = target.constructor as typeof MeteringService;
            const limit = service.USAGE_BUFFER_LIMIT;
            service.USAGE_BUFFER_LIMIT = 1;
            const real = server.stores.meteringBuffer.incr.bind(
                server.stores.meteringBuffer,
            );
            let release!: () => void;
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            const incr = vi
                .spyOn(server.stores.meteringBuffer, 'incr')
                .mockImplementation(async (input) => {
                    await gate;
                    return real(input);
                });
            const direct = vi.spyOn(target, 'batchIncrementUsages');
            const [first, held, waiting] = [
                makeActor(),
                makeActor(),
                makeActor(),
            ];
            try {
                // The first fills the buffer and starts a flush that can't
                // finish yet; the second fills it again; the third must wait.
                await target.bufferIncrementUsages(first, egress(1));
                await target.bufferIncrementUsages(held, egress(2));
                let accepted = false;
                const third = (async () => {
                    await target.bufferIncrementUsages(waiting, egress(4));
                    accepted = true;
                })();
                await new Promise((resolve) => setTimeout(resolve, 20));
                expect(accepted).toBe(false);
                expect(internalsOf().usageBuffer.size).toBe(1);

                release();
                await third;
                expect(internalsOf().usageBuffer.size).toBeLessThanOrEqual(1);
                await target.flushBufferedUsages();
                await target.flushBufferedUsages();
                expect(direct).not.toHaveBeenCalled();
            } finally {
                incr.mockRestore();
                direct.mockRestore();
                service.USAGE_BUFFER_LIMIT = limit;
            }
            for (const [each, total] of [
                [first, 1],
                [held, 2],
                [waiting, 4],
            ] as const) {
                await waitFor(async () => {
                    const { usage } =
                        await target.getActorCurrentMonthUsageDetails(each);
                    expect(usage.total).toBe(total);
                });
            }
        });

        it('starts the next cycle as soon as one ends if usage arrived meanwhile', async () => {
            const real = server.stores.meteringBuffer.incr.bind(
                server.stores.meteringBuffer,
            );
            const incr = vi
                .spyOn(server.stores.meteringBuffer, 'incr')
                .mockImplementation(async (input) => {
                    await new Promise((resolve) => setTimeout(resolve, 20));
                    return real(input);
                });
            try {
                target.bufferIncrementUsages(actor, egress(1));
                const cycle = target.flushBufferedUsages();
                target.bufferIncrementUsages(makeActor(), egress(1));
                void target.flushBufferedUsages();
                expect(internalsOf().usageBuffer.size).toBe(1);
                await cycle;
                // Taken by the next cycle without waiting for a tick.
                expect(internalsOf().usageBuffer.size).toBe(0);
                await target.flushBufferedUsages();
            } finally {
                incr.mockRestore();
            }
        });

        it('records usage in the month it happened, flushed after the month ends', async () => {
            // This month's last moment and the next one's first, so both
            // records are inside retention.
            const now = new Date();
            const nextMonth = Date.UTC(
                now.getUTCFullYear(),
                now.getUTCMonth() + 1,
                1,
            );
            const monthOf = (at: number) =>
                new Date(at).toISOString().slice(0, 7);
            vi.useFakeTimers({ toFake: ['Date'] });
            try {
                vi.setSystemTime(nextMonth - 500);
                target.bufferIncrementUsages(actor, counted(7));
                vi.setSystemTime(nextMonth + 1_000);
                await target.flushBufferedUsages();
            } finally {
                vi.useRealTimers();
            }
            const { res } = await server.stores.meteringBuffer.readExact({
                key: `${METRICS_V2_PREFIX}:actor:${actor.user.uuid}:${monthOf(nextMonth - 500)}`,
            });
            expect((res as { total?: number } | null)?.total).toBe(7);
            const { res: next } = await server.stores.meteringBuffer.readExact({
                key: `${METRICS_V2_PREFIX}:actor:${actor.user.uuid}:${monthOf(nextMonth)}`,
            });
            expect((next as { total?: number } | null)?.total ?? 0).toBe(0);
        });

        it('keeps a bucket none of which was written, and writes it once next cycle', async () => {
            const incr = vi
                .spyOn(server.stores.meteringBuffer, 'incr')
                .mockRejectedValueOnce(new IncrNotAppliedError('down'));
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                target.bufferIncrementUsages(actor, counted(5));
                await target.flushBufferedUsages();
                expect(internalsOf().usageBuffer.size).toBe(1);

                target.bufferIncrementUsages(actor, counted(2));
                await target.flushBufferedUsages();
            } finally {
                incr.mockRestore();
                warn.mockRestore();
            }
            expect(internalsOf().usageBuffer.size).toBe(0);
            const { usage } =
                await target.getActorCurrentMonthUsageDetails(actor);
            expect(usage.total).toBe(7);
            expect(usage[escape('kv:read')]).toMatchObject({
                cost: 7,
                count: 2,
            });
        });

        it('raises an alarm for usage still unwritten when shutdown ends', async () => {
            const incr = vi
                .spyOn(server.stores.meteringBuffer, 'incr')
                .mockRejectedValue(new IncrNotAppliedError('down'));
            const alarm = vi.spyOn(server.clients.alarm, 'create');
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                target.bufferIncrementUsages(actor, counted(1));
                await target.onServerShutdown();
                expect(alarm).toHaveBeenCalledWith(
                    'metering_usage_unwritten_at_shutdown',
                    expect.any(String),
                    { buckets: 1 },
                    'info',
                    { channel: 'billing' },
                );
            } finally {
                incr.mockRestore();
                alarm.mockRestore();
                warn.mockRestore();
                internalsOf().usageBuffer.clear();
                // Shutdown stopped the flush timer the other tests run under.
                (
                    target as unknown as {
                        usageBufferTimer: ReturnType<typeof setInterval>;
                    }
                ).usageBufferTimer = setInterval(
                    () => void target.flushBufferedUsages(),
                    1_000,
                ).unref();
            }
        });

        it('does not resend a bucket that may have been written', async () => {
            const incr = vi
                .spyOn(server.stores.meteringBuffer, 'incr')
                .mockRejectedValueOnce(new Error('Command timed out'));
            const error = vi
                .spyOn(console, 'error')
                .mockImplementation(() => {});
            try {
                target.bufferIncrementUsages(actor, egress(5));
                await target.flushBufferedUsages();
            } finally {
                incr.mockRestore();
                error.mockRestore();
            }
            expect(internalsOf().usageBuffer.size).toBe(0);
        });

        it('leaves usage it is not handed, such as AI calls, to be written per call', async () => {
            await target.incrementUsage(actor, 'ai:chat', 1, 9);
            expect(internalsOf().usageBuffer.size).toBe(0);
            const { usage } =
                await target.getActorCurrentMonthUsageDetails(actor);
            expect(usage.total).toBe(9);
        });
    });

    // ── utilRecordUsageObject ────────────────────────────────────────

    describe('utilRecordUsageObject', () => {
        it('prefixes each usage kind with the modelPrefix and applies overrides', async () => {
            const result = await target.utilRecordUsageObject(
                { prompt_tokens: 100, completion_tokens: 50 },
                actor,
                'gpt-4',
                { prompt_tokens: 1000 },
            );
            expect(result['gpt-4:prompt_tokens']).toMatchObject({
                cost: 1000,
                units: 100,
                count: 1,
            });
            // No override → cost defaults to 0
            expect(result['gpt-4:completion_tokens']).toMatchObject({
                cost: 0,
                units: 50,
                count: 1,
            });
            expect(result.total).toBe(1000);
        });

        it('ignores non-numeric override values', async () => {
            const result = await target.utilRecordUsageObject(
                { prompt_tokens: 1 },
                actor,
                'm',
                { prompt_tokens: Number.NaN },
            );
            expect(result['m:prompt_tokens']).toMatchObject({ cost: 0 });
        });
    });

    // ── getActorCurrentMonthUsageDetails ─────────────────────────────

    describe('getActorCurrentMonthUsageDetails', () => {
        it('returns an empty envelope for a fresh user', async () => {
            const result = await target.getActorCurrentMonthUsageDetails(actor);
            expect(result.usage).toEqual({ total: 0 });
            expect(result.appTotals).toEqual({});
        });

        it('refreshes app totals from the store even with a cached app base', async () => {
            const month = new Date().toISOString().slice(0, 7);
            const key = `${METRICS_V2_PREFIX}:actor:${actor.user.uuid}:app:A:${month}`;
            await server.stores.kv.incr({
                key,
                pathAndAmountMap: { total: 10 },
            });
            await server.stores.meteringBuffer.get({ key });
            await server.stores.kv.incr({
                key,
                pathAndAmountMap: { total: 5 },
            });

            const result = await target.getActorCurrentMonthUsageDetails(actor);
            expect(result.appTotals.A?.total).toBe(15);
        });

        it('returns the recorded usage and app totals after increments', async () => {
            const userId = actor.user.uuid;
            const appA: Actor = resolveActor({
                user: { uuid: userId },
                app: { uid: 'A', id: 1 },
            });
            const appB: Actor = resolveActor({
                user: { uuid: userId },
                app: { uid: 'B', id: 2 },
            });
            await target.incrementUsage(appA, 'kv:read', 1, 100);
            await target.incrementUsage(appB, 'kv:read', 1, 50);
            // appTotals is a prefix listing of the persisted store, not the
            // buffer — it only sees an app's total once it has been flushed.
            await server.stores.meteringBuffer.flushCycle();

            const result = await target.getActorCurrentMonthUsageDetails({
                user: { uuid: userId },
            });
            expect(result.usage.total).toBe(150);
            expect(result.appTotals.A?.total).toBe(100);
            expect(result.appTotals.B?.total).toBe(50);
        });

        it('scopes usage and appTotals to the calling app', async () => {
            const userId = makeUser().uuid;
            const appA: Actor = resolveActor({
                user: { uuid: userId },
                app: { uid: 'A', id: 1 },
            });
            const appB: Actor = resolveActor({
                user: { uuid: userId },
                app: { uid: 'B', id: 2 },
            });
            await target.incrementUsage(appA, 'kv:read', 1, 100);
            await target.incrementUsage(appB, 'kv:write', 1, 50);
            await target.incrementUsage(
                { user: { uuid: userId } },
                'kv:list',
                1,
                25,
            );
            await server.stores.meteringBuffer.flushCycle();

            const r = await target.getActorCurrentMonthUsageDetails(appA);
            expect(r.usage.total).toBe(100);
            expect(r.usage['kv:read']).toMatchObject({ cost: 100 });
            expect(r.usage).not.toHaveProperty('kv:write');
            expect(r.usage).not.toHaveProperty('kv:list');
            expect(r.appTotals).toEqual({ A: { total: 100, count: 1 } });

            // The account's own view is unchanged.
            const own = await target.getActorCurrentMonthUsageDetails({
                user: { uuid: userId },
            });
            expect(own.usage.total).toBe(175);
            expect(own.usage).toHaveProperty('kv:write');
            expect(own.appTotals.A?.total).toBe(100);
            expect(own.appTotals.B?.total).toBe(50);
        });

        it('scopes an app reached through an access token it issued', async () => {
            const user = makeUser();
            const app = resolveActor({ user, app: { uid: 'issuer-app' } });
            await target.incrementUsage(app, 'kv:read', 1, 30);
            await target.incrementUsage({ user }, 'kv:write', 1, 70);
            await server.stores.meteringBuffer.flushCycle();

            const token = resolveActor({
                user,
                accessToken: { uid: 'tok', issuer: app },
            });
            const r = await target.getActorCurrentMonthUsageDetails(token);
            expect(r.usage.total).toBe(30);
            expect(r.appTotals).toEqual({
                'issuer-app': { total: 30, count: 1 },
            });
        });

        it('gives an app with no usage an empty view', async () => {
            const user = makeUser();
            await target.incrementUsage({ user }, 'kv:write', 1, 70);
            await server.stores.meteringBuffer.flushCycle();

            const r = await target.getActorCurrentMonthUsageDetails(
                resolveActor({ user, app: { uid: 'idle-app' } }),
            );
            expect(r).toEqual({ usage: { total: 0 }, appTotals: {} });
        });

        it('rejects an actor with no user uuid', async () => {
            await expect(
                target.getActorCurrentMonthUsageDetails({
                    user: { uuid: '' },
                }),
            ).rejects.toMatchObject({ statusCode: 403 });
        });
    });

    // ── getActorCurrentMonthAppUsageDetails ──────────────────────────

    describe('getActorCurrentMonthAppUsageDetails', () => {
        it('returns the per-app record for an explicit appId', async () => {
            const appActor: Actor = resolveActor({
                user: makeUser(),
                app: { uid: 'my-app', id: 1 },
            });
            await target.incrementUsage(appActor, 'kv:read', 1, 250);
            await waitFor(async () => {
                const r = await target.getActorCurrentMonthAppUsageDetails(
                    appActor,
                    'my-app',
                );
                expect(r.total).toBe(250);
            });
        });

        it('defaults to the actor app id when none is supplied', async () => {
            const appActor: Actor = resolveActor({
                user: makeUser(),
                app: { uid: 'my-app', id: 1 },
            });
            await target.incrementUsage(appActor, 'kv:read', 1, 75);
            await waitFor(async () => {
                const r =
                    await target.getActorCurrentMonthAppUsageDetails(appActor);
                expect(r.total).toBe(75);
            });
        });

        it('forbids an app actor from querying the global namespace', async () => {
            const appActor: Actor = resolveActor({
                user: makeUser(),
                app: { uid: 'my-app', id: 1 },
            });
            await expect(
                target.getActorCurrentMonthAppUsageDetails(
                    appActor,
                    GLOBAL_APP_KEY,
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it('forbids an app actor from querying another app', async () => {
            const appActor: Actor = resolveActor({
                user: makeUser(),
                app: { uid: 'mine', id: 1 },
            });
            await expect(
                target.getActorCurrentMonthAppUsageDetails(
                    appActor,
                    'someone-else',
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it('rejects an actor with no user uuid', async () => {
            await expect(
                target.getActorCurrentMonthAppUsageDetails({
                    user: { uuid: '' },
                }),
            ).rejects.toMatchObject({ statusCode: 403 });
        });
    });

    // ── setActorCurrentMonthUsageTotal ───────────────────────────────

    describe('setActorCurrentMonthUsageTotal', () => {
        it('sets the total via a manual_adjustment delta when no usage exists', async () => {
            const result = await target.setActorCurrentMonthUsageTotal(
                actor,
                500,
            );
            expect(result.total).toBe(500);
            const adj = (result as Record<string, unknown>)
                .manual_adjustment as
                | { cost: number; units: number; count: number }
                | undefined;
            expect(adj).toMatchObject({ cost: 500, units: 500, count: 1 });
        });

        it('applies a delta against an existing total', async () => {
            await target.incrementUsage(actor, 'kv:read', 1, 100);
            const result = await target.setActorCurrentMonthUsageTotal(
                actor,
                300,
            );
            expect(result.total).toBe(300);
        });

        it('is a no-op when delta is zero', async () => {
            await target.incrementUsage(actor, 'kv:read', 1, 100);
            const result = await target.setActorCurrentMonthUsageTotal(
                actor,
                100,
            );
            expect(result.total).toBe(100);
        });

        it('re-anchors allowanceUsed so the adjusted total is what the allowance is billed', async () => {
            const sub = await target.getActorSubscription(actor);
            await target.updateAddonCredit(actor.user.uuid!, 5_000_000);

            // Overspend so the month holds allowance + credit-charged spend.
            await target.incrementUsage(
                actor,
                'kv:read',
                1,
                sub.monthUsageAllowance + 5_000_000,
            );
            expect(await target.getRemainingUsage(actor)).toBe(0);

            // Support sets the month back down: the new total is billed to
            // the allowance in full and the rest of it reopens.
            const result = await target.setActorCurrentMonthUsageTotal(
                actor,
                1_000,
            );
            expect(result.total).toBe(1_000);
            expect(result.allowanceUsed).toBe(1_000);
            expect(await target.getRemainingUsage(actor)).toBe(
                sub.monthUsageAllowance - 1_000,
            );
        });

        it('stays set once the adjustment has been written onward', async () => {
            await target.incrementUsage(actor, 'kv:read', 1, 10_000);
            await server.stores.meteringBuffer.flushCycle();

            await target.setActorCurrentMonthUsageTotal(actor, 0);
            // The adjustment is buffered like any other amount, so the read
            // that matters is the one after it has settled — a correction that
            // only holds until then is a correction nobody keeps.
            await server.stores.meteringBuffer.flushCycle();

            const { usage } =
                await target.getActorCurrentMonthUsageDetails(actor);
            expect(usage.total).toBe(0);
            expect(usage.allowanceUsed).toBe(0);
        });

        it('repairs a cached view that has drifted from the record', async () => {
            await target.incrementUsage(actor, 'kv:read', 1, 10_000);
            await server.stores.meteringBuffer.flushCycle();

            // Whatever the drift came from, re-applying the total the record
            // already holds is the support-facing repair for it, so it has to
            // take even though there is nothing to write.
            const key = `${METRICS_V2_PREFIX}:actor:${actor.user.uuid}:${new Date().toISOString().slice(0, 7)}`;
            await server.clients.redis.hset(
                `meter:base:{${bucketTag(key)}}:${key}`,
                'total',
                '999999',
            );

            await target.setActorCurrentMonthUsageTotal(actor, 10_000);

            const { usage } =
                await target.getActorCurrentMonthUsageDetails(actor);
            expect(usage.total).toBe(10_000);
        });

        it('rejects a negative total', async () => {
            await expect(
                target.setActorCurrentMonthUsageTotal(actor, -1),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('rejects a non-finite total', async () => {
            await expect(
                target.setActorCurrentMonthUsageTotal(actor, Number.NaN),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('rejects an actor with no user uuid', async () => {
            await expect(
                target.setActorCurrentMonthUsageTotal(
                    { user: { uuid: '' } },
                    100,
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });
    });

    describe('getActorCurrentMonthAppUsageDetails with an explicit app', () => {
        it('returns zero for an app the user has no usage in', async () => {
            const result = await target.getActorCurrentMonthAppUsageDetails(
                actor,
                'untouched',
            );
            expect(result.total).toBe(0);
        });

        it("never leaks the item's own call count as a top-level field, while appTotals still reports it", async () => {
            const appActor: Actor = resolveActor({
                user: makeUser(),
                app: { uid: 'count-app', id: 1 },
            });
            // Several calls so the actor-app item's own `count` is > 1 and
            // distinguishable from a per-API record's `count`.
            await target.incrementUsage(appActor, 'kv:read', 1, 10);
            await target.incrementUsage(appActor, 'kv:read', 1, 5);
            await target.incrementUsage(appActor, 'kv:write', 1, 3);
            await server.stores.meteringBuffer.flushCycle();

            const appUsage = await target.getActorCurrentMonthAppUsageDetails(
                appActor,
                'count-app',
            );
            expect(appUsage.count).toBeUndefined();
            expect(typeof appUsage.total).toBe('number');
            // Every other key is a per-API record, not a bare number.
            for (const [key, value] of Object.entries(appUsage)) {
                if (key === 'total') continue;
                expect(typeof value).toBe('object');
            }

            const detailed = await target.getActorCurrentMonthAppUsageDetails(
                appActor,
                'count-app',
            );
            expect(detailed.count).toBeUndefined();

            // appTotals reads the same item separately and still has count.
            const { appTotals } =
                await target.getActorCurrentMonthUsageDetails(appActor);
            expect(appTotals['count-app']).toEqual({ total: 18, count: 3 });
        });
    });

    // ── allowance / credits ──────────────────────────────────────────

    describe('getRemainingUsage / getAllowedUsage / hasEnoughCredits', () => {
        it('a fresh user has the full subscription allowance remaining', async () => {
            const allowed = await target.getAllowedUsage(actor);
            expect(allowed.remaining).toBe(allowed.monthUsageAllowance);
            expect(allowed.monthUsageAllowance).toBeGreaterThan(0);
            expect(allowed.addons).toEqual({});
        });

        it('subtracts spent usage from remaining', async () => {
            await target.incrementUsage(actor, 'kv:read', 1, 1_000);
            const allowed = await target.getAllowedUsage(actor);
            expect(allowed.remaining).toBe(allowed.monthUsageAllowance - 1_000);
        });

        it('adds purchased credits to remaining', async () => {
            await target.updateAddonCredit(actor.user.uuid!, 5_000);
            const allowed = await target.getAllowedUsage(actor);
            expect(allowed.remaining).toBe(allowed.monthUsageAllowance + 5_000);
        });

        it('reads a spent addons record once across gate checks', async () => {
            const addonsKey = `${POLICY_PREFIX}:actor:${actor.user.uuid}:addons`;
            const getSpy = vi.spyOn(server.stores.kv, 'get');
            try {
                for (let i = 0; i < 3; i++) await target.getAllowedUsage(actor);
                const addonReads = getSpy.mock.calls.filter(
                    ([{ key }]) => key === addonsKey,
                );
                expect(addonReads).toHaveLength(1);
            } finally {
                getSpy.mockRestore();
            }
        });

        it('sees credit granted after a gate check memoized the spent record', async () => {
            const before = await target.getAllowedUsage(actor);
            expect(before.addons).toEqual({});
            await target.updateAddonCredit(actor.user.uuid!, 5_000);
            const after = await target.getAllowedUsage(actor);
            expect(after.remaining).toBe(after.monthUsageAllowance + 5_000);
        });

        it('clamps remaining at zero when over allowance with no credits', async () => {
            const sub = await target.getActorSubscription(actor);
            await target.incrementUsage(
                actor,
                'kv:read',
                1,
                sub.monthUsageAllowance + 5_000,
            );
            const remaining = await target.getRemainingUsage(actor);
            expect(remaining).toBe(0);
        });

        it('does not double-charge same-month overage against remaining (usage total + consumed credits)', async () => {
            const sub = await target.getActorSubscription(actor);
            await target.updateAddonCredit(actor.user.uuid!, 5_000_000);

            // Exhaust the allowance, then overspend by 1_000_000 — the overage
            // is consumed from purchased credits.
            await target.incrementUsage(
                actor,
                'kv:read',
                1,
                sub.monthUsageAllowance,
            );
            await target.incrementUsage(actor, 'kv:read', 1, 1_000_000);
            await waitFor(async () => {
                const addons = await target.getActorAddons(actor);
                expect(addons.consumedPurchaseCredits).toBe(1_000_000);
            });

            // The overage already lives in both this month's usage total and
            // consumedPurchaseCredits; remaining must only be reduced once.
            const allowed = await target.getAllowedUsage(actor);
            expect(allowed.remaining).toBe(4_000_000);
        });

        it('keeps the allowance and credit pools separate across a mid-month upgrade', async () => {
            const freeSub = await target.getActorSubscription(actor);
            const freeAllowance = freeSub.monthUsageAllowance;
            await target.updateAddonCredit(actor.user.uuid!, 5_000_000);

            // Exhaust the free allowance, then draw 2_000_000 from credit.
            await target.incrementUsage(actor, 'kv:read', 1, freeAllowance);
            await target.incrementUsage(actor, 'kv:read', 1, 2_000_000);
            await waitFor(async () => {
                const addons = await target.getActorAddons(actor);
                expect(addons.consumedPurchaseCredits).toBe(2_000_000);
            });

            // Upgrade mid-month to ten times the allowance. The allowance
            // pool reopens (freeAllowance of 10x used); the credit pool is
            // exactly where it was (2 of 5 consumed).
            const paid = {
                id: 'upgrade-paid',
                monthUsageAllowance: freeAllowance * 10,
                monthlyStorageAllowance: 1024 * 1024 * 1024,
            };
            target.registerPolicy(paid);
            target.registerSubscriptionResolver(async () => 'upgrade-paid');
            target.invalidateActorSubscription(actor.user.uuid!);

            const allowed = await target.getAllowedUsage(actor);
            expect(allowed.remaining).toBe(freeAllowance * 9 + 3_000_000);
            expect(allowed.addons.consumedPurchaseCredits).toBe(2_000_000);

            // Further spend consumes the reopened allowance, not credit.
            await target.incrementUsage(actor, 'kv:read', 1, freeAllowance * 9);
            const addons = await target.getActorAddons(actor);
            expect(addons.consumedPurchaseCredits).toBe(2_000_000);
            expect((await target.getAllowedUsage(actor)).remaining).toBe(
                3_000_000,
            );

            // Only once the new allowance is full does credit drain again.
            await target.incrementUsage(actor, 'kv:read', 1, 1_000_000);
            await waitFor(async () => {
                const after = await target.getActorAddons(actor);
                expect(after.consumedPurchaseCredits).toBe(3_000_000);
            });
        });

        it('falls back to the pre-split reading for month records without allowanceUsed', async () => {
            const sub = await target.getActorSubscription(actor);
            await target.updateAddonCredit(actor.user.uuid!, 5_000_000);
            await server.stores.kv.incr({
                key: `${POLICY_PREFIX}:actor:${actor.user.uuid}:addons`,
                pathAndAmountMap: { consumedPurchaseCredits: 5_000_000 },
            });

            // A legacy month record: total spans allowance + credit overage,
            // no allowanceUsed split recorded.
            const month = `${new Date().getUTCFullYear()}-${String(new Date().getUTCMonth() + 1).padStart(2, '0')}`;
            await server.stores.meteringBuffer.incr({
                key: `${METRICS_V2_PREFIX}:actor:${actor.user.uuid}:${month}`,
                pathAndAmountMap: {
                    total: sub.monthUsageAllowance + 5_000_000,
                },
            });

            // Pre-split behavior: the whole total counts against the
            // allowance (capped at it), so nothing changes at the deploy
            // that introduced the field.
            const allowed = await target.getAllowedUsage(actor);
            expect(allowed.remaining).toBe(0);
        });

        it('never trusts a stored allowanceUsed past the month total', async () => {
            const sub = await target.getActorSubscription(actor);
            const month = `${new Date().getUTCFullYear()}-${String(new Date().getUTCMonth() + 1).padStart(2, '0')}`;

            // A corrupt record: allowanceUsed grew past the total (a raced
            // or repeated write). The split is bookkeeping over the total,
            // so the total is the most the allowance can have been charged.
            await server.stores.meteringBuffer.incr({
                key: `${METRICS_V2_PREFIX}:actor:${actor.user.uuid}:${month}`,
                pathAndAmountMap: {
                    total: 1_000_000,
                    allowanceUsed: sub.monthUsageAllowance + 99_000_000,
                },
            });

            const allowed = await target.getAllowedUsage(actor);
            expect(allowed.remaining).toBe(sub.monthUsageAllowance - 1_000_000);
        });

        it('folds the legacy baseline in exactly once under concurrent increments', async () => {
            const sub = await target.getActorSubscription(actor);
            const month = `${new Date().getUTCFullYear()}-${String(new Date().getUTCMonth() + 1).padStart(2, '0')}`;

            // Legacy spend with no split recorded — one page load then fires
            // many metered requests at once, all seeing the field absent.
            await server.stores.meteringBuffer.incr({
                key: `${METRICS_V2_PREFIX}:actor:${actor.user.uuid}:${month}`,
                pathAndAmountMap: { total: 10_000 },
            });

            await Promise.all(
                Array.from({ length: 8 }, () =>
                    target.incrementUsage(actor, 'kv:read', 1, 1_000),
                ),
            );

            const { usage } =
                await target.getActorCurrentMonthUsageDetails(actor);
            expect(usage.total).toBe(18_000);
            // Without the claim, every concurrent settle re-adds the ~10_000
            // baseline and the month reads as nearly exhausted.
            expect(usage.allowanceUsed).toBe(18_000);
            const allowed = await target.getAllowedUsage(actor);
            expect(allowed.remaining).toBe(sub.monthUsageAllowance - 18_000);
        });

        it('counts consumed credits from prior months against the credit pool only', async () => {
            // Simulate a prior-month overage: consumed credits exist but the
            // current month has no usage (monthly usage keys roll over).
            await target.updateAddonCredit(actor.user.uuid!, 5_000_000);
            await server.stores.kv.incr({
                key: `${POLICY_PREFIX}:actor:${actor.user.uuid}:addons`,
                pathAndAmountMap: { consumedPurchaseCredits: 2_000_000 },
            });

            const allowed = await target.getAllowedUsage(actor);
            expect(allowed.remaining).toBe(
                allowed.monthUsageAllowance + 3_000_000,
            );
        });

        it('hasEnoughCredits compares remaining against the requested amount', async () => {
            await target.updateAddonCredit(actor.user.uuid!, 1_000);
            expect(await target.hasEnoughCredits(actor, 100)).toBe(true);
            expect(
                await target.hasEnoughCredits(actor, Number.MAX_SAFE_INTEGER),
            ).toBe(false);
        });

        it('reads only the actor month key, not the per-app breakdown', async () => {
            const getSpy = vi.spyOn(server.stores.meteringBuffer, 'get');
            await target.getAllowedUsage(actor);

            expect(getSpy).toHaveBeenCalledTimes(1);
            const [{ key: calledKey }] = getSpy.mock.calls[0]!;
            const month = `${new Date().getUTCFullYear()}-${String(new Date().getUTCMonth() + 1).padStart(2, '0')}`;
            expect(calledKey).toBe(
                `${METRICS_V2_PREFIX}:actor:${actor.user.uuid}:${month}`,
            );
            getSpy.mockRestore();
        });
    });

    describe('setMonthAllowance / getMonthAllowance', () => {
        const paidPolicy = (id: string, dollars: number) => {
            const policy = {
                id,
                monthUsageAllowance: toMicroCents(dollars),
                monthlyStorageAllowance: 1024 * 1024 * 1024,
            };
            target.registerPolicy(policy);
            return policy;
        };

        it('replaces the allowance for the rest of the month on that policy', async () => {
            const paid = paidPolicy('month-paid', 10);
            target.registerSubscriptionResolver(async () => 'month-paid');
            await target.incrementUsage(actor, 'kv:read', 1, 1_000);
            // Cached before the override lands, so this also covers the drop.
            expect((await target.getAllowedUsage(actor)).remaining).toBe(
                paid.monthUsageAllowance - 1_000,
            );

            await target.setMonthAllowance(
                actor.user.uuid!,
                'month-paid',
                toMicroCents(4),
            );

            const allowed = await target.getAllowedUsage(actor);
            expect(allowed.monthUsageAllowance).toBe(toMicroCents(4));
            expect(allowed.remaining).toBe(toMicroCents(4) - 1_000);
            expect(
                await target.getMonthAllowance(actor.user.uuid!, 'month-paid'),
            ).toBe(toMicroCents(4));
        });

        it('settles spend past the override against purchased credits', async () => {
            paidPolicy('month-paid', 10);
            target.registerSubscriptionResolver(async () => 'month-paid');
            await target.updateAddonCredit(actor.user.uuid!, 5_000_000);
            await target.setMonthAllowance(
                actor.user.uuid!,
                'month-paid',
                3_000_000,
            );

            await target.incrementUsage(actor, 'kv:read', 1, 4_000_000);

            await waitFor(async () => {
                const addons = await target.getActorAddons(actor);
                expect(addons.consumedPurchaseCredits).toBe(1_000_000);
            });
            expect((await target.getAllowedUsage(actor)).remaining).toBe(
                4_000_000,
            );
        });

        it('never applies on another policy', async () => {
            const basic = paidPolicy('month-basic', 5);
            paidPolicy('month-pro', 50);
            let tier = 'month-pro';
            target.registerSubscriptionResolver(async () => tier);
            await target.setMonthAllowance(
                actor.user.uuid!,
                'month-pro',
                toMicroCents(20),
            );

            // Leaving the plan drops the override with it.
            tier = 'month-basic';
            target.invalidateActorSubscription(actor.user.uuid!);
            expect(
                (await target.getActorSubscription(actor)).monthUsageAllowance,
            ).toBe(basic.monthUsageAllowance);
            expect(
                await target.getMonthAllowance(actor.user.uuid!, 'month-basic'),
            ).toBe(basic.monthUsageAllowance);
        });

        it('lapses when the month ends', async () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            try {
                const paid = paidPolicy('month-paid', 10);
                target.registerSubscriptionResolver(async () => 'month-paid');
                vi.setSystemTime(SEPTEMBER_MONTH_ISO);
                await target.setMonthAllowance(
                    actor.user.uuid!,
                    'month-paid',
                    toMicroCents(4),
                );

                vi.setSystemTime(OCTOBER_MONTH_ISO);
                target.invalidateActorSubscription(actor.user.uuid!);
                expect(
                    (await target.getActorSubscription(actor))
                        .monthUsageAllowance,
                ).toBe(paid.monthUsageAllowance);
            } finally {
                vi.useRealTimers();
            }
        });

        it('holds an override for a later month until it is due to end', async () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            try {
                const paid = paidPolicy('month-paid', 10);
                target.registerSubscriptionResolver(async () => 'month-paid');
                vi.setSystemTime(SEPTEMBER_MONTH_ISO);
                await target.setMonthAllowance(
                    actor.user.uuid!,
                    'month-paid',
                    toMicroCents(4),
                    { month: '2026-10', until: Date.UTC(2026, 9, 5) / 1000 },
                );
                const allowanceNow = async () => {
                    target.invalidateActorSubscription(actor.user.uuid!);
                    return (await target.getActorSubscription(actor))
                        .monthUsageAllowance;
                };

                expect(await allowanceNow()).toBe(paid.monthUsageAllowance);
                vi.setSystemTime('2026-10-02T12:00:00Z');
                expect(await allowanceNow()).toBe(toMicroCents(4));
                expect(
                    await target.getMonthAllowance(
                        actor.user.uuid!,
                        'month-paid',
                        '2026-10',
                    ),
                ).toBe(toMicroCents(4));
                vi.setSystemTime('2026-10-06T12:00:00Z');
                expect(await allowanceNow()).toBe(paid.monthUsageAllowance);
            } finally {
                vi.useRealTimers();
            }
        });

        it('leaves free policies alone without reading for an override', async () => {
            // Written directly: `setMonthAllowance` refuses a free plan.
            await server.stores.kv.set({
                key: `${POLICY_PREFIX}:actor:${actor.user.uuid}:allowance:${DEFAULT_FREE_SUBSCRIPTION}:${currentMonthString()}`,
                value: 1,
            });
            const getSpy = vi.spyOn(server.stores.kv, 'get');

            const policy = await target.getActorSubscription(actor);

            expect(policy.id).toBe(DEFAULT_FREE_SUBSCRIPTION);
            expect(policy.monthUsageAllowance).toBeGreaterThan(1);
            const allowanceReads = getSpy.mock.calls.filter(([{ key }]) =>
                String(key).includes(':allowance:'),
            );
            expect(allowanceReads).toHaveLength(0);
            getSpy.mockRestore();
        });

        it('falls back to the policy allowance when the override cannot be read', async () => {
            const paid = paidPolicy('month-paid', 10);
            target.registerSubscriptionResolver(async () => 'month-paid');
            const getSpy = vi
                .spyOn(server.stores.kv, 'get')
                .mockRejectedValueOnce(new Error('kv down'));

            const policy = await target.getActorSubscription(actor);

            expect(policy.monthUsageAllowance).toBe(paid.monthUsageAllowance);
            getSpy.mockRestore();
        });

        it('caches the allowance from a failed override read only briefly', async () => {
            const paid = paidPolicy('month-paid', 10);
            target.registerSubscriptionResolver(async () => 'month-paid');
            await target.setMonthAllowance(
                actor.user.uuid!,
                'month-paid',
                toMicroCents(4),
            );
            const getSpy = vi
                .spyOn(server.stores.kv, 'get')
                .mockRejectedValueOnce(new Error('kv down'));
            // Falls back to the policy's own allowance, proving the rejection
            // above was actually hit rather than reading the override.
            const duringFailure = await target.getActorSubscription(actor);
            getSpy.mockRestore();
            expect(duringFailure.monthUsageAllowance).toBe(
                paid.monthUsageAllowance,
            );

            const { SUBSCRIPTION_FALLBACK_CACHE_MS: fallbackMs } =
                target.constructor as typeof MeteringService;
            expect(fallbackMs).toBeLessThan(
                (target.constructor as typeof MeteringService)
                    .SUBSCRIPTION_CACHE_MS,
            );
            const now = Date.now();
            vi.spyOn(Date, 'now').mockReturnValue(now + fallbackMs + 1);
            try {
                expect(
                    (await target.getActorSubscription(actor))
                        .monthUsageAllowance,
                ).toBe(toMicroCents(4));
            } finally {
                vi.mocked(Date.now).mockRestore();
            }
        });

        it('refuses an allowance that would read as unmetered', async () => {
            await expect(
                target.setMonthAllowance(actor.user.uuid!, 'month-paid', 0),
            ).rejects.toThrow();
            await expect(
                target.setMonthAllowance(actor.user.uuid!, 'month-paid', 1, {
                    month: 'October',
                }),
            ).rejects.toThrow();
            // 0 would read as "never expires" to the store.
            await expect(
                target.setMonthAllowance(actor.user.uuid!, 'month-paid', 1, {
                    until: 0,
                }),
            ).rejects.toThrow();
            for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0.4]) {
                await expect(
                    target.setMonthAllowance(
                        actor.user.uuid!,
                        'month-paid',
                        bad,
                    ),
                ).rejects.toThrow();
            }
        });

        it('refuses an allowance for a plan that never takes one', async () => {
            target.registerPolicy({
                id: 'month-free',
                monthUsageAllowance: toMicroCents(1),
                monthlyStorageAllowance: 0,
                free: true,
            });
            target.registerPolicy({
                id: 'month-none',
                monthUsageAllowance: 0,
                monthlyStorageAllowance: 0,
                noAllowance: true,
            });
            for (const id of [
                'month-free',
                'month-none',
                DEFAULT_FREE_SUBSCRIPTION,
                UNLIMITED_SUBSCRIPTION,
            ]) {
                await expect(
                    target.setMonthAllowance(actor.user.uuid!, id, 1_000),
                ).rejects.toThrow();
            }
        });

        it('has no month allowance for a policy nobody registered', async () => {
            expect(
                await target.getMonthAllowance(actor.user.uuid!, 'ghost-plan'),
            ).toBeNull();
        });
    });

    // ── hasAnyUsageCached ────────────────────────────────────────────

    describe('hasAnyUsageCached', () => {
        type CreditCache = Map<
            string,
            { hasCredits: boolean; expiresAt: number }
        >;
        const creditCache = () =>
            (target as unknown as { creditCache: CreditCache }).creditCache;
        const creditRefreshes = () =>
            (
                target as unknown as {
                    creditRefreshes: Map<string, Promise<void>>;
                }
            ).creditRefreshes;

        it('turns false once the allowance is spent', async () => {
            const sub = await target.getActorSubscription(actor);
            expect(await target.hasAnyUsageCached(actor)).toBe(true);

            await target.incrementUsage(
                actor,
                'kv:read',
                1,
                sub.monthUsageAllowance,
            );
            expect(await target.hasAnyUsageCached(actor)).toBe(false);
        });

        it('is answered by the increment that spent the budget, without a read of its own', async () => {
            const sub = await target.getActorSubscription(actor);
            // Nothing has asked about this actor yet, so the only thing that
            // can have filled the cache is the increment itself.
            expect(creditCache().has(actor.user.uuid!)).toBe(false);

            await target.incrementUsage(
                actor,
                'kv:read',
                1,
                sub.monthUsageAllowance,
            );

            const entry = creditCache().get(actor.user.uuid!);
            expect(entry?.hasCredits).toBe(false);

            const usageSpy = vi.spyOn(target, 'getActorAddons');
            expect(await target.hasAnyUsageCached(actor)).toBe(false);
            expect(usageSpy).not.toHaveBeenCalled();
            usageSpy.mockRestore();
        });

        it('serves a stale answer and replaces it behind the request', async () => {
            expect(await target.hasAnyUsageCached(actor)).toBe(true);

            const sub = await target.getActorSubscription(actor);
            await server.stores.meteringBuffer.incr({
                key: `${METRICS_V2_PREFIX}:actor:${actor.user.uuid}:${new Date().toISOString().slice(0, 7)}`,
                pathAndAmountMap: { total: sub.monthUsageAllowance },
            });

            const entry = creditCache().get(actor.user.uuid!)!;
            entry.expiresAt = Date.now() - 1;

            // The stale answer is what this call returns...
            expect(await target.hasAnyUsageCached(actor)).toBe(true);
            // ...and the refresh it kicked off is what the next one sees.
            await creditRefreshes().get(actor.user.uuid!);
            expect(await target.hasAnyUsageCached(actor)).toBe(false);
        });

        it('shares one refresh across concurrent callers with nothing cached', async () => {
            expect(creditCache().has(actor.user.uuid!)).toBe(false);

            const addonsReads = watchAddonsReads(actor.user.uuid!);
            const answers = await Promise.all(
                Array.from({ length: 8 }, () =>
                    target.hasAnyUsageCached(actor),
                ),
            );

            expect(answers).toEqual(Array(8).fill(true));
            // Without single-flight this is one read per caller — the cache is
            // empty until the first refresh resolves, so every one of them
            // misses.
            expect(addonsReads.count()).toBe(1);
            expect(creditRefreshes().size).toBe(0);
            addonsReads.restore();
        });

        it('drops the cached answer when credit is added', async () => {
            const sub = await target.getActorSubscription(actor);
            await target.incrementUsage(
                actor,
                'kv:read',
                1,
                sub.monthUsageAllowance,
            );
            expect(await target.hasAnyUsageCached(actor)).toBe(false);

            await target.updateAddonCredit(actor.user.uuid!, 5_000);
            expect(await target.hasAnyUsageCached(actor)).toBe(true);
        });

        it('drops the cached answer when the subscription changes', async () => {
            expect(await target.hasAnyUsageCached(actor)).toBe(true);
            expect(creditCache().has(actor.user.uuid!)).toBe(true);

            target.invalidateActorSubscription(actor.user.uuid!);
            expect(creditCache().has(actor.user.uuid!)).toBe(false);
        });

        // A failed lookup's fallback must not keep a paid user looking broke
        // for the full credit-cache window — only for its own short one.
        it('stops looking broke once the subscription fallback window passes and the lookup recovers', async () => {
            target.registerPolicy({
                id: 'fallback-paid',
                monthUsageAllowance: toMicroCents(10),
                monthlyStorageAllowance: 1024 * 1024 * 1024,
            });
            const stub = vi
                .fn<() => Promise<string | null>>()
                .mockResolvedValueOnce('fallback-paid')
                .mockRejectedValueOnce(new Error('store down'))
                .mockResolvedValue('fallback-paid');
            target.registerSubscriptionResolver(stub);

            // Spends past what the free-tier fallback would allow, but well
            // under the real paid allowance.
            await target.incrementUsage(actor, 'kv:read', 1, toMicroCents(2));
            expect(await target.hasAnyUsageCached(actor)).toBe(true);

            const {
                SUBSCRIPTION_CACHE_MS: subMs,
                SUBSCRIPTION_FALLBACK_CACHE_MS: fallbackMs,
            } = target.constructor as typeof MeteringService;
            const t0 = Date.now();
            const dateNow = vi.spyOn(Date, 'now');
            try {
                // The subscription cache expires and the resolver fails this
                // time, so the actor falls back to a free-tier allowance it
                // has already spent past.
                dateNow.mockReturnValue(t0 + subMs + 1);
                expect(await target.hasAnyUsageCached(actor)).toBe(true); // stale, refreshing behind it
                await creditRefreshes().get(actor.user.uuid!);
                expect(await target.hasAnyUsageCached(actor)).toBe(false);

                // Once the short fallback window passes, the store has
                // recovered — the real, paid answer should apply well
                // before the normal credit-cache window would have.
                dateNow.mockReturnValue(t0 + subMs + 1 + fallbackMs + 1);
                expect(await target.hasAnyUsageCached(actor)).toBe(false); // stale, refreshing behind it
                await creditRefreshes().get(actor.user.uuid!);
                expect(await target.hasAnyUsageCached(actor)).toBe(true);
            } finally {
                dateNow.mockRestore();
            }
            expect(stub).toHaveBeenCalledTimes(3);
        });

        // The credit entry a provisional (failed-lookup) answer writes must
        // not outlive the subscription answer it was computed from, and
        // repeated writes during that same window — through either write
        // path — must not push it out further: the cap is the subscription
        // answer's own fixed expiry, not a per-write TTL.
        it('caps the credit entry at the subscription fallback expiry and never extends it on repeated writes', async () => {
            target.registerPolicy({
                id: 'fallback-paid-incr',
                monthUsageAllowance: toMicroCents(10),
                monthlyStorageAllowance: 1024 * 1024 * 1024,
            });
            const stub = vi
                .fn<() => Promise<string | null>>()
                .mockResolvedValueOnce('fallback-paid-incr')
                .mockRejectedValue(new Error('store down'));
            target.registerSubscriptionResolver(stub);

            await target.getActorSubscription(actor);

            const {
                SUBSCRIPTION_CACHE_MS: subMs,
                SUBSCRIPTION_FALLBACK_CACHE_MS: fallbackMs,
            } = target.constructor as typeof MeteringService;
            const dateNow = vi.spyOn(Date, 'now');
            try {
                const t1 = Date.now() + subMs + 1;
                dateNow.mockReturnValue(t1);
                // The subscription lookup fails during this call and falls
                // back to the free tier.
                await target.incrementUsage(
                    actor,
                    'kv:read',
                    1,
                    toMicroCents(2),
                );
                const firstExpiry = creditCache().get(
                    actor.user.uuid!,
                )!.expiresAt;
                expect(firstExpiry).toBeLessThanOrEqual(t1 + fallbackMs);

                // A second write via batchIncrementUsages, still inside the
                // same fallback window, must not push it out.
                dateNow.mockReturnValue(t1 + 1_000);
                await target.batchIncrementUsages(actor, [
                    { usageType: 'kv:read', usageAmount: 1, costOverride: 0 },
                ]);
                expect(creditCache().get(actor.user.uuid!)!.expiresAt).toBe(
                    firstExpiry,
                );
            } finally {
                dateNow.mockRestore();
            }
        });

        // Only a provisional answer needs the short cap: a plan change drops
        // both caches outright (see `onServerStart`), so a clean cached
        // answer's credit entry can safely run the full window even right
        // before the subscription entry backing it expires.
        it('gives a clean cached answer the full credit-cache window, even just before the subscription cache expires', async () => {
            target.registerPolicy({
                id: 'clean-paid',
                monthUsageAllowance: toMicroCents(10),
                monthlyStorageAllowance: 1024 * 1024 * 1024,
            });
            const { SUBSCRIPTION_CACHE_MS: subMs, CREDIT_CACHE_MS: creditMs } =
                target.constructor as typeof MeteringService;
            const dateNow = vi.spyOn(Date, 'now');
            try {
                // Fix the clock for priming too, so the subscription entry's
                // expiry is a known value rather than whatever real time
                // happened to elapse by the next line.
                const t0 = Date.now();
                dateNow.mockReturnValue(t0);
                await target.getActorSubscription(actor);

                // One millisecond before that (clean) subscription entry
                // expires — still a cache hit, not a re-resolve.
                const t1 = t0 + subMs - 1;
                dateNow.mockReturnValue(t1);
                await target.incrementUsage(
                    actor,
                    'kv:read',
                    1,
                    toMicroCents(1),
                );
                expect(creditCache().get(actor.user.uuid!)!.expiresAt).toBe(
                    t1 + creditMs,
                );
            } finally {
                dateNow.mockRestore();
            }
        });

        // An actor too partial to cache is just as provisional as a failed
        // lookup: its credit entry gets the short cap, and an overspend off
        // of it must not raise an alert either.
        it('caps a partial actor credit entry at the fallback window and emits no credit-state event', async () => {
            target.registerPolicy({
                id: 'partial-paid',
                monthUsageAllowance: toMicroCents(0.1),
                monthlyStorageAllowance: 1024 * 1024 * 1024,
            });
            target.registerDefaultSubscriptionResolver(
                async () => 'partial-paid',
            );
            const { id: _id, ...partialUser } = actor.user;
            const partial: Actor = { user: partialUser };

            const seen = vi.fn();
            server.clients.event.on('metering.credit-state', seen);
            const { SUBSCRIPTION_FALLBACK_CACHE_MS: fallbackMs } =
                target.constructor as typeof MeteringService;
            const dateNow = vi.spyOn(Date, 'now');
            try {
                const t0 = Date.now();
                dateNow.mockReturnValue(t0);
                // Exceeds the tiny allowance, which would normally alert.
                await target.incrementUsage(
                    partial,
                    'kv:read',
                    1,
                    toMicroCents(1),
                );
                expect(creditCache().get(actor.user.uuid!)!.expiresAt).toBe(
                    t0 + fallbackMs,
                );
                expect(seen).not.toHaveBeenCalled();
            } finally {
                dateNow.mockRestore();
                server.clients.event.off('metering.credit-state', seen);
            }
        });

        // A plan guessed from a failed lookup isn't known to be real, so it
        // must not drive a credit-state alert — a paid user must not see a
        // false "exhausted" notice from one bad store read.
        it('does not alert on the exhausted state from a failed lookup, but does on a real one', async () => {
            target.registerPolicy({
                id: 'fallback-paid-alert',
                monthUsageAllowance: toMicroCents(10),
                monthlyStorageAllowance: 1024 * 1024 * 1024,
            });
            const stub = vi
                .fn<() => Promise<string | null>>()
                .mockResolvedValueOnce('fallback-paid-alert')
                .mockRejectedValueOnce(new Error('store down'));
            target.registerSubscriptionResolver(stub);

            const seen = vi.fn();
            server.clients.event.on('metering.credit-state', seen);
            try {
                await target.getActorSubscription(actor);

                const { SUBSCRIPTION_CACHE_MS: subMs } =
                    target.constructor as typeof MeteringService;
                const dateNow = vi.spyOn(Date, 'now');
                try {
                    dateNow.mockReturnValue(Date.now() + subMs + 1);
                    // Spends past the free-tier fallback, but the lookup
                    // behind that fallback failed.
                    await target.incrementUsage(
                        actor,
                        'kv:read',
                        1,
                        toMicroCents(2),
                    );
                } finally {
                    dateNow.mockRestore();
                }
                expect(seen).not.toHaveBeenCalled();

                // A genuinely exhausted actor still alerts, proving the hook
                // above would have caught the emit were the guard not there.
                target.invalidateActorSubscription(actor.user.uuid!);
                await target.incrementUsage(
                    actor,
                    'kv:read',
                    1,
                    toMicroCents(20),
                );
                expect(seen).toHaveBeenCalledWith(
                    'metering.credit-state',
                    expect.objectContaining({ state: 'exhausted' }),
                    expect.anything(),
                );
            } finally {
                server.clients.event.off('metering.credit-state', seen);
            }
        });

        // A balance read right after a credits change is left as read, so
        // these let that window pass first.
        const pastCreditsChange = () => {
            const { FORCE_EXACT_READ_MS: windowMs } =
                target.constructor as typeof MeteringService;
            const later = Date.now() + windowMs + 1;
            return vi.spyOn(Date, 'now').mockImplementation(() => later);
        };

        // The last batch runs past the allowance and into purchased credit.
        it('reports what is left to spend each time usage settles', async () => {
            target.registerPolicy({
                id: 'balance-paid',
                monthUsageAllowance: toMicroCents(10),
                monthlyStorageAllowance: 1024 * 1024 * 1024,
            });
            target.registerSubscriptionResolver(async () => 'balance-paid');
            await target.updateAddonCredit(actor.user.uuid!, toMicroCents(1));

            const seen = vi.fn();
            server.clients.event.on('metering.balance', seen);
            const dateNow = pastCreditsChange();
            try {
                for (const dollars of [4, 4, 2.5]) {
                    await target.incrementUsage(
                        actor,
                        'kv:read',
                        1,
                        toMicroCents(dollars),
                    );
                }
                await waitFor(() =>
                    expect(seen.mock.calls.map(([, event]) => event)).toEqual(
                        [7, 3, 0.5].map((dollars) => ({
                            userUuid: actor.user.uuid,
                            remaining: toMicroCents(dollars),
                            subscriptionId: 'balance-paid',
                        })),
                    ),
                );
            } finally {
                dateNow.mockRestore();
                server.clients.event.off('metering.balance', seen);
            }
        });

        const onGatePlan = async () => {
            target.registerPolicy({
                id: 'gate-paid',
                monthUsageAllowance: toMicroCents(10),
                monthlyStorageAllowance: 1024 * 1024 * 1024,
            });
            target.registerSubscriptionResolver(async () => 'gate-paid');
            await target.updateAddonCredit(actor.user.uuid!, toMicroCents(1));
        };

        it('closes the credit gate on the batch that spends the last purchased credit', async () => {
            await onGatePlan();
            const dateNow = pastCreditsChange();
            try {
                await target.incrementUsage(
                    actor,
                    'kv:read',
                    1,
                    toMicroCents(11),
                );
                expect(creditCache().get(actor.user.uuid!)!.hasCredits).toBe(
                    false,
                );
            } finally {
                dateNow.mockRestore();
            }
        });

        // The purchased credit the batch read may predate the change, so its
        // own draw is not counted against it.
        it('keeps the credit gate open for a batch settling right after a credits change', async () => {
            await onGatePlan();
            await target.incrementUsage(actor, 'kv:read', 1, toMicroCents(11));
            expect(creditCache().get(actor.user.uuid!)!.hasCredits).toBe(true);
        });

        it('reports no balance for a plan guessed from a failed lookup', async () => {
            target.registerSubscriptionResolver(async () => {
                throw new Error('store down');
            });
            const seen = vi.fn();
            server.clients.event.on('metering.balance', seen);
            try {
                await target.incrementUsage(actor, 'kv:read', 1, 1_000);
                await new Promise((r) => setTimeout(r, 20));
                expect(seen).not.toHaveBeenCalled();
            } finally {
                server.clients.event.off('metering.balance', seen);
            }
        });

        // Otherwise every later call waits on the failing store.
        it('fails open with a short fallback answer when refreshing a stale entry errors', async () => {
            const sub = await target.getActorSubscription(actor);
            await target.incrementUsage(
                actor,
                'kv:read',
                1,
                sub.monthUsageAllowance,
            );
            const entry = creditCache().get(actor.user.uuid!)!;
            expect(entry.hasCredits).toBe(false);
            entry.expiresAt = Date.now() - 1;

            // The month record too: the spent addons are memoized, so the
            // refresh no longer reads them.
            const failing = [
                vi
                    .spyOn(server.stores.kv, 'get')
                    .mockRejectedValue(new Error('store down')),
                vi
                    .spyOn(server.stores.meteringBuffer, 'get')
                    .mockRejectedValue(new Error('store down')),
            ];
            try {
                // Stale: answers with the old (broke) value while the
                // refresh behind it fails.
                expect(await target.hasAnyUsageCached(actor)).toBe(false);
                await creditRefreshes().get(actor.user.uuid!);
            } finally {
                for (const spy of failing) spy.mockRestore();
            }

            const { SUBSCRIPTION_FALLBACK_CACHE_MS: fallbackMs } =
                target.constructor as typeof MeteringService;
            const replaced = creditCache().get(actor.user.uuid!)!;
            expect(replaced.hasCredits).toBe(true);
            expect(replaced.expiresAt).toBeGreaterThan(Date.now());
            expect(replaced.expiresAt).toBeLessThanOrEqual(
                Date.now() + fallbackMs,
            );
            // Answers immediately now, without waiting on the store again.
            expect(await target.hasAnyUsageCached(actor)).toBe(true);
        });

        it('treats a policy with no metered allowance as never out of budget', async () => {
            target.registerPolicy({
                id: 'test-unmetered',
                monthUsageAllowance: 0,
                monthlyStorageAllowance: 0,
            } as never);
            target.registerSubscriptionResolver(() => 'test-unmetered');
            target.invalidateActorSubscription(actor.user.uuid!);

            const addonsSpy = vi.spyOn(target, 'getActorAddons');
            expect(await target.hasAnyUsageCached(actor)).toBe(true);
            // An unmetered policy has nothing to run out of, so the reads that
            // would answer the question are never made.
            expect(addonsSpy).not.toHaveBeenCalled();
            addonsSpy.mockRestore();
        });

        describe('a plan that grants no allowance', () => {
            const onNoAllowancePlan = () => {
                target.registerPolicy({
                    id: 'test-no-allowance',
                    monthUsageAllowance: toMicroCents(1),
                    monthlyStorageAllowance: 0,
                    noAllowance: true,
                });
                target.registerSubscriptionResolver(() => 'test-no-allowance');
            };

            it('has no allowance, whatever the policy states', async () => {
                onNoAllowancePlan();
                const sub = await target.getActorSubscription(actor);
                expect(sub.monthUsageAllowance).toBe(0);
            });

            it('is out of budget without purchased credit', async () => {
                onNoAllowancePlan();
                expect(await target.hasAnyUsageCached(actor)).toBe(false);
                expect(await target.hasEnoughCredits(actor, 1)).toBe(false);
            });

            it('spends purchased credit, and only that', async () => {
                onNoAllowancePlan();
                expect(await target.hasAnyUsageCached(actor)).toBe(false);
                await target.updateAddonCredit(actor.user.uuid!, 5_000);
                expect(await target.hasAnyUsageCached(actor)).toBe(true);

                await target.incrementUsage(actor, 'kv:read', 1, 2_000);
                const addons = await target.getActorAddons(actor);
                expect(addons.consumedPurchaseCredits).toBe(2_000);
            });

            const creditStates = () => {
                const states: string[] = [];
                const seen = (_key: string, event: { state: string }) => {
                    states.push(event.state);
                };
                server.clients.event.on('metering.credit-state', seen as never);
                return {
                    states,
                    stop: () =>
                        server.clients.event.off(
                            'metering.credit-state',
                            seen as never,
                        ),
                };
            };

            it('announces nothing for an actor that never had budget', async () => {
                onNoAllowancePlan();
                const { states, stop } = creditStates();
                try {
                    expect(await target.hasAnyUsageCached(actor)).toBe(false);
                    await target.incrementUsage(actor, 'kv:read', 1, 1_000);
                    await new Promise((r) => setTimeout(r, 20));
                    expect(states).toEqual([]);
                } finally {
                    stop();
                }
            });

            it('announces exhaustion when an actor moves onto it from a plan with budget', async () => {
                await target.incrementUsage(actor, 'kv:read', 1, 1);
                const { states, stop } = creditStates();
                try {
                    onNoAllowancePlan();
                    target.invalidateActorSubscription(actor.user.uuid!);
                    await target.incrementUsage(actor, 'kv:read', 1, 1);
                    await waitFor(() => expect(states).toEqual(['exhausted']));
                } finally {
                    stop();
                }
            });

            it('announces exhaustion once when purchased credit runs out', async () => {
                onNoAllowancePlan();
                await target.updateAddonCredit(actor.user.uuid!, 1_000);
                const { states, stop } = creditStates();
                try {
                    for (let i = 0; i < 3; i++) {
                        await target.incrementUsage(actor, 'kv:read', 1, 1_000);
                    }
                    await waitFor(() =>
                        expect(states.filter((s) => s === 'exhausted')).toEqual(
                            ['exhausted'],
                        ),
                    );
                } finally {
                    stop();
                }
            });

            it('leaves the whole allowance to a plan switched to later in the month', async () => {
                onNoAllowancePlan();
                await target.updateAddonCredit(actor.user.uuid!, 5_000);
                await target.incrementUsage(actor, 'kv:read', 1, 3_000);

                const later = {
                    id: 'test-later-allowance',
                    monthUsageAllowance: 10_000,
                    monthlyStorageAllowance: 0,
                };
                target.registerPolicy(later);
                internals.subscriptionResolvers.length = 0;
                target.registerSubscriptionResolver(
                    () => 'test-later-allowance',
                );
                target.invalidateActorSubscription(actor.user.uuid!);

                // Credit already paid for the earlier spend.
                expect((await target.getAllowedUsage(actor)).remaining).toBe(
                    10_000 + 2_000,
                );
                await target.incrementUsage(actor, 'kv:read', 1, 4_000);
                expect((await target.getAllowedUsage(actor)).remaining).toBe(
                    6_000 + 2_000,
                );
                expect(
                    (await target.getActorAddons(actor))
                        .consumedPurchaseCredits,
                ).toBe(3_000);
            });
        });

        it('does not block when the balance cannot be read', async () => {
            const failing = vi
                .spyOn(target, 'getActorAddons')
                .mockRejectedValue(new Error('store down'));
            expect(await target.hasAnyUsageCached(actor)).toBe(true);
            failing.mockRestore();
        });

        it('has no answer to give for an actor with no user', async () => {
            expect(await target.hasAnyUsageCached({ user: {} } as Actor)).toBe(
                true,
            );
        });
    });

    // ── getGlobalUsage ───────────────────────────────────────────────

    describe('getGlobalUsage', () => {
        // The global view is read straight from the store, and aggregate
        // counters are written onward a cycle at a time. Flush until the view
        // stops moving so a baseline isn't polluted by usage other tests left
        // buffered.
        const settledGlobalUsage = async () => {
            let previous = Number.NaN;
            for (let attempt = 0; attempt < 20; attempt++) {
                await server.stores.meteringBuffer.flushCycle();
                const usage = await target.getGlobalUsage();
                if (usage.total === previous) return usage;
                previous = usage.total;
            }
            throw new Error('global usage never settled');
        };

        it('aggregates increments across actors into the same global view', async () => {
            const before = await settledGlobalUsage();
            const user1: Actor = { user: makeUser() };
            const user2: Actor = { user: makeUser() };
            await target.incrementUsage(user1, 'kv:read', 1, 100);
            await target.incrementUsage(user2, 'kv:read', 1, 200);

            const now = await settledGlobalUsage();
            expect(now.total - before.total).toBe(300);
        });

        it('reads another month when given one', async () => {
            const month = '1999-01';
            const shards = (target.constructor as typeof MeteringService)
                .GLOBAL_SHARD_COUNT;
            for (let shard = 0; shard < shards; shard++) {
                await server.stores.kv.set({
                    key: `${METRICS_V2_PREFIX}:puter:${shard}:${month}`,
                    value: { total: shard + 1 },
                });
            }
            expect((await target.getGlobalUsage(month)).total).toBe(
                (shards * (shards + 1)) / 2,
            );
            expect((await target.getGlobalUsage('1999-02')).total).toBe(0);
        });

        it('sums every month in one listing, across pages', async () => {
            const ctor = target.constructor as typeof MeteringService;
            const pageItems = ctor.SHARD_SWEEP_PAGE_ITEMS;
            ctor.SHARD_SWEEP_PAGE_ITEMS = 3;
            onTestFinished(() => {
                ctor.SHARD_SWEEP_PAGE_ITEMS = pageItems;
            });
            const months = ['1998-01', '1998-02', '1998-03'];
            for (const [i, month] of months.entries()) {
                for (let shard = 0; shard < ctor.GLOBAL_SHARD_COUNT; shard++) {
                    await server.stores.kv.set({
                        key: `${METRICS_V2_PREFIX}:puter:${shard}:${month}`,
                        value: { total: 10 ** i },
                    });
                }
            }
            // Under the prefix, but not a shard.
            await server.stores.kv.set({
                key: `${METRICS_V2_PREFIX}:puter:notes:1998-01`,
                value: { total: 5000 },
            });
            const list = vi.spyOn(server.stores.kv, 'list');

            const totals = await target.getGlobalUsageByMonth();

            expect(months.map((month) => totals.get(month))).toEqual(
                [1, 10, 100].map((each) => each * ctor.GLOBAL_SHARD_COUNT),
            );
            expect(list.mock.calls.length).toBeGreaterThan(1);
            list.mockRestore();
        });

        describe('a closed month', () => {
            const ctor = () => target.constructor as typeof MeteringService;
            const shardKey = (shard: number, month: string) =>
                `${METRICS_V2_PREFIX}:puter:${shard}:${month}`;
            const totalKey = (month: string) =>
                `${METRICS_V2_PREFIX}:puter:total:${month}`;
            const seedShards = async (month: string, each: number) => {
                for (
                    let shard = 0;
                    shard < ctor().GLOBAL_SHARD_COUNT;
                    shard++
                ) {
                    await server.stores.kv.set({
                        key: shardKey(shard, month),
                        value: { total: each },
                    });
                }
            };
            const drainAux = () =>
                Promise.allSettled([...internals.pendingAuxPromises]);
            const liveShards = async (month: string) => {
                const { res } = await server.stores.kv.get({
                    key: Array.from(
                        { length: ctor().GLOBAL_SHARD_COUNT },
                        (_, shard) => shardKey(shard, month),
                    ),
                });
                return (res as unknown[]).filter((value) => value !== null)
                    .length;
            };

            it('stores the total on the first read and answers from it after', async () => {
                const month = '1997-01';
                await seedShards(month, 25);
                const sum = 25 * ctor().GLOBAL_SHARD_COUNT;

                expect((await target.getGlobalUsage(month)).total).toBe(sum);
                await drainAux();
                const { res } = await server.stores.kv.get({
                    key: totalKey(month),
                });
                expect(res).toMatchObject({ total: sum });

                // The stored total stands whatever the shards say afterwards,
                // and a read deletes none of them.
                await server.stores.kv.set({
                    key: shardKey(0, month),
                    value: { total: 9999 },
                });
                expect((await target.getGlobalUsage(month)).total).toBe(sum);
                await drainAux();
                expect(await liveShards(month)).toBe(ctor().GLOBAL_SHARD_COUNT);
            });

            it('the job stores a total nothing has read', async () => {
                const month = '1997-03';
                await seedShards(month, 4);

                await target.closeGlobalMonths();
                await drainAux();

                const { res } = await server.stores.kv.get({
                    key: totalKey(month),
                });
                expect(res).toMatchObject({
                    total: 4 * ctor().GLOBAL_SHARD_COUNT,
                });
            });

            it('only the job deletes the shards, once the stored total is old enough', async () => {
                const month = '1997-02';
                const pageItems = ctor().CLOSED_SHARD_DELETE_PAGE_ITEMS;
                const unitsPerSecond =
                    ctor().CLOSED_SHARD_DELETE_UNITS_PER_SECOND;
                ctor().CLOSED_SHARD_DELETE_PAGE_ITEMS = 3;
                ctor().CLOSED_SHARD_DELETE_UNITS_PER_SECOND = 1e6;
                onTestFinished(() => {
                    ctor().CLOSED_SHARD_DELETE_PAGE_ITEMS = pageItems;
                    ctor().CLOSED_SHARD_DELETE_UNITS_PER_SECOND =
                        unitsPerSecond;
                    ctor().DELETE_CLOSED_SHARDS = false;
                });
                const count = ctor().GLOBAL_SHARD_COUNT;
                await seedShards(month, 7);
                await server.stores.kv.set({
                    key: totalKey(month),
                    value: {
                        total: 1234,
                        closedAt:
                            Date.now() - ctor().CLOSED_SHARD_DELETE_DELAY_MS,
                    },
                });

                // Off by default: neither a read nor the job deletes.
                await target.closeGlobalMonths();
                expect(await liveShards(month)).toBe(count);

                ctor().DELETE_CLOSED_SHARDS = true;
                expect((await target.getGlobalUsage(month)).total).toBe(1234);
                await drainAux();
                expect(await liveShards(month)).toBe(count);

                // A run that lost the job stops before its next batch.
                const lost = testJobContext();
                lost.abort();
                await target.closeGlobalMonths(lost.signal);
                expect(await liveShards(month)).toBe(count);

                await target.closeGlobalMonths(testJobContext().signal);
                expect(await liveShards(month)).toBe(0);
                expect((await target.getGlobalUsage(month)).total).toBe(1234);
            });

            it('keeps summing a month still inside the close grace', async () => {
                const now = new Date();
                const lastMonth = new Date(
                    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1),
                );
                const month = `${lastMonth.getUTCFullYear()}-${String(
                    lastMonth.getUTCMonth() + 1,
                ).padStart(2, '0')}`;
                const grace = ctor().GLOBAL_MONTH_CLOSE_GRACE_MS;
                // Long enough that last month is still open today.
                ctor().GLOBAL_MONTH_CLOSE_GRACE_MS = 40 * 24 * 60 * 60 * 1000;
                onTestFinished(async () => {
                    ctor().GLOBAL_MONTH_CLOSE_GRACE_MS = grace;
                    await server.stores.kv.batchDel({
                        keys: Array.from(
                            { length: ctor().GLOBAL_SHARD_COUNT },
                            (_, shard) => shardKey(shard, month),
                        ),
                    });
                });
                await seedShards(month, 5);

                await target.getGlobalUsage(month);
                await drainAux();

                const { res } = await server.stores.kv.get({
                    key: totalKey(month),
                });
                expect(res).toBeNull();
            });
        });

        it('returns total only, with no per-model breakdown', async () => {
            const user1: Actor = { user: makeUser() };
            await target.incrementUsage(user1, 'kv:read', 1, 100);

            const usage = await settledGlobalUsage();

            expect(typeof usage.total).toBe('number');
            expect(Object.keys(usage)).toEqual(['total']);
        });
    });

    // ── KV layout sanity check ───────────────────────────────────────

    describe('KV layout', () => {
        it('writes the actor monthly record at the expected key shape', async () => {
            await target.incrementUsage(actor, 'kv:read', 1, 100);
            // Counters are written onward a cycle at a time, so settle first
            // and then assert where the data actually landed.
            await server.stores.meteringBuffer.flushCycle();
            const month = `${new Date().getUTCFullYear()}-${String(
                new Date().getUTCMonth() + 1,
            ).padStart(2, '0')}`;
            const key = `${METRICS_V2_PREFIX}:actor:${actor.user.uuid}:${month}`;
            const { res } = await server.stores.kv.get({ key });
            expect(res).toMatchObject({ total: 100 });
        });

        it('persists addons under the policy prefix', async () => {
            await target.updateAddonCredit(actor.user.uuid!, 250);
            const key = `${POLICY_PREFIX}:actor:${actor.user.uuid}:addons`;
            const { res } = await server.stores.kv.get({ key });
            expect(res).toMatchObject({ purchasedCredits: 250 });
        });

        it('keeps consumption off the purchase record and sums it with legacy consumption', async () => {
            const uuid = actor.user.uuid!;
            const purchaseKey = `${POLICY_PREFIX}:actor:${uuid}:addons`;
            await target.updateAddonCredit(uuid, 5_000_000);
            await server.stores.kv.incr({
                key: purchaseKey,
                pathAndAmountMap: { consumedPurchaseCredits: 1_000_000 },
            });
            const sub = await target.getActorSubscription(actor);
            await target.incrementUsage(
                actor,
                'kv:read',
                1,
                sub.monthUsageAllowance + 2_000_000,
            );

            await waitFor(async () => {
                const addons = await target.getActorAddons(actor);
                expect(addons.consumedPurchaseCredits).toBe(3_000_000);
            });
            const { res: purchase } = await server.stores.kv.get({
                key: purchaseKey,
            });
            expect(purchase).toMatchObject({
                purchasedCredits: 5_000_000,
                consumedPurchaseCredits: 1_000_000,
            });
            const { res: consumed } = await server.stores.kv.get({
                key: `${POLICY_PREFIX}:actor:${uuid}:addonsConsumed`,
            });
            expect(consumed).toMatchObject({
                consumedPurchaseCredits: 2_000_000,
            });
        });
    });

    // ── Buffered counters ────────────────────────────────────────────

    describe('buffered usage counters', () => {
        const actorKey = (usageActor: Actor) => {
            const now = new Date();
            const month = `${now.getUTCFullYear()}-${String(
                now.getUTCMonth() + 1,
            ).padStart(2, '0')}`;
            return `${METRICS_V2_PREFIX}:actor:${usageActor.user!.uuid}:${month}`;
        };

        it('accumulates a running total without a write per call', async () => {
            const bufActor: Actor = { user: makeUser() };
            const key = actorKey(bufActor);

            const first = await target.incrementUsage(
                bufActor,
                'ai:chat',
                1,
                100,
            );
            const second = await target.incrementUsage(
                bufActor,
                'ai:chat',
                1,
                150,
            );

            expect(first.total).toBe(100);
            expect(second.total).toBe(250);
            // Nothing recorded yet — the flush loop is the only writer.
            const { res: beforeFlush } = await server.stores.kv.get({ key });
            expect(beforeFlush).toBeNull();

            await server.stores.meteringBuffer.flushCycle();
            const { res: afterFlush } = await server.stores.kv.get({ key });
            expect(afterFlush).toMatchObject({ total: 250 });
        });

        it('takes an exact reading once usage approaches the allowance', async () => {
            const bufActor: Actor = { user: makeUser() };
            const key = actorKey(bufActor);
            const allowance = (await target.getActorSubscription(bufActor))
                .monthUsageAllowance;

            await target.incrementUsage(
                bufActor,
                'ai:chat',
                1,
                Math.round(allowance * 0.85),
            );
            await server.stores.meteringBuffer.flushCycle();

            // Usage recorded elsewhere for the same account, which this
            // deployment's buffered view has no way to know about.
            const elsewhere = Math.round(allowance * 0.45);
            await server.stores.kv.incr({
                key,
                pathAndAmountMap: { total: elsewhere },
            });

            const step = Math.round(allowance * 0.06);
            const usage = await target.incrementUsage(
                bufActor,
                'ai:chat',
                1,
                step,
            );

            expect(usage.total).toBe(
                Math.round(allowance * 0.85) + elsewhere + step,
            );
        });

        it('stays with the buffered total while far from the allowance', async () => {
            const bufActor: Actor = { user: makeUser() };
            const key = actorKey(bufActor);
            const allowance = (await target.getActorSubscription(bufActor))
                .monthUsageAllowance;
            const started = Math.round(allowance * 0.1);

            await target.incrementUsage(bufActor, 'ai:chat', 1, started);
            await server.stores.meteringBuffer.flushCycle();

            await server.stores.kv.incr({
                key,
                pathAndAmountMap: { total: Math.round(allowance * 0.45) },
            });

            const usage = await target.incrementUsage(
                bufActor,
                'ai:chat',
                1,
                5,
            );

            // Well inside the allowance the decision is the same either way,
            // so this deliberately does not pay for an exact reading.
            expect(usage.total).toBe(started + 5);
        });

        it('still reads exact once the allowance already reads as used up', async () => {
            // The approximate view is only a lower bound — it can never prove
            // headroom is zero on its own, so a near-allowance decision must
            // never skip the exact read just because it already looks spent.
            const bufActor: Actor = { user: makeUser() };
            const allowance = (await target.getActorSubscription(bufActor))
                .monthUsageAllowance;

            await target.incrementUsage(bufActor, 'ai:chat', 1, allowance);
            await server.stores.meteringBuffer.flushCycle();

            const readExactSpy = vi.spyOn(
                server.stores.meteringBuffer,
                'readExact',
            );
            await target.incrementUsage(bufActor, 'ai:chat', 1, 100);

            expect(readExactSpy).toHaveBeenCalled();
            readExactSpy.mockRestore();
        });

        it('charges a downward correction to the allowance, not credits, once a credits-changed event lands', async () => {
            // Reproduces a real bug: a stale cached base left over from before
            // a downward correction (made elsewhere, on another node) routed
            // spend to purchased credit instead of the allowance the
            // correction just freed up.
            const bufActor: Actor = { user: makeUser() };
            const paid = {
                id: 'force-exact-paid',
                monthUsageAllowance: 50_000_000,
                monthlyStorageAllowance: 1024 * 1024 * 1024,
            };
            target.registerPolicy(paid);
            target.registerSubscriptionResolver(async () => 'force-exact-paid');

            // Reaches the full allowance — this node's cached base now holds
            // total/allowanceUsed at 50,000,000.
            await target.incrementUsage(
                bufActor,
                'ai:chat',
                1,
                paid.monthUsageAllowance,
            );
            await server.stores.meteringBuffer.flushCycle();

            // A correction lands elsewhere — a plain overwrite of the stored
            // record, bypassing this node's buffer entirely, the way another
            // deployment's write would.
            const month = `${new Date().getUTCFullYear()}-${String(new Date().getUTCMonth() + 1).padStart(2, '0')}`;
            const monthKey = `${METRICS_V2_PREFIX}:actor:${bufActor.user!.uuid}:${month}`;
            await server.stores.kv.set({
                key: monthKey,
                value: { total: 25_000_000, allowanceUsed: 25_000_000 },
            });

            // The correction's own node announces it; this node's listener is
            // what a cross-node broadcast would also reach.
            target.invalidateActorCredits(bufActor.user!.uuid!);

            const usage = await target.incrementUsage(
                bufActor,
                'ai:chat',
                1,
                10_000,
            );

            // `usage` is read before the settle's own allowanceUsed write —
            // the settle's answer is what confirms the split, and the
            // absence of any consumed credit confirms it landed on the
            // allowance rather than the purchased-credit pool.
            expect(usage.total).toBe(25_010_000);
            const addons = await target.getActorAddons(bufActor);
            expect(addons.consumedPurchaseCredits ?? 0).toBe(0);

            const settled =
                await target.getActorCurrentMonthUsageDetails(bufActor);
            expect(settled.usage.allowanceUsed).toBe(25_010_000);
        });

        it('still throttles repeated exact reads within a second outside a force-exact window', async () => {
            // A real interval, not a fake clock — widened well past what this
            // test could plausibly take, so it isn't flaky under load.
            const ctor = target.constructor as typeof MeteringService;
            const originalInterval = ctor.EXACT_READ_MIN_INTERVAL_MS;
            ctor.EXACT_READ_MIN_INTERVAL_MS = 60_000;
            try {
                const bufActor: Actor = { user: makeUser() };
                const allowance = (await target.getActorSubscription(bufActor))
                    .monthUsageAllowance;

                // Already near the allowance — every further call re-triggers
                // the near-allowance check, and the first one already read
                // exact once (stamping the throttle).
                const firstSpend = Math.round(allowance * 0.95);
                await target.incrementUsage(bufActor, 'ai:chat', 1, firstSpend);
                await server.stores.meteringBuffer.flushCycle();

                const month = `${new Date().getUTCFullYear()}-${String(new Date().getUTCMonth() + 1).padStart(2, '0')}`;
                const monthKey = `${METRICS_V2_PREFIX}:actor:${bufActor.user!.uuid}:${month}`;
                // Written directly to the store, out of band — a strong read
                // would see it; the throttled buffered view can't.
                await server.stores.kv.incr({
                    key: monthKey,
                    pathAndAmountMap: { total: 1_000_000 },
                });

                const usage = await target.incrementUsage(
                    bufActor,
                    'ai:chat',
                    1,
                    100,
                );
                expect(usage.total).toBe(firstSpend + 100);
            } finally {
                ctor.EXACT_READ_MIN_INTERVAL_MS = originalInterval;
            }
        });
    });

    // ── Monthly recurring charges ────────────────────────────────────

    describe('monthly recurring charges', () => {
        type ChargeEvent = { charges: UsageInput[]; month: string };
        type ChargeListener = (
            key: unknown,
            data: ChargeEvent,
        ) => void | Promise<void>;

        const monthKey = (chargeActor: Actor) => {
            const now = new Date();
            const month = `${now.getUTCFullYear()}-${String(
                now.getUTCMonth() + 1,
            ).padStart(2, '0')}`;
            return `${METRICS_V2_PREFIX}:actor:${chargeActor.user!.uuid}:${month}`;
        };

        // A claim taken by this code holds a random token at least this big.
        const CLAIM_TOKEN_MIN = 2 ** 32;

        const claimOf = async (chargeActor: Actor) => {
            const { res } = await server.stores.kv.get({
                key: monthKey(chargeActor),
            });
            return (res as { monthlyChargesApplied?: number } | null)
                ?.monthlyChargesApplied;
        };

        // Every deployment settles a month once and then remembers it; a
        // second deployment (or this one after a restart) starts with an empty
        // memory and has to ask the KV store.
        const forgetSettled = () =>
            (
                target as unknown as { settledActors: Set<string> }
            ).settledActors.clear();

        const registered: ChargeListener[] = [];
        const listen = (fn: ChargeListener) => {
            server.clients.event.on(
                'metering.monthly.charges',
                fn as Parameters<typeof server.clients.event.on>[1],
            );
            registered.push(fn);
            return fn;
        };
        const chargeOnce = (cost: number) =>
            listen(
                vi.fn((_key, data: ChargeEvent) => {
                    data.charges.push({
                        usageType: 'workers:monthly',
                        usageAmount: 1,
                        costOverride: cost,
                    });
                }),
            );

        afterEach(() => {
            for (const fn of registered) {
                server.clients.event.off(
                    'metering.monthly.charges',
                    fn as Parameters<typeof server.clients.event.off>[1],
                );
            }
            registered.length = 0;
        });

        it('applies a listener charge on the first write and returns it in the total', async () => {
            const listener = chargeOnce(700);

            const usage = await target.incrementUsage(actor, 'kv:read', 1, 100);

            expect(listener).toHaveBeenCalledTimes(1);
            expect(usage.total).toBe(800);
            expect(usage['workers:monthly']).toMatchObject({
                cost: 700,
                units: 1,
                count: 1,
            });
        });

        it('asks the charge listeners together and applies every share', async () => {
            let secondStarted = false;
            let firstSawSecond = false;
            listen(async (_key, data) => {
                await new Promise((resolve) => setTimeout(resolve, 20));
                firstSawSecond = secondStarted;
                data.charges.push({
                    usageType: 'workers:monthly',
                    usageAmount: 1,
                    costOverride: 300,
                });
            });
            listen(async (_key, data) => {
                secondStarted = true;
                data.charges.push({
                    usageType: 'domains:monthly',
                    usageAmount: 1,
                    costOverride: 200,
                });
            });

            const usage = await target.incrementUsage(actor, 'kv:read', 1, 100);

            expect(firstSawSecond).toBe(true);
            expect(usage.total).toBe(600);
        });

        it('applies the charge on a read when the read comes first', async () => {
            chargeOnce(500);

            const { usage } =
                await target.getActorCurrentMonthUsageDetails(actor);

            expect(usage.total).toBe(500);
        });

        it('charges once per month however many calls follow', async () => {
            const listener = chargeOnce(400);

            await target.incrementUsage(actor, 'kv:read', 1, 10);
            await target.incrementUsage(actor, 'kv:read', 1, 10);
            const usage = await target.getActorCurrentMonthUsageDetails(actor);

            expect(listener).toHaveBeenCalledTimes(1);
            expect(usage.usage.total).toBe(420);
        });

        it('charges once when several calls race for the same actor', async () => {
            const listener = chargeOnce(300);

            await Promise.all(
                Array.from({ length: 8 }, () =>
                    target.incrementUsage(actor, 'kv:read', 1, 10),
                ),
            );

            expect(listener).toHaveBeenCalledTimes(1);
            expect(await claimOf(actor)).toBeGreaterThanOrEqual(
                CLAIM_TOKEN_MIN,
            );
        });

        it('does not charge again for a month another deployment already claimed', async () => {
            // Settle a buffered view first, so the claim the other deployment
            // takes next is one this one genuinely cannot see.
            await target.incrementUsage(actor, 'kv:read', 1, 10);
            await server.stores.meteringBuffer.flushCycle();
            await server.stores.kv.incr({
                key: monthKey(actor),
                pathAndAmountMap: { monthlyChargesApplied: 1 },
            });

            const listener = chargeOnce(900);
            const usage = await target.incrementUsage(actor, 'kv:read', 1, 50);

            expect(listener).not.toHaveBeenCalled();
            expect(usage.total).toBe(60);
            // The other deployment's claim is left as it was.
            expect(await claimOf(actor)).toBe(1);
        });

        it('skips the claim entirely when nothing is listening', async () => {
            await target.incrementUsage(actor, 'kv:read', 1, 100);
            await server.stores.meteringBuffer.flushCycle();

            expect(await claimOf(actor)).toBeUndefined();
        });

        it('leaves the month settled when a listener throws, and the call still succeeds', async () => {
            const listener = listen(
                vi.fn(() => {
                    throw new Error('pricing lookup failed');
                }),
            );

            const usage = await target.incrementUsage(actor, 'kv:read', 1, 100);
            forgetSettled();
            await target.incrementUsage(actor, 'kv:read', 1, 100);

            expect(usage.total).toBe(100);
            expect(listener).toHaveBeenCalledTimes(1);
        });

        it('retries on the next call when the claim write fails', async () => {
            const listener = chargeOnce(600);
            const update = vi
                .spyOn(server.stores.kv, 'update')
                .mockRejectedValueOnce(new Error('kv unavailable'));

            const first = await target.incrementUsage(actor, 'kv:read', 1, 100);
            expect(listener).not.toHaveBeenCalled();
            expect(first.total).toBe(100);

            update.mockRestore();
            const second = await target.incrementUsage(
                actor,
                'kv:read',
                1,
                100,
            );

            expect(listener).toHaveBeenCalledTimes(1);
            expect(second.total).toBe(800);
        });

        it('charges once when a claim write lands but its answer is lost', async () => {
            const listener = chargeOnce(600);
            const kv = server.stores.kv;
            const realUpdate = kv.update.bind(kv);
            const update = vi
                .spyOn(kv, 'update')
                .mockImplementationOnce(async (...args) => {
                    await realUpdate(...args);
                    throw new Error('request timed out');
                });

            const first = await target.incrementUsage(actor, 'kv:read', 1, 100);
            expect(listener).not.toHaveBeenCalled();
            expect(first.total).toBe(100);
            const landed = await claimOf(actor);
            expect(landed).toBeGreaterThanOrEqual(CLAIM_TOKEN_MIN);

            // The buffered view now carries the claim this node took.
            update.mockRestore();
            await server.stores.meteringBuffer.flushCycle();
            const second = await target.incrementUsage(
                actor,
                'kv:read',
                1,
                100,
            );

            expect(listener).toHaveBeenCalledTimes(1);
            expect(second.total).toBe(800);
            expect(await claimOf(actor)).toBe(landed);
        });

        it('does not charge for a claim another attempt took after this one failed', async () => {
            const listener = chargeOnce(600);
            const update = vi
                .spyOn(server.stores.kv, 'update')
                .mockRejectedValueOnce(new Error('kv unavailable'));

            await target.incrementUsage(actor, 'kv:read', 1, 100);
            update.mockRestore();
            await server.stores.kv.update({
                key: monthKey(actor),
                pathAndValueMap: { monthlyChargesApplied: CLAIM_TOKEN_MIN },
            });

            const second = await target.incrementUsage(
                actor,
                'kv:read',
                1,
                100,
            );

            expect(listener).not.toHaveBeenCalled();
            expect(second.total).toBe(200);
        });

        // An actor with usage earlier in the month has a buffered view already
        // built, and a claim written straight to the KV store does not show up
        // in it until the next flush. That is the window where re-entry has
        // nothing but the in-flight guard to stop it, so these start there.
        const warmBufferedView = async () => {
            await target.incrementUsage(actor, 'kv:read', 1, 10);
            await server.stores.meteringBuffer.flushCycle();
        };

        it('charges once when the listener meters through the service itself', async () => {
            await warmBufferedView();
            const listener = listen(
                vi.fn(async () => {
                    await target.incrementUsage(
                        actor,
                        'workers:monthly',
                        1,
                        20,
                    );
                }),
            );

            const usage = await target.incrementUsage(actor, 'kv:read', 1, 100);

            expect(listener).toHaveBeenCalledTimes(1);
            expect(await claimOf(actor)).toBeGreaterThanOrEqual(
                CLAIM_TOKEN_MIN,
            );
            // Metering itself rather than pushing onto `charges` means the
            // cost lands on the record but misses the total this call already
            // computed — visible from the next read on.
            expect(usage.total).toBe(110);
            const after = await target.getActorCurrentMonthUsageDetails(actor);
            expect(after.usage.total).toBe(130);
        });

        it('charges once even if the settled memory is dropped mid-claim', async () => {
            // The memo is capped and cleared wholesale when it fills, which can
            // land in the window where a listener is still running.
            await warmBufferedView();
            const listener = listen(
                vi.fn(async (_key, data: ChargeEvent) => {
                    forgetSettled();
                    await target.incrementUsage(actor, 'kv:read', 1, 5);
                    data.charges.push({
                        usageType: 'workers:monthly',
                        usageAmount: 1,
                        costOverride: 200,
                    });
                }),
            );

            const usage = await target.incrementUsage(actor, 'kv:read', 1, 100);

            expect(listener).toHaveBeenCalledTimes(1);
            expect(usage.total).toBe(315);
            expect(await claimOf(actor)).toBeGreaterThanOrEqual(
                CLAIM_TOKEN_MIN,
            );
        });

        it('merges every listener into one amount map and one increment', async () => {
            listen(
                vi.fn((_key, data: ChargeEvent) => {
                    data.charges.push(
                        {
                            usageType: 'workers:monthly',
                            usageAmount: 3,
                            costOverride: 300,
                        },
                        {
                            usageType: 'domains:monthly',
                            usageAmount: 1,
                            costOverride: 100,
                        },
                    );
                }),
            );
            listen(
                vi.fn((_key, data: ChargeEvent) => {
                    data.charges.push({
                        usageType: 'workers:monthly',
                        usageAmount: 2,
                        costOverride: 200,
                    });
                }),
            );

            const incr = vi.spyOn(server.stores.meteringBuffer, 'incr');
            const usage = await target.getActorCurrentMonthUsageDetails(actor);

            // Four charges across two listeners fold into one totals write
            // plus one per distinct detail shard; the extra call is the
            // allowance settle.
            expect(incr).toHaveBeenCalledTimes(
                usageWriteCalls(['workers:monthly', 'domains:monthly']) + 1,
            );
            incr.mockRestore();

            // The decoded result is the same either way — this is the
            // invariant the layout split must never break.
            expect(usage.usage.total).toBe(600);
            expect(usage.usage[escape('workers:monthly')]).toMatchObject({
                units: 5,
                cost: 500,
                count: 2,
            });
            expect(usage.usage[escape('domains:monthly')]).toMatchObject({
                units: 1,
                cost: 100,
                count: 1,
            });
        });

        it('bills the user, not the app that happened to trigger it', async () => {
            chargeOnce(700);
            const appActor: Actor = resolveActor({
                ...actor,
                app: { uid: 'app-abc' },
            });

            await target.incrementUsage(appActor, 'kv:read', 1, 50);
            await server.stores.meteringBuffer.flushCycle();

            // The app wears only what it actually spent...
            const appUsage = await target.getActorCurrentMonthAppUsageDetails(
                appActor,
                'app-abc',
            );
            expect(appUsage.total).toBe(50);
            // ...while the recurring charge sits in the user's own bucket.
            const global = await target.getActorCurrentMonthAppUsageDetails(
                actor,
                GLOBAL_APP_KEY,
            );
            expect(global.total).toBe(700);

            const { usage } =
                await target.getActorCurrentMonthUsageDetails(actor);
            expect(usage.total).toBe(750);
        });

        it('charges the user once across several of their apps', async () => {
            const listener = chargeOnce(800);

            await target.incrementUsage(
                resolveActor({ ...actor, app: { uid: 'app-one' } }),
                'kv:read',
                1,
                10,
            );
            await target.incrementUsage(
                resolveActor({ ...actor, app: { uid: 'app-two' } }),
                'kv:read',
                1,
                10,
            );

            expect(listener).toHaveBeenCalledTimes(1);
            expect(await claimOf(actor)).toBeGreaterThanOrEqual(
                CLAIM_TOKEN_MIN,
            );
        });

        it('hands listeners a user-scoped actor', async () => {
            let seen: Actor | undefined;
            listen(
                vi.fn((_key, data: ChargeEvent & { actor: Actor }) => {
                    seen = data.actor;
                }),
            );

            await target.incrementUsage(
                resolveActor({ ...actor, app: { uid: 'app-abc' } }),
                'kv:read',
                1,
                10,
            );

            expect(seen?.user.uuid).toBe(actor.user.uuid);
            expect(seen?.app).toBeUndefined();
        });

        it('ignores charges a listener pushed with no usage type', async () => {
            listen(
                vi.fn((_key, data: ChargeEvent) => {
                    data.charges.push({
                        usageType: '',
                        usageAmount: 1,
                        costOverride: 100,
                    });
                }),
            );

            const usage = await target.incrementUsage(actor, 'kv:read', 1, 50);

            expect(usage.total).toBe(50);
            expect(await claimOf(actor)).toBeGreaterThanOrEqual(
                CLAIM_TOKEN_MIN,
            );
        });

        it('two concurrent claims settle exactly one charge (two-node race)', async () => {
            const raceActor = makeActor();
            const listener = chargeOnce(450);
            const month = currentMonthString();

            // Bypasses the in-process `claimsInFlight` guard on purpose —
            // that guard only protects one node against itself; this
            // exercises the KV-level race two separate nodes would hit.
            const privateTarget = target as unknown as {
                claimAndCharge: (
                    a: Actor,
                    userId: string,
                    month: string,
                ) => Promise<unknown>;
            };
            const [first, second] = await Promise.all([
                privateTarget.claimAndCharge(
                    raceActor,
                    raceActor.user!.uuid!,
                    month,
                ),
                privateTarget.claimAndCharge(
                    raceActor,
                    raceActor.user!.uuid!,
                    month,
                ),
            ]);

            expect([first, second].filter(Boolean)).toHaveLength(1);
            expect(listener).toHaveBeenCalledTimes(1);
            expect(await claimOf(raceActor)).toBeGreaterThanOrEqual(
                CLAIM_TOKEN_MIN,
            );
        });
    });

    // -- Credit holds --------------------------------------------------

    describe('reserveCredits', () => {
        it('takes what an in-flight operation could spend out of the spendable balance', async () => {
            const before = await target.getRemainingUsage(actor);
            expect(before).toBeGreaterThan(0);

            const hold = await target.reserveCredits(actor, 1000);

            expect(await target.getRemainingUsage(actor)).toBe(before - 1000);
            await hold.release();
            expect(await target.getRemainingUsage(actor)).toBe(before);
        });

        it('stacks holds, so parallel operations see each other', async () => {
            const before = await target.getRemainingUsage(actor);

            const first = await target.reserveCredits(actor, 400);
            const second = await target.reserveCredits(actor, 600);

            expect(await target.getRemainingUsage(actor)).toBe(before - 1000);
            await first.release();
            await second.release();
        });

        it('never reports a negative balance, however much is held', async () => {
            const before = await target.getRemainingUsage(actor);
            const hold = await target.reserveCredits(actor, before * 10);

            expect(await target.getRemainingUsage(actor)).toBe(0);
            await hold.release();
        });

        it('leaves the reported balance alone — a hold is not usage', async () => {
            const { remaining } = await target.getAllowedUsage(actor);
            const hold = await target.reserveCredits(actor, 1000);

            expect((await target.getAllowedUsage(actor)).remaining).toBe(
                remaining,
            );
            await hold.release();
        });

        it('releasing twice gives the budget back once', async () => {
            const before = await target.getRemainingUsage(actor);
            const hold = await target.reserveCredits(actor, 500);
            await hold.release();
            await hold.release();

            expect(await target.getRemainingUsage(actor)).toBe(before);
        });

        it('holds nothing for the system actor or a zero amount', async () => {
            const before = await target.getRemainingUsage(actor);
            await (await target.reserveCredits(actor, 0)).release();
            expect(await target.getRemainingUsage(actor)).toBe(before);
        });

        // A stream can outlive the hold's TTL; extending is what keeps its
        // in-flight spend visible for the whole generation.
        it('extend gives a hold another full TTL from now', async () => {
            const before = await target.getRemainingUsage(actor);
            const hold = await target.reserveCredits(actor, 750, {
                ttlMs: 500,
            });

            // Let the original deadline lapse entirely...
            await new Promise((r) => setTimeout(r, 620));
            expect(await target.getRemainingUsage(actor)).toBe(before);

            // ...extending brings the still-running operation's hold back.
            await hold.extend?.();
            expect(await target.getRemainingUsage(actor)).toBe(before - 750);

            await hold.release();
            expect(await target.getRemainingUsage(actor)).toBe(before);
        });

        it('extend after release does not resurrect the hold', async () => {
            const before = await target.getRemainingUsage(actor);
            const hold = await target.reserveCredits(actor, 300);
            await hold.release();
            await hold.extend?.();

            expect(await target.getRemainingUsage(actor)).toBe(before);
        });
    });

    describe('reserveCredits within a headroom', () => {
        it('admits one of two holds sized from the same read of the headroom', async () => {
            const headroom = await target.getUsageHeadroom(actor, {
                versioned: true,
            });
            const amount = headroom.balance - headroom.held;

            const holds = await Promise.all([
                target.reserveCredits(actor, amount, { within: headroom }),
                target.reserveCredits(actor, amount, { within: headroom }),
            ]);

            expect(holds.filter((hold) => hold !== null)).toHaveLength(1);
            expect(await target.getOutstandingHolds(actor)).toBe(amount);
            await Promise.all(holds.map((hold) => hold?.release()));
        });

        it('refuses a hold sized from a balance that has been spent since', async () => {
            const headroom = await target.getUsageHeadroom(actor, {
                versioned: true,
            });
            await target.incrementUsage(actor, 'kv:read', 1, 1000);

            expect(
                await target.reserveCredits(actor, 1000, { within: headroom }),
            ).toBe('stale');
            expect(await target.getOutstandingHolds(actor)).toBe(0);
        });

        it('takes a hold that fits', async () => {
            const headroom = await target.getUsageHeadroom(actor, {
                versioned: true,
            });
            const hold = await target.reserveCredits(actor, 1000, {
                within: headroom,
            });

            expect(await target.getOutstandingHolds(actor)).toBe(1000);
            await hold!.release();
        });
    });

    /** Spends the fresh actor's allowance down to exactly `balance`. */
    const withBalance = async (balance: number) => {
        const { remaining } = await target.getAllowedUsage(actor);
        if (remaining > balance) {
            await target.incrementUsage(
                actor,
                'kv:read',
                1,
                remaining - balance,
            );
        }
        expect((await target.getAllowedUsage(actor)).remaining).toBe(balance);
    };

    describe('reserveCreditsIfAffordable', () => {
        const BUDGET = 20_000_000;
        const HOLD = 16_200_000;

        afterEach(() => {
            vi.restoreAllMocks();
        });

        it('admits exactly one of two concurrent holds that only fit alone', async () => {
            await withBalance(BUDGET);
            const holds = await Promise.all([
                target.reserveCreditsIfAffordable(actor, HOLD),
                target.reserveCreditsIfAffordable(actor, HOLD),
            ]);

            expect(holds.filter((h) => h !== null)).toHaveLength(1);
            expect(await target.getOutstandingHolds(actor)).toBe(HOLD);
            await Promise.all(holds.map((h) => h?.release()));
        });

        it('holds on a second try when a listener tops the actor up at the moment of refusal', async () => {
            await withBalance(BUDGET);
            const refill = vi.fn(
                async (_key: string, refusal: { refilled: boolean }) => {
                    await target.updateAddonCredit(actor.user.uuid!, BUDGET);
                    refusal.refilled = true;
                },
            );
            server.clients.event.on('metering.out-of-credits', refill as never);
            try {
                const hold = await target.reserveCreditsIfAffordable(
                    actor,
                    BUDGET + 1,
                );
                expect(hold).not.toBeNull();
                expect(await target.getOutstandingHolds(actor)).toBe(
                    BUDGET + 1,
                );
                await hold?.release();
                // Affordable now, so nobody is asked again.
                await (
                    await target.reserveCreditsIfAffordable(actor, BUDGET)
                )?.release();
                expect(refill).toHaveBeenCalledTimes(1);
                expect(refill.mock.calls[0][1]).toMatchObject({ actor });
            } finally {
                server.clients.event.off(
                    'metering.out-of-credits',
                    refill as never,
                );
            }
        });

        it('refuses once when no listener tops the actor up', async () => {
            await withBalance(BUDGET);
            const asked = vi.fn();
            server.clients.event.on('metering.out-of-credits', asked);
            try {
                expect(
                    await target.reserveCreditsIfAffordable(actor, BUDGET + 1),
                ).toBeNull();
                expect(asked).toHaveBeenCalledTimes(1);
            } finally {
                server.clients.event.off('metering.out-of-credits', asked);
            }
        });

        it('compares against the gross balance, counting live holds once', async () => {
            await withBalance(BUDGET);
            const other = await target.reserveCredits(actor, 5_000_000);

            expect(
                await target.reserveCreditsIfAffordable(actor, 15_000_001),
            ).toBeNull();
            const fits = await target.reserveCreditsIfAffordable(
                actor,
                15_000_000,
            );
            expect(fits).not.toBeNull();
            expect(await target.getOutstandingHolds(actor)).toBe(BUDGET);

            // A release gives the headroom back for a retry.
            await other.release();
            expect(
                await target.reserveCreditsIfAffordable(actor, 5_000_000),
            ).not.toBeNull();
        });

        it('counts allowance and purchased credit together', async () => {
            await withBalance(1_000_000);
            await target.updateAddonCredit(actor.user.uuid!, 2_000_000);

            expect(
                await target.reserveCreditsIfAffordable(actor, 3_000_001),
            ).toBeNull();
            expect(
                await target.reserveCreditsIfAffordable(actor, 3_000_000),
            ).not.toBeNull();
        });

        it('reads the balance again when usage lands and a hold is released after the read', async () => {
            await withBalance(BUDGET);
            // A request still running, about to record its usage and release.
            const running = await target.reserveCredits(actor, HOLD);
            const settle = async () => {
                await target.incrementUsage(actor, 'kv:read', 1, HOLD);
                await running.release();
            };
            // The admission's balance read finishes first, then the
            // settlement lands before its reservation runs.
            const read = target.getAllowedUsage.bind(target);
            let settled = false;
            vi.spyOn(target, 'getAllowedUsage').mockImplementation(
                async (...args) => {
                    const balance = await read(...args);
                    if (!settled) {
                        settled = true;
                        await settle();
                    }
                    return balance;
                },
            );

            expect(await target.reserveCreditsIfAffordable(actor, HOLD)).toBe(
                null,
            );
            expect(await target.getOutstandingHolds(actor)).toBe(0);
        });

        it('would over-admit that interleaving without the version check', async () => {
            await withBalance(BUDGET);
            const running = await target.reserveCredits(actor, HOLD);
            const read = target.getAllowedUsage.bind(target);
            let settled = false;
            vi.spyOn(target, 'getAllowedUsage').mockImplementation(
                async (...args) => {
                    const balance = await read(...args);
                    if (!settled) {
                        settled = true;
                        await target.incrementUsage(actor, 'kv:read', 1, HOLD);
                        await running.release();
                    }
                    return balance;
                },
            );
            vi.spyOn(server.stores.creditHold, 'version').mockResolvedValue('');

            const hold = await target.reserveCreditsIfAffordable(actor, HOLD);
            expect(hold).not.toBeNull();
            await hold?.release();
        });

        it('marks the balance changed once a usage write lands', async () => {
            const before = await server.stores.creditHold.version(
                actor.user.uuid!,
            );
            await target.incrementUsage(actor, 'kv:read', 1, 1_000);
            expect(
                await server.stores.creditHold.version(actor.user.uuid!),
            ).not.toBe(before);
        });

        it('lets the balance decide, holding nothing, when the cache is unavailable', async () => {
            await withBalance(BUDGET);
            vi.spyOn(server.stores.creditHold, 'reserve').mockResolvedValue({
                outcome: 'unavailable',
            });

            const hold = await target.reserveCreditsIfAffordable(actor, HOLD);
            expect(hold).not.toBeNull();
            expect(await target.getOutstandingHolds(actor)).toBe(0);
            expect(
                await target.reserveCreditsIfAffordable(actor, BUDGET + 1),
            ).toBeNull();
        });

        it('reads the balance again while it keeps changing, then refuses', async () => {
            await withBalance(BUDGET);
            const reserve = vi
                .spyOn(server.stores.creditHold, 'reserve')
                .mockResolvedValue({ outcome: 'stale' });

            expect(await target.reserveCreditsIfAffordable(actor, HOLD)).toBe(
                null,
            );
            expect(reserve).toHaveBeenCalledTimes(5);
            // Every attempt checks the version; none falls back to skipping it.
            expect(reserve.mock.calls.every(([, , , v]) => v !== '')).toBe(
                true,
            );
            expect(await target.getOutstandingHolds(actor)).toBe(0);
        });

        it('admits once the balance holds still', async () => {
            await withBalance(BUDGET);
            const reserve = vi.spyOn(server.stores.creditHold, 'reserve');
            reserve
                .mockResolvedValueOnce({ outcome: 'stale' })
                .mockResolvedValueOnce({ outcome: 'stale' });

            const hold = await target.reserveCreditsIfAffordable(actor, HOLD);
            expect(hold).not.toBeNull();
            expect(reserve).toHaveBeenCalledTimes(3);
            await hold?.release();
        });

        it('reads purchased credit consistently only while some is left', async () => {
            await withBalance(BUDGET);
            const get = vi.spyOn(server.stores.kv, 'get');
            const consistentAddonReads = () =>
                get.mock.calls.filter(
                    ([args]) =>
                        args.consistentRead &&
                        String(args.key).endsWith(':addons'),
                ).length;
            // With none, the cached record that says so answers.
            await target.getAllowedUsage(actor);
            get.mockClear();
            await (
                await target.reserveCreditsIfAffordable(actor, 1000)
            )?.release();
            expect(consistentAddonReads()).toBe(0);

            await target.updateAddonCredit(actor.user.uuid!, 5_000);
            get.mockClear();
            await (
                await target.reserveCreditsIfAffordable(actor, 1000)
            )?.release();
            expect(consistentAddonReads()).toBe(1);
        });

        it('marks the balance changed on credit, allowance and manual usage changes', async () => {
            const uuid = actor.user.uuid!;
            const versions = [await server.stores.creditHold.version(uuid)];
            await target.updateAddonCredit(uuid, 1_000);
            versions.push(await server.stores.creditHold.version(uuid));
            await target.setActorCurrentMonthUsageTotal(actor, 5_000);
            versions.push(await server.stores.creditHold.version(uuid));
            expect(new Set(versions).size).toBe(3);
        });

        it('treats the system actor, a userless actor and amounts it can’t hold as the plain check does', async () => {
            for (const [who, amount] of [
                [SYSTEM_ACTOR, HOLD],
                [actor, 0],
                [actor, -5],
            ] as const) {
                const hold = await target.reserveCreditsIfAffordable(
                    who,
                    amount,
                );
                expect(hold).not.toBeNull();
            }
            for (const amount of [Number.NaN, Number.POSITIVE_INFINITY]) {
                expect(
                    await target.reserveCreditsIfAffordable(actor, amount),
                ).toBeNull();
            }
            await expect(
                target.reserveCreditsIfAffordable({ user: {} } as Actor, HOLD),
            ).rejects.toThrow();
            expect(await target.getOutstandingHolds(actor)).toBe(0);
        });

        it('passes the hold lifetime through and renews it', async () => {
            await withBalance(BUDGET);
            const hold = await target.reserveCreditsIfAffordable(actor, 750, {
                ttlMs: 500,
            });
            await new Promise((r) => setTimeout(r, 620));
            expect(await target.getOutstandingHolds(actor)).toBe(0);
            await hold?.extend?.();
            expect(await target.getOutstandingHolds(actor)).toBe(750);
            await hold?.release();
            expect(await target.getOutstandingHolds(actor)).toBe(0);
        });
    });

    describe('overdraft', () => {
        const OVERDRAFT = 5000;

        afterEach(() => {
            vi.restoreAllMocks();
        });

        const exactAddons = () =>
            target.getActorAddons(actor, { consistentRead: true });
        const exactBalance = async () =>
            (await target.getAllowedUsage(actor, { exact: true })).remaining;

        /** A hold of `amount` admitted on `OVERDRAFT`, from a fresh read. */
        const backedHold = async (amount: number) => {
            const headroom = await target.getUsageHeadroom(actor, {
                versioned: true,
            });
            return target.reserveCredits(actor, amount, {
                within: { ...headroom, overdraft: OVERDRAFT },
            });
        };

        /** Leaves the actor owing `owed`, with nothing else to spend. */
        const owing = async (owed: number) => {
            await withBalance(0);
            const hold = await backedHold(owed);
            await target.incrementUsage(actor, 'kv:read', 1, owed);
            await (hold as CreditHold).release();
            expect((await exactAddons()).overdrawn).toBe(owed);
        };

        it('drops spend past the balance that nothing backs', async () => {
            await withBalance(1000);
            await target.incrementUsage(actor, 'kv:read', 1, 3000);

            expect(await exactBalance()).toBe(0);
            expect((await exactAddons()).overdrawn).toBeUndefined();
        });

        it('records spend past the balance as owed while a backed hold runs', async () => {
            await withBalance(1000);
            const overdrawn = vi.fn();
            server.clients.event.on('metering.overdrawn', overdrawn);
            try {
                const hold = await backedHold(3000);
                expect(await target.getOutstandingHolds(actor)).toBe(3000);
                await target.incrementUsage(actor, 'kv:read', 1, 3000);
                await (hold as CreditHold).release();

                expect(await exactBalance()).toBe(-2000);
                expect((await exactAddons()).overdrawn).toBe(2000);
                expect(overdrawn).toHaveBeenCalledTimes(1);
                expect(overdrawn.mock.calls[0]![1]).toEqual({
                    userUuid: actor.user.uuid,
                    overdrawn: 2000,
                });
                expect(await target.hasAnyUsageCached(actor)).toBe(false);

                // The hold is gone, so nothing more is owed.
                await target.incrementUsage(actor, 'kv:read', 1, 700);
                expect(await exactBalance()).toBe(-2000);
                expect(overdrawn).toHaveBeenCalledTimes(1);
            } finally {
                server.clients.event.off('metering.overdrawn', overdrawn);
            }
        });

        it('never owes more than the overdraft', async () => {
            await withBalance(0);
            const hold = await backedHold(OVERDRAFT);
            await target.incrementUsage(actor, 'kv:read', 1, OVERDRAFT + 4000);
            await target.incrementUsage(actor, 'kv:read', 1, 1000);
            await (hold as CreditHold).release();

            expect((await exactAddons()).overdrawn).toBe(OVERDRAFT);
        });

        it('draws purchased credit before anything is owed', async () => {
            await withBalance(0);
            await target.updateAddonCredit(actor.user.uuid!, 1000);
            const hold = await backedHold(2500);
            await target.incrementUsage(actor, 'kv:read', 1, 2500);
            await (hold as CreditHold).release();

            const addons = await exactAddons();
            expect(addons.consumedPurchaseCredits).toBe(1000);
            expect(addons.overdrawn).toBe(1500);
        });

        it('refuses a backed hold that reaches past the overdraft', async () => {
            await withBalance(1000);

            expect(await backedHold(1000 + OVERDRAFT + 1)).toBeNull();
            const fits = await backedHold(1000 + OVERDRAFT);
            expect(fits).not.toBeNull();
            // Concurrent requests share the one overdraft.
            expect(await backedHold(1)).toBeNull();
            await (fits as CreditHold).release();
        });

        it('nets a top-up against what is owed', async () => {
            await owing(2000);
            await target.updateAddonCredit(actor.user.uuid!, 10_000);

            expect(await exactBalance()).toBe(8000);
        });

        it('pays what is owed out of a top-up before spending it, and announces going below zero again', async () => {
            await owing(2000);
            await target.updateAddonCredit(actor.user.uuid!, 10_000);
            const overdrawn = vi.fn();
            server.clients.event.on('metering.overdrawn', overdrawn);
            try {
                const hold = await backedHold(9000);
                expect(hold).not.toBeNull();
                await target.incrementUsage(actor, 'kv:read', 1, 9000);
                await (hold as CreditHold).release();

                const addons = await exactAddons();
                expect(addons.consumedPurchaseCredits).toBe(10_000);
                expect(addons.overdrawn).toBe(1000);
                expect(await exactBalance()).toBe(-1000);
                expect(overdrawn).toHaveBeenCalledTimes(1);
                expect(overdrawn.mock.calls[0]![1]).toEqual({
                    userUuid: actor.user.uuid,
                    overdrawn: 1000,
                });
            } finally {
                server.clients.event.off('metering.overdrawn', overdrawn);
            }
        });

        it('spends a counter that a repeated payoff left below zero', async () => {
            await withBalance(0);
            await server.stores.kv.incr({
                key: `${POLICY_PREFIX}:actor:${actor.user.uuid}:addons`,
                pathAndAmountMap: { overdrawn: -500 },
            });
            target.invalidateActorCredits(actor.user.uuid!);
            expect(await exactBalance()).toBe(500);

            await target.incrementUsage(actor, 'kv:read', 1, 300);
            expect(await exactBalance()).toBe(200);
            await target.incrementUsage(actor, 'kv:read', 1, 700);
            expect(await exactBalance()).toBe(0);
            expect((await exactAddons()).overdrawn).toBe(0);
        });

        /**
         * A payoff that ran twice: consumption past purchased credit,
         * `overdrawn` below zero by as much.
         */
        const withDoublePayoff = async () => {
            await withBalance(0);
            await target.updateAddonCredit(actor.user.uuid!, 1000);
            await Promise.all([
                server.stores.kv.incr({
                    key: `${POLICY_PREFIX}:actor:${actor.user.uuid}:addonsConsumed`,
                    pathAndAmountMap: { consumedPurchaseCredits: 2000 },
                }),
                server.stores.kv.incr({
                    key: `${POLICY_PREFIX}:actor:${actor.user.uuid}:addons`,
                    pathAndAmountMap: { overdrawn: -1000 },
                }),
            ]);
            target.invalidateActorCredits(actor.user.uuid!);
            expect(await exactBalance()).toBe(0);
        };

        it('grants nothing when concurrent settles each pay off the same debt', async () => {
            await owing(1500);
            await target.updateAddonCredit(actor.user.uuid!, 1500);
            expect(await exactBalance()).toBe(0);

            await Promise.all(
                Array.from({ length: 10 }, () =>
                    target.incrementUsage(actor, 'kv:read', 1, 10),
                ),
            );
            const addons = await exactAddons();
            expect(addons.overdrawn).toBe(0);
            expect(addons.consumedPurchaseCredits).toBe(1500);
            expect(await exactBalance()).toBe(0);
        });

        it('repays what a top-up smaller than the debt covers', async () => {
            await owing(1000);
            await target.updateAddonCredit(actor.user.uuid!, 500);
            const hold = await backedHold(100);
            const consumedKey = `${POLICY_PREFIX}:actor:${actor.user.uuid}:addonsConsumed`;
            const incrSpy = vi.spyOn(server.stores.kv, 'incr');
            try {
                await target.incrementUsage(actor, 'kv:read', 1, 100);
                // Nothing to take back.
                expect(
                    incrSpy.mock.calls.filter(
                        ([args]) => args.key === consumedKey,
                    ),
                ).toHaveLength(1);
            } finally {
                incrSpy.mockRestore();
            }
            await (hold as CreditHold).release();

            const addons = await exactAddons();
            expect(addons.consumedPurchaseCredits).toBe(500);
            expect(addons.overdrawn).toBe(600);
            expect(await exactBalance()).toBe(-600);
        });

        it.each([
            [
                'a top-up',
                () => target.updateAddonCredit(actor.user.uuid!, 500),
                500,
            ],
            [
                'credit bought before consumption moved off the addons record',
                async () => {
                    await server.stores.kv.incr({
                        key: `${POLICY_PREFIX}:actor:${actor.user.uuid}:addons`,
                        pathAndAmountMap: {
                            purchasedCredits: 2000,
                            consumedPurchaseCredits: 1500,
                        },
                    });
                    target.invalidateActorCredits(actor.user.uuid!);
                },
                2000,
            ],
        ])(
            'repays a debt larger than %s once when concurrent settles read the same balance',
            async (_label, topUp, purchased) => {
                await owing(1000);
                await topUp();
                expect(await exactBalance()).toBe(-500);
                const hold = await backedHold(200);

                // Both settles read the balance before either writes.
                const consumedKey = `${POLICY_PREFIX}:actor:${actor.user.uuid}:addonsConsumed`;
                const realGet = server.stores.kv.get.bind(server.stores.kv);
                let reads = 0;
                let bothRead!: () => void;
                const read = new Promise<void>((r) => (bothRead = r));
                const getSpy = vi
                    .spyOn(server.stores.kv, 'get')
                    .mockImplementation(async (...args) => {
                        const result = await realGet(...args);
                        if (args[0].key === consumedKey) {
                            if (++reads === 2) bothRead();
                            await read;
                        }
                        return result;
                    });
                try {
                    await Promise.all([
                        target.incrementUsage(actor, 'kv:read', 1, 100),
                        target.incrementUsage(actor, 'kv:read', 1, 100),
                    ]);
                } finally {
                    getSpy.mockRestore();
                }
                expect(reads).toBe(2);
                await (hold as CreditHold).release();

                // 1000 owed, less 500 repaid, plus 200 spent.
                const addons = await exactAddons();
                expect(addons.overdrawn).toBe(700);
                expect(addons.consumedPurchaseCredits).toBe(purchased);
                expect(await exactBalance()).toBe(-700);
            },
        );

        it('preserves credit from a top-up after a settle read the balance', async () => {
            const uuid = actor.user.uuid!;
            await owing(1000);
            await target.updateAddonCredit(uuid, 500);
            const hold = await backedHold(200);
            const consumedKey = `${POLICY_PREFIX}:actor:${uuid}:addonsConsumed`;
            const realIncr = server.stores.kv.incr.bind(server.stores.kv);
            let toppedUp = false;
            const incrSpy = vi.spyOn(server.stores.kv, 'incr');
            incrSpy.mockImplementation(async (...args) => {
                if (args[0].key === consumedKey && !toppedUp) {
                    toppedUp = true;
                    await target.updateAddonCredit(uuid, 500);
                }
                return realIncr(...args);
            });
            try {
                await target.incrementUsage(actor, 'kv:read', 1, 100);
            } finally {
                incrSpy.mockRestore();
                await (hold as CreditHold).release();
            }
            expect(toppedUp).toBe(true);
            expect(await exactAddons()).toMatchObject({
                purchasedCredits: 1000,
                consumedPurchaseCredits: 500,
                overdrawn: 600,
            });
            expect(await exactBalance()).toBe(-100);
        });

        it('owes new spend in full after a double payoff', async () => {
            await withDoublePayoff();
            const hold = await backedHold(250);
            await target.incrementUsage(actor, 'kv:read', 1, 250);
            await (hold as CreditHold).release();

            const addons = await exactAddons();
            expect(addons.overdrawn).toBe(250);
            expect(addons.consumedPurchaseCredits).toBe(1000);
            expect(await exactBalance()).toBe(-250);
            expect(await backedHold(OVERDRAFT - 250 + 1)).toBeNull();
        });

        it('counts a double payoff against consumption once purchased credit is taken back', async () => {
            await withDoublePayoff();
            await target.updateAddonCredit(actor.user.uuid!, -1000);

            expect(await exactBalance()).toBe(0);
        });

        it("keeps a hold's backing when an earlier hold is released after it lapsed", async () => {
            await withBalance(0);
            const headroom = await target.getUsageHeadroom(actor, {
                versioned: true,
            });
            const lapsed = await target.reserveCredits(actor, 1000, {
                within: { ...headroom, overdraft: OVERDRAFT },
                ttlMs: 200,
            });
            await new Promise((r) => setTimeout(r, 260));
            const hold = await backedHold(1000);
            await (lapsed as CreditHold).release();

            await target.incrementUsage(actor, 'kv:read', 1, 800);
            await (hold as CreditHold).release();
            expect((await exactAddons()).overdrawn).toBe(800);
        });

        it('holds a fixed price on an overdraft a listener grants', async () => {
            await withBalance(1000);
            const grant = vi.fn(
                (
                    _key: string,
                    refusal: { balance?: number; overdraft?: number },
                ) => {
                    refusal.overdraft = OVERDRAFT;
                },
            );
            server.clients.event.on('metering.out-of-credits', grant as never);
            try {
                const hold = await target.reserveCreditsIfAffordable(
                    actor,
                    4000,
                );
                expect(hold).not.toBeNull();
                expect(grant).toHaveBeenCalledTimes(1);
                expect(grant.mock.calls[0]![1]).toMatchObject({
                    balance: 1000,
                    required: 4000,
                });
                await target.incrementUsage(actor, 'kv:read', 1, 4000);
                await hold?.release();
                expect((await exactAddons()).overdrawn).toBe(3000);

                // Past the overdraft, even when one is granted.
                expect(
                    await target.reserveCreditsIfAffordable(actor, 3000),
                ).toBeNull();
            } finally {
                server.clients.event.off(
                    'metering.out-of-credits',
                    grant as never,
                );
            }
        });

        it('tells the listener what running requests hold', async () => {
            await withBalance(5000);
            const headroom = await target.getUsageHeadroom(actor, {
                versioned: true,
            });
            const running = await target.reserveCredits(actor, 4000, {
                within: headroom,
            });
            const grant = vi.fn(
                (
                    _key: string,
                    refusal: { balance?: number; overdraft?: number },
                ) => {
                    refusal.overdraft = OVERDRAFT;
                },
            );
            server.clients.event.on('metering.out-of-credits', grant as never);
            try {
                const hold = await target.reserveCreditsIfAffordable(
                    actor,
                    3000,
                );
                expect(hold).not.toBeNull();
                expect(grant.mock.calls[0]![1]).toMatchObject({
                    balance: 5000,
                    held: 4000,
                    required: 3000,
                });
                await hold?.release();
            } finally {
                server.clients.event.off(
                    'metering.out-of-credits',
                    grant as never,
                );
                await (running as CreditHold).release();
            }
        });

        it('asks again when another request took the overdraft first', async () => {
            await withBalance(1000);
            let granted = 0;
            let bothGranted!: () => void;
            const answered = new Promise<void>((r) => (bothGranted = r));
            const relief = vi.fn(
                async (
                    _key: string,
                    refusal: {
                        balance: number;
                        held?: number;
                        required: number;
                        refilled: boolean;
                        overdraft?: number;
                    },
                ) => {
                    if (
                        refusal.balance - (refusal.held ?? 0) + OVERDRAFT >=
                        refusal.required
                    ) {
                        // Both first refusals are answered before either retries.
                        if (++granted === 2) bothGranted();
                        await answered;
                        refusal.overdraft = OVERDRAFT;
                    } else {
                        await target.updateAddonCredit(
                            actor.user.uuid!,
                            10_000,
                        );
                        refusal.refilled = true;
                    }
                },
            );
            server.clients.event.on('metering.out-of-credits', relief as never);
            try {
                const holds = await Promise.all([
                    target.reserveCreditsIfAffordable(actor, 4000),
                    target.reserveCreditsIfAffordable(actor, 4000),
                ]);
                expect(holds.every((h) => h !== null)).toBe(true);
                expect(relief).toHaveBeenCalledTimes(3);
                expect(relief.mock.calls[2]![1]).toMatchObject({
                    held: 4000,
                    refilled: true,
                });
                expect(await target.getOutstandingHolds(actor)).toBe(8000);
                await Promise.all(holds.map((h) => h?.release()));
            } finally {
                server.clients.event.off(
                    'metering.out-of-credits',
                    relief as never,
                );
            }
        });

        it('keeps backing a hold that is renewed after it lapsed', async () => {
            await withBalance(0);
            const headroom = await target.getUsageHeadroom(actor, {
                versioned: true,
            });
            const hold = await target.reserveCredits(actor, 1000, {
                within: { ...headroom, overdraft: OVERDRAFT },
                ttlMs: 200,
            });
            await new Promise((r) => setTimeout(r, 260));
            // Nothing backs this one, and it clears the lapsed entry.
            await target.incrementUsage(actor, 'kv:read', 1, 100);
            expect((await exactAddons()).overdrawn).toBeUndefined();

            await (hold as CreditHold).extend?.();
            expect(await target.getOutstandingHolds(actor)).toBe(1000);
            await target.incrementUsage(actor, 'kv:read', 1, 300);
            await (hold as CreditHold).release();
            expect((await exactAddons()).overdrawn).toBe(300);
        });

        it('announces running out once, however far below zero it goes', async () => {
            const seen = vi.fn();
            server.clients.event.on('metering.credit-state', seen);
            try {
                await withBalance(0);
                const hold = await backedHold(OVERDRAFT);
                await target.incrementUsage(actor, 'kv:read', 1, 1000);
                await target.incrementUsage(actor, 'kv:read', 1, 1000);
                await (hold as CreditHold).release();

                expect((await exactAddons()).overdrawn).toBe(2000);
                expect(
                    seen.mock.calls.filter(
                        ([, event]) => event.state === 'exhausted',
                    ),
                ).toHaveLength(1);
            } finally {
                server.clients.event.off('metering.credit-state', seen);
            }
        });

        it('caches the balance a payoff left, right after a credits change', async () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            try {
                vi.setSystemTime(SEPTEMBER_MONTH_ISO);
                const { monthUsageAllowance: allowance } =
                    await target.getActorSubscription(actor);
                await owing(3000);

                vi.setSystemTime(OCTOBER_MONTH_ISO);
                target.invalidateActorCredits(actor.user.uuid!);
                await target.incrementUsage(
                    actor,
                    'kv:read',
                    1,
                    allowance - 3500,
                );
                expect(await target.hasAnyUsageCached(actor)).toBe(true);
                expect(await exactBalance()).toBe(500);
            } finally {
                vi.useRealTimers();
            }
        });

        it('pays what is owed from purchased credit first and the allowance after, in one settle', async () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            try {
                vi.setSystemTime(SEPTEMBER_MONTH_ISO);
                const { monthUsageAllowance: allowance } =
                    await target.getActorSubscription(actor);
                await owing(3000);

                vi.setSystemTime(OCTOBER_MONTH_ISO);
                await target.updateAddonCredit(actor.user.uuid!, 1000);
                expect(await exactBalance()).toBe(allowance - 2000);
                await target.incrementUsage(actor, 'kv:read', 1, 100);

                const addons = await exactAddons();
                expect(addons.consumedPurchaseCredits).toBe(1000);
                expect(addons.overdrawn).toBe(0);
                expect(await exactBalance()).toBe(allowance - 2100);
            } finally {
                vi.useRealTimers();
            }
        });

        it("pays what is owed out of the next month's allowance, once", async () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            try {
                vi.setSystemTime(SEPTEMBER_MONTH_ISO);
                const { monthUsageAllowance: allowance } =
                    await target.getActorSubscription(actor);
                await owing(2000);

                vi.setSystemTime(OCTOBER_MONTH_ISO);
                expect(await exactBalance()).toBe(allowance - 2000);
                await Promise.all([
                    target.incrementUsage(actor, 'kv:read', 1, 100),
                    target.incrementUsage(actor, 'kv:read', 1, 100),
                ]);
                expect((await exactAddons()).overdrawn).toBe(0);
                expect(await exactBalance()).toBe(allowance - 2200);

                // Setting the month's total leaves the payoff charged.
                await target.setActorCurrentMonthUsageTotal(actor, 200);
                expect(await exactBalance()).toBe(allowance - 2200);
                await target.setActorCurrentMonthUsageTotal(actor, 500);
                expect(await exactBalance()).toBe(allowance - 2500);

                vi.setSystemTime('2026-11-15T12:00:00Z');
                expect(await exactBalance()).toBe(allowance);
            } finally {
                vi.useRealTimers();
            }
        });
    });

    describe('settling a charge while a flush is out', () => {
        it('splits a charge over the allowance using usage a flush has claimed', async () => {
            const uuid = actor.user.uuid!;
            const { monthUsageAllowance: allowance } =
                await target.getActorSubscription(actor);
            await target.updateAddonCredit(uuid, 1_000_000);
            const Service = target.constructor as typeof MeteringService;
            const threshold = Service.PRECISION_THRESHOLD;
            // Keeps the first charge buffered instead of read exactly.
            Service.PRECISION_THRESHOLD = 2;
            await target.incrementUsage(actor, 'kv:read', 1, allowance - 5);
            Service.PRECISION_THRESHOLD = threshold;

            // A flush claims it and stalls before writing it onward.
            const kv = server.stores.kv;
            const realIncr = kv.incr.bind(kv);
            let release: () => void = () => {};
            const gate = new Promise<void>((r) => (release = r));
            const write = vi
                .spyOn(kv, 'incr')
                .mockImplementation(async (...args) => {
                    await gate;
                    return realIncr(...args);
                });
            const flushing = server.stores.meteringBuffer.flushCycle();
            await vi.waitFor(() => expect(write).toHaveBeenCalled());
            write.mockImplementation(realIncr);

            // 5 µ¢ of this is left in the allowance; the rest is credit.
            await target.incrementUsage(actor, 'kv:read', 1, 10);
            release();
            await flushing;
            write.mockRestore();
            await waitFor(async () => {
                const addons = await target.getActorAddons(actor, {
                    consistentRead: true,
                });
                expect(addons.consumedPurchaseCredits).toBe(5);
            });
        });
    });

    describe('settling when a balance read fails', () => {
        const monthKey = (a: Actor) =>
            `${METRICS_V2_PREFIX}:actor:${a.user!.uuid}:${currentMonthString()}`;

        /** Rejects the next `times` reads `match` picks; the rest go through. */
        const failReads = (
            match: (args: {
                key: unknown;
                consistentRead?: boolean;
            }) => boolean,
            times = Infinity,
        ) => {
            const kv = server.stores.kv;
            const realGet = kv.get.bind(kv);
            let left = times;
            return vi
                .spyOn(kv, 'get')
                .mockImplementation(
                    async (...args: Parameters<typeof realGet>) => {
                        if (left > 0 && match(args[0] as never)) {
                            left--;
                            throw new Error(
                                'ProvisionedThroughputExceededException',
                            );
                        }
                        return realGet(...args);
                    },
                );
        };
        const isAddonsRead = ({ key }: { key: unknown }) =>
            typeof key === 'string' && key.endsWith(':addons');

        const pools = async (a: Actor) => {
            await server.stores.meteringBuffer.flushCycle();
            const { usage } = await target.getActorCurrentMonthUsageDetails(a);
            const addons = await target.getActorAddons(a, {
                consistentRead: true,
            });
            return {
                total: usage.total,
                allowanceUsed: usage.allowanceUsed ?? 0,
                consumed: addons.consumedPurchaseCredits ?? 0,
            };
        };

        it('charges the allowance when the purchased-credit read fails', async () => {
            await target.updateAddonCredit(actor.user.uuid!, 1_000_000);
            await target.incrementUsage(actor, 'ai:chat', 1, 1000);
            const before = await target.getAllowedUsage(actor);

            const get = failReads(isAddonsRead);
            const result = await target.incrementUsage(
                actor,
                'ai:chat',
                1,
                5000,
            );
            get.mockRestore();

            expect(result.total).toBe(6000);
            expect(await pools(actor)).toEqual({
                total: 6000,
                allowanceUsed: 6000,
                consumed: 0,
            });
            const after = await target.getAllowedUsage(actor);
            expect(before.remaining - after.remaining).toBe(5000);
        });

        it('charges only the allowance share past the allowance, and nothing later charges the rest', async () => {
            const { monthUsageAllowance: allowance } =
                await target.getActorSubscription(actor);
            await target.updateAddonCredit(actor.user.uuid!, 1_000_000);
            await target.incrementUsage(actor, 'ai:chat', 1, allowance - 100);
            expect(await target.hasAnyUsageCached(actor)).toBe(true);

            const alarm = vi.spyOn(server.clients.alarm, 'create');
            const emit = vi.spyOn(server.clients.event, 'emit');
            const get = failReads(isAddonsRead);
            await target.incrementUsage(actor, 'ai:chat', 1, 1000);
            get.mockRestore();

            // 100 fits the allowance; the 900 credit would cover isn't drawn.
            expect(await pools(actor)).toEqual({
                total: allowance + 900,
                allowanceUsed: allowance,
                consumed: 0,
            });
            expect(alarm).toHaveBeenCalledWith(
                'metering_settle_read_failed',
                expect.any(String),
                expect.objectContaining({
                    userId: actor.user.uuid,
                    unchargedCost: 900,
                }),
                'info',
                { channel: 'billing' },
            );
            expect(
                alarm.mock.calls.some(([id]) =>
                    String(id).startsWith('metering service error'),
                ),
            ).toBe(false);
            // The unread credit isn't taken as spent.
            expect(
                emit.mock.calls.some(
                    ([name]) => name === 'metering.credit-state',
                ),
            ).toBe(false);
            expect(await target.hasAnyUsageCached(actor)).toBe(true);
            alarm.mockRestore();
            emit.mockRestore();

            // The next settle charges its own cost once, and only that.
            await target.incrementUsage(actor, 'ai:chat', 1, 700);
            expect(await pools(actor)).toEqual({
                total: allowance + 1600,
                allowanceUsed: allowance,
                consumed: 700,
            });
        });

        it('charges the allowance from the buffered total when the exact read fails', async () => {
            const Service = target.constructor as typeof MeteringService;
            const interval = Service.EXACT_READ_MIN_INTERVAL_MS;
            Service.EXACT_READ_MIN_INTERVAL_MS = 0;
            try {
                const { monthUsageAllowance: allowance } =
                    await target.getActorSubscription(actor);
                await target.incrementUsage(
                    actor,
                    'ai:chat',
                    1,
                    allowance - 3000,
                );
                await server.stores.meteringBuffer.flushCycle();

                const key = monthKey(actor);
                const alarm = vi.spyOn(server.clients.alarm, 'create');
                const get = failReads(
                    (args) => args.key === key && !!args.consistentRead,
                );
                const result = await target.incrementUsage(
                    actor,
                    'ai:chat',
                    1,
                    1000,
                );
                const failedReads = get.mock.calls.length;
                get.mockRestore();

                expect(failedReads).toBeGreaterThan(0);
                expect(result.total).toBe(allowance - 2000);
                expect(await pools(actor)).toEqual({
                    total: allowance - 2000,
                    allowanceUsed: allowance - 2000,
                    consumed: 0,
                });
                expect(alarm).toHaveBeenCalledWith(
                    'metering_settle_read_failed',
                    expect.any(String),
                    expect.objectContaining({ unchargedCost: 0 }),
                    'info',
                    { channel: 'billing' },
                );
                alarm.mockRestore();
            } finally {
                Service.EXACT_READ_MIN_INTERVAL_MS = interval;
            }
        });

        it('charges each of two racing calls once when one of their reads fails', async () => {
            await target.updateAddonCredit(actor.user.uuid!, 1_000_000);
            await target.incrementUsage(actor, 'ai:chat', 1, 1000);

            const get = failReads(isAddonsRead, 1);
            await Promise.all([
                target.incrementUsage(actor, 'ai:chat', 1, 2000),
                target.incrementUsage(actor, 'ai:chat', 1, 3000),
            ]);
            get.mockRestore();

            expect(await pools(actor)).toEqual({
                total: 6000,
                allowanceUsed: 6000,
                consumed: 0,
            });
        });

        it('charges a failed call and the calls after it exactly once each', async () => {
            await target.updateAddonCredit(actor.user.uuid!, 1_000_000);
            const costs = [1000, 2000, 3000, 4000];
            for (const [i, cost] of costs.entries()) {
                const get = failReads(isAddonsRead, i % 2 === 0 ? 1 : 0);
                await target.incrementUsage(actor, 'ai:chat', 1, cost);
                get.mockRestore();
            }
            expect(await pools(actor)).toEqual({
                total: 10_000,
                allowanceUsed: 10_000,
                consumed: 0,
            });
        });
    });

    // ── Resolver registration ────────────────────────────────────────

    describe('resolver registration', () => {
        it('a default resolver that throws does not break subscription resolution', async () => {
            target.registerDefaultSubscriptionResolver(async () => {
                throw new Error('boom');
            });
            const policy = await target.getActorSubscription(actor);
            expect(policy.id).toBe(DEFAULT_FREE_SUBSCRIPTION);
        });
    });

    // ── Usage detail layout ─────────────────────────────────────────────

    describe('usage detail layout', () => {
        let originalCacheMs: number;
        let originalPathCap: number;

        beforeAll(() => {
            originalCacheMs = (target.constructor as typeof MeteringService)
                .USAGE_DETAIL_CACHE_MS;
            originalPathCap = (target.constructor as typeof MeteringService)
                .USAGE_DETAIL_PATH_CAP;
            // Live reads by default — only the dedicated cache tests below
            // pin this back to a real window.
            (
                target.constructor as typeof MeteringService
            ).USAGE_DETAIL_CACHE_MS = 0;
        });

        afterAll(() => {
            (
                target.constructor as typeof MeteringService
            ).USAGE_DETAIL_CACHE_MS = originalCacheMs;
            (
                target.constructor as typeof MeteringService
            ).USAGE_DETAIL_PATH_CAP = originalPathCap;
        });

        beforeEach(() => {
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(OCTOBER_MONTH_ISO);
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it('keeps the totals item scalar-only across many models', async () => {
            const bufActor: Actor = { user: makeUser() };
            const usages: UsageInput[] = Array.from(
                { length: 300 },
                (_, i) => ({
                    usageType: `provider${i}:model${i}:input`,
                    usageAmount: 1,
                    costOverride: 10,
                }),
            );

            await target.batchIncrementUsages(bufActor, usages);
            await server.stores.meteringBuffer.flushCycle();

            const month = '2026-10';
            const totalsKey = `${METRICS_V2_PREFIX}:actor:${bufActor.user!.uuid}:${month}`;
            const { res } = await server.stores.kv.get({ key: totalsKey });
            const stored = res as Record<string, unknown>;

            expect(stored.total).toBe(3000);
            expect(typeof stored.detailPaths).toBe('number');
            // No per-type keys landed on the totals item itself.
            for (const key of Object.keys(stored)) {
                expect(usages.some((u) => u.usageType.startsWith(key))).toBe(
                    false,
                );
            }
            // 300 types fan out to every shard; slow under a loaded full run.
        }, 30_000);

        it('groups a model’s kinds under the shard its head hashes to', async () => {
            const bufActor: Actor = { user: makeUser() };
            await target.batchIncrementUsages(bufActor, [
                {
                    usageType: 'openai:gpt-5-nano:input',
                    usageAmount: 10,
                    costOverride: 100,
                },
                {
                    usageType: 'openai:gpt-5-nano:output',
                    usageAmount: 5,
                    costOverride: 200,
                },
            ]);
            await server.stores.meteringBuffer.flushCycle();

            const month = '2026-10';
            const userId = bufActor.user!.uuid!;
            let found: Record<string, unknown> | null = null;
            for (let shard = 0; shard < USAGE_DETAIL_SHARD_COUNT; shard++) {
                const { res } = await server.stores.kv.get({
                    key: `${METRICS_V2_PREFIX}:actor:${userId}:detail:${shard}:${month}`,
                });
                if (res) {
                    found = res as Record<string, unknown>;
                    break;
                }
            }

            expect(found).not.toBeNull();
            const head = found!['openai:gpt-5-nano'] as Record<string, unknown>;
            expect(head.input).toEqual({ units: 10, cost: 100, count: 1 });
            expect(head.output).toEqual({ units: 5, cost: 200, count: 1 });
        });

        it('reads the per-model breakdown in one batch of at most 100 keys', async () => {
            const bufActor: Actor = { user: makeUser() };
            await target.incrementUsage(bufActor, 'kv:read', 1, 10);
            await server.stores.meteringBuffer.flushCycle();

            const getSpy = vi.spyOn(server.stores.meteringBuffer, 'get');
            const { usage } =
                await target.getActorCurrentMonthUsageDetails(bufActor);

            // Distinct from the single-key totals read and the (one-app)
            // app-totals read — this is the shard breakdown `getSummed`
            // batches through the same `get`.
            const shardCalls = getSpy.mock.calls.filter(
                (call) => Array.isArray(call[0]?.key) && call[0].key.length > 2,
            );
            expect(shardCalls).toHaveLength(1);
            expect(
                (shardCalls[0]![0].key as string[]).length,
            ).toBeLessThanOrEqual(100);
            expect(usage['kv:read']).toEqual({ units: 1, cost: 10, count: 1 });
            getSpy.mockRestore();
        });

        it('does not read any shard for an actor with no usage this month', async () => {
            const bufActor: Actor = { user: makeUser() };
            const getSummedSpy = vi.spyOn(
                server.stores.meteringBuffer,
                'getSummed',
            );

            const { usage } =
                await target.getActorCurrentMonthUsageDetails(bufActor);

            expect(usage).toEqual({ total: 0 });
            expect(getSummedSpy).not.toHaveBeenCalled();
            getSummedSpy.mockRestore();
        });

        it('serves a cached breakdown while the total stays live', async () => {
            (
                target.constructor as typeof MeteringService
            ).USAGE_DETAIL_CACHE_MS = 60_000;
            try {
                const bufActor: Actor = { user: makeUser() };
                await target.incrementUsage(bufActor, 'kv:read', 1, 10);
                await server.stores.meteringBuffer.flushCycle();

                const first =
                    await target.getActorCurrentMonthUsageDetails(bufActor);
                expect(first.usage['kv:read']).toEqual({
                    units: 1,
                    cost: 10,
                    count: 1,
                });

                // More usage of the same type — the total must reflect it
                // immediately even though the cached breakdown can lag.
                await target.incrementUsage(bufActor, 'kv:read', 1, 5);
                await server.stores.meteringBuffer.flushCycle();

                const second =
                    await target.getActorCurrentMonthUsageDetails(bufActor);
                expect(second.usage.total).toBe(15);
                expect(second.usage['kv:read']).toEqual({
                    units: 1,
                    cost: 10,
                    count: 1,
                });
            } finally {
                (
                    target.constructor as typeof MeteringService
                ).USAGE_DETAIL_CACHE_MS = 0;
            }
        });

        it('folds a flat-shaped record placed on a detail shard exactly once', async () => {
            // The decoder treats a flat record the same as a hierarchical
            // one, whatever put it there.
            const month = '2026-10';
            const userId = `legacy-${Math.random().toString(36).slice(2)}`;
            await server.stores.kv.incr({
                key: `${METRICS_V2_PREFIX}:actor:${userId}:detail:${USAGE_DETAIL_SHARD_COUNT - 1}:${month}`,
                pathAndAmountMap: {
                    'kv:read.units': 2,
                    'kv:read.cost': 20,
                    'kv:read.count': 1,
                },
            });
            await server.stores.kv.incr({
                key: `${METRICS_V2_PREFIX}:actor:${userId}:${month}`,
                pathAndAmountMap: { total: 20 },
            });

            const bufActor: Actor = {
                user: { uuid: userId, username: 'legacy' },
            };
            const { usage } =
                await target.getActorCurrentMonthUsageDetails(bufActor);

            expect(usage['kv:read']).toEqual({ units: 2, cost: 20, count: 1 });
        });

        it('folds a flat-shaped record placed straight on the totals and actor-app items exactly once', async () => {
            // A flat record mixes the total and per-type data in one item —
            // not a detail shard — and must still decode correctly.
            const month = '2026-10';
            const userId = `legacy-totals-${Math.random().toString(36).slice(2)}`;
            const appId = 'app-legacy';
            const flatPathAndAmountMap = {
                total: 20,
                'kv:read.units': 2,
                'kv:read.cost': 20,
                'kv:read.count': 1,
            };
            await server.stores.kv.incr({
                key: `${METRICS_V2_PREFIX}:actor:${userId}:${month}`,
                pathAndAmountMap: flatPathAndAmountMap,
            });
            await server.stores.kv.incr({
                key: `${METRICS_V2_PREFIX}:actor:${userId}:app:${appId}:${month}`,
                pathAndAmountMap: flatPathAndAmountMap,
            });

            const bufActor: Actor = {
                user: { uuid: userId, username: 'legacy' },
            };
            const { usage } =
                await target.getActorCurrentMonthUsageDetails(bufActor);
            expect(usage.total).toBe(20);
            expect(usage['kv:read']).toEqual({ units: 2, cost: 20, count: 1 });

            const appUsage = await target.getActorCurrentMonthAppUsageDetails(
                bufActor,
                appId,
            );
            expect(appUsage.total).toBe(20);
            expect(appUsage['kv:read']).toEqual({
                units: 2,
                cost: 20,
                count: 1,
            });
        });

        it('folds detail past a lowered cap into other, keeping totals exact', async () => {
            (
                target.constructor as typeof MeteringService
            ).USAGE_DETAIL_PATH_CAP = 5;
            try {
                const bufActor: Actor = { user: makeUser() };
                const usages: UsageInput[] = Array.from(
                    { length: 8 },
                    (_, i) => ({
                        usageType: `provider${i}:model${i}:input`,
                        usageAmount: 1,
                        costOverride: 10,
                    }),
                );

                await target.batchIncrementUsages(bufActor, usages);
                const { usage } =
                    await target.getActorCurrentMonthUsageDetails(bufActor);

                expect(usage.total).toBe(80);

                // At most 5 types keep their own row; the rest collapse into
                // `other` — which of the 8 doesn't matter here.
                const admitted = usages.filter((u) => usage[u.usageType]);
                expect(admitted.length).toBeLessThanOrEqual(5);
                const other = usage[OTHER_USAGE_TYPE] as
                    | { cost: number }
                    | undefined;
                expect(other).toBeDefined();

                // Nothing was lost, only regrouped: every admitted type's
                // cost plus `other`'s adds back to the exact total.
                const admittedCost = admitted.reduce(
                    (sum, u) =>
                        sum + (usage[u.usageType] as { cost: number }).cost,
                    0,
                );
                expect(admittedCost + other!.cost).toBe(80);
            } finally {
                (
                    target.constructor as typeof MeteringService
                ).USAGE_DETAIL_PATH_CAP = originalPathCap;
            }
        });

        it('keeps a type already known its own row even once the cap is full', async () => {
            (
                target.constructor as typeof MeteringService
            ).USAGE_DETAIL_PATH_CAP = 5;
            try {
                const bufActor: Actor = { user: makeUser() };
                await target.incrementUsage(
                    bufActor,
                    'openai:gpt-5-nano:input',
                    1,
                    10,
                );
                // Fill the rest of the cap with other types.
                await target.batchIncrementUsages(
                    bufActor,
                    Array.from({ length: 4 }, (_, i) => ({
                        usageType: `provider${i}:model${i}:input`,
                        usageAmount: 1,
                        costOverride: 10,
                    })),
                );

                // The cap is now full — a brand-new type would fold into
                // `other`, but more of an already-known one must not.
                await target.incrementUsage(
                    bufActor,
                    'openai:gpt-5-nano:input',
                    1,
                    5,
                );
                const { usage } =
                    await target.getActorCurrentMonthUsageDetails(bufActor);

                expect(usage['openai:gpt-5-nano:input']).toEqual({
                    units: 2,
                    cost: 15,
                    count: 2,
                });
            } finally {
                (
                    target.constructor as typeof MeteringService
                ).USAGE_DETAIL_PATH_CAP = originalPathCap;
            }
        });

        it('does not expose detailPaths as a usage type', async () => {
            const bufActor: Actor = { user: makeUser() };
            await target.incrementUsage(bufActor, 'kv:read', 1, 10);

            const { usage } =
                await target.getActorCurrentMonthUsageDetails(bufActor);

            expect(usage.detailPaths).toBeUndefined();
        });

        it('still charges the allowance when writing detail fails', async () => {
            const bufActor: Actor = { user: makeUser() };
            const realIncr = server.stores.meteringBuffer.incr.bind(
                server.stores.meteringBuffer,
            );
            const incrSpy = vi
                .spyOn(server.stores.meteringBuffer, 'incr')
                .mockImplementation(
                    async (input: Parameters<typeof realIncr>[0]) => {
                        if (input.key.includes(':detail:'))
                            throw new Error('shard write boom');
                        return realIncr(input);
                    },
                );
            const warnSpy = vi
                .spyOn(console, 'warn')
                .mockImplementation(() => {});

            const usage = await target.incrementUsage(
                bufActor,
                'kv:read',
                1,
                10,
            );
            incrSpy.mockRestore();
            warnSpy.mockRestore();

            // `usage` predates the settle's own allowanceUsed write (same as
            // any other call) — a fresh read is what confirms the charge.
            expect(usage.total).toBe(10);
            const settled =
                await target.getActorCurrentMonthUsageDetails(bufActor);
            expect(settled.usage.allowanceUsed).toBe(10);
        });

        it('still charges the allowance when the detail write throws outright', async () => {
            const bufActor: Actor = { user: makeUser() };
            // A synchronous throw escapes #recordDetail's own per-write
            // catches, so only the billing path's guard stands in the way.
            const auxSpy = vi
                .spyOn(server.stores.meteringBuffer, 'incrAux')
                .mockImplementation(() => {
                    throw new Error('aux boom');
                });
            const warnSpy = vi
                .spyOn(console, 'warn')
                .mockImplementation(() => {});

            const usage = await target.incrementUsage(
                bufActor,
                'kv:read',
                1,
                10,
            );
            auxSpy.mockRestore();
            warnSpy.mockRestore();

            expect(usage.total).toBe(10);
            const settled =
                await target.getActorCurrentMonthUsageDetails(bufActor);
            expect(settled.usage.allowanceUsed).toBe(10);
        });

        it('still invalidates credits on a correction when writing detail fails', async () => {
            const bufActor: Actor = { user: makeUser() };
            await target.incrementUsage(bufActor, 'kv:read', 1, 10);

            const realIncr = server.stores.meteringBuffer.incr.bind(
                server.stores.meteringBuffer,
            );
            const incrSpy = vi
                .spyOn(server.stores.meteringBuffer, 'incr')
                .mockImplementation(
                    async (input: Parameters<typeof realIncr>[0]) => {
                        if (input.key.includes(':detail:'))
                            throw new Error('shard write boom');
                        return realIncr(input);
                    },
                );
            const warnSpy = vi
                .spyOn(console, 'warn')
                .mockImplementation(() => {});
            const invalidateSpy = vi.spyOn(target, 'invalidateActorCredits');

            await target.setActorCurrentMonthUsageTotal(bufActor, 5);
            incrSpy.mockRestore();
            warnSpy.mockRestore();

            expect(invalidateSpy).toHaveBeenCalledWith(bufActor.user!.uuid);
            invalidateSpy.mockRestore();
        });

        it('keeps a colon-free type and its own kinds both readable, and counts both as new', async () => {
            const bufActor: Actor = { user: makeUser() };
            // "kv" (head-only) and "kv:read" (head "kv", kind "read") share a
            // shard item — both land under the same top-level key there.
            await target.incrementUsage(bufActor, 'kv', 1, 10);
            await target.incrementUsage(bufActor, 'kv:read', 1, 20);
            await server.stores.meteringBuffer.flushCycle();

            const { usage } =
                await target.getActorCurrentMonthUsageDetails(bufActor);

            expect(usage.kv).toEqual({ units: 1, cost: 10, count: 1 });
            expect(usage['kv:read']).toEqual({ units: 1, cost: 20, count: 1 });

            const month = '2026-10';
            const totalsKey = `${METRICS_V2_PREFIX}:actor:${bufActor.user!.uuid}:${month}`;
            const { res } = await server.stores.kv.get({ key: totalsKey });
            expect((res as { detailPaths?: number })?.detailPaths).toBe(2);
        });
    });

    // ── appTotals (prefix listing) ──────────────────────────────────────

    describe('appTotals (prefix listing)', () => {
        let originalCacheMs: number;

        beforeAll(() => {
            originalCacheMs = (target.constructor as typeof MeteringService)
                .USAGE_DETAIL_CACHE_MS;
            (
                target.constructor as typeof MeteringService
            ).USAGE_DETAIL_CACHE_MS = 0;
        });
        afterAll(() => {
            (
                target.constructor as typeof MeteringService
            ).USAGE_DETAIL_CACHE_MS = originalCacheMs;
        });

        it('lists every app the actor used this month, with total and count', async () => {
            const bufActor: Actor = { user: makeUser() };
            const appOne = resolveActor({
                ...bufActor,
                app: { uid: 'app-one' },
            });
            await target.incrementUsage(appOne, 'kv:read', 1, 10);
            await target.incrementUsage(appOne, 'kv:read', 1, 5);
            await target.incrementUsage(
                resolveActor({ ...bufActor, app: { uid: 'app-two' } }),
                'kv:read',
                1,
                20,
            );
            await server.stores.meteringBuffer.flushCycle();

            const { appTotals } =
                await target.getActorCurrentMonthUsageDetails(bufActor);

            expect(appTotals['app-one']).toEqual({ total: 15, count: 2 });
            expect(appTotals['app-two']).toEqual({ total: 20, count: 1 });
        });

        it('merges a buffered, not-yet-flushed delta into the listing', async () => {
            const bufActor: Actor = { user: makeUser() };
            const appActor = resolveActor({
                ...bufActor,
                app: { uid: 'app-buffered' },
            });
            await target.incrementUsage(appActor, 'kv:read', 1, 10);
            await server.stores.meteringBuffer.flushCycle();
            // Not flushed — the key already exists (listable), but this
            // increment is still only in the buffer.
            await target.incrementUsage(appActor, 'kv:read', 1, 5);

            const { appTotals } =
                await target.getActorCurrentMonthUsageDetails(bufActor);
            expect(appTotals['app-buffered']).toEqual({ total: 15, count: 2 });
        });

        it('never lists a detail or appdetail shard as an app', async () => {
            const bufActor: Actor = { user: makeUser() };
            await target.incrementUsage(
                resolveActor({ ...bufActor, app: { uid: 'app-shard' } }),
                'openai:gpt-5-nano:input',
                1,
                10,
            );
            await server.stores.meteringBuffer.flushCycle();

            const { appTotals } =
                await target.getActorCurrentMonthUsageDetails(bufActor);
            expect(Object.keys(appTotals)).toEqual(['app-shard']);
        });

        it("ignores another month's app totals", async () => {
            const bufActor: Actor = { user: makeUser() };
            await server.stores.kv.incr({
                key: `${METRICS_V2_PREFIX}:actor:${bufActor.user!.uuid}:app:app-old:2020-01`,
                pathAndAmountMap: { total: 999, count: 1 },
            });
            await target.incrementUsage(
                resolveActor({ ...bufActor, app: { uid: 'app-new' } }),
                'kv:read',
                1,
                10,
            );
            await server.stores.meteringBuffer.flushCycle();

            const { appTotals } =
                await target.getActorCurrentMonthUsageDetails(bufActor);
            expect(appTotals['app-old']).toBeUndefined();
            expect(appTotals['app-new']).toEqual({ total: 10, count: 1 });
        });

        it('an app actor sees only its own total', async () => {
            const bufActor: Actor = { user: makeUser() };
            await target.incrementUsage(
                resolveActor({ ...bufActor, app: { uid: 'app-mine' } }),
                'kv:read',
                1,
                10,
            );
            await target.incrementUsage(
                resolveActor({ ...bufActor, app: { uid: 'app-theirs' } }),
                'kv:read',
                1,
                20,
            );
            await server.stores.meteringBuffer.flushCycle();

            const appActor = resolveActor({
                ...bufActor,
                app: { uid: 'app-mine' },
            });
            const { appTotals } =
                await target.getActorCurrentMonthUsageDetails(appActor);

            expect(appTotals).toEqual({ 'app-mine': { total: 10, count: 1 } });
        });

        it('caches the app-totals listing and invalidates it on a correction', async () => {
            (
                target.constructor as typeof MeteringService
            ).USAGE_DETAIL_CACHE_MS = 60_000;
            try {
                const bufActor: Actor = { user: makeUser() };
                await target.incrementUsage(
                    resolveActor({ ...bufActor, app: { uid: 'app-cached' } }),
                    'kv:read',
                    1,
                    10,
                );
                await server.stores.meteringBuffer.flushCycle();

                const first =
                    await target.getActorCurrentMonthUsageDetails(bufActor);
                expect(first.appTotals['app-cached']).toEqual({
                    total: 10,
                    count: 1,
                });

                const listSpy = vi.spyOn(server.stores.kv, 'list');
                await target.getActorCurrentMonthUsageDetails(bufActor);
                expect(listSpy).not.toHaveBeenCalled();

                await target.setActorCurrentMonthUsageTotal(bufActor, 50);
                await target.getActorCurrentMonthUsageDetails(bufActor);
                expect(listSpy).toHaveBeenCalled();
                listSpy.mockRestore();
            } finally {
                (
                    target.constructor as typeof MeteringService
                ).USAGE_DETAIL_CACHE_MS = 0;
            }
        });

        it('a user with 150 apps still returns every one of them', async () => {
            const bufActor: Actor = { user: makeUser() };
            const month = currentMonthString();
            // Seeded directly: 150 full increments flush ~600 keys and time
            // out under coverage.
            await Promise.all(
                Array.from({ length: 150 }, (_, i) =>
                    server.stores.kv.incr({
                        key: `${METRICS_V2_PREFIX}:actor:${bufActor.user!.uuid}:app:app-${i}:${month}`,
                        pathAndAmountMap: { total: 1, count: 1 },
                    }),
                ),
            );

            const { appTotals } =
                await target.getActorCurrentMonthUsageDetails(bufActor);
            expect(Object.keys(appTotals)).toHaveLength(150);
            expect(appTotals['app-77']).toEqual({ total: 1, count: 1 });
        }, 30_000);
    });

    // ── The removed `:apps:` item ────────────────────────────────────────

    describe('no more per-actor apps item', () => {
        it('never writes the old unsharded apps-totals key', async () => {
            const bufActor: Actor = { user: makeUser() };
            const month = currentMonthString();
            await target.incrementUsage(
                resolveActor({ ...bufActor, app: { uid: 'app-x' } }),
                'kv:read',
                1,
                10,
            );
            await server.stores.meteringBuffer.flushCycle();

            const { res } = await server.stores.kv.get({
                key: `${METRICS_V2_PREFIX}:actor:${bufActor.user!.uuid}:apps:${month}`,
            });
            expect(res).toBeNull();
        });
    });

    // -- Storage reserve ------------------------------------------------

    describe('storage reserve', () => {
        const reserveSize = () =>
            Math.floor(
                target.getRegisteredPolicy(DEFAULT_FREE_SUBSCRIPTION)!
                    .monthUsageAllowance * DEFAULT_STORAGE_RESERVE_SHARE,
            );
        const reserveUsed = async (a: Actor) =>
            (await actorMonthRecord(server, a))?.storageReserveUsed;
        const allowanceOf = async (a: Actor) =>
            (await target.getActorSubscription(a)).monthUsageAllowance;
        /** Spend as a request admitted on the reserve would. */
        const spend = (a: Actor, cost: number) =>
            target.batchIncrementUsages(a, [
                {
                    usageType: 'kv:write',
                    usageAmount: 1,
                    costOverride: cost,
                    storageReserveCost: cost,
                },
            ]);

        it('is drawn only once the allowance and purchased credit are spent', async () => {
            const allowance = await allowanceOf(actor);
            await target.updateAddonCredit(actor.user.uuid!, 1000);
            await spend(actor, allowance + 600);
            expect(await reserveUsed(actor)).toBeUndefined();
            expect((await target.creditStateCached(actor)).hasCredits).toBe(
                true,
            );

            await spend(actor, 500);
            // 400 of credit was left, so the reserve covers the other 100.
            expect(await reserveUsed(actor)).toBe(100);
            // Right after a purchase the increment's own answer leaves the
            // draw out, so read the balance back.
            target.invalidateActorCredits(actor.user.uuid!);
            expect(await target.creditStateCached(actor)).toEqual({
                hasCredits: false,
                hasStorageReserve: true,
            });
            // Nothing but the storage gates reads the reserve.
            expect(await target.hasAnyUsageCached(actor)).toBe(false);
            expect(await target.hasEnoughCredits(actor, 1)).toBe(false);
        });

        it('stops at its size', async () => {
            const allowance = await allowanceOf(actor);
            await spend(actor, allowance + reserveSize() - 1);
            expect(await target.creditStateCached(actor)).toEqual({
                hasCredits: false,
                hasStorageReserve: true,
            });

            await spend(actor, 1000);
            expect(await reserveUsed(actor)).toBe(reserveSize());
            expect(await target.creditStateCached(actor)).toEqual({
                hasCredits: false,
                hasStorageReserve: false,
            });
        });

        it('is the same size on a plan with a larger allowance', async () => {
            target.registerPolicy({
                id: 'reserve-paid',
                monthUsageAllowance: toMicroCents(10),
                monthlyStorageAllowance: 0,
            });
            target.registerSubscriptionResolver(() => 'reserve-paid');
            await spend(actor, toMicroCents(10) + reserveSize() * 3);
            expect(await reserveUsed(actor)).toBe(reserveSize());
        });

        it('is not drawn by usage no request admitted on it ran up', async () => {
            const allowance = await allowanceOf(actor);
            await target.incrementUsage(actor, 'ai:chat', 1, allowance + 500);
            expect(await reserveUsed(actor)).toBeUndefined();
            expect(await target.creditStateCached(actor)).toEqual({
                hasCredits: false,
                hasStorageReserve: true,
            });
        });

        it('draws only the part of a batch admitted requests ran up', async () => {
            const allowance = await allowanceOf(actor);
            await target.incrementUsage(actor, 'ai:chat', 1, allowance);
            await target.batchIncrementUsages(actor, [
                { usageType: 'ai:chat', usageAmount: 1, costOverride: 300 },
                {
                    usageType: 'kv:write',
                    usageAmount: 1,
                    costOverride: 200,
                    storageReserveCost: 200,
                },
            ]);
            expect(await reserveUsed(actor)).toBe(200);
        });

        it('draws only the admitted part of a flush that mixes requests', async () => {
            const allowance = await allowanceOf(actor);
            await target.incrementUsage(actor, 'ai:chat', 1, allowance);
            target.bufferIncrementUsages(actor, [
                {
                    usageType: 'egress:bytes',
                    usageAmount: 10,
                    costOverride: 300,
                },
            ]);
            target.bufferIncrementUsages(actor, [
                {
                    usageType: 'egress:bytes',
                    usageAmount: 10,
                    costOverride: 200,
                    storageReserveCost: 200,
                },
            ]);
            await target.flushBufferedUsages();
            expect(await reserveUsed(actor)).toBe(200);

            // Still one usage type, written once for the flush.
            await server.stores.meteringBuffer.flushCycle();
            const { usage } =
                await target.getActorCurrentMonthUsageDetails(actor);
            expect(usage['egress:bytes']).toEqual({
                units: 20,
                cost: 500,
                count: 1,
            });
        });

        it('draws nothing against a balance it could not read', async () => {
            const allowance = await allowanceOf(actor);
            const kv = server.stores.kv;
            const realGet = kv.get.bind(kv);
            const get = vi
                .spyOn(kv, 'get')
                .mockImplementation(
                    async (...args: Parameters<typeof realGet>) => {
                        const { key } = args[0] as { key: unknown };
                        if (typeof key === 'string' && key.endsWith(':addons'))
                            throw new Error('read failed');
                        return realGet(...args);
                    },
                );
            try {
                await spend(actor, allowance + 500);
            } finally {
                get.mockRestore();
            }
            expect(await reserveUsed(actor)).toBeUndefined();
        });

        it('does not exist on an unmetered plan', async () => {
            target.registerPolicy({
                id: 'reserve-unmetered',
                monthUsageAllowance: 0,
                monthlyStorageAllowance: 0,
            });
            target.registerSubscriptionResolver(() => 'reserve-unmetered');
            await spend(actor, 5000);
            expect(await reserveUsed(actor)).toBeUndefined();
            expect(await target.creditStateCached(actor)).toEqual({
                hasCredits: true,
                hasStorageReserve: false,
            });
        });

        it('does not exist on a plan that grants no allowance', async () => {
            target.registerPolicy({
                id: 'reserve-none',
                monthUsageAllowance: toMicroCents(1),
                monthlyStorageAllowance: 0,
                noAllowance: true,
            });
            target.registerSubscriptionResolver(() => 'reserve-none');
            await spend(actor, 100);
            expect(await reserveUsed(actor)).toBeUndefined();
            expect(await target.creditStateCached(actor)).toEqual({
                hasCredits: false,
                hasStorageReserve: false,
            });
        });

        it('starts over in a new month', async () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            try {
                vi.setSystemTime(SEPTEMBER_MONTH_ISO);
                const allowance = await allowanceOf(actor);
                await spend(actor, allowance + reserveSize());
                expect(await target.creditStateCached(actor)).toEqual({
                    hasCredits: false,
                    hasStorageReserve: false,
                });

                vi.setSystemTime(OCTOBER_MONTH_ISO);
                target.invalidateActorCredits(actor.user.uuid!);
                await spend(actor, allowance + 1);
                expect(await target.creditStateCached(actor)).toEqual({
                    hasCredits: false,
                    hasStorageReserve: true,
                });
            } finally {
                vi.useRealTimers();
            }
        });

        it('is read back on a refresh with nothing cached', async () => {
            const allowance = await allowanceOf(actor);
            await spend(actor, allowance + reserveSize());
            target.invalidateActorCredits(actor.user.uuid!);
            expect(await target.creditStateCached(actor)).toEqual({
                hasCredits: false,
                hasStorageReserve: false,
            });
        });

        it('is assumed absent for a refresh that fails, which admits on credits', async () => {
            const allowance = await allowanceOf(actor);
            await spend(actor, allowance + 1);
            target.invalidateActorCredits(actor.user.uuid!);
            const read = vi
                .spyOn(server.stores.meteringBuffer, 'get')
                .mockRejectedValue(new Error('read failed'));
            try {
                expect(await target.creditStateCached(actor)).toEqual({
                    hasCredits: true,
                    hasStorageReserve: false,
                });
            } finally {
                read.mockRestore();
            }
        });

        it('stays out of every balance and usage a caller reads', async () => {
            const allowance = await allowanceOf(actor);
            const emit = vi.spyOn(server.clients.event, 'emit');
            let charged: Awaited<ReturnType<typeof target.incrementUsage>>;
            try {
                charged = await spend(actor, allowance + 100);
                expect(emit).toHaveBeenCalledWith(
                    'metering.balance',
                    expect.objectContaining({
                        userUuid: actor.user.uuid,
                        remaining: 0,
                    }),
                    {},
                );
                expect(emit).toHaveBeenCalledWith(
                    'metering.credit-state',
                    expect.objectContaining({
                        user_uuid: actor.user.uuid,
                        state: 'exhausted',
                    }),
                    {},
                );
            } finally {
                emit.mockRestore();
            }
            expect(charged).not.toHaveProperty('storageReserveUsed');
            expect(await reserveUsed(actor)).toBe(100);

            expect((await target.getAllowedUsage(actor)).remaining).toBe(0);
            const { usage } =
                await target.getActorCurrentMonthUsageDetails(actor);
            expect(usage.total).toBe(allowance + 100);
            expect(usage).not.toHaveProperty('storageReserveUsed');

            // An admin correction sets the total and leaves the reserve alone.
            const adjusted = await target.setActorCurrentMonthUsageTotal(
                actor,
                allowance,
            );
            expect(adjusted).not.toHaveProperty('storageReserveUsed');
            expect(await reserveUsed(actor)).toBe(100);
        });
    });
});

describe('MeteringService storage reserve size', () => {
    it('is the configured share of a registered free plan', async () => {
        const server = await setupTestServer({
            meteringEnforcement: { storageReserve: 0.5 },
        } as IConfig);
        try {
            await server.stores.meteringBuffer.onServerShutdown();
            const metering = server.services.metering;
            metering.registerPolicy({
                id: DEFAULT_FREE_SUBSCRIPTION,
                monthUsageAllowance: toMicroCents(2),
                monthlyStorageAllowance: 0,
            });
            const actor = {
                user: {
                    id: 1,
                    uuid: `reserve-size-${Math.random().toString(36).slice(2)}`,
                    username: 'reserve-size',
                    email: 'reserve@test.com',
                },
            } as Actor;
            const cost = toMicroCents(6);
            await metering.batchIncrementUsages(actor, [
                {
                    usageType: 'kv:read',
                    usageAmount: 1,
                    costOverride: cost,
                    storageReserveCost: cost,
                },
            ]);
            expect(
                (await actorMonthRecord(server, actor))?.storageReserveUsed,
            ).toBe(toMicroCents(1));
        } finally {
            await server.shutdown();
        }
    });
});
