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

// Constants for the metering service, including prefixes for keys and default subscription IDs.
export const GLOBAL_APP_KEY = 'os-global';
/**
 * Only used for `metering:lastGlobalUsageCheck` now — every other read/write is
 * `METRICS_V2_PREFIX`.
 */
export const METRICS_PREFIX = 'metering';
/** Every metering record's prefix since the v1→v2 key switch. */
export const METRICS_V2_PREFIX = 'metering:v2';
export const POLICY_PREFIX = 'policy';
/** Dots in usage types are escaped so they don't collide with kv nested paths */
export const PERIOD_ESCAPE = '_dot_';
/**
 * Field on an actor's monthly usage record holding the claim for that month's
 * recurring charges. Lives on the record itself so every read that already
 * fetches usage can tell whether the charges are settled without a second
 * lookup. Must match the `monthlyChargesApplied` member of `UsageByType`.
 */
export const MONTHLY_CHARGE_CLAIM = 'monthlyChargesApplied';
export const DEFAULT_FREE_SUBSCRIPTION = 'user_free';
export const DEFAULT_TEMP_SUBSCRIPTION = 'temp_free';
export const ORG_SEAT_FREE_SUBSCRIPTION = 'org_seat_free';

/**
 * How many detail items an actor's (or an actor-app's) per-model breakdown is
 * spread across. Frozen — reads batch every shard in one call, so raising it
 * past the KV store's own batch-get limit would need a second round trip.
 */
export const USAGE_DETAIL_SHARD_COUNT = 100;

/**
 * Field on the totals item counting how many distinct detail types it has
 * admitted.
 */
export const DETAIL_PATH_COUNTER = 'detailPaths';

/** Usage type detail past the per-actor-month cap is folded into this bucket. */
export const OTHER_USAGE_TYPE = 'other';

/**
 * Share of the free plan's monthly allowance that KV and file operations may
 * still spend once allowance and purchased credit are gone; see
 * `IConfig.meteringEnforcement.storageReserve`.
 */
export const DEFAULT_STORAGE_RESERVE_SHARE = 0.1;

/**
 * The policies an account holds without paying for anything. Everything else —
 * the paid plans registered by an extension, and the unlimited policy a
 * deployment can turn on for itself — counts as a subscription for the purposes
 * of `requireSubscription` (see `assertActorHasSubscription`). Kept as a set of
 * free ids rather than a list of paid ones so a plan added by an extension is
 * recognised without touching core.
 */
export const FREE_SUBSCRIPTION_IDS: ReadonlySet<string> = new Set([
    DEFAULT_FREE_SUBSCRIPTION,
    DEFAULT_TEMP_SUBSCRIPTION,
    ORG_SEAT_FREE_SUBSCRIPTION,
]);

/** Plans registered as `free`; see `MeteringService.registerPolicy`. */
const registeredFreeIds = new Set<string>();

export const registerFreeSubscription = (id: string): void => {
    registeredFreeIds.add(id);
};

/** Whether a policy id is a free plan. Check free-ness here, not on the set. */
export const isFreeSubscription = (id: string): boolean =>
    FREE_SUBSCRIPTION_IDS.has(id) || registeredFreeIds.has(id);

/** Where a default-subscription resolver sits; lower wins. */
export const ORG_SEAT_RESOLVER_PRIORITY = 10;
export const DEFAULT_RESOLVER_PRIORITY = 100;

/**
 * A plan's entry in a per-plan map. An unlisted free plan takes the default
 * free plan's entry; `undefined` means the caller's paid default applies.
 */
export const subscriptionOverride = (
    bySubscription: Record<string, number>,
    id: string,
): number | undefined => {
    const own = bySubscription[id];
    if (typeof own === 'number') return own;
    return isFreeSubscription(id)
        ? bySubscription[DEFAULT_FREE_SUBSCRIPTION]
        : undefined;
};

/**
 * How many times over a `workerScale` limit applies to an app's worker, by the
 * deployer's plan. Guest accounts are free to mint, so they get no multiple.
 */
export const workerLimitMultiplier = (id: string): number => {
    if (id === DEFAULT_TEMP_SUBSCRIPTION) return 1;
    return isFreeSubscription(id) ? 2 : 4;
};

// WARNING: DO NOT USE THESE IN PROD
export const UNLIMITED_SUBSCRIPTION = 'unlimited';
