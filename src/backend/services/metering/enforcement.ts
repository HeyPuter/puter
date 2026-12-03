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

import type { Request, Response } from 'express';
import type { EventClient } from '../../clients/event/EventClient';
import type { EventMap } from '../../clients/event/types';
import type { Actor } from '../../core/actor';
import { isSystemActor, viaWorkerOf } from '../../core/actor';
import { HttpError } from '../../core/http/HttpError.js';
import type { IConfig } from '../../types';
import { DEFAULT_STORAGE_RESERVE_SHARE, isFreeSubscription } from './consts.js';
import type { MeteringService } from './MeteringService';
import type { UsageInput } from './types';

// -- Credit enforcement ----------------------------------------------
//
// Storage and KV usage is recorded per request and settles seconds behind
// the traffic, so there is nothing to enforce at the point it is measured.
// What can be enforced is the state that usage produced: an account with
// nothing left of its budget is turned away from the operations that spend
// it, on the way in.
//
// Which operations those are is a per-route/per-method decision made where
// the surface is declared (`RouteOptions.requireCredits`, the KV driver's
// exempt list). Two rules hold across all of them:
//
//   - Only spending is gated. Listing, stat-ing and deleting stay open: an
//     account that has run out still has to be able to see what it has and
//     get rid of it, and turning away the operations that free resources
//     leaves no way back other than paying.
//   - Only the account's own traffic is gated. Serving a hosted site is
//     billed to the account hosting it but driven by visitors who have no
//     say in its balance, so it is metered and never blocked.

/**
 * The part of the metering service the credit check calls. Narrowed from the
 * service itself so a gate can't drift from it, and optional at the call site:
 * a deployment without metering enforces nothing.
 */
export type CreditMetering = Pick<MeteringService, 'hasAnyUsageCached'>;

/** Config knobs; see `IConfig.meteringEnforcement`. */
type EnforcementConfig = Pick<IConfig, 'meteringEnforcement'>;

export const enforcementEnabled = (config: EnforcementConfig): boolean =>
    config.meteringEnforcement?.enabled !== false;

/**
 * Actors whose usage is recorded but never blocked.
 *
 * A worker is a deployed program rather than someone sitting in front of a
 * screen: it finds out it has been cut off by failing mid-run, with no prompt
 * to read and nobody to act on it. Workers are exempt until that failure has
 * somewhere to surface — `meteringEnforcement.workers` turns it on.
 */
export const creditEnforcementExempt = (
    actor: Actor | undefined,
    config: EnforcementConfig,
): boolean => {
    if (!actor?.user?.uuid) return true;
    if (isSystemActor(actor)) return true;
    if (
        actor.session?.kind === 'worker' &&
        config.meteringEnforcement?.workers !== true
    ) {
        return true;
    }
    return false;
};

/**
 * Share of the free plan's monthly allowance the storage reserve holds; see
 * `IConfig.meteringEnforcement.storageReserve`.
 */
export const storageReserveShare = (config: EnforcementConfig): number => {
    const share = config.meteringEnforcement?.storageReserve;
    return typeof share === 'number' && share >= 0 && share <= 1
        ? share
        : DEFAULT_STORAGE_RESERVE_SHARE;
};

/**
 * The cases in which no balance is asked about at all: no metering to ask,
 * enforcement switched off, or an exempt caller. Shared by the credit and the
 * storage checks so the two cannot drift.
 */
const creditCheckWaived = (
    metering: object | undefined,
    actor: Actor | undefined,
    config: EnforcementConfig,
): boolean =>
    !metering ||
    !enforcementEnabled(config) ||
    creditEnforcementExempt(actor, config);

/**
 * Reject an actor with nothing left to spend. Same status and code the AI
 * surfaces use, so a client that already handles one handles this. With
 * `events`, a listener that tops the actor up lets the request through.
 */
