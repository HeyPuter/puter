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
import { metrics } from '@opentelemetry/api';
import murmurhash from 'murmurhash';
import {
    chunkPathsForIncr,
    KvFencedWriteError,
    type RecursiveRecord,
} from '../systemKv/SystemKVStore';
import {
    isCommandTimeout,
    isRedisUnavailable,
    sendAsUndo,
} from '../../clients/redis/commandTimeout.js';
import {
    runWithConcurrencyLimit,
    runWithConcurrencyLimitSettled,
} from '../../util/concurrency.js';
import { PuterStore } from '../types';
import {
    meteringRecordExpiresAt,
    resolveMeteringRetentionMonths,
} from './retention';

// -- Metrics ----------------------------------------------------------

/**
 * Counters rather than log lines, because the interesting numbers here are ones
 * nothing downstream notices: amounts given up on, and claims whose amounts
 * left the cache without being written. A log line can be read after the fact;
 * only a metric can be alarmed on.
 *
 * Deliberately undimensioned — the natural dimensions (counter key, actor) are
 * unbounded, and each distinct combination is its own CloudWatch series.
 */
const meter = metrics.getMeter('puter-backend');

const absorbedCounter = meter.createCounter('metering.buffer.absorbed', {
    description: 'Metering increments taken into the cache buffer',
});

const settledCounter = meter.createCounter('metering.buffer.settled', {
    description: 'Buffered counters written onward to the KV store',
});

const droppedPathsCounter = meter.createCounter('metering.buffer.dropped', {
    description:
        'Counter paths the KV store would not accept, given up on and lost',
});

const lostClaimsCounter = meter.createCounter('metering.buffer.lost_claims', {
    description:
        'Claims whose amounts left the cache before they were written onward',
});

const recoveredCounter = meter.createCounter('metering.buffer.recovered', {
    description:
        'Buffered counters the reconciliation sweep put back on a dirty set',
});

const fencedCounter = meter.createCounter('metering.buffer.fenced', {
    description:
        'Settle writes the KV store refused because their token was already applied',
});

// -- Types ------------------------------------------------------------

/** Matches the operation shape of `SystemKVStore.incr`. */
interface IncrInput {
    key: string;
    pathAndAmountMap: Record<string, number>;
}

type FlatAmounts = Record<string, number>;

interface BufferedRead {
    /** Everything not yet in the base: `unclaimed` plus `claim`. */
    delta: FlatAmounts;
    base: FlatAmounts;
    unclaimed: FlatAmounts;
    claim: FlatAmounts;
    /** The claim's write that is out, if one is. */
    intent: SettleIntent | null;
    claimId: string;
    writeToken: string;
}

interface StoreAndBufferRead {
    stored: unknown;
    buffered: FlatAmounts;
    /**
     * The bucket's fence token when `stored` held none of `buffered`, for as
     * long as that token is still the last one handed out. Null when a write
     * was out, so it may have.
     */
    seedToken: string | null;
}

/** A claim's write that was recorded before it was sent; see `INTENT_SCRIPT`. */
interface SettleIntent {
    writer: string;
    token: number;
    paths: string[];
}

// -- Constants --------------------------------------------------------

/**
 * Buffered keys are grouped into buckets, and the bucket is the hash tag, so a
 * counter's delta, its base, and its bucket's bookkeeping all live in one slot
 * and a single script can touch them together. Tagging on the counter's own key
 * instead would put the per-bucket sets in a different slot from the deltas
 * they track, which a clustered cache refuses.
 *
 * A counter always maps to exactly one bucket — buckets group different
 * counters together, they never split one.
 */
const BUCKET_COUNT = 64;

/**
 * How long an increment can sit in the cache before it is written onward. This
 * is the durability bound: a host lost without warning takes at most this much
 * usage with it.
 */
const FLUSH_INTERVAL_MS = 5000;

/**
 * Deployments start at fixed offsets, so without jitter two that boot near each
 * other would contend on every cycle rather than occasionally.
 */
const FLUSH_JITTER_MS = 500;

/** Per bucket, per cycle. Anything above this flushes on the next cycle. */
const CLAIMS_PER_BUCKET = 100;

/** A claim left unfinished this long is assumed abandoned and re-driven. */
const ORPHAN_AGE_MS = 30_000;

/** Long enough that a counter for the current month can never expire. */
const BUFFER_TTL_MS = 40 * 24 * 60 * 60 * 1000;

/**
 * How long a cached base is trusted. Only this cache's own settles update it,
 * and the cache is regional, so another region's writes reach a read here once
 * the base expires and is seeded again from the store.
 */
export const BASE_TTL_MS = 60_000;

/** Cache reads per call or counter writes per cycle in flight at once. */
const BUFFER_IO_CONCURRENCY = 20;

/** Roughly a minute between compression reports, so they don't flood the log. */
const CYCLES_PER_COMPRESSION_REPORT = 12;

/**
 * Roughly a minute between reconciliation sweeps. Cheap enough to run more
 * often, but what it recovers has already waited on whatever lost it, so a
 * minute of extra delay changes nothing.
 */
const CYCLES_PER_RECONCILE = 12;

/**
 * How many (counter, path) pairs this deployment remembers as unwritable.
 * Bounded because the names come from usage types, and a caller can invent
 * those; forgetting one costs the handful of writes that identify it again.
 */
const UNWRITABLE_PATH_MEMO_LIMIT = 1000;

/**
 * How many keys' last exact-read time this deployment remembers; see
 * `readExact`.
 */
const EXACT_READ_MEMO_LIMIT = 10_000;

/**
 * Store reads a consistent read makes while the buffer keeps shrinking under
 * it; see `#readStoreAndBuffer`.
 */
const EXACT_READ_ATTEMPTS = 3;

/** Write units past which settling a counter raises the large-item alarm. */
const LARGE_SETTLE_WRITE_UNITS = 100;

/** How many `getSummed` cache slots' generation this deployment remembers. */
const SUMMED_GENERATION_MEMO_LIMIT = 10_000;

// -- Keys -------------------------------------------------------------

export const bucketTag = (key: string): string =>
    `m${murmurhash.v3(key) % BUCKET_COUNT}`;

const deltaKey = (tag: string, key: string): string =>
    `meter:d:{${tag}}:${key}`;
const baseKey = (tag: string, key: string): string =>
    `meter:base:{${tag}}:${key}`;
/**
 * Which settle a counter's base came from — see `seqKey`. Kept beside the base
 * rather than in it, so the base holds amounts and nothing else: a bookkeeping
 * field inside it would read back as a counter path of its own.
 */
const baseSeqKey = (tag: string, key: string): string =>
    `meter:baseq:{${tag}}:${key}`;
/**
 * Where a node on the earlier key names keeps its base and sequence. A settle
 * drops them, so that node seeds from the store instead of reading a base this
 * settle didn't update.
 */
const legacyBaseKey = (tag: string, key: string): string =>
    `meter:b:{${tag}}:${key}`;
const legacyBaseSeqKey = (tag: string, key: string): string =>
    `meter:bq:{${tag}}:${key}`;
/**
 * Hands out the ordering token a settle carries, one sequence per bucket.
 *
 * A settle replaces the base with what the store returned, so of two settles
 * for the same counter the one that finished writing last is the one holding
 * the newer view — and that is the only thing the base has to be ordered by.
 * The token is taken the moment the write comes back, so the order the tokens
 * are in is the order the writes completed in.
 *
 * Deliberately without a TTL: it orders every settle the bucket will ever do,
 * and one that started over would hand out tokens the stamps already written
 * are ahead of, leaving those bases in place until it caught up again.
 */
const seqKey = (tag: string): string => `meter:q:{${tag}}`;
const dirtyKey = (tag: string): string => `meter:dirty:{${tag}}`;
const pendingKey = (tag: string, nonce: string): string =>
    `meter:p:{${tag}}:${nonce}`;
const pendingIndexKey = (tag: string): string => `meter:pending:{${tag}}`;
/** Counters taken off the dirty set but not yet claimed, scored by when. */
const inflightKey = (tag: string): string => `meter:inflight:{${tag}}`;
/**
 * Every counter this bucket holds amounts for, whether or not anything is
 * currently pointing at it.
 *
 * The dirty set is what a flush works from, so a counter missing from it is a
 * counter nothing will ever flush: its delta sits there until the TTL takes it,
 * while reads keep answering from it as though it were fine. That is the one
 * way amounts leave without anything saying so. This set is the second record
 * the sweep compares against, so a delta can be found again by what it is
 * rather than by a pointer that may not have survived.
 */
const trackedKey = (tag: string): string => `meter:tracked:{${tag}}`;
/** Counter → nonce of its outstanding claim; see `CLAIM_SCRIPT`. */
const claimedKey = (tag: string): string => `meter:claimed:{${tag}}`;
/**
 * The last fence token this bucket handed out; see `INTENT_SCRIPT`. Without a
 * TTL for the same reason as `seqKey`.
 */
const tokenKey = (tag: string): string => `meter:t:{${tag}}`;
/**
 * This cache's writer id, which names the fence attribute its settles stamp on
 * each item. One per cache rather than per region, so two caches can never
 * share a fence.
 */
const WRITER_KEY = 'meter:writer';

/** Cache slot for `getSummed`'s cached sum of a set of keys. */
const summedCacheKey = (cacheKey: string): string =>
    `meter:sum:{${bucketTag(cacheKey)}}:${cacheKey}`;

