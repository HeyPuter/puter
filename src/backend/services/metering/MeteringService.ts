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

import { randomInt } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import murmurhash from 'murmurhash';
import type { Actor } from '../../core/actor';
import { isSystemActor } from '../../core/actor';
import { HttpError } from '../../core/http/HttpError.js';
import { PuterService } from '../types';
import {
    DEFAULT_FREE_SUBSCRIPTION,
    DEFAULT_TEMP_SUBSCRIPTION,
    DEFAULT_RESOLVER_PRIORITY,
    DETAIL_PATH_COUNTER,
    GLOBAL_APP_KEY,
    METRICS_PREFIX,
    METRICS_V2_PREFIX,
    MONTHLY_CHARGE_CLAIM,
    OTHER_USAGE_TYPE,
    PERIOD_ESCAPE,
    POLICY_PREFIX,
    UNLIMITED_SUBSCRIPTION,
    USAGE_DETAIL_SHARD_COUNT,
    isFreeSubscription,
    registerFreeSubscription,
} from './consts';
import { EGRESS_COSTS } from './costs';
import type {
    AppTotals,
    CreditHold,
    UsageAddons,
    UsageByType,
    UsageInput,
} from './types';
import { creditRelief, storageReserveShare } from './enforcement';
import { NO_CREDIT_HOLD, type UsageHeadroom } from './types';
import {
    addUsageDetail,
    decodeUsageDetail,
    detailPathOf,
    detailShardOf,
    scalarsOf,
    type FlatUsageDetail,
} from './usageDetail.js';
import { DEFAULT_HOLD_TTL_MS } from '../../stores/metering/CreditHoldStore';
import { IncrNotAppliedError } from '../../stores/metering/MeteringBufferStore';
import type { RecursiveRecord } from '../../stores/systemKv/SystemKVStore';

import { LOCAL_UNLIMITED_USER } from '../../data/subPolicies/localUnlimitedUserPolicy.js';
import { SUB_POLICIES } from '../../data/subPolicies/index.js';
import { REGISTERED_USER_FREE } from '../../data/subPolicies/registeredUserFreePolicy.js';
import { BoundedTtlMap } from '../../util/boundedTtlMap.js';
import { runWithConcurrencyLimitSettled } from '../../util/concurrency.js';

// -- Types ------------------------------------------------------------

type SubscriptionPolicy = (typeof SUB_POLICIES)[number] & {
    /** Seats a team owned by an account on this plan may provision. */
    teamSeatCap?: number;
    /** Counts as a free plan wherever `isFreeSubscription` is asked. */
    free?: boolean;
    /** Grants no allowance; without it, an allowance of 0 means unmetered. */
    noAllowance?: boolean;
    /** What a default plan's resolver guaranteed this actor. */
    atLeast?: SubscriptionMinimums;
};

/** What an actor gets even if the plan that applies to them gives less. */
export interface SubscriptionMinimums {
    /** In microcents. */
    monthUsageAllowance?: number;
    /** In bytes, the base quota included. */
    storageBytes?: number;
}

/** What `getActorSubscriptionStatus` answers. */
export interface ActorSubscriptionStatus {
    policy: SubscriptionPolicy;
    /** Somebody subscribed the actor to it; a resolver did not infer it. */
    paid: boolean;
    /** May not be this actor's plan; cached only for the fallback window. */
    provisional: boolean;
    /** The plan it is on isn't registered here, so this is a default. */
    unregistered: boolean;
}

/**
 * A `provisional` answer wins but is cached only for the fallback window.
 * `atLeast` counts only from a default resolver, and then also applies to a
 * plan the actor bought.
 */
export type SubscriptionAnswer =
    | string
    | {
          id: string | null;
          provisional?: boolean;
          atLeast?: SubscriptionMinimums;
      }
    | null
    | undefined;

export type SubscriptionResolver = (
    actor: Actor,
) => Promise<SubscriptionAnswer> | SubscriptionAnswer;

type ResolverOutcome =
    | {
          id: string | null | undefined;
          provisional?: boolean;
          atLeast?: SubscriptionMinimums;
      }
    | { error: unknown };

/** One usage type's amount, pre-aggregated across one call. */
type TypeAmounts = { units: number; cost: number; count: number };

/**
 * What the write path hands back to the caller: the actor month's running view
 * (as `stores.kv.incr` returns it) plus the decoded per-type detail this call
 * actually touched. The detail is still being written when this resolves, so
 * settling doesn't wait on it; it never rejects.
 */
type UsageWriteResult = {
    res: RecursiveRecord<number>;
    exact: boolean;
    detail: Promise<FlatUsageDetail>;
};

/**
 * One buffered usage type's sums. `count` sums the calls of callers that count
 * them (`UsageInput.count`); without one the type counts once per flush.
 */
type BufferedAmount = {
    units: number;
    cost: number;
    storageReserveCost: number;
    count?: number;
};

/**
 * An actor-and-app's buffered usage for one month, with the actor it settles
 * against. The month is the one the usage happened in, not the flush's.
 */
type UsageBucket = {
    actor: Actor;
    month: string;
    amounts: Map<string, BufferedAmount>;
};

/** The actor's total was not written, so none of the batch landed. */
class UsageNotRecordedError extends Error {}

/** Every month's global shard sits under this, as `<shard>:<YYYY-MM>`. */
const GLOBAL_USAGE_PREFIX = `${METRICS_V2_PREFIX}:puter:`;
const GLOBAL_SHARD_KEY_RE = /^\d+:(\d{4}-\d{2})$/;
/** A closed month's total, one item beside the shards as `total:<YYYY-MM>`. */
const GLOBAL_MONTH_TOTAL_KEY_RE = /^total:(\d{4}-\d{2})$/;
/**
 * Read units a sweep of the global shards draws per second. Their partition
 * serves 3,000 and every request's metering reads share it.
 */
const SHARD_SWEEP_READ_UNITS_PER_SECOND = 1000;

/** Compares fleet-wide spend against `maxGlobalUsagePerMinute`. */
const GLOBAL_RATE_CHECK_JOB = 'metering.globalRateCheck';
const GLOBAL_RATE_CHECK_EVERY_MS = 25 * 60 * 1000;
const GLOBAL_RATE_CHECK_LEASE_MS = 5 * 60 * 1000;

/** Stores closed months' global totals whether or not anything reads them. */
const GLOBAL_MONTH_CLOSE_JOB = 'metering.closeGlobalMonths';
const GLOBAL_MONTH_CLOSE_EVERY_MS = 24 * 60 * 60 * 1000;
const GLOBAL_MONTH_CLOSE_LEASE_MS = 30 * 60 * 1000;

// -- Helpers ----------------------------------------------------------

/**
 * Purchases and consumption live on separate items: replicas resolve concurrent
 * writes per item, so a purchase landing in one region while another settles
 * consumption could otherwise drop the purchase.
 */
const addonsKey = (userId: string) => `${POLICY_PREFIX}:actor:${userId}:addons`;
const addonsConsumedKey = (userId: string) =>
    `${POLICY_PREFIX}:actor:${userId}:addonsConsumed`;

/**
 * An addons read, with the part of its consumption the addons record itself
 * holds: older consumption sits there, and a write to the consumption item
 * returns only that item's total.
 */
type AddonsRead = { addons: UsageAddons; recordConsumed: number };

/**
 * How an actor is named in metering alarms. Email is what someone reading the
 * alert actually needs to find the account; username and uuid are fallbacks for
 * actors that have no email (temp accounts).
 */
function actorLabel(actor: Actor): string {
    return (
        actor.user?.email ??
        actor.user?.username ??
        actor.user?.uuid ??
        'unknown-user'
    );
}

/** The part of `cost` a usage may draw from the storage reserve. */
const storageReserveCostOf = (
    storageReserveCost: number | undefined,
    cost: number,
): number =>
    Number.isFinite(storageReserveCost) && (storageReserveCost as number) > 0
        ? Math.min(cost, storageReserveCost as number)
        : 0;

/** How many calls a usage entry stands for. */
const countOf = (count: number | undefined): number =>
    Number.isInteger(count) && (count as number) > 0 ? (count as number) : 1;

function addBufferedAmount(
    amounts: Map<string, BufferedAmount>,
    usageType: string,
    { units, cost, storageReserveCost, count }: BufferedAmount,
): void {
    const amount: BufferedAmount = amounts.get(usageType) ?? {
        units: 0,
        cost: 0,
        storageReserveCost: 0,
    };
    amount.units += units;
    amount.cost += cost;
    amount.storageReserveCost += storageReserveCost;
    if (count !== undefined) amount.count = (amount.count ?? 0) + count;
    amounts.set(usageType, amount);
}

const usagesOfBuffered = (amounts: Map<string, BufferedAmount>): UsageInput[] =>
    [...amounts].map(
        ([usageType, { units, cost, storageReserveCost, count }]) => ({
            usageType,
            usageAmount: units,
            costOverride: cost,
            ...(count !== undefined ? { count } : {}),
            ...(storageReserveCost > 0 ? { storageReserveCost } : {}),
        }),
    );

/**
 * A group of usage types as one `incr` path map, `detailPathOf` plus its
 * fields.
 */
function detailPathAndAmountMap(
    types: Record<string, TypeAmounts>,
): Record<string, number> {
    const map: Record<string, number> = {};
    for (const [type, amounts] of Object.entries(types)) {
        const base = detailPathOf(type);
        map[`${base}.units`] = amounts.units;
        map[`${base}.cost`] = amounts.cost;
        map[`${base}.count`] = amounts.count;
    }
    return map;
}

// -- MeteringService --------------------------------------------------

/**
 * Tracks per-actor and global usage, and exposes subscription/addon lookup. All
 * metering data is persisted under the system namespace via `stores.kv`
 * (SystemKVStore)
 *
 * Callers (typically drivers or controllers) pass the user-scoped actor in; we
 * fan that out into several aggregated KV records.
 */
export class MeteringService extends PuterService {
    /**
     * How wide the global and per-app aggregates are spread. These are counters
     * many actors increment at once, so spreading them keeps any single record
     * from being written by everyone — including from several deployments
     * concurrently, where writes to one record can otherwise lose an increment.
     * The width is why reading an aggregate has to sum every shard.
     */
    static GLOBAL_SHARD_COUNT = 10000;
    static APP_SHARD_COUNT = 10000;
    /** Off while nothing reads the per-app aggregate; flip it on with a reader. */
    static TRACK_APP_AGGREGATE = false;
    /** Shards one page of a sweep reads; the pause between pages is the pacing. */
    static SHARD_SWEEP_PAGE_ITEMS = 1000;
    /**
     * How long after a month ends its global total is stored as one item. Usage
     * is written under the month it happened in, so this only has to outlast
     * buffered counters and replication between deployments.
     */
    static GLOBAL_MONTH_CLOSE_GRACE_MS = 24 * 60 * 60 * 1000;
    /**
     * Off until every version a deployment can roll back to reads stored month
     * totals: an older one sums the shards, and reports a deleted month as
     * zero.
     */
    static DELETE_CLOSED_SHARDS = false;
    /**
     * How long a stored month total stands before its shards are deleted, so no
     * sweep that began without the total sums a partly deleted month.
     */
    static CLOSED_SHARD_DELETE_DELAY_MS = 60 * 60 * 1000;
    /** Closed shards deleted per call, and the write units drawn per second. */
    static CLOSED_SHARD_DELETE_PAGE_ITEMS = 100;
    static CLOSED_SHARD_DELETE_UNITS_PER_SECOND = 100;

    /**
     * Share of the allowance past which an approximate running total is no
     * longer good enough to decide on.
     */
    static PRECISION_THRESHOLD = 0.9;

    /** Minimum time between real exact reads for the same counter, on this node. */
    static EXACT_READ_MIN_INTERVAL_MS = 1000;

    /**
     * How long a credits change bypasses that throttle for the actor it
     * changed.
     */
    static FORCE_EXACT_READ_MS = 15_000;

    /** Bound for `#forceExactUntil`, like the other per-actor maps. */
    static FORCE_EXACT_MEMO_LIMIT = 10_000;

    /**
     * How many actors this deployment remembers as settled for the month. The
     * claim in the KV store is what makes monthly charges once-only; this
     * memory only saves the round trip that would discover that, so forgetting
     * it costs a claim write and nothing else.
     */
    static MONTHLY_CHARGE_MEMO_LIMIT = 100_000;

    /**
     * How long a resolved subscription is reused before asking the resolvers
     * again, and how many actors are remembered at once. Rate/concurrency gates
     * resolve the subscription on every gated request, and a resolver may reach
     * a remote store to answer — without this, adding a tiered limit to a hot
     * route would add a round trip to that route.
     *
     * This is the backstop, not the mechanism: a change we know about is
     * announced to every node by `invalidateActorSubscription` and applies at
     * once. The window only bounds staleness for changes nobody told us about —
     * a resolver reading state that moved underneath it, or a node that missed
     * the announcement.
     */
    static SUBSCRIPTION_CACHE_MS = 60_000;
    static SUBSCRIPTION_CACHE_LIMIT = 50_000;

    /**
     * How long an answer is reused when a lookup behind it failed and it fell
     * back. Short so the real plan returns soon after the store recovers, but
     * long enough that an outage doesn't send every gated request back to it.
     */
    static SUBSCRIPTION_FALLBACK_CACHE_MS = 5_000;

    /**
     * How long "does this actor have budget left" is reused before being
     * recomputed, and how many actors are remembered at once.
     *
     * This answer gates operations that arrive by the hundred per minute and
     * cost a fraction of a microcent each — file reads, KV calls — so computing
     * it per request would put two store reads in front of every one of them,
     * costing more than the operations being gated. The window is deliberately
     * a little wider than `USAGE_BUFFER_FLUSH_MS`: the buffered usage those
     * operations produce settles on that cycle, and settling is what refreshes
     * this (see `rememberRemainingCredits`), so an active actor's answer is
     * normally replaced by a write that was happening anyway rather than by a
     * read this cache had to make.
     *
     * Staleness is bounded by the same argument that bounds the buffer: the
     * usage in flight is worth a fraction of a microcent per request, and
     * request count is bounded by the rate and concurrency limits the same
     * routes declare. A change we know about — a purchase, a plan change — is
     * announced and applied at once rather than waited out.
     */
    static CREDIT_CACHE_MS = 15_000;
    static CREDIT_CACHE_LIMIT = 50_000;

    /** Where "about to run out" starts, as a fraction of the month allowance. */
    static NEAR_LIMIT_FRACTION = 0.9;

    /**
     * How long usage that isn't decided on may sit in memory before it is
     * written, and how many actor buckets are held at once. Egress,
     * object-store requests and KV calls arrive per request and cost a fraction
     * of a microcent each; writing them as they land would spend more on
     * metering than the usage is worth. The window is the exposure: a host lost
     * without warning takes at most this much unbilled usage with it.
     */
    static USAGE_BUFFER_FLUSH_MS = 1_000;
    /** New buckets held at once; buckets kept for a retry may double it. */
    static USAGE_BUFFER_LIMIT = 5_000;

    /** Buffered increments that start a flush before the interval is up. */
    static USAGE_BUFFER_INCREMENT_LIMIT = 100_000;

    /** Buckets written at once per flush. Matches the buffer store's own pacing. */
    static USAGE_FLUSH_CONCURRENCY = 20;

    /**
     * How long a per-model usage breakdown, or an actor's assembled app-totals
     * listing, may lag the live total.
     */
    static USAGE_DETAIL_CACHE_MS = 60_000;

    /**
     * Distinct usage types an actor-month admits before the rest fold into
     * `other`.
     */
    static USAGE_DETAIL_PATH_CAP = 5_000;

    /**
     * Apps an actor's app-totals listing accumulates before giving up and
     * returning what it has. The prefix this lists spans every retained month,
     * not just the current one (keys sort by app then month), so this has to
     * cover an actor's apps across the whole retention window, not just this
     * month's.
     */
    static APP_TOTALS_LIST_LIMIT = 4_000;

    private usageBufferTimer: ReturnType<typeof setInterval> | null = null;
    private extraPolicies: SubscriptionPolicy[] = [];
    private subscriptionResolvers: SubscriptionResolver[] = [];
    private defaultSubscriptionResolvers: Array<{
        fn: SubscriptionResolver;
        priority: number;
    }> = [];

    /**
     * Fire-and-forget aux writes (`handleAuxPromise`) still in flight. Nothing
     * in production reads this — it exists so tests can deterministically drain
     * a call's aux writes instead of guessing with a sleep.
     */
    private pendingAuxPromises = new Set<Promise<unknown>>();

    /** Uuid → resolved policy + expiry; `lookupFailed` marks a fallback. */
    private subscriptionCache = new BoundedTtlMap<
        string,
        {
            policy: SubscriptionPolicy;
            expiresAt: number;
            lookupFailed: boolean;
            /** No explicit subscription answered, so this is a default. */
            fromDefault: boolean;
            unregistered: boolean;
        }
    >({ maxEntries: MeteringService.SUBSCRIPTION_CACHE_LIMIT });
    #subscriptionDrops = 0;

