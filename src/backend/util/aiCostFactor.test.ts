import {
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import type { Actor } from '../core/actor.ts';
import { runWithContext } from '../core/context.ts';
import type { AiCostFactorEvent } from '../clients/event/types.ts';
import { PuterServer } from '../server.ts';
import { setupTestServer } from '../testUtil.ts';
import type { MeteringService } from '../services/metering/MeteringService.ts';
import {
    type AiMeteringService,
    aiModelKey,
    type AiRequestLog,
    bindToAiRequestLog,
    factoredTotal,
    holdAiRequestLog,
    requestAiCosts,
    withAiCostFactor,
    withAiCreditHold,
    withHeldMediaLog,
} from './aiCostFactor.ts';

type Listener = (
    key: `ai.cost.factor.${string}`,
    data: AiCostFactorEvent,
) => void;

describe('AI cost factor', () => {
    let server: PuterServer;
    let metering: MeteringService;
    let scoped: AiMeteringService;
    let actor: Actor;
    let listeners: Listener[];

    beforeAll(async () => {
        server = await setupTestServer();
        metering = server.services.metering;
        scoped = withAiCostFactor(metering, server.clients.event, 'ai-chat');
        // Counters buffer before they're written onward; stop the drain loop
        // so nothing fires mid-assertion.
        await server.stores.meteringBuffer.onServerShutdown();
    });

    beforeEach(() => {
        listeners = [];
        actor = {
            user: {
                uuid: `ai-mult-${Math.random().toString(36).slice(2)}`,
                username: 'ai-mult',
                email: 'ai-mult@test.com',
            },
        } as Actor;
    });

    afterEach(() => {
        for (const listener of listeners) {
            server.clients.event.off('ai.cost.factor.*', listener);
        }
    });

    /** Subscribe for the duration of one test, recording what it was asked. */
    const listen = (factor: number | undefined) => {
        const seen: Array<{ key: string; event: AiCostFactorEvent }> = [];
        const listener: Listener = (key, event) => {
            seen.push({ key, event: { ...event } });
            if (factor !== undefined) event.factor = factor;
        };
        server.clients.event.on('ai.cost.factor.*', listener);
        listeners.push(listener);
        return seen;
    };

    describe('aiModelKey', () => {
        it.each([
            [
                'claude:claude-sonnet-4-5:input_tokens',
                'claude:claude-sonnet-4-5',
            ],
            ['gemini:gemini-2.5-flash:output:audio', 'gemini:gemini-2.5-flash'],
            ['xai:stt:second', 'xai:stt'],
            ['mistral-ocr', 'mistral-ocr'],
        ])('reads the provider and model out of %s', (usageType, expected) => {
            expect(aiModelKey(usageType)).toBe(expected);
        });
    });

    it('records the provider cost when nothing is listening', async () => {
        const result = await scoped.incrementUsage(
            actor,
            'claude:sonnet:input_tokens',
            10,
            1000,
        );
        expect(result.total).toBe(1000);
    });

    // Drivers fire metering off unawaited. With no hook in play the record
    // must still be issued in the same call, not a tick later — a request that
    // ends in between would otherwise leave it settling behind the response.
    it('records without waiting on the hook when nothing is listening', async () => {
        const recorded: unknown[] = [];
        const spy = vi
            .spyOn(metering, 'incrementUsage')
            .mockImplementation(async (...args) => {
                recorded.push(args);
                return { total: 0 };
            });
        try {
            void scoped.incrementUsage(
                actor,
                'claude:sonnet:input_tokens',
                1,
                1000,
            );
            expect(recorded).toHaveLength(1);
        } finally {
            spy.mockRestore();
        }
    });

    it('multiplies the recorded cost and reports the driver and model', async () => {
        const seen = listen(1.04);

        const result = await scoped.incrementUsage(
            actor,
            'claude:sonnet:input_tokens',
            10,
            1000,
        );

        expect(result.total).toBe(1040);
        expect(seen).toHaveLength(1);
        expect(seen[0].key).toBe('ai.cost.factor.ai-chat.claude:sonnet');
        expect(seen[0].event).toMatchObject({
            driver: 'ai-chat',
            model: 'claude:sonnet',
            factor: 1,
        });
        expect(seen[0].event.actor.user.uuid).toBe(actor.user.uuid);
    });

    it('scales the cost overrides of a recorded usage object', async () => {
        listen(1.04);

        const result = await scoped.utilRecordUsageObject(
            { input_tokens: 100, output_tokens: 50 },
            actor,
            'claude:sonnet',
            { input_tokens: 1000, output_tokens: 2000 },
        );

        expect(result.total).toBe(1040 + 2080);
    });

    it('records nothing for a count that is not a positive number', async () => {
        const recorded = vi.spyOn(metering, 'batchIncrementUsages');

        await scoped.utilRecordUsageObject(
            {
                input_tokens: 100,
                output_tokens: '5',
                cached_tokens: -1,
                reasoning_tokens: NaN,
                audio_tokens: 1e308,
            } as unknown as Record<string, number>,
            actor,
            'claude:sonnet',
        );

        const amounts = recorded.mock.calls[0]![1].map(
            ({ usageAmount }) => usageAmount,
        );
        recorded.mockRestore();
        expect(amounts).toEqual([100, 0, 0, 0, 0]);
    });

    it('records a usage object as it stood when recording began', async () => {
        listen(2);
        const recorded = vi.spyOn(metering, 'batchIncrementUsages');
        const usage: Record<string, number> = { input_tokens: 100 };

        try {
            const done = scoped.utilRecordUsageObject(
                usage,
                actor,
                'claude:sonnet',
                { input_tokens: 1000 },
            );
            // The driver decorates the usage it reports once metering is called.
            usage.usd_cents = 0.1;
            await done;

            expect(
                recorded.mock.calls[0]![1].map((entry) => entry.usageType),
            ).toEqual(['claude:sonnet:input_tokens']);
        } finally {
            recorded.mockRestore();
        }
    });

    it("tracks a request's charges before the factor, as the ledger counts them", async () => {
        listen(1.6);
        const recorded = vi.spyOn(metering, 'batchIncrementUsages');

        try {
            const costs = await runWithContext({ actor }, async () => {
                await scoped.utilRecordUsageObject(
                    { input_tokens: 100, output_tokens: 0, reasoning: 3 },
                    actor,
                    'claude:sonnet',
                    { input_tokens: 1001, output_tokens: 7 },
                );
                await scoped.incrementUsage(actor, 'xai:stt:second', 3, 333);
                return requestAiCosts();
            });

            // Zero-amount and unpriced entries charge nothing.
            expect(costs).toEqual([1001, 333]);
            // The service skips zero-amount entries.
            const ledger = recorded.mock.calls
                .flatMap(([, usages]) => usages)
                .filter((usage) => usage.usageAmount !== 0)
                .reduce((total, usage) => total + (usage.costOverride ?? 0), 0);
            expect(factoredTotal(costs, 1.6)).toBe(ledger);
            expect(ledger).toBe(1602 + 533);
        } finally {
            recorded.mockRestore();
        }
    });

    /** A chat-style call: holds its log after an await, as the driver does. */
    const heldCall = async (
        logged: () => void,
        body: (log: AiRequestLog) => Promise<void>,
    ) => {
        await null;
        const log = holdAiRequestLog(logged);
        await body(log);
    };

    it('reports each charge of a logged media request, before the factor', async () => {
        listen(1.6);
        const emit = vi.spyOn(server.clients.event, 'emit');
        try {
            await runWithContext({ actor }, async () => {
                // A charge before the request is logged belongs to no media log.
                await scoped.incrementUsage(actor, 'xai:stt:second', 1, 50);
                await withHeldMediaLog(
                    () => {},
                    'media-cuid',
                    async () => {
                        await scoped.utilRecordUsageObject(
                            { input_tokens: 100, output_tokens: 0 },
                            actor,
                            'claude:sonnet',
                            { input_tokens: 1001, output_tokens: 7 },
                        );
                        await scoped.incrementUsage(
                            actor,
                            'xai:stt:second',
                            3,
                            333,
                        );
                        // Unpriced and zero-amount usage charges nothing.
                        await scoped.incrementUsage(
                            actor,
                            'xai:stt:second',
                            0,
                            9,
                        );
                        await scoped.incrementUsage(actor, 'xai:stt:second', 2);
                    },
                );
                // The media log's scope ended with it.
                await scoped.incrementUsage(actor, 'xai:stt:second', 1, 70);
            });
            const reported = emit.mock.calls.filter(
                ([key]) => key === 'ai.log.media.cost',
            );
            expect(reported.map(([, event]) => event)).toEqual([
                { completionId: 'media-cuid', ucents: 1001 },
                { completionId: 'media-cuid', ucents: 333 },
            ]);
        } finally {
            emit.mockRestore();
        }
    });

    it('reports no media cost for a chat-style held log', async () => {
        const emit = vi.spyOn(server.clients.event, 'emit');
        try {
            await runWithContext({ actor }, () =>
                heldCall(
                    () => {},
                    async () => {
                        await scoped.incrementUsage(
                            actor,
                            'xai:stt:second',
                            3,
                            333,
                        );
                    },
                ),
            );
            expect(
                emit.mock.calls.some(([key]) => key === 'ai.log.media.cost'),
            ).toBe(false);
        } finally {
            emit.mockRestore();
        }
    });

    it("releases a held request log on the call's first charge, once", async () => {
        const logged = vi.fn();
        await runWithContext({ actor }, () =>
            heldCall(logged, async (log) => {
                // Unpriced and zero-amount usage charges nothing.
                await scoped.incrementUsage(actor, 'xai:stt:second', 0, 9);
                await scoped.incrementUsage(actor, 'xai:stt:second', 2);
                expect(logged).not.toHaveBeenCalled();
                await scoped.incrementUsage(actor, 'xai:stt:second', 3, 333);
                await scoped.batchIncrementUsages(actor, [
                    {
                        usageType: 'xai:stt:second',
                        usageAmount: 1,
                        costOverride: 5,
                    },
                ]);
                log.emit();
            }),
        );
        expect(logged).toHaveBeenCalledTimes(1);
    });

    it('keeps a held request log that is never answered or charged', async () => {
        const logged = vi.fn();
        await runWithContext({ actor }, async () => {
            await heldCall(logged, async () => {
                await scoped.incrementUsage(actor, 'xai:stt:second', 0, 9);
            });
            // The caller's own charge belongs to no held log.
            await scoped.incrementUsage(actor, 'xai:stt:second', 3, 333);
        });
        expect(logged).not.toHaveBeenCalled();
    });

    it("reports a charge made after a media call returns under that call's log", async () => {
        const emit = vi.spyOn(server.clients.event, 'emit');
        try {
            await runWithContext({ actor }, async () => {
                // As a streamed reply charges once it's read.
                const charge = await withHeldMediaLog(
                    () => {},
                    'media-cuid',
                    async () =>
                        bindToAiRequestLog(() =>
                            scoped.incrementUsage(
                                actor,
                                'xai:stt:second',
                                1,
                                25,
                            ),
                        ),
                );
                await charge();
            });
            expect(
                emit.mock.calls
                    .filter(([key]) => key === 'ai.log.media.cost')
                    .map(([, event]) => event),
            ).toEqual([{ completionId: 'media-cuid', ucents: 25 }]);
        } finally {
            emit.mockRestore();
        }
    });

    it('keeps overlapping calls in one request on their own logs', async () => {
        const emit = vi.spyOn(server.clients.event, 'emit');
        const logged: string[] = [];
        const tick = () => new Promise((r) => setTimeout(r, 5));
        try {
            await runWithContext({ actor }, () =>
                Promise.allSettled([
                    // Charged, then fails after the other call started.
                    withHeldMediaLog(
                        () => logged.push('media'),
                        'media-cuid',
                        async () => {
                            await tick();
                            await tick();
                            await scoped.incrementUsage(
                                actor,
                                'xai:stt:second',
                                1,
                                10,
                            );
                            throw new Error('stream broke');
                        },
                    ),
                    // Fails without a charge.
                    heldCall(
                        () => logged.push('chat'),
                        async () => {
                            await tick();
                            throw new Error('unsupported model');
                        },
                    ),
                ]),
            );
            expect(logged).toEqual(['media']);
            expect(
                emit.mock.calls
                    .filter(([key]) => key === 'ai.log.media.cost')
                    .map(([, event]) => event),
            ).toEqual([{ completionId: 'media-cuid', ucents: 10 }]);
        } finally {
            emit.mockRestore();
        }
    });

    it('tracks no charges outside a request', async () => {
        await scoped.incrementUsage(actor, 'xai:stt:second', 3, 333);
        expect(requestAiCosts()).toEqual([]);
    });

    it('asks once per model in a batch', async () => {
        const seen = listen(2);

        const result = await scoped.batchIncrementUsages(actor, [
            {
                usageType: 'claude:sonnet:input_tokens',
                usageAmount: 1,
                costOverride: 100,
            },
            {
                usageType: 'claude:sonnet:output_tokens',
                usageAmount: 1,
                costOverride: 200,
            },
            {
                usageType: 'openai:gpt-5:input_tokens',
                usageAmount: 1,
                costOverride: 400,
            },
        ]);

        expect(result.total).toBe(1400);
        expect(seen.map((s) => s.key)).toEqual([
            'ai.cost.factor.ai-chat.claude:sonnet',
            'ai.cost.factor.ai-chat.openai:gpt-5',
        ]);
    });

    // An entry with no cost is recorded unpriced, and multiplying "unpriced"
    // would invent a price of zero.
    it('leaves an unpriced entry alone', async () => {
        const seen = listen(1.04);

        const result = await scoped.batchIncrementUsages(actor, [
            { usageType: 'claude:sonnet:input_tokens', usageAmount: 3 },
        ]);

        expect(result.total).toBe(0);
        expect(result['claude:sonnet:input_tokens']).toMatchObject({
            units: 3,
        });
        expect(seen).toHaveLength(0);
    });

    it.each([
        ['zero', 0],
        ['negative', -2],
        ['past the ceiling', 1000],
        ['not a number', Number.NaN],
    ])('ignores a %s factor', async (_label, factor) => {
        listen(factor);

        const result = await scoped.incrementUsage(
            actor,
            'claude:sonnet:input_tokens',
            1,
            1000,
        );

        expect(result.total).toBe(1000);
    });

    it('does not multiply usage recorded through the unscoped service', async () => {
        listen(1.04);

        const result = await metering.incrementUsage(
            actor,
            'claude:sonnet:input_tokens',
            1,
            1000,
        );

        expect(result.total).toBe(1000);
    });

    // Providers hold the scoped service and call all of it, not just the
    // recording methods.
    it('passes everything else through to the service', async () => {
        const [scopedSub, realSub] = await Promise.all([
            scoped.getActorSubscription(actor),
            metering.getActorSubscription(actor),
        ]);
        expect(scopedSub).toEqual(realSub);
        expect(scoped.getRegisteredPolicy(realSub.id)?.id).toBe(realSub.id);
    });

    it('re-scoping returns the same view rather than stacking factors', async () => {
        listen(1.04);
        const again = withAiCostFactor(scoped, server.clients.event, 'ai-chat');
        expect(again).toBe(scoped);

        const result = await again.incrementUsage(
            actor,
            'claude:sonnet:input_tokens',
            1,
            1000,
        );
        expect(result.total).toBe(1040);
    });

    it('reports the factor a model is priced at', async () => {
        listen(1.3);
        expect(await scoped.costFactor(actor, 'claude:sonnet')).toBe(1.3);
    });

    describe('reserveAiCredits', () => {
        it('gates and holds at the factored cost', async () => {
            listen(1.3);
            const check = vi
                .spyOn(metering, 'reserveCreditsIfAffordable')
                .mockImplementation((who, amount, opts) =>
                    metering.reserveCredits(who, amount, opts),
                );
            const reserve = vi.spyOn(metering, 'reserveCredits');
            try {
                const hold = await scoped.reserveAiCredits(
                    actor,
                    'openai:tts-1:character',
                    1000,
                );
                await hold?.release();
                expect(check).toHaveBeenCalledExactlyOnceWith(
                    actor,
                    1300,
                    undefined,
                );
                expect(reserve).toHaveBeenCalledWith(actor, 1300, undefined);
            } finally {
                check.mockRestore();
                reserve.mockRestore();
            }
        });

        it('admits one of two concurrent holds the balance only covers once', async () => {
            listen(1.3);
            vi.spyOn(metering, 'getAllowedUsage').mockResolvedValue({
                remaining: 20_000_000,
                monthUsageAllowance: 20_000_000,
                addons: {},
            });
            const holds = await Promise.all(
                [0, 1].map(() =>
                    scoped.reserveAiCredits(
                        actor,
                        'openai:gpt-realtime:realtime:audio_output',
                        12_500_000,
                    ),
                ),
            );
            try {
                expect(holds.filter((h) => h !== null)).toHaveLength(1);
                // The factor applies once: 12.5M at 1.3 is 16.25M held.
                expect(await metering.getOutstandingHolds(actor)).toBe(
                    16_250_000,
                );
            } finally {
                await Promise.all(holds.map((h) => h?.release()));
                vi.restoreAllMocks();
            }
        });

        it('passes a hold lifetime through to the service', async () => {
            const check = vi
                .spyOn(metering, 'reserveCreditsIfAffordable')
                .mockImplementation((who, amount, opts) =>
                    metering.reserveCredits(who, amount, opts),
                );
            const reserve = vi.spyOn(metering, 'reserveCredits');
            try {
                const hold = await scoped.reserveAiCredits(
                    actor,
                    'openai:tts-1:character',
                    1000,
                    { ttlMs: 60_000 },
                );
                await hold?.release();
                expect(reserve).toHaveBeenCalledWith(actor, 1000, {
                    ttlMs: 60_000,
                });
            } finally {
                check.mockRestore();
                reserve.mockRestore();
            }
        });

        it('takes no hold when the factored cost is unaffordable', async () => {
            listen(1.3);
            const check = vi
                .spyOn(metering, 'reserveCreditsIfAffordable')
                .mockImplementation(async (who, amount, opts) =>
                    amount <= 1000
                        ? metering.reserveCredits(who, amount, opts)
                        : null,
                );
            const reserve = vi.spyOn(metering, 'reserveCredits');
            try {
                const hold = await scoped.reserveAiCredits(
                    actor,
                    'openai:tts-1:character',
                    1000,
                );
                expect(hold).toBeNull();
                expect(reserve).not.toHaveBeenCalled();
            } finally {
                check.mockRestore();
                reserve.mockRestore();
            }
        });
    });

    it('survives a listener that throws', async () => {
        const boom = vi.fn(() => {
            throw new Error('nope');
        }) as unknown as Listener;
        server.clients.event.on('ai.cost.factor.*', boom);
        listeners.push(boom);

        const result = await scoped.incrementUsage(
            actor,
            'claude:sonnet:input_tokens',
            1,
            1000,
        );

        expect(boom).toHaveBeenCalled();
        expect(result.total).toBe(1000);
    });

    describe('withAiCreditHold', () => {
        const usageType = 'openai:tts-1:character';

        it('holds the factored cost while run executes, then releases it', async () => {
            listen(1.3);
            const check = vi
                .spyOn(metering, 'reserveCreditsIfAffordable')
                .mockImplementation((who, amount, opts) =>
                    metering.reserveCredits(who, amount, opts),
                );
            try {
                let heldDuringRun = 0;
                const result = await withAiCreditHold(
                    scoped,
                    actor,
                    usageType,
                    1000,
                    async () => {
                        heldDuringRun =
                            await metering.getOutstandingHolds(actor);
                        return 'done';
                    },
                );
                expect(result).toBe('done');
                expect(heldDuringRun).toBe(1300);
                expect(await metering.getOutstandingHolds(actor)).toBe(0);
            } finally {
                check.mockRestore();
            }
        });

        it('keeps the hold until the usage it stands for is recorded', async () => {
            // The second lookup is the recording's; hold it back.
            let lookups = 0;
            let landRecording = () => {};
            const recordingHeld = new Promise<void>((resolve) => {
                landRecording = resolve;
            });
            const slowFactor = async (
                _key: string,
                event: AiCostFactorEvent,
            ) => {
                if (++lookups === 2) await recordingHeld;
                event.factor = 1.3;
            };
            server.clients.event.on('ai.cost.factor.*', slowFactor as never);
            const check = vi
                .spyOn(metering, 'reserveCreditsIfAffordable')
                .mockImplementation((who, amount, opts) =>
                    metering.reserveCredits(who, amount, opts),
                );
            try {
                await runWithContext({ actor }, () =>
                    withAiCreditHold(
                        scoped,
                        actor,
                        usageType,
                        1000,
                        async () => {
                            void scoped.incrementUsage(
                                actor,
                                usageType,
                                1,
                                1000,
                            );
                            return 'done';
                        },
                    ),
                );
                expect(await metering.getOutstandingHolds(actor)).toBe(1300);

                landRecording();
                await vi.waitFor(async () =>
                    expect(await metering.getOutstandingHolds(actor)).toBe(0),
                );
            } finally {
                server.clients.event.off(
                    'ai.cost.factor.*',
                    slowFactor as never,
                );
                check.mockRestore();
            }
        });

        it('releases the hold when the usage write fails', async () => {
            const check = vi
                .spyOn(metering, 'reserveCreditsIfAffordable')
                .mockImplementation((who, amount, opts) =>
                    metering.reserveCredits(who, amount, opts),
                );
            const write = vi
                .spyOn(metering, 'incrementUsage')
                .mockRejectedValueOnce(new Error('ledger down'));
            try {
                await runWithContext({ actor }, () =>
                    withAiCreditHold(
                        scoped,
                        actor,
                        usageType,
                        1000,
                        async () => {
                            scoped
                                .incrementUsage(actor, usageType, 1, 1000)
                                .catch(() => {});
                        },
                    ),
                );
                await vi.waitFor(async () =>
                    expect(await metering.getOutstandingHolds(actor)).toBe(0),
                );
            } finally {
                check.mockRestore();
                write.mockRestore();
            }
        });

        it('releases at once when nothing was recorded', async () => {
            const check = vi
                .spyOn(metering, 'reserveCreditsIfAffordable')
                .mockImplementation((who, amount, opts) =>
                    metering.reserveCredits(who, amount, opts),
                );
            try {
                await runWithContext({ actor }, () =>
                    withAiCreditHold(
                        scoped,
                        actor,
                        usageType,
                        1000,
                        async () => {},
                    ),
                );
                expect(await metering.getOutstandingHolds(actor)).toBe(0);
            } finally {
                check.mockRestore();
            }
        });

        it('releases the hold when run throws', async () => {
            const check = vi
                .spyOn(metering, 'reserveCreditsIfAffordable')
                .mockImplementation((who, amount, opts) =>
                    metering.reserveCredits(who, amount, opts),
                );
            const boom = new Error('upstream down');
            try {
                await expect(
                    withAiCreditHold(scoped, actor, usageType, 1000, () =>
                        Promise.reject(boom),
                    ),
                ).rejects.toBe(boom);
                expect(await metering.getOutstandingHolds(actor)).toBe(0);
            } finally {
                check.mockRestore();
            }
        });

        it('passes a hold lifetime through to the reservation', async () => {
            const check = vi
                .spyOn(metering, 'reserveCreditsIfAffordable')
                .mockImplementation((who, amount, opts) =>
                    metering.reserveCredits(who, amount, opts),
                );
            try {
                await withAiCreditHold(
                    scoped,
                    actor,
                    usageType,
                    1000,
                    async () => 'done',
                    { ttlMs: 60_000 },
                );
                expect(check).toHaveBeenCalledWith(actor, 1000, {
                    ttlMs: 60_000,
                });
            } finally {
                check.mockRestore();
            }
        });

        it('refuses with a 402 and never runs when the cost is unaffordable', async () => {
            const check = vi
                .spyOn(metering, 'reserveCreditsIfAffordable')
                .mockResolvedValue(null);
            const run = vi.fn();
            try {
                await expect(
                    withAiCreditHold(scoped, actor, usageType, 1000, run),
                ).rejects.toMatchObject({
                    statusCode: 402,
                    legacyCode: 'insufficient_funds',
                });
                expect(run).not.toHaveBeenCalled();
            } finally {
                check.mockRestore();
            }
        });
    });
});