/**
 * Bookkeeping field kept on a claim for as long as the claim exists.
 *
 * Amounts come off a claim as they are applied, and a hash with no fields left
 * is a hash that does not exist — so without this, a claim that finished and a
 * claim whose amounts were lost look identical from the outside, and the sweep
 * cannot tell which of them it is looking at. With it, the claim's key is
 * present exactly while the claim is, and a missing one means real loss.
 */
const CLAIM_FIELD = '__claim';

/** The claim's recorded write, if one is out; see `INTENT_SCRIPT`. */
const INTENT_FIELD = '__intent';

// -- Shape helpers ----------------------------------------------------

/** `['a', '1', 'b', '2']` (a cache hash reply) to `{ a: 1, b: 2 }`. */
export const pairsToAmounts = (pairs: string[]): FlatAmounts => {
    const out: FlatAmounts = {};
    for (let i = 0; i < pairs.length - 1; i += 2) {
        out[pairs[i]!] = Number(pairs[i + 1]);
    }
    return out;
};

/** A claim's amounts and recorded write, from its cache hash reply. */
export const parseClaim = (
    pairs: string[],
): { amounts: FlatAmounts; intent: SettleIntent | null } => {
    let intent: SettleIntent | null = null;
    const amounts: FlatAmounts = {};
    for (let i = 0; i < pairs.length - 1; i += 2) {
        const field = pairs[i]!;
        if (field === CLAIM_FIELD) continue;
        if (field === INTENT_FIELD) {
            intent = JSON.parse(pairs[i + 1]!) as SettleIntent;
            continue;
        }
        amounts[field] = Number(pairs[i + 1]);
    }
    return { amounts, intent };
};

/**
 * Cache hashes are flat, but stored counters nest on `.` the same way `incr`
 * paths do — so `{'a.units': 1}` becomes `{a: {units: 1}}`.
 */
export const unflattenAmounts = (
    flat: FlatAmounts,
): RecursiveRecord<number> => {
    const out: Record<string, unknown> = {};
    for (const [path, amount] of Object.entries(flat)) {
        const parts = path.split('.');
        let node = out;
        for (const part of parts.slice(0, -1)) {
            if (typeof node[part] !== 'object' || node[part] === null)
                node[part] = {};
            node = node[part] as Record<string, unknown>;
        }
        node[parts[parts.length - 1]!] = amount;
    }
    return out as RecursiveRecord<number>;
};

/** Inverse of `unflattenAmounts`, for values read back from the KV store. */
export const flattenAmounts = (value: unknown): FlatAmounts => {
    const out: FlatAmounts = {};
    const walk = (node: unknown, prefix: string): void => {
        if (typeof node === 'number') {
            if (prefix) out[prefix] = node;
            return;
        }
        if (!node || typeof node !== 'object' || Array.isArray(node)) return;
        for (const [k, v] of Object.entries(node)) {
            walk(v, prefix ? `${prefix}.${k}` : k);
        }
    };
    walk(value, '');
    return out;
};

const addAmounts = (a: FlatAmounts, b: FlatAmounts): FlatAmounts => {
    const out: FlatAmounts = { ...a };
    for (const [path, amount] of Object.entries(b)) {
        out[path] = (out[path] ?? 0) + amount;
    }
    return out;
};

/** `addAmounts` then reshape, or `null` for a counter neither side has seen. */
const mergedOrNull = (
    a: FlatAmounts,
    b: FlatAmounts,
): RecursiveRecord<number> | null => {
    const merged = addAmounts(a, b);
    return Object.keys(merged).length === 0 ? null : unflattenAmounts(merged);
};

/** Sums several counters (`get`'s array result) path by path. */
const sumResults = (
    values: (unknown | null)[],
): RecursiveRecord<number> | null => {
    let merged: FlatAmounts = {};
    for (const value of values)
        merged = addAmounts(merged, flattenAmounts(value));
    return Object.keys(merged).length === 0 ? null : unflattenAmounts(merged);
};

const toScriptArgs = (amounts: Record<string, number>): string[] => {
    const args: string[] = [];
    for (const [path, amount] of Object.entries(amounts)) {
        args.push(path, String(amount));
    }
    return args;
};

/** Whether two sets of amounts hold the same paths and values. */
const sameAmounts = (a: FlatAmounts, b: FlatAmounts): boolean => {
    const paths = Object.keys(a);
    return (
        paths.length === Object.keys(b).length &&
        paths.every((path) => a[path] === b[path])
    );
};

/** The subset of `amounts` at `paths`. */
const pickAmounts = (amounts: FlatAmounts, paths: string[]): FlatAmounts =>
    Object.fromEntries(paths.map((path) => [path, amounts[path]!]));

/** A `meterIncr` or `meterRead` reply. */
type BufferedReply = [string[], string[], string[], string, string];

/** Claimed amounts count like buffered ones until their settle. */
const toBufferedRead = ([
    delta,
    base,
    claim,
    claimId,
    writeToken,
]: BufferedReply): BufferedRead => {
    const unclaimed = pairsToAmounts(delta);
    const { amounts, intent } = parseClaim(claim);
    return {
        delta: addAmounts(unclaimed, amounts),
        base: pairsToAmounts(base),
        unclaimed,
        claim: amounts,
        intent,
        claimId,
        writeToken,
    };
};

/**
 * What a snapshot holds that a store read taken after it does not. A write that
 * was out at the snapshot is in both once it lands and until it is applied;
 * `applied`, the store's fence for the intent's writer, says which.
 */
const notYetStored = (
    snapshot: BufferedRead | null,
    applied: number,
): FlatAmounts => {
    if (!snapshot) return {};
    const { intent } = snapshot;
    if (!intent || applied < intent.token) return snapshot.delta;
    const unwritten = Object.fromEntries(
        Object.entries(snapshot.claim).filter(
            ([path]) => !intent.paths.includes(path),
        ),
    );
    return addAmounts(snapshot.unclaimed, unwritten);
};

/**
 * Split a counter into pieces the KV store will each accept in one write.
 *
 * Sized by what the write will actually be, not by how many paths it carries: a
 * path's name is what makes an update expression long, and usage types name
 * themselves, so a fixed count of long ones overflows where the same count of
 * short ones is nowhere near.
 */
export const chunkAmounts = (amounts: FlatAmounts): FlatAmounts[] =>
    chunkPathsForIncr(Object.keys(amounts)).map((paths) =>
        pickAmounts(amounts, paths),
    );

/**
 * Whether sending this write again unchanged would fail the same way. Such a
 * write is worth narrowing down rather than retrying; a failure that isn't one
 * of these is left for the sweep to re-drive.
 */
const isPermanentSettleError = (err: Error): boolean => {
    if (err.name === 'ValidationException') return true;
    const status = (err as { statusCode?: unknown }).statusCode;
    return typeof status === 'number' && status >= 400 && status < 500;
};

/**
 * Whether this counter is the one an actor's own spending is read from, as
 * opposed to the aggregates that only feed reporting. Both are worth keeping,
 * but losing amounts from this one under-bills a specific account, so it is
 * escalated differently. Matches the per-actor month record `MeteringService`
 * builds, and deliberately not its per-app or per-shard siblings.
 */
export const isBilledCounter = (key: string): boolean =>
    /:actor:[^:]+:\d{4}-\d{2}$/.test(key);

// -- Scripts ----------------------------------------------------------

/**
 * KEYS: delta, base, dirty set, tracked set, claimed, fence token. ARGV: ttl,
 * member, pending key prefix, then path/amount pairs.
 *
 * Returns what `READ_SCRIPT` does, as of this increment, so a running total can
 * be served without a second round trip. Amounts are floats — costs are
 * fractional.
 *
 * The counter joins both sets here. The dirty set is the working list a flush
 * takes from and hands back; the tracked set is only ever added to here and
 * removed from once the amounts are gone, so it stays true even when the
 * working list does not.
 */
const INCR_SCRIPT = `
for i = 4, #ARGV, 2 do
    redis.call('HINCRBYFLOAT', KEYS[1], ARGV[i], ARGV[i + 1])
end
redis.call('PEXPIRE', KEYS[1], ARGV[1])
redis.call('SADD', KEYS[3], ARGV[2])
redis.call('PEXPIRE', KEYS[3], ARGV[1])
redis.call('SADD', KEYS[4], ARGV[2])
redis.call('PEXPIRE', KEYS[4], ARGV[1])
local claim = {}
local nonce = redis.call('HGET', KEYS[5], ARGV[2])
if nonce then claim = redis.call('HGETALL', ARGV[3] .. nonce) end
return {
    redis.call('HGETALL', KEYS[1]), redis.call('HGETALL', KEYS[2]), claim,
    nonce or '', redis.call('GET', KEYS[6]) or ''
}
`;

/**
 * KEYS: delta, base, claimed, fence token. ARGV: counter, pending key prefix.
 *
 * Reads both without marking the counter for flushing, plus the counter's
 * outstanding claim: amounts a flush has taken but not yet written onward are
 * in neither the delta nor the base. The claim's key is built here, which is
 * safe for the reason given at `RECONCILE_SCRIPT`.
 */
const READ_SCRIPT = `
local claim = {}
local nonce = redis.call('HGET', KEYS[3], ARGV[1])
if nonce then claim = redis.call('HGETALL', ARGV[2] .. nonce) end
return {
    redis.call('HGETALL', KEYS[1]), redis.call('HGETALL', KEYS[2]), claim,
    nonce or '', redis.call('GET', KEYS[4]) or ''
}
`;

/**
 * KEYS: pending, base. ARGV: path/amount pairs just written onward.
 *
 * Takes written paths off a claim and, when a base is cached, adds them to it
 * in the same step, so a read counts them all the way to the settle that
 * replaces the base with the store's own view. Without a base, reads go to the
 * store, which already has them.
 */
