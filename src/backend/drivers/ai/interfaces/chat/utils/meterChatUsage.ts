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

import type { Actor } from '../../../../../core/actor.js';
import type { MeteringService } from '../../../../../services/metering/MeteringService.js';
import { BoundedTtlMap } from '../../../../../util/boundedTtlMap.js';
import type { IChatModel, ServiceSpeed } from '../types.js';
import { serviceSpeedBillingModel } from './serviceSpeed.js';
import { priceTrackedUsage, type UnpricedUsageKey } from './pricing.js';

/** Microcents per US dollar. */
const MICROCENTS_PER_USD = 100_000_000;

export interface MeterChatUsageOptions {
    serviceSpeed?: ServiceSpeed;
    /**
     * What the upstream says it billed, in USD. Recorded as one `billedUsage`
     * line instead of pricing the tokens, which are still recorded at zero.
     */
    authoritativeUsd?: number;
    pricingTime?: Date;
    /** Per-key µ¢ costs that win over the model's rates. */
    costOverrides?: Record<string, number>;
}

/**
 * `${provider}\u0000${fieldPath}` pairs already warned about. Vendors name the
 * fields, an open set behind aggregators, so past 1,000 pairs the least
 * recently seen is forgotten and can warn once more.
 */
const warnedUnread = new BoundedTtlMap<string, true>({ maxEntries: 1000 });

/** Depth, entries visited and warnings per call: vendor usage is shallow. */
const MAX_DEPTH = 6;
const MAX_VISITS = 1000;
const MAX_ARRAY_ITEMS = 32;
const MAX_WARNINGS = 20;

/**
 * Warns, once per process for each provider (the metering key's prefix) and
 * field path, that a vendor's raw usage carries a count its metering doesn't
 * read: usage the catalog has no rate for yet. `read` holds dotted paths, with
 * `[]` for an array's elements (`iterations[].input_tokens`); a listed path
 * covers everything under it. The walk is iterative, bounded and guarded, so no
 * payload can throw or flood the log.
 */
export const warnUnreadUsageFields = (
    meteringKey: string,
    usage: unknown,
    read: ReadonlySet<string>,
): void => {
    try {
        const provider = meteringKey.split(':', 1)[0];
        const isObject = (value: unknown): value is object =>
            typeof value === 'object' && value !== null;
        const childLevel = (value: unknown, path: string) => {
            if (Array.isArray(value)) {
                const items = value.slice(0, MAX_ARRAY_ITEMS).filter(isObject);
                return {
                    entries: items
                        .map((item): [string, unknown] => ['[]', item])
                        .values(),
                    prefix: path,
                };
            }
            return isObject(value)
                ? {
                      entries: Object.entries(value).values(),
                      prefix: `${path}.`,
                  }
                : undefined;
        };
        if (!isObject(usage) || Array.isArray(usage)) return;
        // One entry iterator per level, so fields come out in the vendor's order.
        const levels = [
            { entries: Object.entries(usage).values(), prefix: '' },
        ];
        let visits = 0;
        let warnings = 0;
        for (let level = levels.at(-1); level; level = levels.at(-1)) {
            const next = level.entries.next();
            if (next.done) {
                levels.pop();
                continue;
            }
            if (++visits > MAX_VISITS) return;
            const [key, value] = next.value;
            const path = level.prefix + key;
            if (read.has(path)) continue;
            if (typeof value === 'number') {
                if (!Number.isFinite(value) || value === 0) continue;
                const pair = `${provider}\u0000${path}`;
                if (!warnedUnread.shouldEmit(pair)) continue;
                console.warn(
                    `[ai-chat] usage field ${path} on ${meteringKey} is not read by metering`,
                );
                if (++warnings >= MAX_WARNINGS) return;
                continue;
            }
            const child =
                levels.length < MAX_DEPTH ? childLevel(value, path) : undefined;
            if (child) levels.push(child);
        }
    } catch {
        // A diagnostic: it never fails a completion whose usage is recorded.
    }
};

