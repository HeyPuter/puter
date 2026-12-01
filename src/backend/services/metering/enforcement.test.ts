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

import { describe, expect, it, vi } from 'vitest';
import { SYSTEM_ACTOR, type Actor } from '../../core/actor.js';
import { HttpError } from '../../core/http/HttpError.js';
import type { IConfig } from '../../types';
import {
    DEFAULT_STORAGE_RESERVE_SHARE,
    FREE_SUBSCRIPTION_IDS,
    isFreeSubscription,
    subscriptionOverride,
} from './consts.js';
import {
    actorCanUseStorage,
    actorHasSubscription,
    actorOnPaidPlan,
    assertActorCanUseStorage,
    assertActorHasCredits,
    assertActorHasSubscription,
    creditEnforcementExempt,
    creditRelief,
    drawsOnStorageReserve,
    enforcementEnabled,
    storageReserveShare,
    subscriptionEnforcementEnabled,
    subscriptionSatisfies,
    USAGE_EXHAUSTED,
    USAGE_HEADER,
    validateSubscriptionRequirement,
    withStorageReserve,
} from './enforcement.js';

const userActor = (overrides: Partial<Actor> = {}): Actor =>
    ({
        user: { uuid: 'user-uuid', username: 'user' },
        ...overrides,
    }) as Actor;

const workerActor = (): Actor =>
    userActor({ session: { uid: 'session-uid', kind: 'worker' } });

const config = (overrides: Partial<IConfig> = {}): IConfig =>
    overrides as IConfig;

const brokeMetering = { hasAnyUsageCached: vi.fn().mockResolvedValue(false) };
const fundedMetering = { hasAnyUsageCached: vi.fn().mockResolvedValue(true) };

describe('enforcementEnabled', () => {
    it('is on unless turned off', () => {
        expect(enforcementEnabled(config())).toBe(true);
        expect(enforcementEnabled(config({ meteringEnforcement: {} }))).toBe(
            true,
        );
        expect(
            enforcementEnabled(
                config({ meteringEnforcement: { enabled: true } }),
            ),
        ).toBe(true);
        expect(
            enforcementEnabled(
                config({ meteringEnforcement: { enabled: false } }),
            ),
        ).toBe(false);
    });
});

describe('creditEnforcementExempt', () => {
    it('exempts callers there is no account to charge', () => {
        expect(creditEnforcementExempt(undefined, config())).toBe(true);
        expect(creditEnforcementExempt({ user: {} } as Actor, config())).toBe(
            true,
        );
    });

    it('exempts the system actor', () => {
        expect(creditEnforcementExempt(SYSTEM_ACTOR, config())).toBe(true);
    });

    it('exempts worker sessions by default, and stops when told to', () => {
        expect(creditEnforcementExempt(workerActor(), config())).toBe(true);
        expect(
            creditEnforcementExempt(
                workerActor(),
                config({ meteringEnforcement: { workers: true } }),
            ),
        ).toBe(false);
    });

    it('does not exempt an ordinary user or app caller', () => {
        expect(creditEnforcementExempt(userActor(), config())).toBe(false);
        expect(
            creditEnforcementExempt(
                userActor({ app: { uid: 'app-uid', id: 1 } }),
                config(),
            ),
        ).toBe(false);
    });
});