const APPLY_SCRIPT = `
redis.call('HDEL', KEYS[1], '${INTENT_FIELD}')
local based = redis.call('EXISTS', KEYS[2]) == 1
for i = 1, #ARGV, 2 do
    redis.call('HDEL', KEYS[1], ARGV[i])
    if based then
        redis.call('HINCRBYFLOAT', KEYS[2], ARGV[i], ARGV[i + 1])
    end
end
return 1
`;

/**
 * KEYS: dirty set, in-flight set. ARGV: how many, now, ttl, abandoned-before.
 *
 * Takes a slice of a bucket's counters for this deployment alone to flush, and
 * records what it took. Taking them means two deployments flushing the same
 * bucket divide it between them instead of both working through the same
 * counters from the front, so the drain keeps up by adding deployments.
 *
 * What was taken has to be written down in the same step, because between here
 * and the claim the counter has nothing else pointing at it: a deployment lost
 * in that window would leave a delta nobody ever looks at again. Anything taken
 * long enough ago to mean that happened goes back on the dirty set to be taken
 * again — by whichever deployment gets to it, this one included.
 */
const DRAIN_SCRIPT = `
local abandoned = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[4]) or {}
for i = 1, #abandoned do
    redis.call('SADD', KEYS[1], abandoned[i])
    redis.call('ZREM', KEYS[2], abandoned[i])
end
local taken = redis.call('SPOP', KEYS[1], ARGV[1]) or {}
-- Nothing taken means the dirty set is empty, including anything just put back
-- above, so the SCARD below could only be 0. Returning it directly matters
-- because most buckets are idle on most cycles: SPOP is a write and doesn't
-- count as a keyspace read, so skipping the SCARD is what keeps an idle
-- bucket's drain from registering as a cache miss.
if #taken == 0 then return { taken, 0 } end
for i = 1, #taken do
    redis.call('ZADD', KEYS[2], ARGV[2], taken[i])
end
redis.call('PEXPIRE', KEYS[2], ARGV[3])
return { taken, redis.call('SCARD', KEYS[1]) }
`;

/**
 * KEYS: delta, pending, pending index, in-flight set, claimed, dirty set. ARGV:
 * nonce, index value, ttl, in-flight member, claim time.
 *
 * The rename is the claim, and it is atomic: if two flushes race for one delta,
 * one takes all of it and the other sees nothing. Increments arriving mid-flush
 * start a fresh delta and go out on the next cycle.
 *
 * A counter with a claim still outstanding is not claimed again; it goes back
 * on the dirty set. Its writes have to reach the store in the order their fence
 * tokens were handed out, or a late one is refused as already applied. The
 * outstanding claim counts only while its pending index entry does, so a claim
 * that was lost doesn't hold the counter forever.
 *
 * The claim is also where the counter stops being in flight, in the same step:
 * from here the pending key is what records that it has amounts waiting, so
 * this hands the counter from one durable record to the next without a gap in
 * between. A counter whose delta is already gone was flushed by someone else,
 * and stops being in flight just the same.
 */
const CLAIM_SCRIPT = `
redis.call('ZREM', KEYS[4], ARGV[4])
if redis.call('EXISTS', KEYS[1]) == 0 then return nil end
local holder = redis.call('HGET', KEYS[5], ARGV[4])
if holder and redis.call('HEXISTS', KEYS[3], holder) == 1 then
    redis.call('SADD', KEYS[6], ARGV[4])
    redis.call('PEXPIRE', KEYS[6], ARGV[3])
    return nil
end
redis.call('RENAME', KEYS[1], KEYS[2])
redis.call('HSET', KEYS[2], '${CLAIM_FIELD}', ARGV[5])
redis.call('PEXPIRE', KEYS[2], ARGV[3])
redis.call('HSET', KEYS[3], ARGV[1], ARGV[2])
redis.call('PEXPIRE', KEYS[3], ARGV[3])
redis.call('HSET', KEYS[5], ARGV[4], ARGV[1])
redis.call('PEXPIRE', KEYS[5], ARGV[3])
return redis.call('HGETALL', KEYS[2])
`;

/**
 * KEYS: pending (abandoned), pending (fresh), pending index, claimed. ARGV:
 * abandoned nonce, fresh nonce, fresh index value, ttl, claim time, member.
 *
 * Re-claims an abandoned claim under a new nonce. The pending index is read
 * without removing anything, so every deployment sees every abandoned claim at
 * once; this rename is what stops more than one of them from writing the same
 * amounts onward. Re-stamping the claim time also restarts the clock, so a
 * deployment that dies holding the re-claim doesn't have it swept instantly.
 *
 * Returns `{1, amounts}` when the re-claim was taken. When it wasn't, returns
 * `{0, had}` where `had` says whether this call is the one that removed the
 * index entry — which is the difference between another deployment having
 * re-keyed the claim first, and the claim's amounts having left the cache while
 * the entry pointing at them stayed. The first is routine; the second is usage
 * lost. Only doing the removal here can tell them apart, because between a
 * separate read and delete the other deployment could land either way.
 */
const RECLAIM_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then
    local had = redis.call('HDEL', KEYS[3], ARGV[1])
    if redis.call('HGET', KEYS[4], ARGV[6]) == ARGV[1] then
        redis.call('HDEL', KEYS[4], ARGV[6])
    end
    return { 0, had }
end
redis.call('RENAME', KEYS[1], KEYS[2])
redis.call('HSET', KEYS[2], '${CLAIM_FIELD}', ARGV[5])
redis.call('PEXPIRE', KEYS[2], ARGV[4])
redis.call('HDEL', KEYS[3], ARGV[1])
redis.call('HSET', KEYS[3], ARGV[2], ARGV[3])
redis.call('PEXPIRE', KEYS[3], ARGV[4])
redis.call('HSET', KEYS[4], ARGV[6], ARGV[2])
redis.call('PEXPIRE', KEYS[4], ARGV[4])
return { 1, redis.call('HGETALL', KEYS[2]) }
`;

/**
 * KEYS: pending, token. ARGV: now, the write's paths (JSON), writer id.
 *
 * Records the write a claim is about to send, under a fresh fence token, so
 * whoever holds the claim later can send the same write again under the same
 * token: the store applies it once whichever copy arrives first. Returns the
 * token, or nil when the claim is no longer held here.
 *
 * Tokens increase per bucket, and start from the clock so they keep increasing
 * if the token key is ever lost.
 */
const INTENT_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return false end
local last = tonumber(redis.call('GET', KEYS[2]) or '0')
local token = string.format('%.0f', math.max(tonumber(ARGV[1]), last + 1))
redis.call('SET', KEYS[2], token)
redis.call('HSET', KEYS[1], '${INTENT_FIELD}',
    '{"writer":"' .. ARGV[3] .. '","token":' .. token .. ',"paths":' .. ARGV[2] .. '}')
return token
`;

/**
 * KEYS: base, pending, pending index, delta, tracked set, base sequence,
 * claimed. ARGV: nonce, ttl, sequence, member, then the authoritative
 * path/value pairs.
 *
 * Replaces the base with what the KV store now holds, which is how the base
 * picks up other deployments' contributions without a separate read. Two
 * flushes settling out of order must not leave the older view in place, so a
 * settle only replaces a base laid down by a settle that finished before it —
 * ordered by the sequence each took when its write came back.
 *
 * Ordering by sequence rather than by which view holds the larger total is what
 * lets a counter go down at all: an amount can be corrected downwards, and
 * comparing totals reads that correction as the stale view it must refuse,
 * pinning the base to the pre-correction number for as long as it lives.
 *
 * The counter leaves the tracked set here, but only if nothing has started a
 * fresh delta for it in the meantime — checking and removing in the same step
 * is what stops an increment that landed mid-settle from being forgotten.
 */
const SETTLE_SCRIPT = `
local current = redis.call('GET', KEYS[6])
local replace = true
if current and tonumber(current) > tonumber(ARGV[3]) then
    replace = false
end
if replace then
    redis.call('DEL', KEYS[1])
    for i = 5, #ARGV, 2 do
        redis.call('HSET', KEYS[1], ARGV[i], ARGV[i + 1])
    end
    redis.call('PEXPIRE', KEYS[1], ARGV[2])
    redis.call('SET', KEYS[6], ARGV[3], 'PX', ARGV[2])
end
redis.call('DEL', KEYS[2], KEYS[8], KEYS[9])
redis.call('HDEL', KEYS[3], ARGV[1])
if redis.call('HGET', KEYS[7], ARGV[4]) == ARGV[1] then
    redis.call('HDEL', KEYS[7], ARGV[4])
end
if redis.call('EXISTS', KEYS[4]) == 0 then
    redis.call('SREM', KEYS[5], ARGV[4])
end
return 1
`;

/**
 * KEYS: pending, pending index, delta, tracked set, claimed. ARGV: nonce,
 * member.
 *
 * Forgets a claim without touching the base, for the cases where nothing was
 * written onward and replacing the base would throw away a good one. Leaves the
 * tracked set on the same terms as a settle.
 */
const RETIRE_SCRIPT = `
redis.call('DEL', KEYS[1])
redis.call('HDEL', KEYS[2], ARGV[1])
if redis.call('HGET', KEYS[5], ARGV[2]) == ARGV[1] then
    redis.call('HDEL', KEYS[5], ARGV[2])
end
if redis.call('EXISTS', KEYS[3]) == 0 then
    redis.call('SREM', KEYS[4], ARGV[2])
end
return 1
`;

