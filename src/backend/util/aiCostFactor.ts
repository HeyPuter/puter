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

import { AsyncLocalStorage } from 'node:async_hooks';
import type { EventClient } from '../clients/event/EventClient.js';
import type { Actor } from '../core/actor';
import { Context } from '../core/context.js';
import { insufficientCreditsError } from '../services/metering/enforcement.js';
import type { MeteringService } from '../services/metering/MeteringService.js';
import {
    type CreditHold,
    NO_CREDIT_HOLD,
    type UsageByType,
    type UsageHeadroom,
    type UsageInput,
} from '../services/metering/types.js';

/** Anything past this is read as a mistake and the cost is left as-is. */
const MAX_AI_COST_FACTOR = 10;

/**
 * The `<provider>:<model>` head of a usage type — usage types are written
 * `<provider>:<model>:<what>`, e.g. `xai:stt:second`.
 */
export const aiModelKey = (usageType: string): string =>
    usageType.split(':').slice(0, 2).join(':');

/**
 * Metering as an AI driver uses it: recorded costs pass through the
 * `ai.cost.factor.<driver>.<model>` hook first, and credit gates can price at
 * the same factored cost.
 */
export type AiMeteringService = MeteringService & {
    /** `model`'s cost factor. 1 when unhooked or the answer is unusable. */
    costFactor(actor: Actor, model: string): Promise<number>;
    /**
     * Check that `amount`, scaled by the factor of the model `usageType` is
     * recorded under, is affordable and hold it while the operation runs. Null
     * when the actor can't afford it.
     */
    reserveAiCredits(
        actor: Actor,
        usageType: string,
        amount: number,
        opts?: { ttlMs?: number },
    ): Promise<CreditHold | null>;
};

/**
 * Whether anything prices this model. Synchronous so an unhooked deployment
 * records in the caller's own tick, not after the request ends.
 */
const hasAiCostFactor = (
    events: EventClient,
    driver: string,
    model: string,
): boolean => events.hasListeners(`ai.cost.factor.${driver}.${model}`);

/** One model's cost factor. 1 when unhooked or the answer is unusable. */
const resolveAiCostFactor = async (
    events: EventClient,
    actor: Actor,
    driver: string,
    model: string,
): Promise<number> => {
    const key = `ai.cost.factor.${driver}.${model}` as const;
    try {
        if (!hasAiCostFactor(events, driver, model)) return 1;
        const event = { driver, model, actor, factor: 1 };
        await events.emitAndWait(key, event, {});
        const factor = Number(event.factor);
        if (
            !Number.isFinite(factor) ||
            factor <= 0 ||
            factor > MAX_AI_COST_FACTOR
        ) {
            if (factor !== 1) {
                console.warn(
                    `[metering] ignoring AI cost factor ${event.factor} for ${key}`,
                );
            }
            return 1;
        }
        return factor;
    } catch (e) {
        console.warn(
            `[metering] AI cost factor lookup failed for ${key}: ${(e as Error).message}`,
        );
        return 1;
    }
};

const scaleCost = (cost: number, factor: number): number =>
    Math.round(cost * factor);

/** Context key for the pre-factor µ¢ of each AI charge the request recorded. */
const REQUEST_COSTS_KEY = 'aiRecordedCosts';

/** An AI request's log entry, held until the request is answered or charged. */
export interface AiRequestLog {
    /** Emits the entry. Only the first call does anything. */
    emit(): void;
    /** A media request's completion id, which its charges are reported under. */
    readonly mediaCompletionId?: string;
}

/**
 * The held log entry of the AI call being served. Its own scope rather than a
 * `Context` key, so AI calls that overlap in one request each keep theirs.
 */
const requestLogs = new AsyncLocalStorage<AiRequestLog>();

const newRequestLog = (
    emitEntry: () => void,
    mediaCompletionId?: string,
): AiRequestLog => {
    let pending: (() => void) | null = emitEntry;
    return {
        emit: () => {
            const run = pending;
            pending = null;
            run?.();
        },
        mediaCompletionId,
    };
};

/**
 * Holds an AI call's log entry until `emit` is called on the result or the call
 * records a charge, so a call that fails without costing anything is never
 * logged. Covers the rest of the calling async function and the work it starts;
 * call it after an await, or the entry reaches the caller too.
 */