/**
 * `${meteringKey}\u0000${usageKey}` pairs already warned about. The cap sits
 * far above the catalog's metering keys times the usage keys vendors report, so
 * eviction only bounds memory.
 */
const warnedUnpriced = new BoundedTtlMap<string, true>({ maxEntries: 10_000 });

/**
 * Warns, once per process for each metering key and usage key, that a usage key
 * was billed at the model's base rate because the model lists no rate for it.
 * Keys in `costOverrides` are priced by the caller and stay quiet.
 */
export const warnUnpricedUsage = (
    meteringKey: string,
    unpriced: UnpricedUsageKey[],
    costOverrides?: Record<string, number>,
): void => {
    try {
        for (const { key, fallsBackTo } of unpriced) {
            if (costOverrides && Object.hasOwn(costOverrides, key)) continue;
            const pair = `${meteringKey}\u0000${key}`;
            if (!warnedUnpriced.shouldEmit(pair)) continue;
            console.warn(
                `[ai-chat] no rate for usage key ${key} on ${meteringKey}; billed at the model's ${fallsBackTo} rate`,
            );
        }
    } catch {
        // A diagnostic: it never fails a completion whose usage is recorded.
    }
};

/**
 * Splits `total` whole µ¢ across the keys in proportion to their weights,
 * summing exactly to `total`. Null when nothing carries weight.
 */
const apportion = (
    total: number,
    weights: Record<string, number>,
): Record<string, number> | null => {
    const weighted = Object.entries(weights).filter(([, w]) => w > 0);
    const sum = weighted.reduce((acc, [, w]) => acc + w, 0);
    if (!(sum > 0)) return null;
    const exact = weighted.map(([key, w]) => [key, (total * w) / sum] as const);
    const shares: Record<string, number> = Object.fromEntries(
        exact.map(([key, share]) => [key, Math.floor(share)]),
    );
    let left = total - Object.values(shares).reduce((a, b) => a + b, 0);
    // Largest remainder: the µ¢ lost to flooring go to the keys that lost most.
    for (const [key] of [...exact].sort((a, b) => (b[1] % 1) - (a[1] % 1))) {
        if (left <= 0) break;
        shares[key] += 1;
        left -= 1;
    }
    return shares;
};

/**
 * Records one completion's usage under `meteringKey` and returns the usage to
 * report along with the µ¢ each key costs, so the driver quotes the same total
 * the ledger holds. An authoritative bill is recorded as one `billedUsage` line
 * and reported spread over the usage keys at the model's relative rates.
 */
export const meterChatUsage = (
    metering: Pick<MeteringService, 'utilRecordUsageObject'>,
    actor: Actor | undefined,
    meteringKey: string,
    model: IChatModel,
    usage: Record<string, number>,
    {
        authoritativeUsd,
        costOverrides,
        pricingTime,
        serviceSpeed = 'standard',
    }: MeterChatUsageOptions = {},
): { usage: Record<string, number>; costs: Record<string, number> } => {
    const billingModel = serviceSpeedBillingModel(model, serviceSpeed);
    const { costs, unpriced } = priceTrackedUsage(
        usage,
        billingModel,
        pricingTime,
    );
    const priced = { ...costs, ...costOverrides };
    if (authoritativeUsd !== undefined) {
        const billed = { ...usage, billedUsage: 1 };
        const recorded: Record<string, number> = Object.fromEntries(
            Object.keys(billed).map((key) => [key, 0]),
        );
        recorded.billedUsage = authoritativeUsd * MICROCENTS_PER_USD;
        metering.utilRecordUsageObject(billed, actor!, meteringKey, recorded);
        const split =
            recorded.billedUsage > 0
                ? apportion(Math.round(recorded.billedUsage), priced)
                : null;
        return {
            usage: { ...billed, usd_cents: authoritativeUsd * 100 },
            costs: split ? { ...recorded, ...split, billedUsage: 0 } : recorded,
        };
    }
    metering.utilRecordUsageObject(usage, actor!, meteringKey, priced);
    warnUnpricedUsage(meteringKey, unpriced, costOverrides);
    return { usage, costs: priced };
};