/**
 * KEYS: tracked set, dirty set, in-flight set. ARGV: ttl, delta key prefix.
 *
 * Puts back anything the working list has lost. A counter still holding a
 * delta, but on neither the dirty set nor in flight, is one no flush will ever
 * reach: nothing points at it any more, and it will sit there being read from
 * until its TTL takes it and the amounts go with it.
 *
 * A tracked counter with no delta left is the ordinary case — it settled, or it
 * is between the claim and the write — and its entry is simply retired, so this
 * sweep costs the same next time regardless of how much has passed through the
 * bucket.
 *
 * The delta key is built here rather than declared, which is safe only because
 * every key in this scheme carries the bucket as its hash tag and so lives in
 * the one slot this script is already running against.
 */
const RECONCILE_SCRIPT = `
local tracked = redis.call('SMEMBERS', KEYS[1])
local recovered = 0
for i = 1, #tracked do
    local member = tracked[i]
    if redis.call('SISMEMBER', KEYS[2], member) == 0
        and not redis.call('ZSCORE', KEYS[3], member) then
        if redis.call('EXISTS', ARGV[2] .. member) == 1 then
            redis.call('SADD', KEYS[2], member)
            recovered = recovered + 1
        else
            redis.call('SREM', KEYS[1], member)
        end
    end
end
if recovered > 0 then redis.call('PEXPIRE', KEYS[2], ARGV[1]) end
return recovered
`;

/**
 * KEYS: base, fence token. ARGV: ttl, the fence token the store was read under,
 * then path/value pairs.
 *
 * Lays down a base only where there is none and no write has been sent since
 * the store was read: one that has is in the store but not in what was read,
 * and applying it would add it to a base that never had it taken out.
 */
const SEED_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
if (redis.call('GET', KEYS[2]) or '') ~= ARGV[2] then return 0 end
for i = 3, #ARGV, 2 do
    redis.call('HSET', KEYS[1], ARGV[i], ARGV[i + 1])
end
redis.call('PEXPIRE', KEYS[1], ARGV[1])
return 1
`;

/**
 * KEYS: pending, base, base sequence. ARGV: paths found already applied.
 *
 * Takes paths an earlier copy of the write already applied off a claim, and
 * drops the cached base in the same step: the base may or may not have them,
 * and the store does, so the next read seeds a fresh one from the store.
 */
const FENCED_SCRIPT = `
redis.call('HDEL', KEYS[1], '${INTENT_FIELD}')
for i = 1, #ARGV do
    redis.call('HDEL', KEYS[1], ARGV[i])