export const holdAiRequestLog = (emitEntry: () => void): AiRequestLog => {
    const log = newRequestLog(emitEntry);
    requestLogs.enterWith(log);
    return log;
};

/**
 * Runs `run` with its log entry held as `holdAiRequestLog` does, and emits the
 * entry once `run` resolves. Charges are reported on `ai.log.media.cost` under
 * `mediaCompletionId`.
 */
export const withHeldMediaLog = <T>(
    emitEntry: () => void,
    mediaCompletionId: string,
    run: () => Promise<T>,
): Promise<T> => {
    const log = newRequestLog(emitEntry, mediaCompletionId);
    return requestLogs.run(log, async () => {
        const result = await run();
        log.emit();
        return result;
    });
};

/**
 * `fn`, bound to the held log of the AI call it's created in: a charge it
 * records after the call returns, such as when a streamed reply is read, still
 * reaches that call's log.
 */
export const bindToAiRequestLog = <A extends unknown[], R>(
    fn: (...args: A) => R,
): ((...args: A) => R) => {
    const log = requestLogs.getStore();
    if (!log) return fn;
    return (...args) => requestLogs.run(log, () => fn(...args));
};

/**
 * Notes what each usage will cost before the factor, as the ledger counts it. A
 * charge releases the held log entry of the AI call making it and, for a media
 * call, is reported under it.
 */
const noteRequestCosts = (events: EventClient, usages: UsageInput[]): void => {
    let costs: number[] | undefined;
    if (Context.current()) {
        costs = Context.get(REQUEST_COSTS_KEY) as number[] | undefined;
        if (!costs) {
            costs = [];
            Context.set(REQUEST_COSTS_KEY, costs);
        }
    }
    let charged = 0;
    for (const { usageAmount, costOverride } of usages) {
        // The ledger skips a zero amount and charges nothing for no price.
        if (usageAmount === 0 || !Number.isFinite(costOverride)) continue;
        costs?.push(costOverride as number);
        charged += costOverride as number;
    }
    const log = requestLogs.getStore();
    if (!log || !(charged > 0)) return;
    log.emit();
    if (log.mediaCompletionId) {
        events.emit(
            'ai.log.media.cost',
            { completionId: log.mediaCompletionId, ucents: charged },
            {},
        );
    }
};

/**
 * The pre-factor µ¢ of every AI charge recorded in the current request, in
 * recording order. Empty outside a request.
 */
export const requestAiCosts = (): readonly number[] =>
    (Context.get(REQUEST_COSTS_KEY) as number[] | undefined) ?? [];

/**
 * What pre-factor `costs` come to in the ledger at `factor`: each one scaled
 * and rounded as recording does, a negative one charged as 1.
 */
export const factoredTotal = (
    costs: readonly number[],
    factor: number,
): number =>
    Math.round(
        costs.reduce((total, cost) => {
            const scaled = factor === 1 ? cost : scaleCost(cost, factor);
            return total + (scaled < 0 ? 1 : scaled);
        }, 0),
    );

/** Context key for the request's AI usage writes that haven't landed yet. */
const PENDING_WRITES_KEY = 'aiPendingUsageWrites';

/** Notes a usage write so the request's credit holds outlast it. */
const trackWrite = (write: Promise<UsageByType>): Promise<UsageByType> => {
    if (!Context.current()) return write;
    let pending = Context.get(PENDING_WRITES_KEY) as
        Set<Promise<void>> | undefined;
    if (!pending) {
        pending = new Set();
        Context.set(PENDING_WRITES_KEY, pending);
    }
    const landed = write.then(
        () => {},
        () => {},
    );
    pending.add(landed);
    void landed.then(() => pending.delete(landed));
    return write;
};

/**
 * `hold`, but its release waits for the usage writes the request has issued, so
 * its spend never drops out of sight before the charge lands. Release returns
 * at once either way; the hold's TTL ends one whose release fails.
 */