export const assertActorHasCredits = async (
    metering: CreditMetering | undefined,
    actor: Actor | undefined,
    config: EnforcementConfig,
    events?: Pick<EventClient, 'emitAndWait'>,
): Promise<void> => {
    if (creditCheckWaived(metering, actor, config)) return;
    if (await metering!.hasAnyUsageCached(actor!)) return;
    if ((await creditRelief(events, actor)).refilled) return;
    throw insufficientCreditsError();
};

// -- Storage reserve --
// KV and file operations run on a small monthly reserve once allowance and
// purchased credit are gone. Only the gates below admit on it.

/** Set on a response admitted on the storage reserve. */
export const USAGE_HEADER = 'X-Puter-Usage';
export const USAGE_EXHAUSTED = 'exhausted';

/** The part of the metering service the storage gate calls. */
export type StorageMetering = Pick<MeteringService, 'creditStateCached'>;

type ReserveRequest = Pick<Request, 'storageReserveUser'> & {
    res?: Pick<Response, 'headersSent' | 'setHeader'>;
};

export interface StorageCheckOptions {
    events?: Pick<EventClient, 'emitAndWait'>;
    /** The request to mark, and whose response to stamp, when admitted on it. */
    req?: ReserveRequest;
}

/**
 * Whether a KV or file operation may run. With `events`, listeners are asked
 * for relief before the reserve is drawn on. A request admitted on the reserve
 * is marked for {@link drawsOnStorageReserve} and its response stamped with
 * {@link USAGE_HEADER}.
 */
export const actorCanUseStorage = async (
    metering: StorageMetering | undefined,
    actor: Actor | undefined,
    config: EnforcementConfig,
    { events, req }: StorageCheckOptions = {},
): Promise<boolean> => {
    if (creditCheckWaived(metering, actor, config)) return true;
    const { hasCredits, hasStorageReserve } = await metering!.creditStateCached(
        actor!,
    );
    if (hasCredits) return true;
    if ((await creditRelief(events, actor)).refilled) return true;
    // Only a marked request's usage is charged to the reserve, and usage by a
    // worker or an events handler never is, so neither may run on it.
    if (!hasStorageReserve || !req || viaWorkerOf(actor)) {
        return false;
    }
    req.storageReserveUser = actor!.user.uuid;
    // Only the dav host exposes headers of its own, and it's off the reserve.
    if (req.res && !req.res.headersSent) {
        req.res.setHeader(USAGE_HEADER, USAGE_EXHAUSTED);
        req.res.setHeader('Access-Control-Expose-Headers', USAGE_HEADER);
    }
    return true;
};

/**
 * {@link assertActorHasCredits} for KV and file operations, which may also run
 * on the storage reserve. Not for any other surface.
 */
export const assertActorCanUseStorage = async (
    metering: StorageMetering | undefined,
    actor: Actor | undefined,
    config: EnforcementConfig,
    opts: StorageCheckOptions = {},
): Promise<void> => {
    if (!(await actorCanUseStorage(metering, actor, config, opts))) {
        throw insufficientCreditsError();
    }
};

/**
 * Whether usage billed to `actor` for serving `req` may draw on the storage
 * reserve: only a request admitted on it, and only for the account admitted.
 */
export const drawsOnStorageReserve = (
    req: Pick<Request, 'storageReserveUser'> | undefined,
    actor: Actor,
): boolean =>
    req?.storageReserveUser !== undefined &&
    req.storageReserveUser === actor.user?.uuid;

/** `usages`, tagged to draw on the storage reserve when `req` may. */
export const withStorageReserve = (
    req: Pick<Request, 'storageReserveUser'> | undefined,
    actor: Actor,
    usages: UsageInput[],
): UsageInput[] =>
    drawsOnStorageReserve(req, actor)
        ? usages.map((usage) => ({
              ...usage,
              storageReserveCost: usage.costOverride,
          }))
        : usages;

/** The 402 for a request the account's remaining credits can't cover. */
export const insufficientCreditsError = (): HttpError =>
    new HttpError(
        402,
        "Your account doesn't have enough credits left for this request. Upgrade your plan at https://puter.com/#billing to continue.",
        { legacyCode: 'insufficient_funds' },
    );