end
redis.call('DEL', KEYS[2], KEYS[3])
return 1
`;

type ScriptRunner = {
    meterIncr(...args: string[]): Promise<BufferedReply>;
    meterRead(...args: string[]): Promise<BufferedReply>;
    meterApply(...args: string[]): Promise<number>;
    meterFenced(...args: string[]): Promise<number>;
    meterDrain(...args: string[]): Promise<[string[], number]>;
    meterClaim(...args: string[]): Promise<string[] | null>;
    /** `[1, amounts]` when re-claimed, `[0, hadIndexEntry]` when not. */
    meterReclaim(...args: string[]): Promise<[number, string[] | number]>;
    meterIntent(...args: string[]): Promise<string | null>;
    meterSettle(...args: string[]): Promise<number>;
    meterRetire(...args: string[]): Promise<number>;
    meterReconcile(...args: string[]): Promise<number>;
    meterSeed(...args: string[]): Promise<number>;
    incr(key: string): Promise<number>;
};

// -- MeteringBufferStore ----------------------------------------------

/** An `incr` neither write of which was applied, so it is safe to resend. */
export class IncrNotAppliedError extends Error {}

/**
 * Whether the store answered a write with a refusal on its only attempt: a 4xx
 * is never applied. A timeout, a 5xx or a retried request may have been.
 */
const isRefusedUnapplied = (error: unknown): boolean => {
    const meta = (
        error as {
            $metadata?: { httpStatusCode?: number; attempts?: number };
        } | null
    )?.$metadata;
    const status = meta?.httpStatusCode;
    return (
        status !== undefined &&
        status >= 400 &&
        status < 500 &&
        (meta?.attempts ?? 1) <= 1
    );
};

/**
 * Absorbs metering counter increments in the cache and writes each counter
 * onward once per cycle instead of once per call.
 *
 * This stands in for the `incr` and `get` operations of `stores.kv` for
 * metering counters, and it is the only place that knows any buffering happens:
 * callers pass the same arguments and read the same running totals either way.
 *
 * The running total a caller gets back is this deployment's view — its own
 * buffered increments plus everything the KV store held as of the last cycle.
 * For an actor served by a single deployment that is exact at all times. When a
 * decision genuinely turns on the number, `readExact` is the way to be sure.
 */
export class MeteringBufferStore extends PuterStore {
    #flushTimer: ReturnType<typeof setTimeout> | null = null;
    #stopped = false;
    #definedScripts = false;
    #absorbedCount = 0;
    #flushedCount = 0;
    #droppedPathCount = 0;
    #cyclesSinceReport = 0;
    #cyclesSinceReconcile = 0;
    #writerId: string | null = null;

    /**
     * `${key}\n${path}` pairs the KV store has refused on their own; see
     * `#settle`. Scoped to the counter as well as the path name — a write
     * refused for one counter (an oversized item, say) says nothing about
     * whether the same path name is writable on a different one.
     */
    #unwritablePaths = new Set<string>();

    /** Key → when this node last ran a real exact read for it; see `readExact`. */
    #lastExactReadAt = new Map<string, number>();

    /**
     * Cache key → the `getSummed`/`getCached` compute filling it, so concurrent
     * callers share one.
     */
    #summedInFlight = new Map<string, Promise<unknown>>();

    /**
     * Cache key → how many times `forgetSummed` has dropped it. A compute that
     * started before a drop must not cache its (now stale) answer after the
     * drop — it checks this against the value it started with before writing
     * the cache.
     */
    #summedGeneration = new Map<string, number>();

    // -- Lifecycle ----------------------------------------------------

    override onServerStart(): void {
        this.#defineScripts();
        this.#scheduleFlush();
    }

    override async onServerShutdown(): Promise<void> {
        this.#stopped = true;
        if (this.#flushTimer) {
            clearTimeout(this.#flushTimer);
            this.#flushTimer = null;
        }

        // Best-effort drain. The flush interval, not this, is what bounds how
        // much can be lost — a host that dies gives no signal at all.
        try {
            for (let pass = 0; pass < 10; pass++) {
                if ((await this.flushCycle()) === 0) break;
            }
        } catch (e) {
            console.warn('[metering] shutdown flush failed', e);
        }
    }

    // -- Public API ---------------------------------------------------

    /**
     * Increment a counter whose running total the caller acts on. Returns the
     * counter's value after the increment, as `stores.kv.incr` does, plus
     * whether that value is known to account for every deployment.
     */
    async incr(
        input: IncrInput,
    ): Promise<{ res: RecursiveRecord<number>; exact: boolean }> {
        let buffered = false;
        try {
            const snapshot = await this.#buffer(input);
            buffered = true;
            let total: FlatAmounts;
            if (Object.keys(snapshot.base).length > 0) {
                total = addAmounts(snapshot.base, snapshot.delta);
            } else {
                const seeded = await this.#seedBase(input.key, snapshot);
                total = addAmounts(seeded.persisted, seeded.buffered);
            }
            return { res: unflattenAmounts(total), exact: false };
        } catch (e) {
            // A counter that decides whether someone may spend is never worth
            // dropping, so fall back to writing it directly. That value is
            // authoritative, hence exact.
            console.warn(
                `[metering] buffered incr failed, writing through: ${(e as Error).message}`,
            );
            let res: RecursiveRecord<number>;
            try {
                ({ res } = await this.#writeThrough(input));
            } catch (writeError) {
                if (
                    !buffered &&
                    isRedisUnavailable(e) &&
                    isRefusedUnapplied(writeError)
                ) {
                    throw new IncrNotAppliedError(
                        (writeError as Error).message,
                        { cause: writeError },
                    );
                }
                throw writeError;
            }
            // A buffered copy, or a timed-out one that may land, comes back out.
            if (buffered || isCommandTimeout(e)) void this.#unbuffer(input);
            // The cached base doesn't have this write; the next read reseeds it.
            void this.forgetBase(input.key);
            return { res, exact: true };
        }
    }

    /**
     * Increment an aggregate counter that only feeds reporting. Nothing reads
     * these to make a decision, so there is no running total to return.
     */
    async incrAux(input: IncrInput): Promise<void> {
        try {
            await this.#buffer(input);
        } catch (e) {
            console.warn(
                `[metering] buffered aux incr failed, writing through: ${(e as Error).message}`,
            );
            await this.#writeThrough(input);
            if (isCommandTimeout(e)) void this.#unbuffer(input);
        }
    }

    /**
     * Read counters, including increments buffered but not yet written onward.
     * Mirrors `stores.kv.get`: one key in, one value out; an array in, an array
     * out.
     *
     * An array read batches the keys this deployment has no cached base for (or
     * couldn't answer from the cache) into a single `stores.kv.get` rather than
     * one per key. Aggregates bypass bases so their cache lifetime starts with
     * a fresh store read while still including pending increments.
     */
    async get({
        key,
        bypassBase = false,
    }: {
        key: string | string[];
        bypassBase?: boolean;
    }): Promise<{ res: unknown | null | (unknown | null)[] }> {
        if (!Array.isArray(key)) {
            const value = await this.#readThrough(key, bypassBase).catch(
                (e: Error) => {
                    console.warn(
                        `[metering] buffered read failed, reading through: ${e.message}`,
                    );
                    return this.stores.kv
                        .get({ key })
                        .then(({ res }) => res ?? null);
                },
            );
            return { res: value };
        }

        const keys = key;
        const results: (unknown | null)[] = new Array(keys.length).fill(null);
        const snapshots: (BufferedRead | null)[] = new Array(keys.length).fill(
            null,
        );
        const misses: number[] = [];

        const reads = await runWithConcurrencyLimitSettled(
            keys,
            BUFFER_IO_CONCURRENCY,
            (k) => this.#readBuffered(k),
        );
        reads.forEach((read, i) => {
            if (read.status === 'fulfilled') {
                const { delta, base } = read.value;
                if (!bypassBase && Object.keys(base).length > 0) {
                    results[i] = mergedOrNull(base, delta);
                    return;
                }
                snapshots[i] = read.value;
            } else {
                console.warn(
                    `[metering] buffered read failed, reading through: ${(read.reason as Error).message}`,
                );
            }
            misses.push(i);
        });

        if (misses.length > 0) {
            const fetched = await this.#readStoreAndBuffer(
                misses.map((i) => keys[i]!),
                misses.map((i) => snapshots[i]!),
            );
            await runWithConcurrencyLimit(
                misses,
                BUFFER_IO_CONCURRENCY,
                async (i, idx) => {
                    const read = fetched[idx]!;
                    const persisted = bypassBase
                        ? flattenAmounts(read.stored)
                        : await this.#cacheBase(keys[i]!, read);
                    results[i] = mergedOrNull(persisted, read.buffered);
                },
            );
        }

        return { res: results };
    }

    /**
     * Read a counter with everything this deployment has buffered for it
     * written onward first, then read back strongly consistently — the only
     * read that costs extra. `minIntervalMs`, when given, answers from the
     * ordinary buffered view instead if this node read exact for `key` more
     * recently than that.
     */
    async readExact({
        key,
        minIntervalMs,
    }: {
        key: string;
        minIntervalMs?: number;
    }): Promise<{ res: unknown }> {
        if (minIntervalMs) {
            const now = Date.now();
            const last = this.#lastExactReadAt.get(key);
            if (last !== undefined && now - last < minIntervalMs) {
                try {
                    return { res: await this.#readThrough(key) };
                } catch (e) {
                    console.warn(
                        `[metering] throttled exact read fell back for ${key}: ${(e as Error).message}`,
                    );
                }
            } else {
                this.#rememberExactRead(key, now);
            }
        }

        try {
            await this.#flushOne(bucketTag(key), key);
        } catch (e) {
            console.warn(
                `[metering] exact read could not flush ${key}: ${(e as Error).message}`,
            );
        }
        // Whatever is still buffered, a claim another deployment holds and
        // usage that arrived behind it included, isn't in the store yet.
        const [{ stored, buffered }] = await this.#readStoreAndBuffer(key);
        if (Object.keys(buffered).length === 0) return { res: stored };
        return { res: mergedOrNull(flattenAmounts(stored), buffered) };
    }

    #rememberExactRead(key: string, now: number): void {
        if (
            this.#lastExactReadAt.size >= EXACT_READ_MEMO_LIMIT &&
            !this.#lastExactReadAt.has(key)
        ) {
            const oldest = this.#lastExactReadAt.keys().next().value;
            if (oldest !== undefined) this.#lastExactReadAt.delete(oldest);
        }
        this.#lastExactReadAt.set(key, now);
    }

    /**
     * Forget the cached view of what the store holds for a counter, so the next
     * read seeds it from the store again.
     *
     * For a counter corrected outside this buffer's own accounting — an
     * adjustment applied to the record itself rather than metered onto it —
     * where the cached view would otherwise keep answering with what it had
     * until the correction settles. Buffered increments are deliberately left
     * alone: they are amounts the store hasn't seen yet, and the seeded view is
     * what they are added to.
     *
     * Never throws. The correction is in the store either way; failing the call
     * that made it over a cache that is about to be replaced anyway would be
     * the worse outcome.
     */
    async forgetBase(key: string): Promise<void> {
        const tag = bucketTag(key);
        try {
            await sendAsUndo(() =>
                this.clients.redis.del(baseKey(tag, key), baseSeqKey(tag, key)),
            );
        } catch (e) {
            console.warn(
                `[metering] cached base not dropped for ${key}: ${(e as Error).message}`,
            );
        }
    }

    /** When a counter's key should expire, per `meteringRetentionMonths`. */
    expiryFor(key: string): number | undefined {
        return meteringRecordExpiresAt(
            key,
            resolveMeteringRetentionMonths(this.config),
        );
    }

    /**
     * Sum of `keys` (one `get` per call, itself batched into one store read for
     * whatever isn't cached), cached under `cacheKey` for `maxAgeMs`. For a
     * read spread across many small items — a detail breakdown's 100 shards —
     * where the exact millisecond it catches up to the latest write matters far
     * less than not paying for a batch read on every call.
     *
     * `maxAgeMs <= 0` disables caching outright — every call sums fresh. See
     * `#cached` for the caching behavior itself.
     */
    async getSummed({
        keys,
        cacheKey,
        maxAgeMs,
    }: {
        keys: string[];
        cacheKey: string;
        maxAgeMs: number;
    }): Promise<unknown> {
        return this.#cached({
            cacheKey,
            maxAgeMs,
            compute: async () => {
                const { res } = await this.get({ key: keys, bypassBase: true });
                return sumResults(res as (unknown | null)[]);
            },
        });
    }

    /**
     * Cache an arbitrary read under `cacheKey`, same slot family and
     * invalidation as `getSummed` — `forgetSummed(cacheKey)` drops either kind.
     * For an assembled read too shaped to fit `getSummed`'s "sum these keys" —
     * a prefix listing folded into a map, say — but still worth sharing its
     * caching discipline.
     */
    async getCached<T>({
        cacheKey,
        maxAgeMs,
        compute,
    }: {
        cacheKey: string;
        maxAgeMs: number;
        compute: () => Promise<T>;
    }): Promise<T> {
        return this.#cached({ cacheKey, maxAgeMs, compute });
    }

    /**
     * The cache/invalidation machinery behind `getSummed` and `getCached`: a
     * redis slot per `cacheKey`, single-flighted so concurrent callers share
     * one compute, generation-checked so a `forgetSummed` mid-compute doesn't
     * let its (now stale) answer land in the cache after it.
     *
     * A cache miss is a normal outcome and degrades to an uncached compute,
     * never to an error: a cache that can't be reached is this deployment's
     * problem, not a reason to fail the read it exists to speed up. A failure
     * in `compute` itself is the caller's to see, and nothing is cached for
     * it.
     *
     * `maxAgeMs <= 0` disables caching outright — every call computes fresh.
     */
    async #cached<T>({
        cacheKey,
        maxAgeMs,
        compute,
    }: {
        cacheKey: string;
        maxAgeMs: number;
        compute: () => Promise<T>;
    }): Promise<T> {
        if (!(maxAgeMs > 0)) return compute();

        const cacheSlot = summedCacheKey(cacheKey);
        try {
            const cached = await this.clients.redis.get(cacheSlot);
            if (cached !== null) return JSON.parse(cached);
        } catch (e) {
            console.warn(
                `[metering] cached read failed for ${cacheKey}: ${(e as Error).message}`,
            );
        }

        const inFlight = this.#summedInFlight.get(cacheSlot);
        if (inFlight) return inFlight as Promise<T>;

        const startGeneration = this.#summedGeneration.get(cacheSlot) ?? 0;
        const computed = compute()
            .then(async (value) => {
                // A `forgetSummed` that landed while this was running means
                // the answer here is already stale — caching it would put
                // the old view right back for another `maxAgeMs`.
                if (
                    (this.#summedGeneration.get(cacheSlot) ?? 0) ===
                    startGeneration
                ) {
                    try {
                        await this.clients.redis.set(
                            cacheSlot,
                            JSON.stringify(value),
                            'PX',
                            maxAgeMs,
                        );
                    } catch (e) {
                        console.warn(
                            `[metering] cached write failed for ${cacheKey}: ${(e as Error).message}`,
                        );
                    }
                }
                return value;
            })
            .finally(() => {
                if (this.#summedInFlight.get(cacheSlot) === computed) {
                    this.#summedInFlight.delete(cacheSlot);
                }
            });
        this.#summedInFlight.set(cacheSlot, computed);
        return computed;
    }

    /**
     * Drop a `getSummed`/`getCached` cache entry, so the next call computes
     * fresh instead of answering with a value an intervening write has made
     * stale. Never throws: the write that made the cache stale already landed,
     * and failing the call that made it over a cache entry that will expire on
     * its own anyway would be the worse outcome.
     */
    async forgetSummed(cacheKey: string): Promise<void> {
        const cacheSlot = summedCacheKey(cacheKey);
        this.#bumpSummedGeneration(cacheSlot);
        // A compute already running read the old state; don't let callers join it.
        this.#summedInFlight.delete(cacheSlot);
        try {
            await this.clients.redis.del(cacheSlot);
        } catch (e) {
            console.warn(
                `[metering] summed cache not dropped for ${cacheKey}: ${(e as Error).message}`,
            );
        }
    }

    #bumpSummedGeneration(cacheSlot: string): void {
        if (
            this.#summedGeneration.size >= SUMMED_GENERATION_MEMO_LIMIT &&
            !this.#summedGeneration.has(cacheSlot)
        ) {
            const oldest = this.#summedGeneration.keys().next().value;
            if (oldest !== undefined) this.#summedGeneration.delete(oldest);
        }
        this.#summedGeneration.set(
            cacheSlot,
            (this.#summedGeneration.get(cacheSlot) ?? 0) + 1,
        );
    }

    // -- Internals: client & scripts ----------------------------------

    get #redis(): ScriptRunner {
        this.#defineScripts();
        return this.clients.redis as unknown as ScriptRunner;
    }

    #defineScripts(): void {
        if (this.#definedScripts) return;
        this.#definedScripts = true;
        const client = this.clients.redis;
        client.defineCommand('meterIncr', {
            numberOfKeys: 6,
            lua: INCR_SCRIPT,
        });
        client.defineCommand('meterRead', {
            numberOfKeys: 4,
            lua: READ_SCRIPT,
        });
        client.defineCommand('meterApply', {
            numberOfKeys: 2,
            lua: APPLY_SCRIPT,
        });
        client.defineCommand('meterFenced', {
            numberOfKeys: 3,
            lua: FENCED_SCRIPT,
        });
        client.defineCommand('meterDrain', {
            numberOfKeys: 2,
            lua: DRAIN_SCRIPT,
        });
        client.defineCommand('meterClaim', {
            numberOfKeys: 6,
            lua: CLAIM_SCRIPT,
        });
        client.defineCommand('meterReclaim', {
            numberOfKeys: 4,
            lua: RECLAIM_SCRIPT,
        });
        client.defineCommand('meterIntent', {
            numberOfKeys: 2,
            lua: INTENT_SCRIPT,
        });
        client.defineCommand('meterSettle', {
            numberOfKeys: 9,
            lua: SETTLE_SCRIPT,
        });
        client.defineCommand('meterRetire', {
            numberOfKeys: 5,
            lua: RETIRE_SCRIPT,
        });
        client.defineCommand('meterReconcile', {
            numberOfKeys: 3,
            lua: RECONCILE_SCRIPT,
        });
        client.defineCommand('meterSeed', {
            numberOfKeys: 2,
            lua: SEED_SCRIPT,
        });
    }

    // -- Internals: writes --------------------------------------------

    /** Best-effort: an increment it can't take back out is flushed as well. */
    async #unbuffer({ key, pathAndAmountMap }: IncrInput): Promise<void> {
        const negated: Record<string, number> = {};
        for (const [path, amount] of Object.entries(pathAndAmountMap))
            negated[path] = -amount;
        try {
            await sendAsUndo(() =>
                this.#buffer({ key, pathAndAmountMap: negated }),
            );
        } catch (e) {
            const message = (e as Error).message;
            console.warn(
                isCommandTimeout(e)
                    ? `[metering] taking back a written-through incr timed out; it may be counted once more or not at all: ${message}`
                    : `[metering] written-through incr is still buffered and will be counted twice: ${message}`,
            );
        }
    }

    #writeThrough(input: IncrInput): Promise<{ res: RecursiveRecord<number> }> {
        return this.stores.kv.incr({
            ...input,
            expireAt: this.expiryFor(input.key),
        }) as Promise<{
            res: RecursiveRecord<number>;
        }>;
    }

    /** Buffers the increment and answers with the counter as of it. */
    async #buffer({ key, pathAndAmountMap }: IncrInput): Promise<BufferedRead> {
        const tag = bucketTag(key);
        const reply = await this.#redis.meterIncr(
            deltaKey(tag, key),
            baseKey(tag, key),
            dirtyKey(tag),
            trackedKey(tag),
            claimedKey(tag),
            tokenKey(tag),
            String(BUFFER_TTL_MS),
            key,
            pendingKey(tag, ''),
            ...toScriptArgs(pathAndAmountMap),
        );
        this.#absorbedCount++;
        absorbedCounter.add(1);
        return toBufferedRead(reply);
    }

    /**
     * The base mirrors what the KV store holds, so a counter the cache has not
     * seen yet — a new month, or one whose base has expired — has to be fetched
     * once. Until it expires the base is maintained from what the KV store
     * returns, and increments are served from the cache alone. A counter with
     * nothing stored against it yet seeds nothing, so it keeps reading for that
     * first cycle; reads are the cheap direction and it is over within
     * seconds.
     *
     * Returns what the store holds and what is still buffered as of `snapshot`,
     * the caller's own view of the buffer: the store is read in order with it,
     * or a flush landing in between would be counted from both.
     */
    async #seedBase(
        key: string,
        snapshot: BufferedRead,
    ): Promise<{ persisted: FlatAmounts; buffered: FlatAmounts }> {
        const [read] = await this.#readStoreAndBuffer(key, [snapshot]);
        return {
            persisted: await this.#cacheBase(key, read!),
            buffered: read!.buffered,
        };
    }

    async #cacheBase(
        key: string,
        { stored, seedToken }: StoreAndBufferRead,
    ): Promise<FlatAmounts> {
        const persisted = flattenAmounts(stored);
        if (seedToken === null || Object.keys(persisted).length === 0)
            return persisted;

        const tag = bucketTag(key);
        try {
            await this.#redis.meterSeed(
                baseKey(tag, key),
                tokenKey(tag),
                String(BASE_TTL_MS),
                seedToken,
                ...toScriptArgs(persisted),
            );
        } catch (e) {
            // A flush may already have persisted the increment. Retrying it
            // through the write-through fallback would charge it twice.
            console.warn(
                `[metering] could not cache the base of ${key}: ${(e as Error).message}`,
            );
        }
        return persisted;
    }

    // -- Internals: reads ---------------------------------------------

    /**
     * This deployment's cached delta and base for a counter, straight from
     * redis.
     */
    async #readBuffered(key: string): Promise<BufferedRead> {
        const tag = bucketTag(key);
        return toBufferedRead(
            await this.#redis.meterRead(
                deltaKey(tag, key),
                baseKey(tag, key),
                claimedKey(tag),
                tokenKey(tag),
                key,
                pendingKey(tag, ''),
            ),
        );
    }

    async #readThrough(
        key: string,
        bypassBase = false,
    ): Promise<unknown | null> {
        const snapshot = await this.#readBuffered(key);
        const { delta, base } = snapshot;
        if (!bypassBase && Object.keys(base).length > 0)
            return mergedOrNull(base, delta);
        // Seeded, or every read of a counter this node never increments would
        // reach the store.
        const { persisted, buffered } = await this.#seedBase(key, snapshot);
        return mergedOrNull(persisted, buffered);
    }

    /**
     * Order buffer snapshots around consistent store reads to avoid losing
     * flushed usage. Retry changed claims together; new increments alone do not
     * move amounts to the store and do not invalidate the first snapshot.
     *
     * A write that is out across a read changes nothing in the buffer when it
     * lands, so the store's fence is what says whether its amounts are in the
     * store already; see `notYetStored`.
     */
    async #readStoreAndBuffer(
        key: string | string[],
        snapshots?: (BufferedRead | null)[],
    ): Promise<StoreAndBufferRead[]> {
        const multi = Array.isArray(key);
        const keys = multi ? key : [key];
        const initial = snapshots ?? [await this.#readBuffered(keys[0]!)];
        let pending = keys.map((k, i) => ({
            key: k,
            index: i,
            before: initial[i] ?? null,
        }));
        const results: StoreAndBufferRead[] = new Array(keys.length);
        for (let attempt = 1; pending.length > 0; attempt++) {
            // One cache has one writer, so any intent names it.
            const fenceWriter = pending.find((item) => item.before?.intent)
                ?.before?.intent?.writer;
            const { res, fences } = await this.stores.kv.get({
                key: multi ? pending.map((item) => item.key) : pending[0]!.key,
                consistentRead: true,
                fenceWriter,
            });
            const stored = multi ? (res as unknown[]) : [res];
            const applied = multi ? (fences as number[] | undefined) : [fences];
            const checks =
                attempt < EXACT_READ_ATTEMPTS
                    ? await runWithConcurrencyLimitSettled(
                          pending,
                          BUFFER_IO_CONCURRENCY,
                          (item) => this.#readBuffered(item.key),
                      )
                    : [];
            const retry: typeof pending = [];
            pending.forEach((item, i) => {
                const check = checks[i];
                if (check?.status === 'fulfilled') {
                    const after = check.value;
                    const before = item.before;
                    // The token catches a whole claim starting and finishing
                    // between snapshots, even when new increments hide it. A
                    // write sent since `before` may be in the store read, and
                    // only a snapshot holding its intent can be checked for it.
                    const unchanged =
                        before &&
                        before.intent?.token === after.intent?.token &&
                        (sameAmounts(before.delta, after.delta) ||
                            (before.writeToken === after.writeToken &&
                                before.claimId === after.claimId &&
                                sameAmounts(before.claim, after.claim) &&
                                Object.entries(before.delta).every(
                                    ([path, amount]) =>
                                        (after.delta[path] ?? 0) >= amount,
                                ) &&
                                Object.entries(after.delta).every(
                                    ([path, amount]) =>
                                        amount >= (before.delta[path] ?? 0),
                                )));
                    if (!unchanged) {
                        retry.push({ ...item, before: after });
                        return;
                    }
                } else if (check?.status === 'rejected' && !multi) {
                    throw check.reason;
                }
                const { before } = item;
                const fence =
                    before?.intent?.writer === fenceWriter
                        ? Number(applied?.[i] ?? 0)
                        : 0;
                results[item.index] = {
                    stored: stored[i],
                    buffered: notYetStored(before, fence),
                    seedToken:
                        before && !before.intent ? before.writeToken : null,
                };
            });
            pending = retry;
        }
        return results;
    }

    // -- Internals: flush ---------------------------------------------

    #scheduleFlush(): void {
        if (this.#stopped) return;
        const configured = this.config.meteringBufferFlushMs;
        const delay =
            (configured && configured > 0 ? configured : FLUSH_INTERVAL_MS) +
            (Math.random() * 2 - 1) * FLUSH_JITTER_MS;
        this.#flushTimer = setTimeout(() => {
            this.flushCycle()
                .catch((e) => {
                    console.error('[metering] flush cycle failed', e);
                })
                .finally(() => this.#scheduleFlush());
        }, delay);
        this.#flushTimer.unref?.();
    }

    /**
     * Write one cycle's worth of buffered counters onward. Driven by the flush
     * timer; returns how many counters it handled so a drain loop knows when
     * there is nothing left.
     */
    async flushCycle(): Promise<number> {
        const work: Array<() => Promise<void>> = [];
        let truncated = 0;

        // Before the drain, so anything put back joins this cycle rather than
        // waiting for the next one.
        if (++this.#cyclesSinceReconcile >= CYCLES_PER_RECONCILE) {
            this.#cyclesSinceReconcile = 0;
            await this.reconcile();
        }

        // Settled, not all-or-nothing: one bucket the cache could not answer
        // for must not discard the other 63 buckets' work for this cycle.
        const drained = await Promise.allSettled(
            Array.from({ length: BUCKET_COUNT }, (_, bucket) =>
                this.#drainBucket(`m${bucket}`),
            ),
        );

        const buckets = [];
        for (const outcome of drained) {
            if (outcome.status === 'fulfilled') {
                buckets.push(outcome.value);
                continue;
            }
            console.warn(
                `[metering] could not take a bucket's counters: ${(outcome.reason as Error)?.message}`,
            );
        }

        for (const bucket of buckets) {
            if (bucket.truncated) truncated++;
            for (const key of bucket.keys) {
                work.push(() => this.#flushOne(bucket.tag, key));
            }
            for (const orphan of bucket.orphans) {
                work.push(() => this.#settleOrphan(bucket.tag, orphan));
            }
        }

        if (truncated > 0) {
            console.warn(
                `[metering] ${truncated} bucket(s) still held counters after this deployment took its share; they go out on a following cycle, or to another deployment`,
            );
        }

        const outcomes = await runWithConcurrencyLimitSettled(
            work,
            BUFFER_IO_CONCURRENCY,
            (run) => run(),
        );
        for (const outcome of outcomes) {
            // Leaving the claim in place is what makes this safe: the sweep
            // re-drives it.
            if (outcome.status === 'rejected') {
                console.warn(
                    `[metering] settle failed: ${(outcome.reason as Error)?.message}`,
                );
            }
        }

        settledCounter.add(work.length);
        this.#reportCompression(work.length);
        return work.length;
    }

    /**
     * Put back anything the dirty sets have lost, across every bucket.
     *
     * Settled per bucket for the same reason the drain is: a bucket the cache
     * could not answer for is one bucket's worth of counters left for the next
     * sweep, not a reason to skip the other 63.
     */
    async reconcile(): Promise<void> {
        const swept = await Promise.allSettled(
            Array.from({ length: BUCKET_COUNT }, (_, bucket) => {
                const tag = `m${bucket}`;
                return this.#redis.meterReconcile(
                    trackedKey(tag),
                    dirtyKey(tag),
                    inflightKey(tag),
                    String(BUFFER_TTL_MS),
                    `meter:d:{${tag}}:`,
                );
            }),
        );

        let recovered = 0;
        for (const outcome of swept) {
            if (outcome.status === 'fulfilled') {
                recovered += Number(outcome.value);
                continue;
            }
            console.warn(
                `[metering] could not reconcile a bucket: ${(outcome.reason as Error)?.message}`,
            );
        }

        if (recovered === 0) return;

        recoveredCounter.add(recovered);
        // Loud because the amounts were on their way out of the cache with
        // nothing left pointing at them: this is the sweep earning its keep,
        // and a steady rate of it means something upstream keeps losing them.
        console.error(
            `[metering] recovered ${recovered} buffered counter(s) that had fallen off their dirty set — usage that would otherwise have expired unwritten`,
        );
    }

    /**
     * How many increments each write onward stood in for. This is the number
     * that says whether buffering is earning anything: a ratio near 1 means
     * calls for the same counter arrive too far apart to batch.
     */
    #reportCompression(flushed: number): void {
        this.#flushedCount += flushed;
        if (++this.#cyclesSinceReport < CYCLES_PER_COMPRESSION_REPORT) return;

        const absorbed = this.#absorbedCount;
        const writes = this.#flushedCount;
        const dropped = this.#droppedPathCount;
        this.#absorbedCount = 0;
        this.#flushedCount = 0;
        this.#droppedPathCount = 0;
        this.#cyclesSinceReport = 0;

        if (writes === 0) return;
        console.log(
            `[metering] buffer absorbed ${absorbed} increments into ${writes} writes (${(absorbed / writes).toFixed(2)}x)` +
                (dropped > 0 ? `, dropped ${dropped} unwritable path(s)` : ''),
        );
    }

    /**
     * Take this deployment's share of a bucket's counters, and list the claims
     * in it that look abandoned.
     */
    async #drainBucket(tag: string): Promise<{
        tag: string;
        keys: string[];
        orphans: Array<{ nonce: string; key: string }>;
        truncated: boolean;
    }> {
        const now = Date.now();
        const cutoff = now - ORPHAN_AGE_MS;

        const [drained, pending] = await Promise.all([
            this.#redis.meterDrain(
                dirtyKey(tag),
                inflightKey(tag),
                String(CLAIMS_PER_BUCKET),
                String(now),
                String(BUFFER_TTL_MS),
                String(cutoff),
            ),
            this.clients.redis.hgetall(pendingIndexKey(tag)),
        ]);

        const [taken, remaining] = drained ?? [[], 0];

        const orphans: Array<{ nonce: string; key: string }> = [];
        for (const [nonce, encoded] of Object.entries(pending ?? {})) {
            const parsed = parsePendingEntry(encoded);
            if (!parsed || parsed.claimedAt > cutoff) continue;
            orphans.push({ nonce, key: parsed.key });
        }

        return {
            tag,
            keys: taken ?? [],
            orphans,
            // What the bucket still holds after this deployment took its share,
            // which another deployment may be taking at the same moment.
            truncated: Number(remaining) > 0,
        };
    }

    async #flushOne(tag: string, key: string): Promise<void> {
        const nonce = randomUUID().replace(/-/g, '');
        const now = Date.now();
        const claimed = await this.#redis.meterClaim(
            deltaKey(tag, key),
            pendingKey(tag, nonce),
            pendingIndexKey(tag),
            inflightKey(tag),
            claimedKey(tag),
            dirtyKey(tag),
            nonce,
            encodePendingEntry(now, key),
            String(BUFFER_TTL_MS),
            key,
            String(now),
        );
        // Nothing buffered for this counter — another flush already took it —
        // or an earlier claim on it is still outstanding.
        if (!claimed) return;

        await this.#settle(tag, key, nonce, parseClaim(claimed));
    }

    async #settleOrphan(
        tag: string,
        orphan: { nonce: string; key: string },
    ): Promise<void> {
        const nonce = randomUUID().replace(/-/g, '');
        const now = Date.now();
        const [taken, payload] = await this.#redis.meterReclaim(
            pendingKey(tag, orphan.nonce),
            pendingKey(tag, nonce),
            pendingIndexKey(tag),
            claimedKey(tag),
            orphan.nonce,
            nonce,
            encodePendingEntry(now, orphan.key),
            String(BUFFER_TTL_MS),
            String(now),
            orphan.key,
        );

        if (!taken) {
            // The claim's amounts are not there. Either another flush re-keyed
            // it first — in which case that flush also took the index entry,
            // and this removed nothing — or the amounts left the cache while
            // the entry pointing at them stayed, which is usage lost. Removing
            // the entry is how the two are told apart, so the answer only
            // exists here.
            if (Number(payload) > 0) this.#recordLostClaim(orphan.key);
            return;
        }

        await this.#settle(
            tag,
            orphan.key,
            nonce,
            parseClaim(payload as string[]),
        );
    }

    /**
     * Write a claimed counter onward, then replace its base with what the KV
     * store now holds.
     *
     * Each write is recorded on the claim with a fence token before it is sent,
     * so a claim taken over from a deployment that stalled or died sends that
     * write again under the same token, and the store applies it once.
     *
     * A write the store will never accept is narrowed down rather than
     * abandoned: the batch is halved and each half tried, until either it goes
     * through or a single path is left standing alone as the one thing that
     * cannot be written. Only that path is given up on — everything it was
     * batched with still lands. Amounts here are already spent, so the bar for
     * dropping any of them is that there is provably nothing else to try.
     */
    async #settle(
        tag: string,
        key: string,
        nonce: string,
        { amounts, intent }: ReturnType<typeof parseClaim>,
    ): Promise<void> {
        if (Object.keys(amounts).length === 0) {
            // Nothing to write onward. Retire the claim rather than settling
            // it, which would clear a base that is still good.
            await this.#retireClaim(tag, key, nonce);
            return;
        }

        const pending: Array<{ batch: FlatAmounts; intent?: SettleIntent }> =
            [];
        let rest = Object.keys(amounts);

        // The previous holder's write goes first, before anything else changes
        // what the claim holds.
        if (intent) {
            const held = intent.paths.filter((path) => path in amounts);
            if (held.length > 0) {
                pending.push({ batch: pickAmounts(amounts, held), intent });
            }
            rest = rest.filter((path) => !held.includes(path));
        }

        // Paths already known to be unwritable for this counter are dropped
        // without spending a write to rediscover it, which is what keeps one
        // bad usage type from costing a round of narrowing on every cycle for
        // as long as it arrives.
        const known = rest.filter((path) => this.#isUnwritable(key, path));
        if (known.length > 0) {
            this.#recordDrop(
                key,
                pickAmounts(amounts, known),
                'known unwritable',
            );
            await this.clients.redis.hdel(pendingKey(tag, nonce), ...known);
        }

        for (const batch of chunkAmounts(
            pickAmounts(
                amounts,
                rest.filter((path) => !this.#isUnwritable(key, path)),
            ),
        )) {
            pending.push({ batch });
        }

        // Each write returns the whole counter, so the last one to succeed
        // holds every path the KV store now has — including earlier batches and
        // anything another deployment contributed.
        let settled: unknown;
        let written = 0;

        while (pending.length > 0) {
            const { batch, intent: recorded } = pending.shift()!;
            const paths = Object.keys(batch);
            const fence =
                recorded ?? (await this.#recordIntent(tag, nonce, paths));
            if (!fence) {
                // Another deployment re-claimed this while it was being
                // written; what's left is that deployment's to send.
                console.warn(
                    `[metering] claim on ${key} was taken over mid-settle`,
                );
                break;
            }

            let usage: { write: number };
            try {
                ({ res: settled, usage } = await this.stores.kv.incr({
                    key,
                    pathAndAmountMap: batch,
                    expireAt: this.expiryFor(key),
                    fence: { writer: fence.writer, token: fence.token },
                }));
            } catch (e) {
                const err = e as Error;
                if (err instanceof KvFencedWriteError) {
                    // Applied already, by an earlier copy of this write.
                    fencedCounter.add(1);
                    await this.#redis.meterFenced(
                        pendingKey(tag, nonce),
                        baseKey(tag, key),
                        baseSeqKey(tag, key),
                        ...paths,
                    );
                    continue;
                }
                if (!isPermanentSettleError(err)) throw e;

                if (paths.length > 1) {
                    // Nothing was applied, so the halves go out under tokens of
                    // their own.
                    await this.#dropFromClaim(tag, nonce, []);
                    const middle = Math.ceil(paths.length / 2);
                    pending.unshift(
                        { batch: pickAmounts(batch, paths.slice(0, middle)) },
                        { batch: pickAmounts(batch, paths.slice(middle)) },
                    );
                    continue;
                }

                this.#rememberUnwritable(key, paths[0]!);
                this.#recordDrop(key, batch, err.message);
                await this.#dropFromClaim(tag, nonce, paths);
                continue;
            }
            written += paths.length;

            // This batch is applied for good now, so take it off the claim
            // before anything else can fail: a re-drive then picks up only what
            // is still outstanding. The alarm below is the "anything else" — it
            // comes after.
            await this.#redis.meterApply(
                pendingKey(tag, nonce),
                baseKey(tag, key),
                ...toScriptArgs(batch),
            );

            if (usage.write >= LARGE_SETTLE_WRITE_UNITS) {
                this.#recordLargeSettle(key, usage.write);
            }
        }

        if (written === 0) {
            // Nothing reached the store, so there is no newer base to adopt —
            // settling would replace a good one with this counter's old value.
            await this.#retireClaim(tag, key, nonce);
            return;
        }

        // Taken here rather than before the writes: what the base has to be
        // ordered by is which settle came away with the newer view of the
        // store, and that is decided by the write that just returned.
        const seq = await this.#redis.incr(seqKey(tag));

        const flat = flattenAmounts(settled);
        await this.#redis.meterSettle(
            baseKey(tag, key),
            pendingKey(tag, nonce),
            pendingIndexKey(tag),
            deltaKey(tag, key),
            trackedKey(tag),
            baseSeqKey(tag, key),
            claimedKey(tag),
            legacyBaseKey(tag, key),
            legacyBaseSeqKey(tag, key),
            nonce,
            String(BASE_TTL_MS),
            String(seq),
            key,
            ...toScriptArgs(flat),
        );
    }

    /**
     * Record the write about to be sent for `paths` on the claim, under a fresh
     * fence token. Null when the claim is no longer held here.
     */
    async #recordIntent(
        tag: string,
        nonce: string,
        paths: string[],
    ): Promise<SettleIntent | null> {
        const writer = await this.#writer();
        const token = await this.#redis.meterIntent(
            pendingKey(tag, nonce),
            tokenKey(tag),
            String(Date.now()),
            JSON.stringify(paths),
            writer,
        );
        return token === null ? null : { writer, token: Number(token), paths };
    }

    /** This cache's writer id, created by whichever deployment asks first. */
    async #writer(): Promise<string> {
        if (this.#writerId) return this.#writerId;
        const redis = this.clients.redis;
        await redis.set(
            WRITER_KEY,
            randomUUID().replace(/-/g, '').slice(0, 12),
            'NX',
        );
        const id = await redis.get(WRITER_KEY);
        if (!id) throw new Error('metering writer id is missing');
        this.#writerId = id;
        return id;
    }

    /**
     * Take paths off a claim, along with the write recorded for them, so a
     * re-drive doesn't carry them again.
     */
    async #dropFromClaim(
        tag: string,
        nonce: string,
        paths: string[],
    ): Promise<void> {
        await this.clients.redis.hdel(
            pendingKey(tag, nonce),
            ...paths,
            INTENT_FIELD,
        );
    }

    #isUnwritable(key: string, path: string): boolean {
        return this.#unwritablePaths.has(`${key}\n${path}`);
    }

    #rememberUnwritable(key: string, path: string): void {
        const entry = `${key}\n${path}`;
        if (
            this.#unwritablePaths.size >= UNWRITABLE_PATH_MEMO_LIMIT &&
            !this.#unwritablePaths.has(entry)
        ) {
            const oldest = this.#unwritablePaths.keys().next().value;
            if (oldest !== undefined) this.#unwritablePaths.delete(oldest);
        }
        this.#unwritablePaths.add(entry);
    }

    /**
     * Note that settling this counter cost an unusually large write, which
     * tends to mean the item itself is getting large — worth a look before it
     * grows into paths the store starts refusing outright.
     */
    #recordLargeSettle(key: string, writeUnits: number): void {
        this.clients.alarm.create(
            'metering_counter_large',
            `Settling ${key} cost ${writeUnits} write unit(s) in one update — the item is getting large`,
            { key, writeUnits },
            'info',
            { channel: 'billing' },
        );
    }

    /**
     * Say loudly that metered usage was lost. These amounts have already been
     * spent and are gone from the cache with the claim, so nothing downstream
     * will notice on its own — which is exactly why this cannot be a log line.
     */
    #recordDrop(key: string, dropped: FlatAmounts, reason: string): void {
        const paths = Object.keys(dropped);
        this.#droppedPathCount += paths.length;
        droppedPathsCounter.add(paths.length);
        console.error(
            `[metering] dropping ${paths.length} unwritable path(s) of ${key}: ${reason}`,
        );

        if (isBilledCounter(key)) {
            this.clients.alarm.create(
                `metering_usage_dropped:${key}`,
                `Usage could not be persisted for ${key} — the amounts are lost and the account is under-billed`,
                { key, paths, amounts: dropped, reason },
                'critical',
                { channel: 'billing' },
            );
            return;
        }

        this.clients.alarm.create(
            'metering_aggregate_usage_dropped',
            `An aggregate usage counter could not be persisted (${key}) — reporting totals will under-count`,
            { key, paths, amounts: dropped, reason },
            'info',
            { channel: 'billing' },
        );
    }

    /**
     * Forget a claim and its index entry, leaving the base alone. Settling
     * would also replace the base, which is only correct when something was
     * actually written onward.
     */
    async #retireClaim(tag: string, key: string, nonce: string): Promise<void> {
        await this.#redis.meterRetire(
            pendingKey(tag, nonce),
            pendingIndexKey(tag),
            deltaKey(tag, key),
            trackedKey(tag),
            claimedKey(tag),
            nonce,
            key,
        );
    }

    /**
     * Say loudly that a claim's amounts left the cache before anything wrote
     * them onward.
     *
     * Unlike a dropped path there is no list of what was lost — the amounts
     * went with the claim, and all that survived was the entry that pointed at
     * it. That is the whole reason this has to be raised: nothing else in the
     * system will ever notice the gap.
     */
    #recordLostClaim(key: string): void {
        lostClaimsCounter.add(1);
        console.error(
            `[metering] a claim on ${key} lost its amounts before they were written onward`,
        );

        if (isBilledCounter(key)) {
            this.clients.alarm.create(
                `metering_claim_lost:${key}`,
                `A claim on ${key} left the cache before it was persisted — the amounts are lost and the account is under-billed`,
                { key },
                'critical',
                { channel: 'billing' },
            );
            return;
        }

        this.clients.alarm.create(
            'metering_aggregate_claim_lost',
            `An aggregate claim (${key}) left the cache before it was persisted — reporting totals will under-count`,
            { key },
            'info',
            { channel: 'billing' },
        );
    }
}

// -- Pending index encoding -------------------------------------------

const encodePendingEntry = (claimedAt: number, key: string): string =>
    `${claimedAt}:${key}`;

export const parsePendingEntry = (
    encoded: string,
): { claimedAt: number; key: string } | null => {
    const separator = encoded.indexOf(':');
    if (separator < 0) return null;

    const claimedAt = Number(encoded.slice(0, separator));
    const key = encoded.slice(separator + 1);
    if (!Number.isFinite(claimedAt) || !key) return null;

    return { claimedAt, key };
};