describe('assertActorHasCredits', () => {
    const expect402 = async (promise: Promise<unknown>) => {
        await expect(promise).rejects.toBeInstanceOf(HttpError);
        await expect(promise).rejects.toMatchObject({
            statusCode: 402,
            // Same code the AI surfaces reject with, so a client that already
            // handles running out of budget handles this too.
            legacyCode: 'insufficient_funds',
        });
    };

    it('rejects an account with nothing left', async () => {
        await expect402(
            assertActorHasCredits(brokeMetering, userActor(), config()),
        );
    });

    it('admits an account with budget left', async () => {
        await expect(
            assertActorHasCredits(fundedMetering, userActor(), config()),
        ).resolves.toBeUndefined();
    });

    it('admits everyone when enforcement is off', async () => {
        await expect(
            assertActorHasCredits(
                brokeMetering,
                userActor(),
                config({ meteringEnforcement: { enabled: false } }),
            ),
        ).resolves.toBeUndefined();
    });

    it('admits everyone with no metering service to ask', async () => {
        await expect(
            assertActorHasCredits(undefined, userActor(), config()),
        ).resolves.toBeUndefined();
    });

    it('does not ask about an exempt caller', async () => {
        const metering = {
            hasAnyUsageCached: vi.fn().mockResolvedValue(false),
        };
        await expect(
            assertActorHasCredits(metering, workerActor(), config()),
        ).resolves.toBeUndefined();
        expect(metering.hasAnyUsageCached).not.toHaveBeenCalled();
    });

    /** An event client whose out-of-credits listener answers `refill`. */
    const listener = (refill: boolean) => ({
        emitAndWait: vi.fn(
            async (_key: string, refusal: { refilled: boolean }) => {
                refusal.refilled = refill;
            },
        ),
    });

    it('admits an account a listener topped up at the moment of refusal', async () => {
        const events = listener(true);
        const actor = userActor();
        await expect(
            assertActorHasCredits(
                brokeMetering,
                actor,
                config(),
                events as never,
            ),
        ).resolves.toBeUndefined();
        expect(events.emitAndWait).toHaveBeenCalledWith(
            'metering.out-of-credits',
            { actor, refilled: true },
            {},
        );
    });

    it('rejects an account no listener topped up', async () => {
        await expect402(
            assertActorHasCredits(
                brokeMetering,
                userActor(),
                config(),
                listener(false) as never,
            ),
        );
    });

    it('tells no listener about an account with budget left', async () => {
        const events = listener(true);
        await assertActorHasCredits(
            fundedMetering,
            userActor(),
            config(),
            events as never,
        );
        expect(events.emitAndWait).not.toHaveBeenCalled();
    });

    it('rejects an account a listener only offered an overdraft', async () => {
        // This gate reads no balance, so there is nothing to overdraw from.
        const events = {
            emitAndWait: vi.fn(
                async (_key: string, refusal: { overdraft?: number }) => {
                    refusal.overdraft = 1000;
                },
            ),
        };
        await expect402(
            assertActorHasCredits(
                brokeMetering,
                userActor(),
                config(),
                events as never,
            ),
        );
    });
});

describe('storageReserveShare', () => {
    it('is the configured share in 0..1, and the default otherwise', () => {
        const share = (storageReserve: unknown) =>
            storageReserveShare(
                config({
                    meteringEnforcement: { storageReserve },
                } as unknown as Partial<IConfig>),
            );
        expect(share(0.5)).toBe(0.5);
        expect(share(0)).toBe(0);
        expect(share(1)).toBe(1);
        for (const invalid of [undefined, -0.1, 2, Number.NaN, '0.5']) {
            expect(share(invalid)).toBe(DEFAULT_STORAGE_RESERVE_SHARE);
        }
    });
});