/** What `metering.out-of-credits` listeners did for an actor short of credit. */
export interface CreditRelief {
    /** Credit was added, so the balance is worth reading again. */
    refilled: boolean;
    /** How far below zero the actor may run instead; 0 for no overdraft. */
    overdraft: number;
}

/**
 * Tells listeners an actor is about to be refused for lack of credit.
 * `shortfall` is the balance the gate read, what running requests hold of it,
 * and the least the work needs; a listener can only grant an overdraft when it
 * is given.
 */
export const creditRelief = async (
    events: Pick<EventClient, 'emitAndWait'> | undefined,
    actor: Actor | undefined,
    shortfall?: { balance: number; held?: number; required: number },
): Promise<CreditRelief> => {
    if (!events || !actor?.user?.uuid) return { refilled: false, overdraft: 0 };
    const refusal: EventMap['metering.out-of-credits'] = {
        actor,
        refilled: false,
        ...shortfall,
    };
    await events.emitAndWait('metering.out-of-credits', refusal, {});
    const overdraft = Number(refusal.overdraft);
    return {
        refilled: refusal.refilled === true,
        overdraft:
            !refusal.refilled && Number.isFinite(overdraft) && overdraft > 0
                ? overdraft
                : 0,
    };
};

/** The part of the metering service the subscription check calls. */
export type SubscriptionMetering = Pick<
    MeteringService,
    'getActorSubscription'
>;

/**
 * `true`: any plan `isFreeSubscription` doesn't consider free. An array: only
 * those policy ids. `false`: no requirement.
 */
export type SubscriptionRequirement = boolean | readonly string[];

/**
 * Validate a declared requirement at boot. An empty array is an error: it reads
 * as "subscribers only" while admitting everybody.
 */
export const validateSubscriptionRequirement = (
    value: unknown,
    label: string,
): SubscriptionRequirement => {
    if (typeof value === 'boolean') return value;
    if (Array.isArray(value)) {
        if (value.length === 0) {
            throw new Error(
                `${label}: expected at least one subscription id, or true`,
            );
        }
        for (const id of value) {
            if (typeof id !== 'string' || id.length === 0) {
                throw new Error(`${label}: subscription ids must be strings`);
            }
        }
        return value as readonly string[];
    }
    throw new Error(`${label}: expected true/false or an array of ids`);
};

/** Whether a resolved policy id satisfies a requirement. */
export const subscriptionSatisfies = (
    id: string,
    requirement: SubscriptionRequirement,
): boolean => {
    // No requirement is satisfied by every plan — `false` and `[]` mean the
    // surface asked for nothing, not that nothing passes.
    if (requirement === false) return true;
    if (Array.isArray(requirement)) {
        return requirement.length === 0 || requirement.includes(id);
    }
    return !isFreeSubscription(id);
};

/**
 * Plan gates ride on the same master switch as the rest of enforcement, so
 * `meteringEnforcement.enabled: false` is the one knob that stops metering
 * turning traffic away. `subscriptions` narrows it to the plan gates alone.
 */
export const subscriptionEnforcementEnabled = (
    config: EnforcementConfig,
): boolean =>
    enforcementEnabled(config) &&
    config.meteringEnforcement?.subscriptions !== false;

/**
 * The cases in which no plan is asked about at all: nothing was required, there
 * is no metering to ask, plan gates are switched off, or the caller is the
 * system. Shared by the check and the assertion so the two cannot drift.
 */
const subscriptionCheckWaived = (
    metering: SubscriptionMetering | undefined,
    actor: Actor | undefined,
    requirement: SubscriptionRequirement,
    config: EnforcementConfig,
): boolean =>
    requirement === false ||
    (Array.isArray(requirement) && requirement.length === 0) ||
    !metering ||
    !subscriptionEnforcementEnabled(config) ||
    Boolean(actor && isSystemActor(actor));

/**
 * Whether an actor's plan covers a plan-gated surface right now. The same
 * question {@link assertActorHasSubscription} asks of a caller, as a yes or no —
 * for an account that is not the caller (an owner whose link share is being
 * read or listed), where there is no request to refuse.
 */