    /** Uuid → last budget state sent; `rearmed` makes the next one news. */
    private creditAlertState = new BoundedTtlMap<
        string,
        'ok' | 'near-limit' | 'exhausted' | 'rearmed'
    >({ maxEntries: MeteringService.CREDIT_CACHE_LIMIT });

    /**
     * Uuid → whether the actor had budget left, and whether the storage reserve
     * still had some. See CREDIT_CACHE_MS.
     */
    private creditCache = new BoundedTtlMap<
        string,
        { hasCredits: boolean; hasStorageReserve: boolean; expiresAt: number }
    >({ maxEntries: MeteringService.CREDIT_CACHE_LIMIT });

    /** `#storageReserveFor`'s size; dropped when a policy is registered. */
    #storageReserveSize: number | undefined;

    /**
     * Uuid → an addons record with no purchased credit left, for the increment
     * path. Only a grant or a change to what is owed alters one, since nothing
     * draws on an empty pool, and both announce `credits-changed`, which drops
     * it and holds off caching for the force-exact window. A record with credit
     * left is always read fresh: other nodes draw it down unannounced.
     */
    #spentAddons = new BoundedTtlMap<
        string,
        { read: AddonsRead; expiresAt: number }
    >({ maxEntries: MeteringService.CREDIT_CACHE_LIMIT });
    /** Bumped on every drop, so a read that straddles one isn't cached. */
    #spentAddonsDrops = 0;

    /**
     * Uuid → the holds this node's running requests took on an overdraft: the
     * overdraft each was admitted on, and when it lapses if never released.
     * Spend past the balance is recorded as owed only while one is live.
     */
    #overdraftBacked = new BoundedTtlMap<
        string,
        Map<symbol, { limit: number; expiresAt: number }>
    >({ maxEntries: MeteringService.CREDIT_CACHE_LIMIT });

    /** Running sum reported by `#alarmSettleReadFailed`. */
    #unchargedSinceStart = 0;