describe('actorCanUseStorage', () => {
    const state = (hasCredits: boolean, hasStorageReserve: boolean) => ({
        creditStateCached: vi
            .fn()
            .mockResolvedValue({ hasCredits, hasStorageReserve }),
    });
    const funded = () => state(true, false);
    const onReserve = () => state(false, true);
    const spent = () => state(false, false);

    /** A request the gate can mark, with the response it stamps. */
    const request = (headersSent = false) => {
        const headers = new Map<string, string>();
        return {
            headers,
            storageReserveUser: undefined as string | undefined,
            res: {
                headersSent,
                setHeader: (name: string, value: string) => {
                    headers.set(name, value);
                },
            },
        };
    };

    const refilling = () => ({
        emitAndWait: vi.fn(
            async (_key: string, refusal: { refilled: boolean }) => {
                refusal.refilled = true;
            },
        ),
    });
    const listenerRefusing = () => ({ emitAndWait: vi.fn(async () => {}) });

    it('runs on credits, unmarked and unstamped, while the account has some', async () => {
        const req = request();
        await expect(
            actorCanUseStorage(funded(), userActor(), config(), {
                req: req as never,
            }),
        ).resolves.toBe(true);
        expect(req.headers.size).toBe(0);
        expect(req.storageReserveUser).toBeUndefined();
    });

    it('runs on the reserve once credits are gone, marks the request and stamps the response', async () => {
        const req = request();
        await expect(
            actorCanUseStorage(onReserve(), userActor(), config(), {
                req: req as never,
            }),
        ).resolves.toBe(true);
        expect(req.storageReserveUser).toBe('user-uuid');
        expect(req.headers.get(USAGE_HEADER)).toBe(USAGE_EXHAUSTED);
        expect(req.headers.get('Access-Control-Expose-Headers')).toBe(
            USAGE_HEADER,
        );
    });

    it('marks a request whose headers are sent, and leaves its response alone', async () => {
        const req = request(true);
        await expect(
            actorCanUseStorage(onReserve(), userActor(), config(), {
                req: req as never,
            }),
        ).resolves.toBe(true);
        expect(req.storageReserveUser).toBe('user-uuid');
        expect(req.headers.size).toBe(0);
    });

    it('refuses on the reserve a call with no request to charge it to', async () => {
        await expect(
            actorCanUseStorage(onReserve(), userActor(), config()),
        ).resolves.toBe(false);
    });

    it('refuses on the reserve an enforced worker, whose usage bills the normal way', async () => {
        const req = request();
        await expect(
            actorCanUseStorage(
                onReserve(),
                workerActor(),
                config({ meteringEnforcement: { workers: true } }),
                { req: req as never },
            ),
        ).resolves.toBe(false);
        expect(req.storageReserveUser).toBeUndefined();
        expect(req.headers.size).toBe(0);
    });

    it('refuses on the reserve an app token an events handler minted', async () => {
        const req = request();
        await expect(
            actorCanUseStorage(
                onReserve(),
                userActor({
                    session: { uid: 'session-uid', kind: 'app' },
                    handlerDepth: 1,
                }),
                config(),
                { req: req as never },
            ),
        ).resolves.toBe(false);
        expect(req.storageReserveUser).toBeUndefined();
        expect(req.headers.size).toBe(0);
    });

    it('refuses once the reserve is gone too', async () => {
        const req = request();
        await expect(
            actorCanUseStorage(spent(), userActor(), config(), {
                req: req as never,
            }),
        ).resolves.toBe(false);
        expect(req.storageReserveUser).toBeUndefined();
    });

    it('asks for relief before drawing on the reserve', async () => {
        const events = refilling();
        const req = request();
        await expect(
            actorCanUseStorage(onReserve(), userActor(), config(), {
                events: events as never,
                req: req as never,
            }),
        ).resolves.toBe(true);
        expect(events.emitAndWait).toHaveBeenCalledTimes(1);
        expect(req.headers.size).toBe(0);
        expect(req.storageReserveUser).toBeUndefined();
    });

    it('falls back to the reserve when relief adds nothing', async () => {
        const events = listenerRefusing();
        const req = request();
        await expect(
            actorCanUseStorage(onReserve(), userActor(), config(), {
                events: events as never,
                req: req as never,
            }),
        ).resolves.toBe(true);
        expect(events.emitAndWait).toHaveBeenCalledTimes(1);
        expect(req.storageReserveUser).toBe('user-uuid');
    });

    it('admits without asking or marking when enforcement is off, there is no metering, or the caller is exempt', async () => {
        const metering = spent();
        const unmarked = async (
            run: (req: ReturnType<typeof request>) => Promise<boolean>,
        ) => {
            const req = request();
            await expect(run(req)).resolves.toBe(true);
            expect(req.storageReserveUser).toBeUndefined();
        };
        await unmarked((req) =>
            actorCanUseStorage(
                metering,
                userActor(),
                config({ meteringEnforcement: { enabled: false } }),
                { req: req as never },
            ),
        );
        await unmarked((req) =>
            actorCanUseStorage(undefined, userActor(), config(), {
                req: req as never,
            }),
        );
        await unmarked((req) =>
            actorCanUseStorage(metering, workerActor(), config(), {
                req: req as never,
            }),
        );
        expect(metering.creditStateCached).not.toHaveBeenCalled();
    });

    it('is a 402 through assertActorCanUseStorage only when refused', async () => {
        await expect(
            assertActorCanUseStorage(onReserve(), userActor(), config(), {
                req: request() as never,
            }),
        ).resolves.toBeUndefined();
        await expect(
            assertActorCanUseStorage(spent(), userActor(), config()),
        ).rejects.toMatchObject({
            statusCode: 402,
            legacyCode: 'insufficient_funds',
        });
    });

    it('never lets the plain credit check admit on the reserve', async () => {
        // `hasAnyUsageCached` answers from the same state the storage gate
        // reads, and an account living on the reserve has no credits in it.
        const reserve = onReserve();
        const metering = {
            ...reserve,
            hasAnyUsageCached: async (actor: Actor) =>
                (await reserve.creditStateCached(actor)).hasCredits,
        };
        await expect(
            actorCanUseStorage(metering, userActor(), config(), {
                req: request() as never,
            }),
        ).resolves.toBe(true);
        await expect(
            assertActorHasCredits(metering, userActor(), config()),
        ).rejects.toMatchObject({ statusCode: 402 });
    });
});