const outlastingWrites = (hold: CreditHold): CreditHold => {
    if (hold === NO_CREDIT_HOLD) return hold;
    return {
        ...hold,
        release: async () => {
            const pending = Context.get(PENDING_WRITES_KEY) as
                Set<Promise<void>> | undefined;
            if (!pending?.size) return hold.release();
            void Promise.all([...pending])
                .then(() => hold.release())
                .catch(() => {});
        },
    };
};

/** One facade per service + driver, so call sites can ask for theirs freely. */
const facades = new WeakMap<MeteringService, Map<string, AiMeteringService>>();
/** Every facade handed out, so one is never scoped a second time. */
const scopedViews = new WeakSet<MeteringService>();

/**
 * A view of `metering` whose recorded AI costs pass through the
 * `ai.cost.factor.<driver>.<model>` hook. Everything else is the service
 * itself, untouched.
 */
export function withAiCostFactor(
    metering: MeteringService,
    events: EventClient,
    driver: string,
): AiMeteringService {
    // Already scoped — re-scoping would multiply twice.
    if (scopedViews.has(metering)) return metering as AiMeteringService;
    const forService = facades.get(metering) ?? new Map();
    facades.set(metering, forService);
    const existing = forService.get(driver);
    if (existing) return existing;
    /** Whether a hook prices this model. Synchronous. */
    const hooked = (usage: UsageInput): boolean =>
        !!usage?.usageType &&
        Number.isFinite(usage.costOverride) &&
        hasAiCostFactor(events, driver, aiModelKey(usage.usageType));

    /** Factors for one recorded batch, resolved once per model. */
    const scaleUsages = async (
        actor: Actor,
        usages: UsageInput[],
    ): Promise<UsageInput[]> => {
        const byModel = new Map<string, number>();
        const scaled: UsageInput[] = [];
        for (const usage of usages) {
            if (!hooked(usage)) {
                scaled.push(usage);
                continue;
            }
            const model = aiModelKey(usage.usageType);
            let factor = byModel.get(model);
            if (factor === undefined) {
                factor = await resolveAiCostFactor(
                    events,
                    actor,
                    driver,
                    model,
                );
                byModel.set(model, factor);
            }
            scaled.push(
                factor === 1
                    ? usage
                    : {
                          ...usage,
                          costOverride: scaleCost(
                              usage.costOverride as number,
                              factor,
                          ),
                      },
            );
        }
        return scaled;
    };

    // Unhooked calls pass straight through, unawaited: callers fire metering
    // off, and an await here would outlive the request.

    const incrementUsage = (
        actor: Actor,
        usageType: string,
        usageAmount: number,
        costOverride?: number,
    ): Promise<UsageByType> => {
        const usage = { usageType, usageAmount, costOverride };
        noteRequestCosts(events, [usage]);
        if (!hooked(usage))
            return metering.incrementUsage(
                actor,
                usageType,
                usageAmount,
                costOverride,
            );
        return scaleUsages(actor, [usage]).then(([scaled]) =>
            metering.incrementUsage(
                actor,
                usageType,
                usageAmount,
                scaled?.costOverride,
            ),
        );
    };

    const batchIncrementUsages = (
        actor: Actor,
        usages: UsageInput[],
    ): Promise<UsageByType> => {
        noteRequestCosts(events, usages ?? []);
        if (!usages?.some(hooked))
            return metering.batchIncrementUsages(actor, usages);
        return scaleUsages(actor, usages).then((scaled) =>
            metering.batchIncrementUsages(actor, scaled),
        );
    };

    const utilRecordUsageObject = <T extends Record<string, number>>(
        reportedUsageObject: T,
        actor: Actor,
        modelPrefix: string,
        costsOverrides?: Partial<Record<keyof T, number>>,
    ): Promise<UsageByType> => {
        // Counts come from the provider's answer. One that isn't a positive
        // number records nothing, instead of the ledger's one-unit fallback.
        const trackedUsageObject = Object.fromEntries(
            Object.entries(reportedUsageObject).map(([key, amount]) => [
                key,
                typeof amount === 'number' &&
                amount > 0 &&
                amount <= Number.MAX_SAFE_INTEGER
                    ? amount
                    : 0,
            ]),
        ) as T;
        noteRequestCosts(
            events,
            Object.entries(trackedUsageObject).map(([key, usageAmount]) => ({
                usageType: key,
                usageAmount,
                costOverride: costsOverrides?.[key as keyof T],
            })),
        );
        // The prefix is the model here, so one lookup covers every entry.
        if (!costsOverrides || !hasAiCostFactor(events, driver, modelPrefix))
            return metering.utilRecordUsageObject(
                trackedUsageObject,
                actor,
                modelPrefix,
                costsOverrides,
            );
        const usageObject = trackedUsageObject;
        const scaleOverrides = (factor: number) =>
            factor === 1
                ? costsOverrides
                : (Object.fromEntries(
                      Object.entries(costsOverrides).map(([key, cost]) => [
                          key,
                          Number.isFinite(cost)
                              ? scaleCost(cost as number, factor)
                              : cost,
                      ]),
                  ) as Partial<Record<keyof T, number>>);

        return resolveAiCostFactor(events, actor, driver, modelPrefix).then(
            (factor) =>
                metering.utilRecordUsageObject(
                    usageObject,
                    actor,
                    modelPrefix,
                    scaleOverrides(factor),
                ),
        );
    };

    const costFactor = (actor: Actor, model: string): Promise<number> =>
        resolveAiCostFactor(events, actor, driver, model);

    const reserveAiCredits = async (
        actor: Actor,
        usageType: string,
        amount: number,
        opts?: { ttlMs?: number },
    ): Promise<CreditHold | null> => {
        const factor = Number.isFinite(amount)
            ? await costFactor(actor, aiModelKey(usageType))
            : 1;
        const cost = factor === 1 ? amount : scaleCost(amount, factor);
        const hold = await metering.reserveCreditsIfAffordable(
            actor,
            cost,
            opts,
        );
        return hold && outlastingWrites(hold);
    };

    const reserveCredits = async (
        actor: Actor,
        amount: number,
        opts?: { ttlMs?: number; within?: UsageHeadroom },
    ): Promise<CreditHold | 'stale' | null> => {
        const hold = await metering.reserveCredits(
            actor,
            amount,
            opts as { within: UsageHeadroom },
        );
        return hold && hold !== 'stale' ? outlastingWrites(hold) : hold;
    };

    // For a cost the caller has already factored.
    const reserveCreditsIfAffordable = async (
        actor: Actor,
        amount: number,
        opts?: { ttlMs?: number },
    ): Promise<CreditHold | null> => {
        const hold = await metering.reserveCreditsIfAffordable(
            actor,
            amount,
            opts,
        );
        return hold && outlastingWrites(hold);
    };

    const overrides: Record<string, unknown> = {
        incrementUsage: (...args: Parameters<typeof incrementUsage>) =>
            trackWrite(incrementUsage(...args)),
        batchIncrementUsages: (
            ...args: Parameters<typeof batchIncrementUsages>
        ) => trackWrite(batchIncrementUsages(...args)),
        utilRecordUsageObject: (
            ...args: Parameters<typeof utilRecordUsageObject>
        ) => trackWrite(utilRecordUsageObject(...args)),
        costFactor,
        reserveAiCredits,
        reserveCredits,
        reserveCreditsIfAffordable,
    };

    // A proxy, not a wrapper: providers use far more of the service than the
    // methods that price.
    const facade = new Proxy(metering, {
        get(target, prop) {
            if (prop in overrides) return overrides[prop as string];
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    }) as AiMeteringService;
    scopedViews.add(facade);
    forService.set(driver, facade);
    return facade;
}

/**
 * Holds `amount` (priced as {@link AiMeteringService.reserveAiCredits} prices
 * it) while `run` executes, refusing with a 402 when the actor can't afford it.
 * The hold is released however `run` ends; `run` records the usage.
 */
export async function withAiCreditHold<T>(
    metering: AiMeteringService,
    actor: Actor,
    usageType: string,
    amount: number,
    run: () => Promise<T>,
    opts?: { ttlMs?: number },
): Promise<T> {
    const hold = await metering.reserveAiCredits(
        actor,
        usageType,
        amount,
        opts,
    );
    if (!hold) throw insufficientCreditsError();
    try {
        return await run();
    } finally {
        await hold.release();
    }
}