    /**
     * Uuid → until when a near-allowance read bypasses the exact-read throttle.
     * Set on a credits change (a purchase, an admin correction): for a short
     * window after one, this node's cached base could be stale relative to it,
     * so the next near-allowance decision reads exact unconditionally instead
     * of trusting a throttled answer.
     */
    #forceExactUntil = new BoundedTtlMap<string, number>({
        maxEntries: MeteringService.FORCE_EXACT_MEMO_LIMIT,
    });

    /**
     * Uuid → the refresh currently running for it, so concurrent requests share
     * one. This matters most where there is nothing cached at all: a process
     * that has just started, or an actor evicted from the cache, has every
     * request that arrives before the first answer landing on the same three
     * store reads. One per actor, not one per request.
     */
    private creditRefreshes = new Map<string, Promise<void>>();

    /** Actors settled for `settledMonth`; see MONTHLY_CHARGE_MEMO_LIMIT. */
    private settledMonth: string | null = null;
    private settledActors = new Set<string>();
    /**
     * Actors with a claim in flight. Unlike `settledActors` this is never
     * dropped early, because it is what stops a second claim inside the first:
     * applying the charges goes back through `batchIncrementUsages`, which
     * arrives here again for the same actor and month.
     */
    private claimsInFlight = new Set<string>();
    /**
     * Claim id → the token of a claim write that failed, which may still have
     * landed. The retry sends the same token, so it can tell. Bounded by
     * MONTHLY_CHARGE_MEMO_LIMIT.
     */
    private pendingClaimTokens = new BoundedTtlMap<string, number>({
        maxEntries: MeteringService.MONTHLY_CHARGE_MEMO_LIMIT,
    });

    /**
     * Usage waiting to be written, keyed by actor and app so each bucket
     * settles against the same records a direct increment would have. Holds the
     * actor it was recorded for — the flush needs a subject, and the buckets
     * are capped.
     */
    private usageBuffer = new Map<string, UsageBucket>();

    /** Increments added since the last flush took the buffer. */
    #bufferedIncrements = 0;

    /** A flush was asked for while one ran; start the next when it ends. */
    #flushAgain = false;

    /** The flush cycle currently running, so ticks join it instead of stacking. */
    private usageFlushInFlight: Promise<void> | null = null;

    // -- Lifecycle ----------------------------------------------------

    override onServerStart(): void {
        // Applied, not re-announced: the sender already fanned this out, and
        // echoing it would put every node's drop back on the wire.
        this.clients.event.on(
            'outer.pubsub.metering.subscription-changed',
            (_key, data) => {
                if (!data?.userUuid) return;
                this.#dropCachedSubscription(data.userUuid);
                // The allowance is half of what "has budget left" is computed
                // from, so a plan change invalidates that answer too.
                this.#dropCachedCredits(data.userUuid);
            },
        );

        this.clients.event.on(
            'outer.pubsub.metering.credits-changed',
            (_key, data) => {
                if (!data?.userUuid) return;
                this.#dropCachedCredits(data.userUuid, data.rearm !== false);
                this.#rememberForceExact(data.userUuid);
            },
        );

        this.services.jobs.register(GLOBAL_MONTH_CLOSE_JOB, {
            every: GLOBAL_MONTH_CLOSE_EVERY_MS,
            scope: 'fleet',
            leaseMs: GLOBAL_MONTH_CLOSE_LEASE_MS,
            run: ({ signal }) => this.closeGlobalMonths(signal),
        });

        const maxPerMinute = this.config.maxGlobalUsagePerMinute;
        if (maxPerMinute && maxPerMinute > 0) {
            this.services.jobs.register(GLOBAL_RATE_CHECK_JOB, {
                every: GLOBAL_RATE_CHECK_EVERY_MS,
                scope: 'fleet',
                leaseMs: GLOBAL_RATE_CHECK_LEASE_MS,
                run: () => this.checkRateOfChange(),
            });
        }

        const flushInterval =
            this.config.meteringUsageBufferFlushMs &&
            this.config.meteringUsageBufferFlushMs > 0
                ? this.config.meteringUsageBufferFlushMs
                : MeteringService.USAGE_BUFFER_FLUSH_MS;
        this.usageBufferTimer = setInterval(() => {
            this.flushBufferedUsages().catch((e) => {
                console.error('[metering] usage buffer flush failed', e);
            });
        }, flushInterval);
        this.usageBufferTimer.unref?.();
    }

    /**
     * Drain the buffer while the layers it writes through are still up.
     *
     * Prepare hooks run before any teardown starts, which is the earliest and
     * safest point regardless of shutdown order — connections are still open,
     * so this is also the last moment usage arrives at anything like the normal
     * rate.
     */
    override async onServerPrepareShutdown(): Promise<void> {
        // The timer is deliberately left running: connections are still open at
        // this point, so usage keeps arriving, and the ordinary cycle is the
        // only thing that can still write it through a live stack.
        await this.#drainUsageBuffer();
    }

    override async onServerShutdown(): Promise<void> {
        if (this.usageBufferTimer) {
            clearInterval(this.usageBufferTimer);
            this.usageBufferTimer = null;
        }

        // Whatever landed after the drain above - responses still in flight
        // when the listener was severed. Stores and clients are still up;
        // the buffer store flushes this right after.
        await this.#drainUsageBuffer();
        if (this.usageBuffer.size > 0) {
            this.clients.alarm.create(
                'metering_usage_unwritten_at_shutdown',
                'Buffered usage could not be written before shutdown and is lost',
                { buckets: this.usageBuffer.size },
                'info',
                { channel: 'billing' },
            );
        }
    }

    /**
     * Write everything buffered, and everything that arrives while that is
     * happening. Looped because a cycle already in flight took its buckets
     * before the ones added since, and joining it says nothing about those.
     */
    async #drainUsageBuffer(): Promise<void> {
        try {
            for (let pass = 0; pass < 3; pass++) {
                await this.flushBufferedUsages();
                if (this.usageBuffer.size === 0) break;
            }
        } catch (e) {
            console.warn('[metering] usage buffer shutdown flush failed', e);
        }
    }

    /**
     * Egress is priced here because it is metered for every host, not per
     * feature.
     */
    getReportedCosts(): Record<string, unknown>[] {
        return Object.entries(EGRESS_COSTS).map(
            ([usageType, ucentsPerUnit]) => ({
                usageType,
                ucentsPerUnit,
                unit: 'byte',
                source: 'service:metering',
            }),
        );
    }

    // -- Extension hooks ----------------------------------------------

    /** Register a policy for actors; `free` applies process-wide, by id. */
    registerPolicy(policy: SubscriptionPolicy): void {
        if (policy.free) registerFreeSubscription(policy.id);
        this.extraPolicies.push(
            policy.noAllowance ? { ...policy, monthUsageAllowance: 0 } : policy,
        );
        this.#storageReserveSize = undefined;
    }

    /**
     * The registered policy for a subscription id, extension-registered
     * policies first (they shadow the built-ins, matching how
     * `#resolveActorSubscription` searches). Lets pricing surfaces derive
     * display figures from the same allowance metering actually enforces.
     */
    getRegisteredPolicy(id: string): SubscriptionPolicy | undefined {
        return [...this.extraPolicies, ...SUB_POLICIES].find(
            (p) => p.id === id,
        );
    }

    /**
     * Register a resolver that maps an actor to a subscription id. The first
     * resolver that returns a non-empty id wins; later answers are ignored. All
     * resolvers are called concurrently, so each must be a pure read. A
     * resolver whose lookup fails should throw rather than return null, so the
     * fallback it causes isn't cached as the actor's plan.
     */
    registerSubscriptionResolver(fn: SubscriptionResolver): void {
        this.subscriptionResolvers.push(fn);
    }

    /**
     * Register a resolver that maps an actor to a _default_ subscription id,
     * used when none is set. Lowest `priority` is consulted first. Called
     * concurrently with the others, so it must be a pure read.
     */
    registerDefaultSubscriptionResolver(
        fn: SubscriptionResolver,
        { priority = DEFAULT_RESOLVER_PRIORITY }: { priority?: number } = {},
    ): void {
        this.defaultSubscriptionResolvers.push({ fn, priority });
        // Lowest first, so the winner is a stated number, not a boot order.
        this.defaultSubscriptionResolvers.sort(
            (a, b) => a.priority - b.priority,
        );
    }

    // -- Public API: increment usage ----------------------------------

    utilRecordUsageObject<T extends Record<string, number>>(
        trackedUsageObject: T,
        actor: Actor,
        modelPrefix: string,
        costsOverrides?: Partial<Record<keyof T, number>>,
    ) {
        return this.batchIncrementUsages(
            actor,
            Object.entries(trackedUsageObject).map(([usageKind, amount]) => {
                const hasOverride =
                    !!costsOverrides &&
                    Number.isFinite(costsOverrides[usageKind]);
                return {
                    usageType: `${modelPrefix}:${usageKind}`,
                    usageAmount: amount,
                    costOverride: hasOverride
                        ? costsOverrides![usageKind as keyof T]
                        : undefined,
                };
            }),
        );
    }

    /** One usage, through `batchIncrementUsages`. */
    incrementUsage(
        actor: Actor,
        usageType: string,
        usageAmount: number,
        costOverride?: number,
    ): Promise<UsageByType> {
        return this.batchIncrementUsages(actor, [
            { usageType, usageAmount, costOverride },
        ]);
    }

    /**
     * Record usages for one actor in a single write. An amount that is negative
     * or not finite counts as one unit, and a negative cost as 1, so a bad
     * caller is billed something rather than nothing; a zero amount or missing
     * type is skipped.
     */
    async batchIncrementUsages(
        actor: Actor,
        usages: UsageInput[],
    ): Promise<UsageByType> {
        return this.#incrementUsages(actor, usages);
    }

    /**
     * `rethrowUnrecorded` hands a batch none of which landed back to the
     * caller, which may retry it without counting anything twice. `month` is
     * the one the usage happened in, when that was before this call.
     */
    async #incrementUsages(
        actor: Actor,
        usages: UsageInput[],
        {
            rethrowUnrecorded = false,
            month,
        }: {
            rethrowUnrecorded?: boolean;
            month?: string;
        } = {},
    ): Promise<UsageByType> {
        try {
            if (!usages || usages.length === 0 || !actor)
                return { total: 0 } as UsageByType;
            if (isSystemActor(actor)) return { total: 0 } as UsageByType;

            const currentMonth = month ?? this.monthYearString();
            const byType: Record<
                string,
                { units: number; cost: number; count: number }
            > = {};
            let totalBatchCost = 0;
            let storageReserveCost = 0;

            for (const {
                usageType,
                usageAmount: usageAmountRaw,
                costOverride: costOverrideRaw,
                storageReserveCost: storageReserveCostRaw,
                count,
            } of usages) {
                const usageAmount =
                    !Number.isFinite(usageAmountRaw) || usageAmountRaw < 0
                        ? 1
                        : usageAmountRaw;
                const costOverride = !Number.isFinite(costOverrideRaw)
                    ? undefined
                    : (costOverrideRaw as number) < 0
                      ? 1
                      : costOverrideRaw;

                if (!usageAmount || !usageType) continue;

                if (costOverrideRaw && costOverrideRaw < 0) {
                    this.clients.alarm.create(
                        `metering unexpected negative cost access to: ${usageType}`,
                        `negative cost abuse vector! (${actorLabel(actor)})`,
                        {
                            userId: actor.user?.uuid,
                            username: actor.user?.username,
                            email: actor.user?.email,
                            appId: actor.effectiveApp?.uid,
                            usageType,
                            usageAmount,
                            costOverride,
                            costOverrideRaw,
                        },
                        'info',
                        { channel: 'billing' },
                    );
                }

                const totalCost = costOverride ?? 0;
                totalBatchCost += totalCost;
                storageReserveCost += storageReserveCostOf(
                    storageReserveCostRaw,
                    totalCost,
                );

                const escaped = String(usageType).replace(/\./g, PERIOD_ESCAPE);
                const byTypeEntry = byType[escaped] ?? {
                    units: 0,
                    cost: 0,
                    count: 0,
                };
                byTypeEntry.units += usageAmount;
                byTypeEntry.cost += totalCost;
                byTypeEntry.count += countOf(count);
                byType[escaped] = byTypeEntry;
            }

            // Every usage entry may be skipped (zero amount or missing type).
            if (Object.keys(byType).length === 0)
                return { total: 0 } as UsageByType;

            const appId = actor.effectiveApp?.uid || GLOBAL_APP_KEY;
            const userId = actor.user.uuid!;
            const actorUsageKey = `${METRICS_V2_PREFIX}:actor:${userId}:${currentMonth}`;

            const usageResultPromise = this.#writeShardedUsage({
                userId,
                appId,
                currentMonth,
                byType,
                appTotalCost: totalBatchCost,
                appCallCount: usages.reduce(
                    (sum, usage) => sum + countOf(usage.count),
                    0,
                ),
            });

            // The usage is already being recorded, so a failed balance read
            // must not skip settling it.
            let settleReadError: Error | null = null;
            const [usageResult, subscription, addonsRead] = await Promise.all([
                usageResultPromise,
                this.#actorSubscriptionWithStatus(actor),
                (async () => {
                    try {
                        return await this.#addonsForSettle(actor);
                    } catch (e) {
                        settleReadError = e as Error;
                        return undefined;
                    }
                })(),
            ]);
            const { policy: actorSubscription, provisionalUntil } =
                subscription;
            const actorAddons = addonsRead?.addons;

            let actorUsages: UsageByType;
            try {
                actorUsages = await this.exactUsageNearAllowance(
                    userId,
                    actorUsageKey,
                    usageResult,
                    actorSubscription.monthUsageAllowance,
                );
            } catch (e) {
                settleReadError ??= e as Error;
                actorUsages = usageResult.res as unknown as UsageByType;
            }

            // After a failed read only the allowance share is charged:
            // purchased credit is never drawn against an unread balance.
            const readAddons = settleReadError ? null : addonsRead;
            const forcingBefore = this.#isForcingExactReads(userId);
            const settled = await this.settleIncrementCharges(
                userId,
                actorUsageKey,
                actorUsages,
                actorSubscription,
                readAddons ?? null,
                totalBatchCost,
                storageReserveCost,
            );
            // Before any hold this usage stands for is released.
            await this.stores.creditHold.bump(userId);

            // What the allowance did not cover of this batch.
            const { overage } = settled;
            if (!readAddons) {
                this.#alarmSettleReadFailed(actor, settleReadError, overage);
            } else {
                this.maybeAlertOveruse({
                    actor,
                    userId,
                    actorUsages,
                    actorSubscription,
                    actorAddons,
                    settled,
                    incrementCost: totalBatchCost,
                    batchUsages: usages,
                });

                // `actorAddons` was read before this batch drew on it. Right
                // after a credits change it may predate that too, and counting
                // the draw could report credit that just landed as spent.
                // A settle that changed what is owed opened the window itself.
                const forcingExact =
                    forcingBefore ||
                    (settled.overdrawn === (actorAddons?.overdrawn || 0) &&
                        this.#isForcingExactReads(userId));
                this.rememberRemainingCredits(
                    userId,
                    settled.allowanceUsed,
                    settled.storageReserveUsed,
                    actorSubscription,
                    actorAddons && {
                        ...actorAddons,
                        consumedPurchaseCredits:
                            (actorAddons.consumedPurchaseCredits || 0) +
                            settled.repaid -
                            settled.paired +
                            (forcingExact ? 0 : settled.drawn),
                        // Moves with `allowanceUsed` and `repaid`.
                        overdrawn: settled.overdrawn,
                    },
                    provisionalUntil,
                );
            }

            const own = this.#withDetail(actorUsages, await usageResult.detail);
            const charged = await this.applyMonthlyCharges(
                actor,
                currentMonth,
                actorUsages,
            );
            // Where the call and a charge touched the same type, the charge's
            // running record is the newer one.
            return charged ? ({ ...own, ...charged } as UsageByType) : own;
        } catch (e) {
            if (rethrowUnrecorded && e instanceof UsageNotRecordedError)
                throw e;
            // Part of the usage may have landed before the failure.
            if (actor?.user?.uuid) {
                await this.stores.creditHold.bump(actor.user.uuid);
            }
            console.error('[metering] batchIncrementUsages failed', {
                actor,
                usages,
                error: e,
            });
            this.clients.alarm.create(
                `metering service error for user: ${actorLabel(actor)} app: ${actor.effectiveApp?.uid}`,
                (e as Error).message,
                {
                    userId: actor.user?.uuid,
                    username: actor.user?.username,
                    email: actor.user?.email,
                    appId: actor.effectiveApp?.uid,
                    error: e as Error,
                    actor,
                    batchUsages: usages,
                },
                'info',
                { channel: 'billing' },
            );
            return { total: 0 } as UsageByType;
        }
    }

    // -- Internals: write path -----------------------------------------

    /**
     * The actor's totals item stays scalar-only (just `total` here — the
     * allowance fields are settled separately), and every usage type's detail
     * goes through `#recordDetail`.
     */
    async #writeShardedUsage({
        userId,
        appId,
        currentMonth,
        byType,
        appTotalCost,
        appCallCount,
    }: {
        userId: string;
        appId: string;
        currentMonth: string;
        byType: Record<string, TypeAmounts>;
        appTotalCost: number;
        appCallCount: number;
    }): Promise<UsageWriteResult> {
        const monthKey = `${METRICS_V2_PREFIX}:actor:${userId}:${currentMonth}`;
        let totals: { res: RecursiveRecord<number>; exact: boolean };
        try {
            totals = await this.stores.meteringBuffer.incr({
                key: monthKey,
                pathAndAmountMap: { total: appTotalCost },
            });
        } catch (e) {
            if (e instanceof IncrNotAppliedError) {
                throw new UsageNotRecordedError(e.message, { cause: e });
            }
            throw e;
        }

        const detail = (async (): Promise<FlatUsageDetail> => {
            try {
                return await this.#recordDetail({
                    userId,
                    appId,
                    month: currentMonth,
                    byType,
                    knownPaths:
                        (totals.res as unknown as UsageByType).detailPaths ?? 0,
                    appTotalCost,
                    appCallCount,
                    includeAppAggregate:
                        MeteringService.TRACK_APP_AGGREGATE &&
                        appId !== GLOBAL_APP_KEY,
                });
            } catch (e) {
                // The total is already settled — a detail failure must never
                // take the billing decision that depends on it down too.
                console.warn(
                    `[metering] usage detail write failed for ${userId}: ${(e as Error).message}`,
                );
                return {};
            }
        })();

        return { res: totals.res, exact: totals.exact, detail };
    }

    /**
     * Writes one call's usage types into the actor's (and actor-app's)
     * hash-sharded detail items, plus the derived aggregates: the actor-app
     * totals item and the global and app aggregates — each just `{ total }`,
     * one `incrAux` apiece, since the call's whole cost is already summed in
     * `appTotalCost`.
     *
     * The actor's own shards are awaited — each independently, so one bad shard
     * doesn't cost the others — and never throw: a shard write that fails is
     * warned and dropped, since detail must never break billing. Everything
     * else here is fire-and-forget reporting.
     *
     * Returns the decoded per-type view of the shards this call actually
     * touched, for the caller's return value — not the actor's whole-month
     * breakdown, which would mean reading all `USAGE_DETAIL_SHARD_COUNT` shards
     * on every write.
     */
    async #recordDetail({
        userId,
        appId,
        month,
        byType,
        knownPaths,
        appTotalCost,
        appCallCount,
        includeAppAggregate,
    }: {
        userId: string;
        appId: string;
        month: string;
        byType: Record<string, TypeAmounts>;
        knownPaths: number;
        appTotalCost: number;
        appCallCount: number;
        includeAppAggregate: boolean;
    }): Promise<FlatUsageDetail> {
        const types = Object.keys(byType);
        const admitted =
            knownPaths + types.length <= MeteringService.USAGE_DETAIL_PATH_CAP
                ? byType
                : await this.#capDetailTypes(userId, month, byType, knownPaths);

        const byShard = new Map<number, Record<string, TypeAmounts>>();
        for (const [type, amounts] of Object.entries(admitted)) {
            const shard = detailShardOf(type);
            let shardTypes = byShard.get(shard);
            if (!shardTypes) byShard.set(shard, (shardTypes = {}));
            shardTypes[type] = amounts;
        }

        const decodedTouched: FlatUsageDetail = {};
        let newTypesCount = 0;

        await Promise.all(
            [...byShard.entries()].map(async ([shard, shardTypes]) => {
                const shardKey = `${METRICS_V2_PREFIX}:actor:${userId}:detail:${shard}:${month}`;
                const pathAndAmountMap = detailPathAndAmountMap(shardTypes);

                let result: RecursiveRecord<number>;
                try {
                    ({ res: result } = await this.stores.meteringBuffer.incr({
                        key: shardKey,
                        pathAndAmountMap,
                    }));
                } catch (e) {
                    console.warn(
                        `[metering] detail shard write failed for ${shardKey}: ${(e as Error).message}`,
                    );
                    return;
                }

                const decoded = decodeUsageDetail(result);
                for (const [type, amounts] of Object.entries(shardTypes)) {
                    const decodedType = decoded[type];
                    if (!decodedType) continue;
                    decodedTouched[type] = decodedType;
                    // New to the shard exactly when its resulting count is
                    // what this call just added — nothing was there before.
                    if (decodedType.count === amounts.count) newTypesCount++;
                }

                // A sibling prefix, not `app:<X>:detail:` — so a prefix
                // listing of `app:` (the app-totals items) never picks up a
                // detail shard.
                this.handleAuxPromise(
                    `actorAppDetail ${userId}/${appId}/${shard}`,
                    this.stores.meteringBuffer.incrAux({
                        key: `${METRICS_V2_PREFIX}:actor:${userId}:appdetail:${appId}:${shard}:${month}`,
                        pathAndAmountMap,
                    }),
                );
            }),
        );

        if (newTypesCount > 0) {
            this.handleAuxPromise(
                `detailPaths ${userId}`,
                this.stores.meteringBuffer.incrAux({
                    key: `${METRICS_V2_PREFIX}:actor:${userId}:${month}`,
                    pathAndAmountMap: { [DETAIL_PATH_COUNTER]: newTypesCount },
                }),
            );
        }

        this.handleAuxPromise(
            `actorAppTotal ${userId}/${appId}`,
            this.stores.meteringBuffer.incrAux({
                key: `${METRICS_V2_PREFIX}:actor:${userId}:app:${appId}:${month}`,
                pathAndAmountMap: { total: appTotalCost, count: appCallCount },
            }),
        );

        this.handleAuxPromise(
            `puterConsumption ${userId}/${appId}`,
            this.stores.meteringBuffer.incrAux({
                key: this.globalUsageKey(userId, appId, month),
                pathAndAmountMap: { total: appTotalCost },
            }),
        );
        if (includeAppAggregate) {
            this.handleAuxPromise(
                `appUsage ${appId}/${userId}`,
                this.stores.meteringBuffer.incrAux({
                    key: this.appUsageKey(appId, userId, month),
                    pathAndAmountMap: { total: appTotalCost },
                }),
            );
        }

        return decodedTouched;
    }

    /**
     * Which of this call's usage types are new to the actor's month, once
     * admitting all of them would cross `USAGE_DETAIL_PATH_CAP`: reads the
     * shards this call's types already live in, admits every type already known
     * plus as many new ones as the remaining budget allows, and folds whatever
     * is left into `other`.
     */
    async #capDetailTypes(
        userId: string,
        month: string,
        byType: Record<string, TypeAmounts>,
        knownPaths: number,
    ): Promise<Record<string, TypeAmounts>> {
        const types = Object.keys(byType);
        const shards = [...new Set(types.map((t) => detailShardOf(t)))];
        const shardKeys = shards.map(
            (shard) =>
                `${METRICS_V2_PREFIX}:actor:${userId}:detail:${shard}:${month}`,
        );

        let existingRecords: (unknown | null)[] = [];
        try {
            const { res } = await this.stores.meteringBuffer.get({
                key: shardKeys,
            });
            existingRecords = res as (unknown | null)[];
        } catch (e) {
            console.warn(
                `[metering] could not read shards to check the detail cap for ${userId}: ${(e as Error).message}`,
            );
        }

        const known = new Set<string>();
        for (const record of existingRecords) {
            for (const type of Object.keys(decodeUsageDetail(record)))
                known.add(type);
        }

        let remaining = Math.max(
            0,
            MeteringService.USAGE_DETAIL_PATH_CAP - knownPaths,
        );
        const admitted: Record<string, TypeAmounts> = {};
        let folded: TypeAmounts | null = null;

        for (const type of types) {
            const amounts = byType[type]!;
            if (known.has(type)) {
                admitted[type] = amounts;
                continue;
            }
            if (remaining > 0) {
                admitted[type] = amounts;
                remaining--;
                continue;
            }
            folded = folded
                ? {
                      units: folded.units + amounts.units,
                      cost: folded.cost + amounts.cost,
                      count: folded.count + amounts.count,
                  }
                : { ...amounts };
        }

        if (folded) {
            const existingOther = admitted[OTHER_USAGE_TYPE];
            admitted[OTHER_USAGE_TYPE] = existingOther
                ? {
                      units: existingOther.units + folded.units,
                      cost: existingOther.cost + folded.cost,
                      count: existingOther.count + folded.count,
                  }
                : folded;
        }

        return admitted;
    }

    /** Every detail shard key for an actor's month. */
    #actorDetailKeys(userId: string, month: string): string[] {
        return Array.from(
            { length: USAGE_DETAIL_SHARD_COUNT },
            (_, shard) =>
                `${METRICS_V2_PREFIX}:actor:${userId}:detail:${shard}:${month}`,
        );
    }

    /**
     * Every detail shard key for one of an actor's apps, for one month. A
     * sibling of the actor-app totals key's own prefix (`appdetail` rather than
     * `app:<X>:detail:`), so listing an actor's app totals never has to filter
     * shards back out.
     */
    #actorAppDetailKeys(
        userId: string,
        appId: string,
        month: string,
    ): string[] {
        return Array.from(
            { length: USAGE_DETAIL_SHARD_COUNT },
            (_, shard) =>
                `${METRICS_V2_PREFIX}:actor:${userId}:appdetail:${appId}:${shard}:${month}`,
        );
    }

    /**
     * A totals item plus its per-model breakdown, composed into one flat usage
     * view. `totals` is the scalar-only record already in hand (from the read
     * or a monthly charge); `null` — nothing recorded this month — skips the
     * shard read outright rather than asking for 100 empty items. `detailKeys`
     * and `cacheKey` let the actor level and an actor-app level share this.
     */
    async #composeShardedUsage(
        detailKeys: string[],
        cacheKey: string,
        totals: UsageByType | null,
    ): Promise<UsageByType> {
        if (!totals) return { total: 0 } as UsageByType;

        const summed = await this.stores.meteringBuffer.getSummed({
            keys: detailKeys,
            cacheKey,
            maxAgeMs: MeteringService.USAGE_DETAIL_CACHE_MS,
        });

        return {
            ...scalarsOf(totals),
            ...addUsageDetail(
                decodeUsageDetail(totals),
                decodeUsageDetail(summed),
            ),
        } as UsageByType;
    }

    /**
     * Record usage that nothing is about to decide on, to be written with the
     * same actor's other usage a few seconds later.
     *
     * For usage that arrives per HTTP request — response bytes, object-store
     * requests — this is the increment to reach for: each one costs a fraction
     * of a microcent, and collapsing a busy actor's requests into one write is
     * the difference between metering paying for itself and costing more than
     * it records. Returns nothing, because the running total it would return is
     * one this call has not applied yet; use `batchIncrementUsages` where the
     * answer gates what happens next.
     *
     * Units and cost are exact. Per-type `count` sums `UsageInput.count` where
     * the caller gives one, and is one per flush where it doesn't.
     *
     * The buffer holds at most `USAGE_BUFFER_LIMIT` buckets of new usage. Past
     * that the returned promise waits for a flush to make room; a caller that
     * must not hold memory meanwhile awaits it.
     */
    bufferIncrementUsages(actor: Actor, usages: UsageInput[]): Promise<void> {
        if (!usages?.length || !actor?.user?.uuid) return Promise.resolve();
        if (isSystemActor(actor)) return Promise.resolve();

        const amounts = new Map<string, BufferedAmount>();
        for (const {
            usageType,
            usageAmount,
            costOverride,
            storageReserveCost,
            count,
        } of usages) {
            if (!usageType) continue;
            if (!Number.isFinite(usageAmount) || usageAmount <= 0) continue;
            const cost =
                Number.isFinite(costOverride) && (costOverride as number) > 0
                    ? (costOverride as number)
                    : 0;
            addBufferedAmount(amounts, usageType, {
                units: usageAmount,
                cost,
                storageReserveCost: storageReserveCostOf(
                    storageReserveCost,
                    cost,
                ),
                ...(count !== undefined ? { count: countOf(count) } : {}),
            });
        }
        if (amounts.size === 0) return Promise.resolve();

        const bucket = { actor, month: this.monthYearString(), amounts };
        if (!this.#holdUsage(bucket)) return this.#holdWhenRoom(bucket);
        if (
            this.usageBuffer.size >= MeteringService.USAGE_BUFFER_LIMIT ||
            this.#bufferedIncrements >=
                MeteringService.USAGE_BUFFER_INCREMENT_LIMIT
        ) {
            void this.#flushQuietly();
        }
        return Promise.resolve();
    }

    /**
     * Merge into the buffer. False when the bucket is new and the buffer is
     * full, unless `requeue`: a bucket a flush took and could not write.
     */
    #holdUsage(
        { actor, month, amounts }: UsageBucket,
        requeue = false,
    ): boolean {
        const key = `${actor.user.uuid}:${actor.effectiveApp?.uid ?? GLOBAL_APP_KEY}:${month}`;
        let bucket = this.usageBuffer.get(key);
        if (!bucket) {
            if (
                !requeue &&
                this.usageBuffer.size >= MeteringService.USAGE_BUFFER_LIMIT
            ) {
                return false;
            }
            bucket = { actor, month, amounts: new Map() };
            this.usageBuffer.set(key, bucket);
        }
        for (const [usageType, amount] of amounts) {
            addBufferedAmount(bucket.amounts, usageType, amount);
            this.#bufferedIncrements += amount.count ?? 1;
        }
        return true;
    }

    /** Wait for flushes until the bucket fits. A flush empties the buffer. */
    async #holdWhenRoom(bucket: UsageBucket): Promise<void> {
        while (!this.#holdUsage(bucket)) await this.#flushQuietly();
    }

    async #flushQuietly(): Promise<void> {
        try {
            await this.flushBufferedUsages();
        } catch (e) {
            console.error('[metering] usage buffer flush failed', e);
        }
    }

    /**
     * Write everything buffered so far. Buckets are taken before the first
     * await so usage recorded while this runs lands in the next cycle instead
     * of being written twice. A bucket none of which landed goes back into the
     * buffer for the next cycle.
     *
     * Paced rather than fired at once: a cycle can hold a bucket for every
     * actor active in the window, and each one is several counter writes and a
     * read. Releasing all of them into the same tick is how a flush turns into
     * a latency spike for everything else sharing those connections.
     *
     * A call while a cycle runs joins it, and the next cycle starts as soon as
     * it ends rather than on the next tick.
     */
    flushBufferedUsages(): Promise<void> {
        if (this.usageFlushInFlight) {
            this.#flushAgain = true;
            return this.usageFlushInFlight;
        }
        if (this.usageBuffer.size === 0) return Promise.resolve();

        const buckets = [...this.usageBuffer.values()];
        this.usageBuffer.clear();
        this.#bufferedIncrements = 0;

        let kept = 0;
        this.usageFlushInFlight = runWithConcurrencyLimitSettled(
            buckets,
            MeteringService.USAGE_FLUSH_CONCURRENCY,
            async (bucket) => {
                try {
                    await this.#incrementUsages(
                        bucket.actor,
                        usagesOfBuffered(bucket.amounts),
                        { rethrowUnrecorded: true, month: bucket.month },
                    );
                } catch (e) {
                    if (!(e instanceof UsageNotRecordedError)) throw e;
                    kept++;
                    this.#holdUsage(bucket, true);
                }
            },
        )
            .then((): void => {
                if (kept > 0) {
                    console.warn(
                        `[metering] ${kept} usage bucket(s) not written, retrying next cycle`,
                    );
                }
            })
            .finally(() => {
                this.usageFlushInFlight = null;
                const again = this.#flushAgain;
                this.#flushAgain = false;
                if (again && this.usageBuffer.size > 0) {
                    void this.#flushQuietly();
                }
            });

        return this.usageFlushInFlight;
    }

    // -- Public API: read usage ---------------------------------------

    async getActorCurrentMonthUsageDetails(actor: Actor): Promise<{
        usage: UsageByType;
        appTotals: Record<string, AppTotals>;
    }> {
        if (!actor.user?.uuid)
            throw new HttpError(
                403,
                'Actor must be a user to get usage details',
                {
                    legacyCode: 'forbidden',
                },
            );

        const currentMonth = this.monthYearString();

        // An app sees its own usage only, never the rest of the account's.
        const appId = actor.effectiveApp?.uid;
        if (appId) {
            const [appUsage, appTotals] = await Promise.all([
                this.#readActorAppUsage(actor.user.uuid, appId, currentMonth),
                this.#actorAppTotals(actor.user.uuid, currentMonth),
            ]);
            return {
                usage: appUsage,
                appTotals: appTotals[appId]
                    ? { [appId]: appTotals[appId] }
                    : {},
            };
        }

        const userId = actor.user.uuid;
        const monthKey = `${METRICS_V2_PREFIX}:actor:${userId}:${currentMonth}`;

        const readUsage = async (): Promise<UsageByType> => {
            const { res } = await this.stores.meteringBuffer.get({
                key: monthKey,
            });
            const usage = res as UsageByType | null;

            // Reading the month is one of the two things that settles its
            // recurring charges.
            const charged = await this.applyMonthlyCharges(
                actor,
                currentMonth,
                usage,
            );
            return this.#composeShardedUsage(
                this.#actorDetailKeys(userId, currentMonth),
                monthKey,
                // `charged` already carries shard detail, which composing reads
                // again; keep only its scalars.
                charged
                    ? ({
                          ...(usage ?? {}),
                          ...scalarsOf(charged),
                      } as unknown as UsageByType)
                    : usage,
            );
        };

        const [resolvedUsage, appTotals] = await Promise.all([
            readUsage(),
            this.#actorAppTotals(userId, currentMonth),
        ]);

        return { usage: resolvedUsage, appTotals };
    }

    /** Cache slot for an actor-month's assembled app-totals listing. */
    #appTotalsCacheKey(userId: string, month: string): string {
        return `${METRICS_V2_PREFIX}:actor:${userId}:appTotals:${month}`;
    }

    /**
     * An actor's current-month per-app totals, from a prefix listing of their
     * app-totals keys (there is no single `:apps:` item any more) merged with
     * whatever is still buffered. Cached the same way a detail breakdown is —
     * see `USAGE_DETAIL_CACHE_MS` — and invalidated at the same call sites a
     * detail cache is.
     */
    async #actorAppTotals(
        userId: string,
        month: string,
    ): Promise<Record<string, AppTotals>> {
        return this.stores.meteringBuffer.getCached({
            cacheKey: this.#appTotalsCacheKey(userId, month),
            maxAgeMs: MeteringService.USAGE_DETAIL_CACHE_MS,
            compute: () => this.#listActorAppTotals(userId, month),
        });
    }

    /**
     * The listing `#actorAppTotals` caches: every `metering:v2:actor:<U>:app:`
     * key for this month, batch-read through the buffer so a not-yet-flushed
     * app is still counted. A brand-new app may still be missing for up to one
     * flush cycle if this runs just ahead of it — accepted staleness, same as a
     * detail breakdown's.
     */
    async #listActorAppTotals(
        userId: string,
        month: string,
    ): Promise<Record<string, AppTotals>> {
        const prefix = `${METRICS_V2_PREFIX}:actor:${userId}:app:`;
        const { res } = await this.stores.kv.list({
            as: 'keys',
            pattern: prefix,
            limit: MeteringService.APP_TOTALS_LIST_LIMIT,
            fetchUntilFull: true,
        });
        const page = res as { items: string[]; cursor?: string };
        if (page.cursor) {
            console.warn(
                `[metering] app-totals listing capped for ${userId}: ${page.items.length}+ apps`,
            );
        }

        const suffix = `:${month}`;
        const monthKeys = page.items.filter((key) => key.endsWith(suffix));
        if (monthKeys.length === 0) return {};

        const { res: values } = await this.stores.meteringBuffer.get({
            key: monthKeys,
            bypassBase: true,
        });
        const results: Record<string, AppTotals> = {};
        (values as (UsageByType | null)[]).forEach((value, i) => {
            if (!value) return;
            const key = monthKeys[i]!;
            // Strip the known prefix/suffix rather than splitting on `:` — an
            // app id doesn't contain one today, but this stays correct either
            // way.
            const appId = key.slice(prefix.length, key.length - suffix.length);
            results[appId] = {
                total: value.total || 0,
                count: (value as unknown as AppTotals).count || 0,
            };
        });
        return results;
    }

    async setActorCurrentMonthUsageTotal(
        actor: Actor,
        totalCost: number,
    ): Promise<UsageByType> {
        if (!actor.user?.uuid)
            throw new HttpError(
                403,
                'Actor must be a user to set usage details',
                {
                    legacyCode: 'forbidden',
                },
            );
        if (!Number.isFinite(totalCost) || totalCost < 0) {
            throw new HttpError(
                400,
                'Total cost must be a non-negative number',
                {
                    legacyCode: 'bad_request',
                },
            );
        }

        const normalizedTotal = Math.round(totalCost);
        const currentMonth = this.monthYearString();
        const userId = actor.user.uuid;
        const appId = actor.effectiveApp?.uid || GLOBAL_APP_KEY;
        const actorUsageKey = `${METRICS_V2_PREFIX}:actor:${userId}:${currentMonth}`;

        // Setting an absolute total is only meaningful against an exact
        // starting point, so this one reads through everything pending.
        const { res: current } = await this.stores.meteringBuffer.readExact({
            key: actorUsageKey,
        });
        const currentTotal = (current as UsageByType | null)?.total ?? 0;
        const delta = normalizedTotal - currentTotal;

        // The adjusted total is taken to be allowance-charged in full — the
        // knob's job is "this is what the month has cost the plan", and it
        // doubles as the repair for records whose split predates
        // `allowanceUsed`. Overshoot past the allowance is harmless: readers
        // clamp. The credit pool is deliberately untouched; admin moves it
        // through `updateAddonCredit`.
        const subscription = await this.getActorSubscription(actor);
        // A payoff of overdrawn spend is not part of the total, and stays.
        const usage = current as UsageByType | null;
        const allowanceUsedDelta =
            normalizedTotal -
            (MeteringService.allowanceUsedFrom(
                usage,
                subscription.monthUsageAllowance,
            ) -
                (usage ? MeteringService.overdraftSettledFrom(usage) : 0));

        // The record already reads as asked, so there is nothing to write — but
        // an adjustment is also how a cached view that has drifted from the
        // record gets repaired, and answering "already correct" from the record
        // while readers keep being told something else is how that drift
        // survives being corrected at all. Drop the view either way.
        await this.stores.meteringBuffer.forgetBase(actorUsageKey);

        if (delta === 0 && allowanceUsedDelta === 0) {
            this.invalidateActorCredits(userId);
            const resolved =
                (current as UsageByType) || ({ total: 0 } as UsageByType);
            // The totals record carries `detailPaths` bookkeeping that never
            // belongs in a caller-facing usage view.
            return scalarsOf(resolved) as unknown as UsageByType;
        }

        return this.#setShardedUsageTotal({
            userId,
            appId,
            currentMonth,
            actorUsageKey,
            delta,
            allowanceUsedDelta,
        });
    }

    /**
     * `setActorCurrentMonthUsageTotal`'s write: the delta lands on the totals
     * item (`total` and `allowanceUsed` together), and the adjustment itself
     * goes through the same detail pipeline as any other usage type, under
     * `manual_adjustment` — with no app-level aggregate, matching today's rule
     * for this write.
     */
    async #setShardedUsageTotal({
        userId,
        appId,
        currentMonth,
        actorUsageKey,
        delta,
        allowanceUsedDelta,
    }: {
        userId: string;
        appId: string;
        currentMonth: string;
        actorUsageKey: string;
        delta: number;
        allowanceUsedDelta: number;
    }): Promise<UsageByType> {
        const totals = (
            await this.stores.meteringBuffer.incr({
                key: actorUsageKey,
                pathAndAmountMap: {
                    total: delta,
                    allowanceUsed: allowanceUsedDelta,
                },
            })
        ).res as unknown as UsageByType;

        let detail: FlatUsageDetail = {};
        try {
            detail = await this.#recordDetail({
                userId,
                appId,
                month: currentMonth,
                byType: {
                    manual_adjustment: { units: delta, cost: delta, count: 1 },
                },
                knownPaths: totals.detailPaths ?? 0,
                appTotalCost: delta,
                appCallCount: 1,
                includeAppAggregate: false,
            });
        } catch (e) {
            // The correction is already settled — a detail failure must never
            // skip invalidating the cached credits it just changed.
            console.warn(
                `[metering] usage detail write failed for ${userId}: ${(e as Error).message}`,
            );
        }

        this.invalidateActorCredits(userId);
        await this.stores.creditHold.bump(userId);
        await Promise.all([
            this.stores.meteringBuffer.forgetSummed(actorUsageKey),
            this.stores.meteringBuffer.forgetSummed(
                `${METRICS_V2_PREFIX}:actor:${userId}:app:${appId}:${currentMonth}`,
            ),
            this.stores.meteringBuffer.forgetSummed(
                this.#appTotalsCacheKey(userId, currentMonth),
            ),
        ]);

        return {
            ...scalarsOf(totals),
            ...addUsageDetail(decodeUsageDetail(totals), detail),
        } as UsageByType;
    }

    async getActorCurrentMonthAppUsageDetails(
        actor: Actor,
        appId?: string,
    ): Promise<UsageByType> {
        if (!actor.user?.uuid)
            throw new HttpError(
                403,
                'Actor must be a user to get usage details',
                {
                    legacyCode: 'forbidden',
                },
            );

        const resolvedAppId =
            appId || actor.effectiveApp?.uid || GLOBAL_APP_KEY;

        const actorAppId = actor.effectiveApp?.uid;
        if (actorAppId && actorAppId !== resolvedAppId) {
            throw new HttpError(
                403,
                'Actor can only get usage details for their own app',
                { legacyCode: 'forbidden' },
            );
        }

        const currentMonth = this.monthYearString();
        return this.#readActorAppUsage(
            actor.user.uuid,
            resolvedAppId,
            currentMonth,
        );
    }

    /**
     * What an actor can commit to a new operation right now.
     *
     * Their balance less what other operations of theirs already have in flight
     * (see `reserveCredits`) — which is the number a spend decision turns on,
     * and is smaller than the balance whenever the actor has several requests
     * running at once. `getAllowedUsage` is the one to read for reporting a
     * balance; this one is for deciding on a spend.
     */
    async getRemainingUsage(actor: Actor): Promise<number> {
        const { balance, held } = await this.getUsageHeadroom(actor);
        return Math.max(0, balance - held);
    }

    /**
     * The two halves of `getRemainingUsage`, from the same reads: the balance,
     * and how much of it operations still running hold. For a decision that has
     * to tell spent from merely committed.
     */
    async getUsageHeadroom(
        actor: Actor,
        opts: { versioned?: boolean } = {},
    ): Promise<UsageHeadroom> {
        const userId = actor?.user?.uuid;
        // Read before the balance, so a write the balance misses bumps it.
        const version =
            opts.versioned && userId
                ? await this.stores.creditHold.version(userId)
                : undefined;
        const [{ remaining }, held] = await Promise.all([
            this.getAllowedUsage(actor),
            this.getOutstandingHolds(actor),
        ]);
        return {
            balance: remaining || 0,
            held,
            ...(version !== undefined ? { version } : {}),
        };
    }

    /**
     * Commit part of an actor's budget to an operation that is about to run.
     *
     * Usage is recorded when an operation finishes, so between starting and
     * finishing it is invisible to every other request that account makes —
     * they all read the same balance and are each told they can spend the whole
     * of it. What an account can actually overspend by is then bounded by its
     * concurrency limit rather than by its budget, which for an expensive model
     * is several times the allowance.
     *
     * A hold makes the in-flight spend visible for as long as it lasts. Take
     * one for what the operation could cost at worst, before the upstream call;
     * release it once the real usage has been recorded.
     *
     * Never throws, and a hold that couldn't be taken is a no-op handle: not
     * being able to reach the cache is our problem, and turning it into failed
     * requests for everyone spending money is worse than the overshoot it would
     * prevent.
     *
     * With `within`, the headroom the caller sized the operation from, the hold
     * is taken only if it still fits: null when another operation took the room
     * since that read, `'stale'` when the balance changed. Either way the
     * caller reads the headroom again and sizes the operation anew.
     */
    async reserveCredits(
        actor: Actor,
        amount: number,
        opts?: { ttlMs?: number },
    ): Promise<CreditHold>;
    async reserveCredits(
        actor: Actor,
        amount: number,
        opts: { ttlMs?: number; within: UsageHeadroom },
    ): Promise<CreditHold | 'stale' | null>;
    async reserveCredits(
        actor: Actor,
        amount: number,
        opts: { ttlMs?: number; within?: UsageHeadroom } = {},
    ): Promise<CreditHold | 'stale' | null> {
        const userId = actor?.user?.uuid;
        if (!userId || isSystemActor(actor) || !(amount > 0)) {
            return NO_CREDIT_HOLD;
        }

        if (opts.within) {
            const { balance, version, overdraft = 0 } = opts.within;
            const backed = (hold: CreditHold): CreditHold =>
                overdraft > 0
                    ? this.#backOverdraft(userId, overdraft, hold, opts.ttlMs)
                    : hold;
            // The cache couldn't answer the read either; the caller's own
            // check of the balance stands.
            if (version === null) return backed(NO_CREDIT_HOLD);
            const result = await this.stores.creditHold.reserve(
                userId,
                // Rounded down: the amount was sized to fit the headroom, and
                // rounding up could put it a unit past it.
                Math.max(1, Math.floor(amount)),
                balance + overdraft,
                version ?? '',
                opts.ttlMs,
            );
            if (result.outcome === 'accepted') {
                return backed(
                    this.#holdHandle(userId, result.member, opts.ttlMs),
                );
            }
            if (result.outcome === 'unavailable') {
                return backed(NO_CREDIT_HOLD);
            }
            return result.outcome === 'stale' ? 'stale' : null;
        }

        const member = await this.stores.creditHold.take(
            userId,
            amount,
            opts.ttlMs,
        );
        if (!member) return NO_CREDIT_HOLD;
        return this.#holdHandle(userId, member, opts.ttlMs);
    }

    /**
     * Commit part of an actor's budget only if it fits beside what their other
     * operations hold; null when it doesn't. The check and the hold are one
     * step in the cache, and a usage write or release that lands after the
     * balance read sends the reservation back to read it again. When the cache
     * can't answer, the balance alone decides and nothing is held. A listener
     * that tops the actor up at the moment of refusal, or lets them run below
     * zero, gets one more try. A try on an overdraft that another request took
     * first asks the listeners once more, from a read that includes its hold.
     */
    async reserveCreditsIfAffordable(
        actor: Actor,
        amount: number,
        opts: { ttlMs?: number } = {},
    ): Promise<CreditHold | null> {
        let result = await this.#reserveIfAffordable(actor, amount, opts);
        for (
            let ask = 1;
            ask <= MeteringService.RELIEF_ASKS && !result.hold;
            ask++
        ) {
            const { refilled, overdraft } = await creditRelief(
                this.clients.event,
                actor,
                result.balance === undefined
                    ? undefined
                    : {
                          balance: result.balance,
                          held: result.held ?? 0,
                          required: amount,
                      },
            );
            if (!refilled && !overdraft) return null;
            const next = await this.#reserveIfAffordable(actor, amount, {
                ...opts,
                overdraft,
            });
            if (next.hold || !overdraft) return next.hold;
            result = next;
        }
        return result.hold;
    }

    /** Times a fixed-price reservation asks listeners for relief. */
    private static readonly RELIEF_ASKS = 2;

    /**
     * `balance` and `held` are what a refused reservation read, where it read
     * them.
     */
    async #reserveIfAffordable(
        actor: Actor,
        amount: number,
        opts: { ttlMs?: number; overdraft?: number },
    ): Promise<{ hold: CreditHold | null; balance?: number; held?: number }> {
        const userId = actor?.user?.uuid;
        if (
            !userId ||
            isSystemActor(actor) ||
            !Number.isFinite(amount) ||
            !(amount > 0)
        ) {
            // Nothing to hold; the plain check decides, as it always has.
            return {
                hold: (await this.hasEnoughCredits(actor, amount))
                    ? NO_CREDIT_HOLD
                    : null,
            };
        }

        const overdraft = opts.overdraft ?? 0;
        const backed = (hold: CreditHold): CreditHold =>
            overdraft > 0
                ? this.#backOverdraft(userId, overdraft, hold, opts.ttlMs)
                : hold;
        for (let attempt = 1; ; attempt++) {
            const version = await this.stores.creditHold.version(userId);
            // Read after the version, so a write it misses bumps the version.
            const { remaining } = await this.getAllowedUsage(actor, {
                exact: true,
            });
            const balance = remaining || 0;
            const budget = balance + overdraft;
            const result =
                version === null
                    ? ({ outcome: 'unavailable' } as const)
                    : await this.stores.creditHold.reserve(
                          userId,
                          amount,
                          budget,
                          version,
                          opts.ttlMs,
                      );
            switch (result.outcome) {
                case 'accepted':
                    return {
                        hold: backed(
                            this.#holdHandle(userId, result.member, opts.ttlMs),
                        ),
                    };
                case 'insufficient':
                    return { hold: null, balance, held: result.held };
                case 'unavailable':
                    return budget >= amount
                        ? { hold: backed(NO_CREDIT_HOLD) }
                        : { hold: null, balance };
                case 'stale':
                    break;
            }
            // A balance that never holds still long enough to read is refused
            // rather than checked against a read that may be out of date.
            if (attempt >= MeteringService.RESERVE_ATTEMPTS) {
                console.warn(
                    `[metering] credit reservation refused for ${userId}: balance kept changing`,
                );
                return { hold: null };
            }
            await new Promise((resolve) =>
                setTimeout(
                    resolve,
                    Math.random() *
                        MeteringService.RESERVE_BACKOFF_MS *
                        attempt,
                ),
            );
        }
    }

    /** Reservations tried while the balance keeps changing under them. */
    private static readonly RESERVE_ATTEMPTS = 5;
    /** Upper bound of the randomized wait before each retry, times the attempt. */
    private static readonly RESERVE_BACKOFF_MS = 20;

    #holdHandle(userId: string, member: string, ttlMs?: number): CreditHold {
        let released = false;
        return {
            release: async () => {
                if (released) return;
                released = true;
                await this.stores.creditHold.release(userId, member);
            },
            extend: async () => {
                if (released) return;
                await this.stores.creditHold.refresh(userId, member, ttlMs);
            },
        };
    }

    /**
     * `hold`, marking the actor as running on an overdraft of `limit` until it
     * is released. Usage that settles on this node meanwhile may be recorded as
     * owed; see `settleIncrementCharges`.
     */
    #backOverdraft(
        userId: string,
        limit: number,
        hold: CreditHold,
        ttlMs: number = DEFAULT_HOLD_TTL_MS,
    ): CreditHold {
        const id = Symbol();
        // Also puts back an entry that lapsed and was pruned.
        const mark = () => {
            const backing =
                this.#overdraftBacked.get(userId) ??
                new Map<symbol, { limit: number; expiresAt: number }>();
            backing.set(id, { limit, expiresAt: Date.now() + ttlMs });
            this.#overdraftBacked.set(userId, backing);
        };
        mark();
        let released = false;
        return {
            release: async () => {
                if (!released) {
                    released = true;
                    const backing = this.#overdraftBacked.get(userId);
                    backing?.delete(id);
                    if (backing?.size === 0) {
                        this.#overdraftBacked.delete(userId);
                    }
                }
                await hold.release();
            },
            extend: async () => {
                if (released) return;
                mark();
                await hold.extend?.();
            },
        };
    }

    /** The largest overdraft a live hold of the actor's was admitted on. */
    #liveOverdraft(userId: string): number {
        const backing = this.#overdraftBacked.get(userId);
        if (!backing) return 0;
        const now = Date.now();
        let limit = 0;
        for (const [id, held] of backing) {
            if (held.expiresAt <= now) backing.delete(id);
            else limit = Math.max(limit, held.limit);
        }
        if (backing.size === 0) this.#overdraftBacked.delete(userId);
        return limit;
    }

    /** Budget this actor has committed to requests that are still running. */
    async getOutstandingHolds(actor: Actor): Promise<number> {
        const userId = actor?.user?.uuid;
        if (!userId || isSystemActor(actor)) return 0;
        return this.stores.creditHold.outstanding(userId);
    }

    /**
     * `exact` reads purchased credit consistently, for a spend decision that
     * has to see the consumption a write just recorded. A cached record with no
     * credit left still answers: it can only understate the balance.
     */
    async getAllowedUsage(
        actor: Actor,
        { exact = false }: { exact?: boolean } = {},
    ): Promise<{
        remaining: number;
        monthUsageAllowance: number;
        addons: UsageAddons;
    }> {
        const [userSubscription, { addons }, totals] = await Promise.all([
            this.getActorSubscription(actor),
            this.#addonsForSettle(actor, { consistentRead: exact }),
            this.currentMonthTotals(actor),
        ]);

        return {
            remaining: MeteringService.remainingFrom(
                MeteringService.allowanceUsedFrom(
                    totals,
                    userSubscription.monthUsageAllowance,
                ),
                userSubscription.monthUsageAllowance,
                addons,
            ),
            monthUsageAllowance: userSubscription.monthUsageAllowance,
            addons,
        };
    }

    /**
     * The actor's month record, with any monthly charge this read settled —
     * what `getAllowedUsage` and `#refreshCredits` need, without the
     * shard/app-total reads `getActorCurrentMonthUsageDetails` also does. Never
     * returned to a caller: it carries `storageReserveUsed`.
     */
    private async currentMonthTotals(actor: Actor): Promise<UsageByType> {
        const userId = actor.user?.uuid;
        if (!userId)
            throw new HttpError(
                403,
                'Actor must be a user to get usage details',
                { legacyCode: 'forbidden' },
            );

        const currentMonth = this.monthYearString();
        const key = `${METRICS_V2_PREFIX}:actor:${userId}:${currentMonth}`;
        const { res } = await this.stores.meteringBuffer.get({ key });
        const totals = res as UsageByType | null;
        const charged = await this.applyMonthlyCharges(
            actor,
            currentMonth,
            totals,
        );
        return charged
            ? ({ ...totals, ...charged } as UsageByType)
            : (totals ?? ({ total: 0 } as UsageByType));
    }

    /**
     * How much of this month's spend was charged to the subscription allowance.
     * Records from before `allowanceUsed` was tracked fall back to the
     * pre-split reading — everything counted against the allowance, capped at
     * it — which is also what keeps balances unchanged across the deploy that
     * introduced the field.
     *
     * Allowance-charged spend is a subset of spend, so the stored value is
     * never trusted past the month's total: the split is bookkeeping over the
     * total, and a stored value exceeding it is corrupt (a write raced or
     * repeated). Clamping here makes such a record cost the user at most their
     * real spend rather than however large the corrupt value grew.
     */
    private static allowanceUsedFrom(
        usage: UsageByType | null | undefined,
        monthUsageAllowance: number,
    ): number {
        if (!usage) return 0;
        const total = usage.total || 0;
        return (
            Math.min(
                usage.allowanceUsed ??
                    Math.min(total, Math.max(0, monthUsageAllowance || 0)),
                total,
            ) + MeteringService.overdraftSettledFrom(usage)
        );
    }

    /**
     * Overdrawn spend this month's allowance paid off. Not counted in
     * `allowanceUsed`, so it sits outside the clamp to the month's total.
     */
    private static overdraftSettledFrom(usage: UsageByType): number {
        return Math.max(0, usage.overdraftSettled || 0);
    }

    /** This month's spend the storage reserve covered. */
    private static storageReserveUsedFrom(usage: UsageByType): number {
        return Math.max(0, usage.storageReserveUsed || 0);
    }

    /**
     * `allowanceUsedFrom`, but measured before `incrementCost` — the increment
     * a caller is about to settle, which is already folded into `usage.total`
     * but not yet into `usage.allowanceUsed`. Same fallback and corrupt-value
     * clamp, applied to the total as it stood a moment earlier.
     */
    private static allowanceUsedBefore(
        usage: UsageByType | null | undefined,
        monthUsageAllowance: number,
        incrementCost: number,
    ): number {
        if (!usage) return 0;
        const totalBefore = Math.max(0, (usage.total || 0) - incrementCost);
        return (
            Math.min(
                usage.allowanceUsed ??
                    Math.min(
                        totalBefore,
                        Math.max(0, monthUsageAllowance || 0),
                    ),
                totalBefore,
            ) + MeteringService.overdraftSettledFrom(usage)
        );
    }

    /** Nothing to run out of, unless the plan says it grants nothing. */
    static isUnmetered(policy: SubscriptionPolicy): boolean {
        return !policy.noAllowance && !(policy.monthUsageAllowance > 0);
    }

    /**
     * What KV and file operations may spend past allowance and credit this
     * month: a share of the free plan's allowance, the same on every metered
     * plan that grants one.
     */
    #storageReserveFor(policy: SubscriptionPolicy): number {
        if (MeteringService.isUnmetered(policy) || policy.noAllowance) return 0;
        this.#storageReserveSize ??= Math.floor(
            this.getRegisteredPolicy(DEFAULT_FREE_SUBSCRIPTION)!
                .monthUsageAllowance * storageReserveShare(this.config),
        );
        return this.#storageReserveSize;
    }

    /**
     * What's left of an actor's budget: what remains of the monthly allowance
     * plus what remains of the lifetime credit pool, less what they owe.
     *
     * The pools are independent and each spend lands in exactly one of them
     * (allowance first — see `settleIncrementCharges`), so this is a plain sum.
     * `allowanceUsed` rather than the month total is what the allowance is
     * netted against: the total also contains credit-charged overage, which
     * must not bill the allowance too — visibly so when a plan change raises
     * the allowance mid-month.
     *
     * Negative for an actor who owes more than both pools hold. `overdrawn` is
     * signed, and not clamped here; see `UsageAddons.overdrawn`.
     */
    private static remainingFrom(
        allowanceUsed: number,
        monthUsageAllowance: number,
        addons: UsageAddons | null | undefined,
    ): number {
        const remainingAllowance = Math.max(
            0,
            (monthUsageAllowance || 0) - (allowanceUsed || 0),
        );
        const { unspent, refund, owed } =
            MeteringService.creditBalanceFrom(addons);
        return remainingAllowance + unspent + refund - owed;
    }

    /**
     * Purchased credit left, credit from `overdrawn` below zero, and what is
     * owed. A payoff that runs more than once drives `overdrawn` below zero and
     * consumption past purchased credit by the same amount; `paired` is that
     * amount, which cancels out rather than counting as either.
     */
    private static creditBalanceFrom(addons: UsageAddons | null | undefined): {
        unspent: number;
        refund: number;
        owed: number;
        paired: number;
    } {
        const credit =
            (addons?.purchasedCredits || 0) -
            (addons?.consumedPurchaseCredits || 0);
        const overdrawn = addons?.overdrawn || 0;
        const paired = Math.min(Math.max(0, -credit), Math.max(0, -overdrawn));
        return {
            unspent: Math.max(0, credit),
            refund: Math.max(0, -overdrawn) - paired,
            owed: Math.max(0, overdrawn),
            paired,
        };
    }

    async hasEnoughCredits(actor: Actor, amount: number): Promise<boolean> {
        return (await this.getRemainingUsage(actor)) >= amount;
    }

    /**
     * Whether the actor has any budget left, answered from a short-lived cache.
     *
     * For gating an operation whose own cost is a rounding error — a file read,
     * a KV call — where what matters is whether the account has anything left
     * at all, not how much. `hasEnoughCredits` is the one to use when the
     * amount matters (an inference call, an email) and is worth two store reads
     * to get right; this one is for surfaces where those reads would cost more
     * than the operation they gate.
     *
     * Never throws: a metering failure resolves to `true`. Not being able to
     * read a balance is our problem, and the alternative is a storage outage
     * that presents as every account being out of credit.
     */
    async hasAnyUsageCached(actor: Actor): Promise<boolean> {
        return (await this.creditStateCached(actor)).hasCredits;
    }

    /**
     * `hasAnyUsageCached`, plus whether the storage reserve has some left for
     * an actor without credits. Only the KV and file gates admit on the
     * reserve. Never throws; an actor without a user has credits.
     */
    async creditStateCached(
        actor: Actor,
    ): Promise<{ hasCredits: boolean; hasStorageReserve: boolean }> {
        const uuid = actor?.user?.uuid;
        if (!uuid) return { hasCredits: true, hasStorageReserve: false };

        const now = Date.now();
        const cached = this.creditCache.get(uuid);
        if (cached) {
            // Stale: answer with what we have and replace it behind the
            // request. Waiting on the refresh would put the store read this
            // cache exists to avoid back on the hot path, once per window per
            // actor, for an answer that is about to be one increment out of
            // date either way.
            if (cached.expiresAt <= now) {
                void this.#refreshCreditsOnce(actor, uuid);
            }
            return {
                hasCredits: cached.hasCredits,
                hasStorageReserve: cached.hasStorageReserve,
            };
        }

        await this.#refreshCreditsOnce(actor, uuid);
        const fresh = this.creditCache.get(uuid);
        return {
            hasCredits: fresh?.hasCredits ?? true,
            hasStorageReserve: fresh?.hasStorageReserve ?? false,
        };
    }

    /**
     * `#refreshCredits`, with the one already running for this actor reused
     * instead of started again. Never rejects, so the stale path can drop the
     * promise on the floor.
     */
    #refreshCreditsOnce(actor: Actor, uuid: string): Promise<void> {
        const existing = this.creditRefreshes.get(uuid);
        if (existing) return existing;

        const refresh = this.#refreshCredits(actor).finally(() => {
            this.creditRefreshes.delete(uuid);
        });
        this.creditRefreshes.set(uuid, refresh);
        return refresh;
    }

    /**
     * Drop the cached budget answer for an actor, everywhere. Call after
     * anything that adds to what they may spend — a credit purchase, an admin
     * grant — so it applies now rather than at the end of the cache window.
     */
    invalidateActorCredits(
        userUuid: string,
        { rearm = true }: { rearm?: boolean } = {},
    ): void {
        this.#dropCachedCredits(userUuid, rearm);
        this.clients.event.emit(
            'outer.pubsub.metering.credits-changed',
            { userUuid, ...(rearm ? {} : { rearm }) },
            {},
        );
    }

    /**
     * Local-only drop. The announcement path is `invalidateActorCredits`.
     * `rearm` is false for a change that added nothing to spend.
     */
    #dropCachedCredits(userUuid: string, rearm = true): void {
        this.creditCache.delete(userUuid);
        this.#spentAddons.delete(userUuid);
        this.#spentAddonsDrops++;
        // Added capacity re-arms the alert: the next exhaustion is news again.
        if (rearm && this.creditAlertState.has(userUuid))
            this.creditAlertState.set(userUuid, 'rearmed');
    }

    /**
     * Start (or extend) this actor's force-exact window; see
     * `#forceExactUntil`.
     */
    #rememberForceExact(userUuid: string): void {
        this.#forceExactUntil.set(
            userUuid,
            Date.now() + MeteringService.FORCE_EXACT_READ_MS,
        );
    }

    #isForcingExactReads(userUuid: string): boolean {
        const until = this.#forceExactUntil.get(userUuid);
        return until !== undefined && until > Date.now();
    }

    async #refreshCredits(actor: Actor): Promise<void> {
        const uuid = actor.user?.uuid;
        if (!uuid) return;
        try {
            const { policy: subscription, provisionalUntil } =
                await this.#actorSubscriptionWithStatus(actor);
            // Nothing to run out of, so no reason to pay for the reads below.
            if (MeteringService.isUnmetered(subscription)) {
                this.rememberHasCredits(uuid, true, false, provisionalUntil);
                return;
            }
            const [{ addons }, totals] = await Promise.all([
                this.#addonsForSettle(actor),
                this.currentMonthTotals(actor),
            ]);
            this.rememberRemainingCredits(
                uuid,
                MeteringService.allowanceUsedFrom(
                    totals,
                    subscription.monthUsageAllowance,
                ),
                MeteringService.storageReserveUsedFrom(totals),
                subscription,
                addons,
                provisionalUntil,
            );
        } catch (e) {
            // Fail open briefly instead of replaying a stale answer, or
            // blocking every request on the failing store.
            const stale = this.creditCache.get(uuid);
            if (!stale || stale.expiresAt <= Date.now()) {
                this.creditCache.set(uuid, {
                    hasCredits: true,
                    hasStorageReserve: false,
                    expiresAt:
                        Date.now() +
                        MeteringService.SUBSCRIPTION_FALLBACK_CACHE_MS,
                });
            }
            console.warn(
                `[metering] credit refresh failed for ${uuid}: ${(e as Error).message}`,
            );
        }
    }

    /**
     * Record what an increment already knows about an actor's balance.
     *
     * Every increment reads the month's total and resolves the subscription and
     * addons to price and alarm on the usage, so the answer this cache holds
     * falls out of work that has already happened. That is what keeps the gated
     * surfaces free of reads of their own: an active actor's entry is refreshed
     * by their own usage settling, and the cache window only has to cover an
     * actor who has gone quiet.
     */
    private rememberRemainingCredits(
        userId: string,
        allowanceUsed: number,
        storageReserveUsed: number,
        subscription: SubscriptionPolicy,
        addons: UsageAddons | null | undefined,
        provisionalUntil: number | undefined,
    ): void {
        if (MeteringService.isUnmetered(subscription)) {
            this.rememberHasCredits(userId, true, false, provisionalUntil);
            return;
        }
        const { monthUsageAllowance } = subscription;
        const remaining = MeteringService.remainingFrom(
            allowanceUsed,
            monthUsageAllowance,
            addons,
        );
        this.rememberHasCredits(
            userId,
            remaining > 0,
            storageReserveUsed < this.#storageReserveFor(subscription),
            provisionalUntil,
        );
        // A provisional plan may not be this actor's; don't alert on it.
        if (provisionalUntil !== undefined) return;
        this.#noteCreditState(
            userId,
            remaining,
            allowanceUsed,
            monthUsageAllowance,
            addons,
        );
        try {
            this.clients.event.emit(
                'metering.balance',
                {
                    userUuid: userId,
                    remaining,
                    subscriptionId: subscription.id,
                },
                {},
            );
        } catch (e) {
            console.warn('[metering] balance emit failed:', e);
        }
    }

    /** Transitions only: a blocked actor retries, and every retry lands here. */
    #noteCreditState(
        userUuid: string,
        remaining: number,
        allowanceUsed: number,
        monthUsageAllowance: number,
        addons: UsageAddons | null | undefined,
    ): void {
        // Purchased credits are spendable, so the allowance alone warns early.
        const capacity =
            (monthUsageAllowance || 0) + (addons?.purchasedCredits || 0);
        // No budget, and none seen before: there is no crossing to announce.
        if (!(capacity > 0) && !this.creditAlertState.has(userUuid)) return;
        const state =
            remaining <= 0
                ? 'exhausted'
                : remaining <=
                    capacity * (1 - MeteringService.NEAR_LIMIT_FRACTION)
                  ? 'near-limit'
                  : 'ok';

        if (this.creditAlertState.get(userUuid) === state) return;
        this.creditAlertState.set(userUuid, state);
        if (state === 'ok') return;

        try {
            this.clients.event.emit(
                'metering.credit-state',
                {
                    user_uuid: userUuid,
                    state,
                    allowance_used: allowanceUsed,
                    month_usage_allowance: monthUsageAllowance,
                },
                {},
            );
        } catch (e) {
            console.warn('[metering] credit-state emit failed:', e);
        }
    }

    /**
     * `provisionalUntil` is an absolute cap, so repeated writes inside a
     * provisional window can't extend the entry.
     */
    private rememberHasCredits(
        userId: string,
        hasCredits: boolean,
        hasStorageReserve: boolean,
        provisionalUntil: number | undefined,
    ): void {
        const expiresAt = Math.min(
            Date.now() + MeteringService.CREDIT_CACHE_MS,
            provisionalUntil ?? Number.POSITIVE_INFINITY,
        );
        const existing = this.creditCache.get(userId);
        if (existing) {
            existing.hasCredits = hasCredits;
            existing.hasStorageReserve = hasStorageReserve;
            existing.expiresAt = expiresAt;
            return;
        }
        this.creditCache.set(userId, {
            hasCredits,
            hasStorageReserve,
            expiresAt,
        });
    }

    /**
     * Drop the cached subscription for an actor. Call after anything that
     * changes which policy they resolve to (a purchase landing, a cancellation,
     * an admin edit) so the new plan applies immediately rather than at the end
     * of the cache window.
     *
     * Announced as well as applied. Only one node handles the write that
     * changed the plan, but every node has its own cache, so dropping locally
     * fixes the tier for one node and leaves the rest serving the old one until
     * their entries expire. The event goes out on the `outer.pubsub.*` channel,
     * which reaches sibling nodes and peer clusters alike — a user who upgrades
     * shouldn't get their old limits back by being routed elsewhere.
     */
    invalidateActorSubscription(userUuid: string): void {
        this.#dropCachedSubscription(userUuid);
        this.clients.event.emit(
            'outer.pubsub.metering.subscription-changed',
            { userUuid },
            {},
        );
    }

    /** Local-only drop. The announcement path is `invalidateActorSubscription`. */
    #dropCachedSubscription(userUuid: string): void {
        this.subscriptionCache.delete(userUuid);
        this.#subscriptionDrops++;
    }

    async getActorSubscription(actor: Actor): Promise<SubscriptionPolicy> {
        return (await this.#actorSubscriptionWithStatus(actor)).policy;
    }

    /** The plan, whether it is paid, and whether the answer is provisional. */
    async getActorSubscriptionStatus(
        actor: Actor,
    ): Promise<ActorSubscriptionStatus> {
        const { policy, fromDefault, unregistered, provisionalUntil } =
            await this.#actorSubscriptionWithStatus(actor);
        // A deployment that turned unlimited on means it.
        const paid =
            policy.id === UNLIMITED_SUBSCRIPTION ||
            (!fromDefault && !isFreeSubscription(policy.id));
        return {
            policy,
            paid,
            provisional: provisionalUntil !== undefined,
            unregistered,
        };
    }

    /**
     * `provisionalUntil` is set when the answer may not be this actor's plan
     * (failed lookup, or an actor missing its email or numeric id). Clean
     * answers need no cap because plan changes drop both caches.
     */
    async #actorSubscriptionWithStatus(actor: Actor): Promise<{
        policy: SubscriptionPolicy;
        provisionalUntil?: number;
        fromDefault: boolean;
        unregistered: boolean;
    }> {
        if (!actor.user?.uuid)
            throw new HttpError(403, 'Actor must be a user to get policy', {
                legacyCode: 'forbidden',
            });

        const uuid = actor.user.uuid;
        const now = Date.now();
        const cached = this.subscriptionCache.get(uuid);
        if (cached && cached.expiresAt > now)
            return {
                policy: cached.policy,
                fromDefault: cached.fromDefault,
                unregistered: cached.unregistered,
                provisionalUntil: cached.lookupFailed
                    ? cached.expiresAt
                    : undefined,
            };

        const drops = this.#subscriptionDrops;
        const resolved = await this.#resolveActorSubscription(actor);

        // Missing the email or numeric id some resolvers key on, so the answer
        // may not be this account's plan. `email: null` (a temp user) caches.
        if (
            actor.user.email === undefined ||
            typeof actor.user.id !== 'number'
        ) {
            return {
                policy: resolved.policy,
                fromDefault: resolved.fromDefault,
                unregistered: resolved.unregistered,
                provisionalUntil:
                    now + MeteringService.SUBSCRIPTION_FALLBACK_CACHE_MS,
            };
        }

        // A concurrent miss may have cached a clean answer meanwhile; keep it.
        const stillFresh = this.subscriptionCache.get(uuid);
        const readAgainSoon =
            resolved.lookupFailed || resolved.minimumsUnknown === true;
        if (
            readAgainSoon &&
            stillFresh &&
            stillFresh.expiresAt > now &&
            !stillFresh.lookupFailed
        ) {
            return {
                policy: stillFresh.policy,
                fromDefault: stillFresh.fromDefault,
                unregistered: stillFresh.unregistered,
            };
        }

        const expiresAt =
            now +
            (readAgainSoon
                ? MeteringService.SUBSCRIPTION_FALLBACK_CACHE_MS
                : MeteringService.SUBSCRIPTION_CACHE_MS);
        // A lookup that overlapped an invalidation may have read the old plan.
        if (drops === this.#subscriptionDrops) {
            this.subscriptionCache.set(uuid, {
                policy: resolved.policy,
                lookupFailed: resolved.lookupFailed,
                fromDefault: resolved.fromDefault,
                unregistered: resolved.unregistered,
                expiresAt,
            });
        }
        return {
            policy: resolved.policy,
            fromDefault: resolved.fromDefault,
            unregistered: resolved.unregistered,
            provisionalUntil: resolved.lookupFailed ? expiresAt : undefined,
        };
    }

    /**
     * `lookupFailed`: the applied side failed, or the allowance read did.
     * `minimumsUnknown`: the plan is right, but a failed default may have
     * raised its amounts.
     */
    async #resolveActorSubscription(actor: Actor): Promise<{
        policy: SubscriptionPolicy;
        lookupFailed: boolean;
        minimumsUnknown?: boolean;
        fromDefault: boolean;
        unregistered: boolean;
    }> {
        const fallbackDefault = this.config.unlimitedMetering
            ? UNLIMITED_SUBSCRIPTION
            : actor.user?.email
              ? DEFAULT_FREE_SUBSCRIPTION
              : DEFAULT_TEMP_SUBSCRIPTION;

        // Both lists start together; each is still read in its own order.
        const pendingDefaults = this.#startResolvers(
            this.defaultSubscriptionResolvers.map((entry) => entry.fn),
            actor,
        );
        const pendingUser = this.#startResolvers(
            this.subscriptionResolvers,
            actor,
        );
        const defaults = await this.firstResolver(pendingDefaults);
        const resolvedDefault = defaults.id || fallbackDefault;
        const user = await this.firstResolver(pendingUser);
        const resolvedUser = user.id || resolvedDefault;

        const availablePolicies: SubscriptionPolicy[] = [
            ...this.extraPolicies,
            ...SUB_POLICIES,
            // The policy, not the id: this list is searched by `id`, so putting
            // the bare string in it resolved nothing and left a deployment that
            // asked for unlimited metering with no policy at all.
            ...(this.config.unlimitedMetering ? [LOCAL_UNLIMITED_USER] : []),
        ] as SubscriptionPolicy[];
        // A resolver can name a policy nobody registered — an extension that
        // failed to load, a plan renamed on one side only. Falling through to
        // the built-in free policy keeps callers holding a real policy: the
        // alternative is `undefined` reaching every reader of `.id` and
        // `.monthUsageAllowance` as a 500 rather than a downgrade.
        const explicit = availablePolicies.find((p) => p.id === resolvedUser);
        const policy =
            explicit ??
            availablePolicies.find((p) => p.id === resolvedDefault) ??
            availablePolicies.find((p) => p.id === fallbackDefault);
        // Of the policy that applied, not the id that was asked for.
        const fromDefault = !user.id || !explicit;
        const unregistered = Boolean(user.id) && !explicit;
        // A default's failure says nothing about an explicit plan that won.
        const resolverFailed = user.failed || (fromDefault && defaults.failed);
        if (policy) {
            const withAllowance = await this.#withMonthAllowance(
                actor.user.uuid!,
                policy,
            );
            return {
                policy: MeteringService.#withMinimums(
                    withAllowance.policy,
                    defaults.atLeast,
                ),
                lookupFailed: resolverFailed || withAllowance.failed,
                minimumsUnknown: defaults.failed,
                fromDefault,
                unregistered,
            };
        }
        console.warn(
            `[metering] no registered policy for '${resolvedUser}' or` +
                ` '${resolvedDefault}' — falling back to` +
                ` '${REGISTERED_USER_FREE.id}'`,
        );
        return {
            policy: REGISTERED_USER_FREE as SubscriptionPolicy,
            lookupFailed: resolverFailed,
            fromDefault,
            unregistered,
        };
    }

    /** A plan that grants nothing or never runs out is left as it is. */
    static #withMinimums(
        policy: SubscriptionPolicy,
        atLeast: SubscriptionMinimums | undefined,
    ): SubscriptionPolicy {
        if (!atLeast || policy.noAllowance) return policy;
        return {
            ...policy,
            atLeast,
            ...(MeteringService.isUnmetered(policy)
                ? {}
                : {
                      monthUsageAllowance: Math.max(
                          policy.monthUsageAllowance,
                          atLeast.monthUsageAllowance ?? 0,
                      ),
                  }),
        } as SubscriptionPolicy;
    }

    /**
     * `policy` with the month's allowance override applied, if one is set for
     * it (see `setMonthAllowance`). Free and unmetered policies never carry
     * one, so they skip the read. `failed` when the read threw.
     */
    async #withMonthAllowance(
        userUuid: string,
        policy: SubscriptionPolicy,
        month: string = this.monthYearString(),
    ): Promise<{ policy: SubscriptionPolicy; failed: boolean }> {
        if (!MeteringService.takesMonthAllowance(policy)) {
            return { policy, failed: false };
        }
        try {
            const allowance = await this.#readMonthAllowance(
                userUuid,
                policy.id,
                month,
            );
            return {
                policy:
                    allowance === null
                        ? policy
                        : ({
                              ...policy,
                              monthUsageAllowance: allowance,
                          } as SubscriptionPolicy),
                failed: false,
            };
        } catch (e) {
            // The policy's own allowance is what applied before any override.
            console.warn(
                `[metering] month allowance read failed for ${userUuid}: ${(e as Error).message}`,
            );
            return { policy, failed: true };
        }
    }

    /** Free, unlimited and allowance-less plans never take a month override. */
    private static takesMonthAllowance(
        policy: Pick<SubscriptionPolicy, 'id' | 'monthUsageAllowance'>,
    ): boolean {
        return (
            !isFreeSubscription(policy.id) &&
            policy.id !== UNLIMITED_SUBSCRIPTION &&
            policy.monthUsageAllowance > 0
        );
    }

    #monthAllowanceKey(
        userUuid: string,
        policyId: string,
        month: string,
    ): string {
        return `${POLICY_PREFIX}:actor:${userUuid}:allowance:${policyId}:${month}`;
    }

    async #readMonthAllowance(
        userUuid: string,
        policyId: string,
        month: string,
    ): Promise<number | null> {
        const { res } = await this.stores.kv.get({
            key: this.#monthAllowanceKey(userUuid, policyId, month),
        });
        // Non-positive reads as unmetered everywhere downstream, so it is
        // never applied.
        return typeof res === 'number' && Number.isFinite(res) && res > 0
            ? res
            : null;
    }

    /** `getActorAddons`, through `#spentAddons`. Shared by gates and settles. */
    async #addonsForSettle(
        actor: Actor,
        { consistentRead }: { consistentRead?: boolean } = {},
    ): Promise<AddonsRead> {
        const uuid = actor.user?.uuid;
        const cached = uuid ? this.#spentAddons.get(uuid) : undefined;
        if (cached && cached.expiresAt > Date.now()) return cached.read;

        const drops = this.#spentAddonsDrops;
        const read = await this.#readAddons(actor, { consistentRead });
        if (!uuid) return read;
        this.#spentAddons.delete(uuid);
        const { unspent, refund, paired } = MeteringService.creditBalanceFrom(
            read.addons,
        );
        // Right after a credits change the store can still return the record
        // from before it, so nothing is held until that window ends.
        if (
            unspent + refund + paired > 0 ||
            drops !== this.#spentAddonsDrops ||
            this.#isForcingExactReads(uuid)
        )
            return read;
        this.#spentAddons.set(uuid, {
            read,
            expiresAt: Date.now() + MeteringService.CREDIT_CACHE_MS,
        });
        return read;
    }

    /** `consistentRead` is for checks made right around a credits change. */
    async getActorAddons(
        actor: Actor,
        { consistentRead }: { consistentRead?: boolean } = {},
    ): Promise<UsageAddons> {
        return (await this.#readAddons(actor, { consistentRead })).addons;
    }

    async #readAddons(
        actor: Actor,
        { consistentRead }: { consistentRead?: boolean },
    ): Promise<AddonsRead> {
        if (!actor.user?.uuid)
            throw new HttpError(
                403,
                'Actor must be a user to get policy addons',
                {
                    legacyCode: 'forbidden',
                },
            );
        const { res: purchased } = await this.stores.kv.get({
            key: addonsKey(actor.user.uuid),
            consistentRead,
        });
        const addons = { ...((purchased ?? {}) as UsageAddons) };
        const recordConsumed = addons.consumedPurchaseCredits || 0;
        // Consumption is only ever written against purchased credit, and
        // cancels `overdrawn` below zero (see `creditBalanceFrom`).
        if (!(addons.purchasedCredits > 0) && !((addons.overdrawn ?? 0) < 0))
            return { addons, recordConsumed };
        const { res: consumed } = await this.stores.kv.get({
            key: addonsConsumedKey(actor.user.uuid),
            consistentRead,
        });
        const spent = (consumed as Partial<UsageAddons> | null)
            ?.consumedPurchaseCredits;
        if (spent !== undefined) {
            addons.consumedPurchaseCredits = recordConsumed + spent;
        }
        return { addons, recordConsumed };
    }

    /**
     * An actor-app's month, resolved from the totals item plus its per-model
     * shards; the read behind `getActorCurrentMonthAppUsageDetails` and the app
     * branch of `getActorCurrentMonthUsageDetails`.
     */
    async #readActorAppUsage(
        userId: string,
        appId: string,
        month: string,
    ): Promise<UsageByType> {
        const key = `${METRICS_V2_PREFIX}:actor:${userId}:app:${appId}:${month}`;
        const { res } = await this.stores.meteringBuffer.get({ key });
        // `count` is the item's own call count, for the appTotals listing —
        // it isn't a usage type, so it must never leak into this view as a
        // bare top-level number the way a per-API record would read.
        const raw = res as (UsageByType & { count?: number }) | null;
        const { count: _calls, ...totals } = raw ?? {};

        return this.#composeShardedUsage(
            this.#actorAppDetailKeys(userId, appId, month),
            key,
            raw ? (totals as UsageByType) : null,
        );
    }

    /** The global total for `month` (default: this one). */
    async getGlobalUsage(
        month: string = this.monthYearString(),
    ): Promise<UsageByType> {
        const totals = await this.getGlobalUsageByMonth();
        return { total: totals.get(month) ?? 0 } as UsageByType;
    }

    /**
     * The global total of every month on record, by `YYYY-MM`. Shards sort by
     * number before month, so one listing covers them all; it is charged by
     * bytes read, where getting each shard by key is charged per key.
     *
     * A month past `GLOBAL_MONTH_CLOSE_GRACE_MS` is summed once: the first read
     * stores its total and later reads answer from that item.
     */
    async getGlobalUsageByMonth(): Promise<Map<string, number>> {
        return (await this.#sweepGlobalUsage()).totals;
    }

    /**
     * The daily job: a sweep, which stores the total of each month that closed
     * since the last one, then the deletion of shards a stored total replaced.
     * Deleting only here keeps it to the one process holding the job.
     */
    async closeGlobalMonths(signal?: AbortSignal): Promise<void> {
        const { replaced } = await this.#sweepGlobalUsage();
        if (MeteringService.DELETE_CLOSED_SHARDS)
            await this.#deleteClosedShards(replaced, signal);
    }

    /** Every month's total, and the shard keys a stored total has replaced. */
    async #sweepGlobalUsage(): Promise<{
        totals: Map<string, number>;
        replaced: string[];
    }> {
        const now = Date.now();
        const totals = new Map<string, number>();
        const stored = new Map<string, { total: number; closedAt: number }>();
        const closedShardKeys = new Map<string, string[]>();
        let cursor: string | undefined;
        do {
            const startedAt = Date.now();
            const { res, usage } = await this.stores.kv.list({
                as: 'entries',
                keyPrefix: GLOBAL_USAGE_PREFIX,
                limit: MeteringService.SHARD_SWEEP_PAGE_ITEMS,
                cursor,
            });
            const page = res as {
                items: { key: string; value: unknown }[];
                cursor?: string;
            };
            for (const { key, value } of page.items) {
                const suffix = key.slice(GLOBAL_USAGE_PREFIX.length);
                const storedMonth = GLOBAL_MONTH_TOTAL_KEY_RE.exec(suffix)?.[1];
                if (storedMonth) {
                    const item = value as {
                        total?: number;
                        closedAt?: number;
                    } | null;
                    const total = Number(item?.total);
                    if (Number.isFinite(total))
                        stored.set(storedMonth, {
                            total,
                            closedAt: Number(item?.closedAt) || 0,
                        });
                    continue;
                }
                const month = GLOBAL_SHARD_KEY_RE.exec(suffix)?.[1];
                if (!month) continue;
                if (this.#globalMonthClosed(month, now)) {
                    const keys = closedShardKeys.get(month);
                    if (keys) keys.push(key);
                    else closedShardKeys.set(month, [key]);
                }
                const total = Number((value as UsageByType | null)?.total);
                if (Number.isFinite(total))
                    totals.set(month, (totals.get(month) ?? 0) + total);
            }
            cursor = page.cursor;
            const waitMs =
                (usage.read / SHARD_SWEEP_READ_UNITS_PER_SECOND) * 1000 -
                (Date.now() - startedAt);
            if (cursor && waitMs > 0) await sleep(waitMs);
        } while (cursor);

        const replaced: string[] = [];
        for (const [month, keys] of closedShardKeys) {
            const total = stored.get(month);
            if (!total) {
                // Another deployment may be storing the same sum; first wins.
                this.handleAuxPromise(
                    `globalMonthTotal ${month}`,
                    this.stores.kv.set({
                        key: `${GLOBAL_USAGE_PREFIX}total:${month}`,
                        value: { total: totals.get(month) ?? 0, closedAt: now },
                        onlyIfAbsent: true,
                    }),
                );
            } else if (
                now - total.closedAt >=
                MeteringService.CLOSED_SHARD_DELETE_DELAY_MS
            ) {
                for (const key of keys) replaced.push(key);
            }
        }

        // A stored total is final: shards still listed beside it are leftovers.
        for (const [month, { total }] of stored) totals.set(month, total);
        return { totals, replaced };
    }

    /** Whether `month` (`YYYY-MM`) ended at least the close grace ago. */
    #globalMonthClosed(month: string, now: number): boolean {
        const [year, monthOfYear] = month.split('-').map(Number);
        // `Date.UTC` takes a 0-indexed month, so this is the next month's start.
        return (
            now >=
            Date.UTC(year!, monthOfYear!, 1) +
                MeteringService.GLOBAL_MONTH_CLOSE_GRACE_MS
        );
    }

    /** Deletes shards a stored month total replaced, paced by write units. */
    async #deleteClosedShards(
        keys: string[],
        signal?: AbortSignal,
    ): Promise<void> {
        const pageItems = MeteringService.CLOSED_SHARD_DELETE_PAGE_ITEMS;
        for (let i = 0; i < keys.length; i += pageItems) {
            // The rest are listed again by the next run.
            if (signal?.aborted) return;
            const startedAt = Date.now();
            const { usage } = await this.stores.kv.batchDel({
                keys: keys.slice(i, i + pageItems),
            });
            const waitMs =
                (usage.write /
                    MeteringService.CLOSED_SHARD_DELETE_UNITS_PER_SECOND) *
                    1000 -
                (Date.now() - startedAt);
            if (i + pageItems < keys.length && waitMs > 0)
                await sleep(waitMs, undefined, { ref: false });
        }
    }

    async updateAddonCredit(
        userId: string,
        tokenAmount: number,
    ): Promise<void> {
        if (!userId) throw new Error('User needed to update extra credits');
        await this.stores.kv.incr({
            key: addonsKey(userId),
            pathAndAmountMap: { purchasedCredits: tokenAmount },
        });
        // Credit that lands while the account is being turned away has to take
        // effect on the next request, not at the end of the cache window.
        this.invalidateActorCredits(userId);
        await this.stores.creditHold.bump(userId);
    }

    /**
     * Replace one actor's allowance for a month (`YYYY-MM` UTC, the current one
     * by default) while they resolve to `policyId`, until `until` (epoch
     * seconds) if given. It never applies on any other policy, so leaving the
     * plan drops it. For a change that should count for only part of a month,
     * such as a plan change billed for part of a period.
     */
    async setMonthAllowance(
        userUuid: string,
        policyId: string,
        allowance: number,
        opts: { month?: string; until?: number } = {},
    ): Promise<void> {
        if (!userUuid || !policyId) {
            throw new Error('User and policy needed to set a month allowance');
        }
        const value = Math.round(allowance);
        if (!Number.isFinite(value) || value <= 0) {
            throw new Error('Month allowance must be a positive number');
        }
        // An unregistered plan is judged by its id alone.
        const policy = this.getRegisteredPolicy(policyId) ?? {
            id: policyId,
            monthUsageAllowance: value,
        };
        if (!MeteringService.takesMonthAllowance(policy)) {
            throw new Error(`Plan ${policyId} never takes a month allowance`);
        }
        const month = opts.month ?? this.monthYearString();
        const parsed = /^(\d{4})-(\d{2})$/.exec(month);
        if (!parsed) throw new Error('Month must be YYYY-MM');
        // Nothing reads a month's key once the month is over.
        const monthOver =
            Date.UTC(Number(parsed[1]), Number(parsed[2]), 1) / 1000;
        const until = opts.until;
        if (until !== undefined && !(Number.isFinite(until) && until > 0)) {
            throw new Error('`until` must be a timestamp in seconds');
        }
        await this.stores.kv.set({
            key: this.#monthAllowanceKey(userUuid, policyId, month),
            value,
            expireAt: Math.min(until ?? monthOver, monthOver),
        });
        // Every node drops its cached policy, and the budget answer with it.
        this.invalidateActorSubscription(userUuid);
        await this.stores.creditHold.bump(userUuid);
    }

    /**
     * A month's allowance for `policyId` (`YYYY-MM` UTC, the current one by
     * default): the override `setMonthAllowance` left, else the policy's own.
     * Null for a policy nobody registered.
     */
    async getMonthAllowance(
        userUuid: string,
        policyId: string,
        month?: string,
    ): Promise<number | null> {
        const policy = this.getRegisteredPolicy(policyId);
        if (!policy) return null;
        return (await this.#withMonthAllowance(userUuid, policy, month)).policy
            .monthUsageAllowance;
    }

    // -- Internals ----------------------------------------------------

    private monthYearString(): string {
        const now = new Date();
        return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    }

    /**
     * Randomized shard key to spread writes across the global consumption
     * bucket.
     */
    private globalUsageKey(
        userId: string,
        appId: string,
        currentMonth: string,
    ): string {
        const hash =
            murmurhash.v3(`${userId}:${appId}`) %
            MeteringService.GLOBAL_SHARD_COUNT;
        return `${GLOBAL_USAGE_PREFIX}${hash}:${currentMonth}`;
    }

    private appUsageKey(
        appId: string,
        userId: string,
        currentMonth: string,
    ): string {
        const hash =
            murmurhash.v3(`${appId}${userId}`) %
            MeteringService.APP_SHARD_COUNT;
        return `${METRICS_V2_PREFIX}:app:${appId}:${hash}:${currentMonth}`;
    }

    /**
     * Merges a call's touched detail into its own scalar view, matching the
     * legacy return shape: `{total, "kv:read": {...}, ...}` rather than just
     * `{total}`. `detail` is only set in a sharded month; a legacy call's
     * `usage` already carries its per-type records and is returned as-is.
     */
    #withDetail(usage: UsageByType, detail?: FlatUsageDetail): UsageByType {
        if (!detail) return usage;
        return {
            ...scalarsOf(usage),
            ...addUsageDetail(decodeUsageDetail(usage), detail),
        } as UsageByType;
    }

    /**
     * Well under the allowance an approximate running total leads to the same
     * decisions as an exact one, so it isn't worth paying for precision. Close
     * to the limit it is — that's where the decisions below actually turn on
     * the number.
     */
    private async exactUsageNearAllowance(
        userId: string,
        key: string,
        usage: { res: unknown; exact: boolean },
        monthUsageAllowance: number,
    ): Promise<UsageByType> {
        const approximate = usage.res as UsageByType;
        if (usage.exact || !(monthUsageAllowance > 0)) return approximate;
        if (
            (approximate.total || 0) +
                MeteringService.overdraftSettledFrom(approximate) <
            monthUsageAllowance * MeteringService.PRECISION_THRESHOLD
        )
            return approximate;

        // Normally throttled to one real read per key per second — but a
        // recent credits change (e.g. an admin correction) may have left this
        // node's cached base stale, so that window forces a fresh read and
        // drops the stale base rather than trusting it a while longer.
        const forcingExact = this.#isForcingExactReads(userId);
        if (forcingExact) await this.stores.meteringBuffer.forgetBase(key);

        const { res } = await this.stores.meteringBuffer.readExact({
            key,
            ...(forcingExact
                ? {}
                : {
                      minIntervalMs: MeteringService.EXACT_READ_MIN_INTERVAL_MS,
                  }),
        });
        return (res as UsageByType) ?? approximate;
    }

    private handleAuxPromise(label: string, promise: Promise<unknown>): void {
        const tracked = promise.catch((e: Error) => {
            console.warn(
                `[metering] aux write failed (${label}): ${e.message}`,
            );
        });
        this.pendingAuxPromises.add(tracked);
        tracked.finally(() => this.pendingAuxPromises.delete(tracked));
    }

    /** Calls every resolver at once; each outcome settles, never rejects. */
    #startResolvers(
        resolvers: SubscriptionResolver[],
        actor: Actor,
    ): Promise<ResolverOutcome>[] {
        return resolvers.map(async (resolver): Promise<ResolverOutcome> => {
            try {
                const answer = await resolver(actor);
                if (typeof answer === 'string') return { id: answer };
                if (!answer) return { id: null };
                return answer;
            } catch (error) {
                return { error };
            }
        });
    }

    /** First answer; `failed` if one up to it threw or was provisional. */
    private async firstResolver(pending: Promise<ResolverOutcome>[]): Promise<{
        id: string | null;
        failed: boolean;
        atLeast?: SubscriptionMinimums;
    }> {
        let failed = false;
        for (const next of pending) {
            const outcome = await next;
            if ('provisional' in outcome && outcome.provisional) failed = true;
            if ('error' in outcome) {
                failed = true;
                console.warn(
                    '[metering] subscription resolver failed',
                    outcome.error,
                );
            } else if (outcome.id)
                return { id: outcome.id, failed, atLeast: outcome.atLeast };
        }
        return { id: null, failed };
    }

    // -- Internals: monthly charges -----------------------------------

    /**
     * Charges that recur monthly are applied the first time an actor touches
     * the month rather than swept for on a schedule: an actor who never comes
     * back is never looked at, and the work lands on the one request that was
     * already reading or writing that month's record anyway.
     *
     * `usage` is the record the caller has in hand. Once it carries the claim
     * this costs nothing at all, which is the case for every request but the
     * first. Returns the usage including the charges when this call is the one
     * that applied them, and null otherwise — including on failure, since a
     * charge that couldn't be applied shouldn't take the request down with it.
     */
    private async applyMonthlyCharges(
        actor: Actor,
        currentMonth: string,
        usage: UsageByType | null,
    ): Promise<UsageByType | null> {
        const userId = actor?.user?.uuid;
        if (!userId || isSystemActor(actor)) return null;
        if (!this.clients.event.hasListeners('metering.monthly.charges'))
            return null;

        // Scoped to the month as well as the actor: a claim in flight across
        // midnight says nothing about the month that just started.
        const claimId = `${userId}:${currentMonth}`;
        // Checked before anything that can be forgotten, and answered with
        // null rather than the running claim — a caller that awaited it could
        // be the claim itself, one frame down.
        if (this.claimsInFlight.has(claimId)) return null;

        // A claim stamped with this node's failed attempt is still ours to
        // finish.
        const claim = usage?.[MONTHLY_CHARGE_CLAIM];
        if (claim && claim !== this.pendingClaimTokens.get(claimId)) {
            this.rememberSettled(claimId, currentMonth);
            return null;
        }
        if (this.isSettled(claimId, currentMonth)) return null;

        // Nothing awaits between the check and the add, so two callers can't
        // both get past it.
        this.claimsInFlight.add(claimId);
        try {
            return await this.claimAndCharge(actor, userId, currentMonth);
        } finally {
            this.claimsInFlight.delete(claimId);
        }
    }

    /**
     * Take the month's claim, and if it was ours, ask what the user owes and
     * record it.
     *
     * The claim goes straight to the KV store rather than through the metering
     * buffer: the buffer answers from this deployment's own view, and the point
     * of this field is to be the one value every deployment agrees on. Each
     * attempt writes a random token only if the field is empty, so exactly one
     * attempt reads its own token back (per replica: two regions claiming in
     * the same second can both win). A failed write keeps its token for the
     * retry, so a write that landed anyway still counts.
     */
    private async claimAndCharge(
        actor: Actor,
        userId: string,
        currentMonth: string,
    ): Promise<UsageByType | null> {
        const claimId = `${userId}:${currentMonth}`;
        const claimKey = `${METRICS_V2_PREFIX}:actor:${userId}:${currentMonth}`;
        // Above any count an older claim left behind.
        const token =
            this.pendingClaimTokens.get(claimId) ?? randomInt(2 ** 32, 2 ** 47);
        const expireAt = this.stores.meteringBuffer.expiryFor(claimKey);
        let claim: unknown;
        try {
            const { res } = await this.stores.kv.update({
                key: claimKey,
                pathAndValueMap: { [MONTHLY_CHARGE_CLAIM]: token },
                onlyIfAbsent: true,
                ...(expireAt === undefined
                    ? {}
                    : {
                          ttl: Math.max(
                              1,
                              Math.ceil(expireAt - Date.now() / 1000),
                          ),
                      }),
            });
            claim = (res as Record<string, unknown>)?.[MONTHLY_CHARGE_CLAIM];
        } catch (e) {
            // The next request retries with this token. Charging late beats
            // charging never, and beats failing the request outright.
            this.#rememberClaimToken(claimId, token);
            console.warn(
                `[metering] monthly charge claim failed for ${userId}: ${(e as Error).message}`,
            );
            return null;
        }

        this.pendingClaimTokens.delete(claimId);
        this.rememberSettled(claimId, currentMonth);
        if (claim !== token) return null;

        // The account owes this, not whichever app happened to make the first
        // call of the month. Dropping the app bills it to the user's own
        // bucket instead of landing it in that app's usage — which its
        // developer reads — and hands listeners a subject they can price
        // against what the user owns.
        const userActor: Actor = { user: actor.user, effectiveApp: null };

        const charges: UsageInput[] = [];
        // Each listener only pushes its own entries, so they run together.
        await this.clients.event.emitAndWaitConcurrently(
            'metering.monthly.charges',
            { actor: userActor, month: currentMonth, charges },
            {},
        );

        const valid = charges.filter(
            (charge) =>
                charge?.usageType && Number.isFinite(charge.usageAmount),
        );
        if (valid.length === 0) return null;
        // One call, so every charge is folded into a single amount map and
        // settles as one write however many listeners contributed.
        const charged = await this.batchIncrementUsages(userActor, valid);

        // The charge just wrote new detail — a breakdown cached from before
        // it would now under-report.
        await Promise.all([
            this.stores.meteringBuffer.forgetSummed(claimKey),
            this.stores.meteringBuffer.forgetSummed(
                `${METRICS_V2_PREFIX}:actor:${userId}:app:${GLOBAL_APP_KEY}:${currentMonth}`,
            ),
            this.stores.meteringBuffer.forgetSummed(
                this.#appTotalsCacheKey(userId, currentMonth),
            ),
        ]);

        return charged;
    }

    private rememberSettled(claimId: string, month: string): void {
        if (this.settledMonth !== month) {
            this.settledMonth = month;
            this.settledActors.clear();
        }
        if (
            this.settledActors.size >= MeteringService.MONTHLY_CHARGE_MEMO_LIMIT
        ) {
            this.settledActors.clear();
        }
        this.settledActors.add(claimId);
    }

    private isSettled(claimId: string, month: string): boolean {
        return this.settledMonth === month && this.settledActors.has(claimId);
    }

    #rememberClaimToken(claimId: string, token: number): void {
        this.pendingClaimTokens.set(claimId, token);
    }

    /**
     * Split a settled increment between the two budget pools, allowance first:
     * whatever fits under the monthly allowance bumps the month record's
     * `allowanceUsed`, and only the part that doesn't fit draws down the
     * lifetime credit pool. Each spend lands in exactly one pool, which is what
     * lets `remainingFrom` sum them independently.
     *
     * A month record without `allowanceUsed` predates the split; its first
     * settled increment folds the fallback baseline into the write, so the
     * record answers directly from then on and no balance moves on the deploy
     * that introduced the field. Writing the baseline is guarded by a claim
     * counter (the `monthlyChargesApplied` pattern): concurrent increments —
     * one page load meters many responses at once — all see the field absent,
     * and without the claim each would add the baseline again.
     *
     * Spend neither pool covers is owed while a hold taken on an overdraft is
     * live, up to the overdraft. What is owed is paid before the increment, by
     * purchased credit and then, once a month, the allowance. The rest draws on
     * the storage reserve up to `storageReserveCost`, and past that is dropped.
     * Settles that read the same balance each repay out of the same credit, so
     * a repayment the consumption write shows went past purchased credit is
     * taken back and stays owed.
     *
     * `allowanceUsed` is the month's allowance-charged spend as of after this
     * settle — `usageRecord` itself predates the write, so callers deciding on
     * the balance must use it rather than re-read the record they hold. `read`
     * is null when the balance could not be read: only the allowance is charged
     * then.
     */
    private async settleIncrementCharges(
        userId: string,
        actorUsageKey: string,
        usageRecord: UsageByType,
        subscription: SubscriptionPolicy,
        read: AddonsRead | null,
        incrementCost: number,
        storageReserveCost = 0,
    ): Promise<{
        allowanceUsed: number;
        storageReserveUsed: number;
        overage: number;
        /** What purchased credit paid of this spend, and of what was owed. */
        drawn: number;
        repaid: number;
        /** What the allowance paid of what was owed. */
        paidOff: number;
        /** Written off consumption and `overdrawn`; see `creditBalanceFrom`. */
        paired: number;
        overdrawn: number;
    }> {
        const { monthUsageAllowance } = subscription;
        const addons = read?.addons ?? null;
        const overdrawnBefore = addons?.overdrawn || 0;
        const reserveUsedBefore =
            MeteringService.storageReserveUsedFrom(usageRecord);
        if (incrementCost <= 0) {
            return {
                allowanceUsed: MeteringService.allowanceUsedFrom(
                    usageRecord,
                    monthUsageAllowance,
                ),
                storageReserveUsed: reserveUsedBefore,
                overage: 0,
                drawn: 0,
                repaid: 0,
                paidOff: 0,
                paired: 0,
                overdrawn: overdrawnBefore,
            };
        }

        const usedBefore = MeteringService.allowanceUsedBefore(
            usageRecord,
            monthUsageAllowance,
            incrementCost,
        );

        // A payoff is not spend, and is recorded on its own.
        const chargedBefore =
            usedBefore - MeteringService.overdraftSettledFrom(usageRecord);
        let baseline = 0;
        if (usageRecord.allowanceUsed === undefined && chargedBefore > 0) {
            const { res } = await this.stores.meteringBuffer.incr({
                key: actorUsageKey,
                pathAndAmountMap: { allowanceUsedBaselined: 1 },
            });
            const claim = (res as unknown as UsageByType)
                .allowanceUsedBaselined;
            if (claim === 1) {
                baseline = chargedBefore;
            }
        }

        // Purchased credit pays what is owed first, then the month's allowance.
        const {
            unspent,
            refund,
            owed: owedBefore,
            paired,
        } = MeteringService.creditBalanceFrom(addons);
        const repaid = Math.min(owedBefore, unspent);
        const owed = owedBefore - repaid;
        let headroom = Math.max(0, monthUsageAllowance - usedBefore);
        let paidOff = 0;
        if (owed > 0 && headroom > 0 && !usageRecord.overdraftSettledClaim) {
            const { res } = await this.stores.meteringBuffer.incr({
                key: actorUsageKey,
                pathAndAmountMap: { overdraftSettledClaim: 1 },
            });
            const claim = (res as unknown as UsageByType).overdraftSettledClaim;
            if (claim === 1) paidOff = Math.min(owed, headroom);
        }
        headroom -= paidOff;
        const allowanceCharge = Math.min(incrementCost, headroom);
        const overage = incrementCost - allowanceCharge;

        const drawn = Math.min(overage, unspent - repaid);
        // A counter below zero is credit: a payoff that raced and ran twice.
        const fromCredit = Math.min(overage - drawn, refund);
        const unpaid = overage - drawn - fromCredit;
        const overdraft =
            addons && unpaid > 0 ? this.#liveOverdraft(userId) : 0;
        const newlyOwed = Math.max(
            0,
            Math.min(unpaid, overdraft - (owed - paidOff)),
        );
        // Against an unread balance `unpaid` may be credit that wasn't read.
        const reserveCharge =
            addons && storageReserveCost > 0
                ? Math.min(
                      Math.max(0, unpaid - newlyOwed),
                      storageReserveCost,
                      Math.max(
                          0,
                          this.#storageReserveFor(subscription) -
                              reserveUsedBefore,
                      ),
                  )
                : 0;

        const writes: Promise<unknown>[] = [];
        // Recorded, so a later plan with an allowance doesn't count this spend.
        if (
            subscription.noAllowance &&
            usageRecord.allowanceUsed === undefined
        ) {
            writes.push(
                this.stores.meteringBuffer.incr({
                    key: actorUsageKey,
                    pathAndAmountMap: { allowanceUsed: 0 },
                }),
            );
        }
        if (baseline + allowanceCharge > 0 || reserveCharge > 0) {
            writes.push(
                this.stores.meteringBuffer.incr({
                    key: actorUsageKey,
                    pathAndAmountMap: {
                        ...(baseline + allowanceCharge > 0
                            ? { allowanceUsed: baseline + allowanceCharge }
                            : {}),
                        ...(reserveCharge > 0
                            ? { storageReserveUsed: reserveCharge }
                            : {}),
                    },
                }),
            );
        }
        if (paidOff > 0) {
            writes.push(
                this.stores.meteringBuffer.incr({
                    key: actorUsageKey,
                    pathAndAmountMap: {
                        overdraftSettled: paidOff,
                        // So the record stops reading its total as allowance
                        // spend when the payoff left the increment no room.
                        ...(usageRecord.allowanceUsed === undefined
                            ? { allowanceUsed: 0 }
                            : {}),
                    },
                }),
            );
        }

        // A paired amount is written off both counters, so spend owed from
        // here on isn't cancelled by it.
        const consumedChange = drawn + repaid - paired;
        const consumedWrite =
            consumedChange !== 0
                ? this.stores.kv.incr({
                      key: addonsConsumedKey(userId),
                      pathAndAmountMap: {
                          consumedPurchaseCredits: consumedChange,
                      },
                  })
                : null;
        if (consumedWrite) writes.push(consumedWrite);

        const owedWrite = (async () => {
            let overshoot = 0;
            if (repaid > 0 && consumedWrite) {
                // A balance read takes `overdrawn` before consumption, so
                // the debt shrinks only once the credit that paid it shows.
                const { res } = await consumedWrite;
                // Settles off one read each repay out of the same credit: what
                // this write took past purchased credit is still owed.
                const consumed =
                    (read?.recordConsumed ?? 0) +
                    ((res as unknown as Partial<UsageAddons> | undefined)
                        ?.consumedPurchaseCredits || 0);
                overshoot = Math.min(
                    repaid,
                    Math.max(0, consumed - (addons?.purchasedCredits || 0)),
                );
            }
            const overdrawnChange =
                newlyOwed + fromCredit + paired - paidOff - repaid + overshoot;
            await Promise.all([
                overshoot > 0
                    ? this.stores.kv.incr({
                          key: addonsConsumedKey(userId),
                          pathAndAmountMap: {
                              consumedPurchaseCredits: -overshoot,
                          },
                      })
                    : null,
                overdrawnChange !== 0
                    ? this.stores.kv.incr({
                          key: addonsKey(userId),
                          pathAndAmountMap: { overdrawn: overdrawnChange },
                      })
                    : null,
            ]);
            return { overshoot, overdrawnChange };
        })();
        writes.push(owedWrite);
        await Promise.all(writes);
        const { overshoot, overdrawnChange } = await owedWrite;

        const overdrawn = overdrawnBefore + overdrawnChange;
        if (overdrawnChange !== 0) {
            // Other nodes hold this record as one that never changes. Owing
            // more adds nothing to spend, so it re-arms no alert.
            this.invalidateActorCredits(userId, {
                rearm: overdrawnChange < 0,
            });
        }
        if (newlyOwed > 0) {
            try {
                this.clients.event.emit(
                    'metering.overdrawn',
                    { userUuid: userId, overdrawn },
                    {},
                );
            } catch (e) {
                console.warn('[metering] overdrawn emit failed:', e);
            }
        }
        return {
            allowanceUsed: usedBefore + allowanceCharge + paidOff,
            storageReserveUsed: reserveUsedBefore + reserveCharge,
            overage,
            drawn,
            repaid: repaid - overshoot,
            paidOff,
            paired,
            overdrawn,
        };
    }

    /**
     * One alarm id for every actor, so a store brownout is a single alarm with
     * a count. `unchargedCost` is what credit would have covered, had any been
     * left; nothing charges it later.
     */
    #alarmSettleReadFailed(
        actor: Actor,
        error: Error | null,
        unchargedCost: number,
    ): void {
        this.#unchargedSinceStart += unchargedCost;
        this.clients.alarm.create(
            'metering_settle_read_failed',
            'Metering settled usage to the allowance only: a balance read failed',
            {
                userId: actor.user?.uuid,
                appId: actor.effectiveApp?.uid,
                unchargedCost,
                unchargedSinceStart: this.#unchargedSinceStart,
                error: error ?? undefined,
            },
            'info',
            { channel: 'billing' },
        );
    }

    private maybeAlertOveruse(ctx: {
        actor: Actor;
        userId: string;
        actorUsages: UsageByType;
        actorSubscription: SubscriptionPolicy;
        actorAddons?: UsageAddons;
        settled: { overdrawn: number; repaid: number; paidOff: number };
        incrementCost: number;
        batchUsages: UsageInput[];
    }): void {
        const {
            actor,
            userId,
            actorUsages,
            actorSubscription,
            actorAddons,
            settled,
            incrementCost,
        } = ctx;

        const allowance = actorSubscription.monthUsageAllowance;
        // No metered allowance to exceed (e.g. unlimited policies) — nothing to flag.
        if (!(allowance > 0)) return;

        // Multiples count from where the allowance, purchased credit and owed
        // overdraft (billed later) run out, not from zero.
        const purchasedCredits = actorAddons?.purchasedCredits || 0;
        const consumedPurchaseCredits =
            actorAddons?.consumedPurchaseCredits || 0;
        // A payoff moves owed spend onto credit or the allowance without adding
        // spend, so the state before this batch is taken after it.
        const owedBefore =
            Math.max(0, actorAddons?.overdrawn || 0) -
            settled.repaid -
            settled.paidOff;
        const owed = Math.max(0, settled.overdrawn);
        const netUsage = actorUsages.total - purchasedCredits - owed;
        const previousNetUsage =
            actorUsages.total - incrementCost - purchasedCredits - owedBefore;

        const currentMultiple = Math.floor(netUsage / allowance);
        const previousMultiple = Math.floor(previousNetUsage / allowance);

        // One request that jumps past the budget from under it is legitimate.
        // Page only when already over and crossing a new multiple: 2x at the earliest.
        const wasAlreadyOverLimit = previousNetUsage >= allowance;
        const crossedMultiple = previousMultiple < currentMultiple;

        if (!(wasAlreadyOverLimit && crossedMultiple)) return;

        this.clients.alarm.create(
            `metering usage exceeded by user: ${actorLabel(actor)}`,
            `${actorLabel(actor)} (${userId}) has exceeded their credits significantly (${currentMultiple}x their monthly credits)`,
            {
                userId: actor.user?.uuid,
                username: actor.user?.username,
                email: actor.user?.email,
                appId: actor.effectiveApp?.uid,
                batchUsages: ctx.batchUsages,
                totalUsage: actorUsages.total,
                monthUsageAllowance: actorSubscription.monthUsageAllowance,
                purchasedCredits,
                consumedPurchaseCredits,
                overdrawn: settled.overdrawn,
            },
            // Not an outage, but a chat-only record of it gets lost.
            'warning',
        );
    }

    private async checkRateOfChange(): Promise<void> {
        const maxPerMinute = this.config.maxGlobalUsagePerMinute;
        if (!(maxPerMinute && maxPerMinute > 0)) return;

        const now = Date.now();
        const lastChangeKey = `${METRICS_PREFIX}:lastGlobalUsageCheck`;
        const { res: lastChangeRaw } = await this.stores.kv.get({
            key: lastChangeKey,
        });
        const lastChange = lastChangeRaw as {
            total: number;
            timestamp: number;
        } | null;

        // Several schedulers can share the baseline (one per region without a
        // fleet scheduler, or old nodes mid-rollout); keep windows wide.
        if (lastChange && now - lastChange.timestamp <= 14 * 60 * 1000) return;

        const globalUsage = await this.getGlobalUsage();
        const currTotal = globalUsage.total;

        if (lastChange) {
            const timeDelta = now - lastChange.timestamp;
            const usageDelta = currTotal - lastChange.total;
            const usagePerMinute = usageDelta / (timeDelta / 60000);

            if (usagePerMinute > maxPerMinute) {
                this.clients.alarm.create(
                    'metering:excessiveGlobalUsageRate',
                    `Global usage rate is excessive: ${usagePerMinute} micro-cents per minute`,
                    {
                        usagePerMinute,
                        maxAllowedPerMinute: maxPerMinute,
                    },
                    // Fleet-wide spend running away — worth someone's attention
                    // the same day, but it isn't an outage.
                    'warning',
                );
            }
        }

        await this.stores.kv.set({
            key: lastChangeKey,
            value: { total: currTotal, timestamp: now },
        });
    }
}