describe('withStorageReserve', () => {
    const user = (uuid: string) => ({ user: { uuid } }) as Actor;
    const usages = [
        { usageType: 'egress:bytes', usageAmount: 10, costOverride: 3 },
        { usageType: 'storage:read:ops', usageAmount: 1, costOverride: 2 },
    ];

    it('tags the usage of the account the request was admitted for', () => {
        const req = { storageReserveUser: 'u-1' };
        expect(drawsOnStorageReserve(req, user('u-1'))).toBe(true);
        expect(withStorageReserve(req, user('u-1'), usages)).toEqual([
            { ...usages[0], storageReserveCost: 3 },
            { ...usages[1], storageReserveCost: 2 },
        ]);
    });

    it('leaves usage billed to anyone else, or for an unmarked request, untagged', () => {
        // A hosted site bills its owner, who was never admitted.
        const req = { storageReserveUser: 'u-1' };
        expect(drawsOnStorageReserve(req, user('u-2'))).toBe(false);
        expect(withStorageReserve(req, user('u-2'), usages)).toBe(usages);
        expect(withStorageReserve({}, user('u-1'), usages)).toBe(usages);
        expect(withStorageReserve(undefined, user('u-1'), usages)).toBe(usages);
    });
});

describe('creditRelief', () => {
    type Refusal = {
        refilled: boolean;
        overdraft?: unknown;
        balance?: number;
        required?: number;
    };
    const answering = (answer: (refusal: Refusal) => void) => ({
        emitAndWait: vi.fn(async (_key: string, refusal: Refusal) => {
            answer(refusal);
        }),
    });
    const user = { user: { uuid: 'u-1' } } as Actor;

    it('passes the shortfall on and reports the overdraft granted', async () => {
        const events = answering((refusal) => {
            refusal.overdraft = 1500;
        });
        await expect(
            creditRelief(events as never, user, { balance: 700, required: 900 }),
        ).resolves.toEqual({ refilled: false, overdraft: 1500 });
        expect(events.emitAndWait).toHaveBeenCalledWith(
            'metering.out-of-credits',
            expect.objectContaining({ balance: 700, required: 900 }),
            {},
        );
    });

    it('reports no overdraft beside a refill', async () => {
        const events = answering((refusal) => {
            refusal.refilled = true;
            refusal.overdraft = 1500;
        });
        await expect(creditRelief(events as never, user)).resolves.toEqual({
            refilled: true,
            overdraft: 0,
        });
    });

    it.each([-5, 0, Number.NaN, Infinity, 'much'])(
        'reads an overdraft of %s as none',
        async (overdraft) => {
            const events = answering((refusal) => {
                refusal.overdraft = overdraft;
            });
            await expect(creditRelief(events as never, user)).resolves.toEqual({
                refilled: false,
                overdraft: 0,
            });
        },
    );

    it('asks nobody with no events client or no account', async () => {
        const none = { refilled: false, overdraft: 0 };
        await expect(creditRelief(undefined, user)).resolves.toEqual(none);
        const events = answering(() => {});
        await expect(
            creditRelief(events as never, {} as Actor),
        ).resolves.toEqual(none);
        expect(events.emitAndWait).not.toHaveBeenCalled();
    });
});

// -- Subscription enforcement ----------------------------------------

const onPlan = (id: string) => ({
    getActorSubscription: vi.fn().mockResolvedValue({ id }),
});

describe('actorHasSubscription', () => {
    const metering = (id: string) => ({
        getActorSubscription: vi.fn().mockResolvedValue({ id }),
    });
    const user: Actor = { user: { uuid: 'u-1' } } as Actor;
    const config = {} as IConfig;

    it('answers the plan question as a yes or no', async () => {
        expect(
            await actorHasSubscription(
                metering('business'),
                user,
                true,
                config,
            ),
        ).toBe(true);
        expect(
            await actorHasSubscription(
                metering('user_free'),
                user,
                true,
                config,
            ),
        ).toBe(false);
    });

    it('is a yes wherever the assertion would not ask', async () => {
        expect(
            await actorHasSubscription(
                metering('user_free'),
                user,
                false,
                config,
            ),
        ).toBe(true);
        expect(await actorHasSubscription(undefined, user, true, config)).toBe(
            true,
        );
        expect(
            await actorHasSubscription(metering('user_free'), user, true, {
                meteringEnforcement: { subscriptions: false },
            } as IConfig),
        ).toBe(true);
        expect(
            await actorHasSubscription(
                metering('user_free'),
                SYSTEM_ACTOR,
                true,
                config,
            ),
        ).toBe(true);
    });

    it('is a no for an actor with no account behind it', async () => {
        const asked = metering('business');
        expect(await actorHasSubscription(asked, undefined, true, config)).toBe(
            false,
        );
        expect(asked.getActorSubscription).not.toHaveBeenCalled();
    });
});