export const actorHasSubscription = async (
    metering: SubscriptionMetering | undefined,
    actor: Actor | undefined,
    requirement: SubscriptionRequirement,
    config: EnforcementConfig,
): Promise<boolean> => {
    if (subscriptionCheckWaived(metering, actor, requirement, config)) {
        return true;
    }
    if (!actor?.user?.uuid) return false;
    const subscription = await metering!.getActorSubscription(actor);
    return subscriptionSatisfies(subscription.id, requirement);
};

/**
 * Whether the actor is on a paid plan — the fact, not the gate. Unlike
 * {@link actorHasSubscription} this ignores the enforcement switches: it is for
 * a caller reading the plan as evidence (a paying account has a card on file
 * with the billing provider) rather than as an entitlement to enforce. False
 * with no metering to ask, or no account behind the actor.
 */
export const actorOnPaidPlan = async (
    metering: SubscriptionMetering | undefined,
    actor: Actor | undefined,
): Promise<boolean> => {
    if (!metering || !actor?.user?.uuid) return false;
    const subscription = await metering.getActorSubscription(actor);
    return subscriptionSatisfies(subscription.id, true);
};

/**
 * The actor's plan id, for tiered limits. `null` with no metering to ask, or
 * when the lookup fails, which the tier tables read as their default.
 */
export const actorPlanId = async (
    metering: SubscriptionMetering | undefined,
    actor: Actor,
): Promise<string | null> => {
    if (!metering) return null;
    try {
        return (await metering.getActorSubscription(actor)).id;
    } catch (err) {
        console.warn('[metering] could not resolve a plan', err);
        return null;
    }
};

/**
 * Where a plan gate sits, so a `subscription.gate.<surface>` listener can waive
 * it for a call it recognizes. `surface` is the key segment after
 * `subscription.gate.`, e.g. `route.post.puterai.openai.v1.chat.completions`.
 */
export interface SubscriptionGateHook {
    events: Pick<EventClient, 'emitAndWait'> | undefined;
    surface: string;
    req?: Request;
}

const waivedByHook = async (
    hook: SubscriptionGateHook | undefined,
    actor: Actor,
    requirement: SubscriptionRequirement,
): Promise<boolean> => {
    if (!hook?.events) return false;
    const event = {
        actor,
        surface: hook.surface,
        requirement,
        req: hook.req,
        allow: false,
    };
    await hook.events.emitAndWait(
        `subscription.gate.${hook.surface}`,
        event,
        {},
    );
    return event.allow === true;
};

/**
 * Reject a caller whose plan doesn't cover the surface they're calling.
 *
 * Unlike the credit check, a worker session is not exempt: a worker acts for an
 * account, and an account's entitlements don't widen because a program is
 * driving them. The system actor still passes, and so does a deployment with no
 * metering wired — there are no plans to be on.
 *
 * The answer comes from the metering service's per-actor subscription cache, so
 * this normally costs a map lookup. A caller the plan doesn't cover is offered
 * to `hook` listeners before being refused.
 */
export const assertActorHasSubscription = async (
    metering: SubscriptionMetering,
    actor: Actor | undefined,
    requirement: SubscriptionRequirement,
    config: EnforcementConfig,
    hook?: SubscriptionGateHook,
): Promise<void> => {
    if (subscriptionCheckWaived(metering, actor, requirement, config)) return;

    if (!actor?.user?.uuid) {
        throw new HttpError(403, 'A subscription is required for this action', {
            legacyCode: 'subscription_required',
        });
    }

    const subscription = await metering!.getActorSubscription(actor);
    if (subscriptionSatisfies(subscription.id, requirement)) return;
    if (await waivedByHook(hook, actor, requirement)) return;

    throw new HttpError(402, 'A subscription is required for this action', {
        legacyCode: 'subscription_required',
        fields: {
            subscription: subscription.id,
            ...(Array.isArray(requirement) ? { required: requirement } : {}),
        },
    });
};