describe('actorOnPaidPlan', () => {
    const metering = (id: string) => ({
        getActorSubscription: vi.fn().mockResolvedValue({ id }),
    });
    const user: Actor = { user: { uuid: 'u-1' } } as Actor;

    it('reads the plan as a fact, whatever the enforcement switches say', async () => {
        expect(await actorOnPaidPlan(metering('business'), user)).toBe(true);
        expect(await actorOnPaidPlan(metering('user_free'), user)).toBe(false);
    });

    it('is a no with nothing to ask, or nobody to ask about', async () => {
        expect(await actorOnPaidPlan(undefined, user)).toBe(false);
        const asked = metering('business');
        expect(await actorOnPaidPlan(asked, undefined)).toBe(false);
        expect(asked.getActorSubscription).not.toHaveBeenCalled();
    });
});

describe('subscriptionSatisfies', () => {
    it('counts anything that is not a free policy as a subscription', () => {
        expect(subscriptionSatisfies('user_free', true)).toBe(false);
        expect(subscriptionSatisfies('temp_free', true)).toBe(false);
        // A plan an extension registered counts without core naming it.
        expect(subscriptionSatisfies('professional', true)).toBe(true);
        expect(subscriptionSatisfies('unlimited', true)).toBe(true);
    });

    it('matches an explicit allowlist exactly', () => {
        expect(subscriptionSatisfies('pro', ['business', 'pro'])).toBe(true);
        expect(subscriptionSatisfies('basic', ['business', 'pro'])).toBe(false);
    });

    it('treats an absent requirement as satisfied by any plan', () => {
        // `false` and `[]` say the surface asked for nothing. Reading either
        // as "paid plans only" would gate a route whose author opted out.
        expect(subscriptionSatisfies('user_free', false)).toBe(true);
        expect(subscriptionSatisfies('business', false)).toBe(true);
        expect(subscriptionSatisfies('user_free', [])).toBe(true);
    });
});

describe('isFreeSubscription', () => {
    it('is true for exactly the free policies', () => {
        // Literal ids: a loop over the set would pass if one were dropped.
        expect(isFreeSubscription('user_free')).toBe(true);
        expect(isFreeSubscription('temp_free')).toBe(true);
        expect(isFreeSubscription('org_seat_free')).toBe(true);
        for (const id of ['professional', 'unlimited', 'some-paid-tier', '']) {
            expect(isFreeSubscription(id)).toBe(false);
        }
        // Untyped callers can pass an id that never resolved.
        expect(isFreeSubscription(undefined as never)).toBe(false);
        expect(isFreeSubscription(null as never)).toBe(false);
    });

    it('is the complement of a `true` requirement', () => {
        for (const id of [...FREE_SUBSCRIPTION_IDS, 'professional', '']) {
            expect(subscriptionSatisfies(id, true)).toBe(
                !isFreeSubscription(id),
            );
        }
    });
});

describe('subscriptionOverride', () => {
    const map = { user_free: 5, temp_free: 2, professional: 0 };

    it('returns a listed plan its own entry, zero included', () => {
        expect(subscriptionOverride(map, 'temp_free')).toBe(2);
        expect(subscriptionOverride(map, 'professional')).toBe(0);
    });

    it('gives an unlisted free plan the default free entry', () => {
        expect(subscriptionOverride(map, 'org_seat_free')).toBe(5);
    });

    it('leaves the rest to the caller', () => {
        expect(subscriptionOverride(map, 'business')).toBeUndefined();
        expect(
            subscriptionOverride({ temp_free: 2 }, 'org_seat_free'),
        ).toBeUndefined();
    });
});

describe('validateSubscriptionRequirement', () => {
    it('passes booleans and non-empty id lists through', () => {
        expect(validateSubscriptionRequirement(true, 'x')).toBe(true);
        expect(validateSubscriptionRequirement(false, 'x')).toBe(false);
        expect(validateSubscriptionRequirement(['pro'], 'x')).toEqual(['pro']);
    });

    it('rejects a requirement that names nothing', () => {
        expect(() => validateSubscriptionRequirement([], 'x')).toThrow(
            /at least one subscription id/,
        );
        expect(() => validateSubscriptionRequirement([''], 'x')).toThrow(
            /must be strings/,
        );
        expect(() => validateSubscriptionRequirement([1], 'x')).toThrow(
            /must be strings/,
        );
    });

    it('rejects a shape that is neither', () => {
        expect(() => validateSubscriptionRequirement('pro', 'x')).toThrow(
            /expected true\/false or an array of ids/,
        );
        expect(() => validateSubscriptionRequirement(undefined, 'x')).toThrow(
            /expected true\/false or an array of ids/,
        );
    });

    it('names the surface it was reading', () => {
        expect(() =>
            validateSubscriptionRequirement([], 'route POST /a: x'),
        ).toThrow(/^route POST \/a: x:/);
    });
});

describe('subscriptionEnforcementEnabled', () => {
    it('is on by default and off on its own switch', () => {
        expect(subscriptionEnforcementEnabled(config())).toBe(true);
        expect(
            subscriptionEnforcementEnabled(
                config({ meteringEnforcement: { subscriptions: false } }),
            ),
        ).toBe(false);
    });

    it('follows the master enforcement switch', () => {
        // `enabled: false` is documented as the one knob that stops metering
        // turning traffic away — plan gates included.
        expect(
            subscriptionEnforcementEnabled(
                config({ meteringEnforcement: { enabled: false } }),
            ),
        ).toBe(false);
        expect(
            subscriptionEnforcementEnabled(
                config({
                    meteringEnforcement: {
                        enabled: false,
                        subscriptions: true,
                    },
                }),
            ),
        ).toBe(false);
    });
});

describe('assertActorHasSubscription', () => {
    const expect402 = async (promise: Promise<void>, fields?: unknown) => {
        await expect(promise).rejects.toBeInstanceOf(HttpError);
        await expect(promise).rejects.toMatchObject({
            statusCode: 402,
            legacyCode: 'subscription_required',
            ...(fields ? { fields } : {}),
        });
    };

    it('rejects an account on a free plan', async () => {
        await expect402(
            assertActorHasSubscription(
                onPlan('user_free'),
                userActor(),
                true,
                config(),
            ),
            { subscription: 'user_free' },
        );
    });

    it('admits an account on a paid plan', async () => {
        await expect(
            assertActorHasSubscription(
                onPlan('business'),
                userActor(),
                true,
                config(),
            ),
        ).resolves.toBeUndefined();
    });

    it('rejects a paying account whose plan is not in the allowlist', async () => {
        await expect402(
            assertActorHasSubscription(
                onPlan('basic'),
                userActor(),
                ['business', 'pro'],
                config(),
            ),
            { subscription: 'basic', required: ['business', 'pro'] },
        );
    });

    it('holds a worker to the account it acts for', async () => {
        // Unlike the credit check: entitlements do not widen because a
        // program is driving them.
        await expect402(
            assertActorHasSubscription(
                onPlan('user_free'),
                workerActor(),
                true,
                config(),
            ),
        );
    });

    it('does not ask when nothing is required', async () => {
        const metering = onPlan('user_free');
        await expect(
            assertActorHasSubscription(metering, userActor(), false, config()),
        ).resolves.toBeUndefined();
        await expect(
            assertActorHasSubscription(metering, userActor(), [], config()),
        ).resolves.toBeUndefined();
        expect(metering.getActorSubscription).not.toHaveBeenCalled();
    });

    it('admits everyone when subscription enforcement is switched off', async () => {
        await expect(
            assertActorHasSubscription(
                onPlan('user_free'),
                userActor(),
                true,
                config({ meteringEnforcement: { subscriptions: false } }),
            ),
        ).resolves.toBeUndefined();
    });

    it('admits everyone when metering enforcement is off wholesale', async () => {
        await expect(
            assertActorHasSubscription(
                onPlan('user_free'),
                userActor(),
                true,
                config({ meteringEnforcement: { enabled: false } }),
            ),
        ).resolves.toBeUndefined();
    });

    it('admits the system actor', async () => {
        const metering = onPlan('user_free');
        await expect(
            assertActorHasSubscription(metering, SYSTEM_ACTOR, true, config()),
        ).resolves.toBeUndefined();
        expect(metering.getActorSubscription).not.toHaveBeenCalled();
    });

    it('rejects a caller with no account to read a plan off', async () => {
        await expect(
            assertActorHasSubscription(
                onPlan('business'),
                undefined,
                true,
                config(),
            ),
        ).rejects.toMatchObject({
            statusCode: 403,
            legacyCode: 'subscription_required',
        });
    });
});
