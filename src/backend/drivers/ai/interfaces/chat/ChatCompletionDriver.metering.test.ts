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
 * What a chat completion is charged when the usual path doesn't complete.
 *
 * Providers meter from the usage they hand to `chatStream.end`, which is the
 * last thing a stream does — so every way a stream can stop early is a way a
 * completion the upstream billed us for reaches the account as free. These
 * tests pin the driver's backstop: output that was produced gets charged, and
 * output that was never produced doesn't.
 */
import type { Readable } from 'node:stream';
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest';

import { Context } from '../../../../core/context.js';
import type { UsageInput } from '../../../../services/metering/types.js';
import { PuterServer } from '../../../../server.js';
import { setupTestServer } from '../../../../testUtil.js';
import { withTestActor } from '../../shared/integrationTestUtil.js';
import { ChatCompletionDriver } from './ChatCompletionDriver.js';
import { clearUnhealthyRoutes, isRouteUnhealthy } from './utils/providerHealth.js';
import { ClaudeProvider } from '../../providers/claude/chat/ClaudeProvider.js';
import { FakeChatProvider } from '../../providers/fake/chat/FakeChatProvider.js';
import type { IChatCompleteResult, IChatProvider } from './types.js';
import { SDK_TIMEOUT_MS } from './utils/sdkClient.js';
import type { AIChatStream } from './utils/Streaming.js';

let server: PuterServer;

const PRICED_MODEL = {
    id: 'priced',
    aliases: [],
    costs_currency: 'usd-cents',
    costs: { input_tokens: 1000, output_tokens: 2000 },
    max_tokens: 8192,
};

const makeDriver = async () => {
    const d = new ChatCompletionDriver(
        { providers: { ollama: { enabled: false } } } as never,
        server.clients,
        server.stores,
        server.services,
    );
    await d.onServerStart();
    return d;
};

const drain = async (stream: Readable): Promise<void> => {
    for await (const _chunk of stream as AsyncIterable<Buffer>) {
        void _chunk;
    }
    // The driver meters in the `finally` of the fire-and-forget stream pump,
    // which can land a tick after the last byte.
    await new Promise((r) => setTimeout(r, 20));
};

/** Every usage entry the driver recorded, flattened across batches. */
const meteredUsages = (
    spy: ReturnType<typeof vi.spyOn>,
): UsageInput[] =>
    spy.mock.calls.flatMap((call) => (call[1] as UsageInput[]) ?? []);

beforeAll(async () => {
    server = await setupTestServer();
});

afterAll(async () => {
    await server?.shutdown();
});

let driver: ChatCompletionDriver;

beforeEach(async () => {
    vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValue([
        PRICED_MODEL,
    ] as never);
    driver = await makeDriver();
});

afterEach(() => {
    vi.restoreAllMocks();
});

const streamOf = (
    init: (args: { chatStream: AIChatStream }) => Promise<void>,
): IChatCompleteResult =>
    ({
        init_chat_stream: init,
        stream: true,
    }) as unknown as IChatCompleteResult;

const startStream = async (driverUnderTest: ChatCompletionDriver) =>
    (await withTestActor(() =>
        driverUnderTest.complete({
            model: 'priced',
            messages: [{ role: 'user', content: 'write me something' }],
            stream: true,
        }),
    )) as unknown as { stream: Readable };

describe('ChatCompletionDriver streaming metering backstop', () => {
    it('charges an estimate when a stream dies after producing output', async () => {
        const metered = vi.spyOn(server.services.metering, 'batchIncrementUsages');

        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
            streamOf(async ({ chatStream }) => {
                const message = chatStream.message();
                const block = message.contentBlock({ type: 'text' });
                block.addText('x'.repeat(4000));
                throw new Error('upstream died mid-response');
            }) as never,
        );

        const result = await startStream(driver);
        await drain(result.stream);

        const estimated = meteredUsages(metered).filter((u) =>
            u.usageType.includes('estimated_'),
        );
        expect(estimated.length).toBe(2);
        const output = estimated.find((u) =>
            u.usageType.endsWith('estimated_output_tokens'),
        )!;
        // 4000 characters at 4 chars/token, priced at 2000 ucents/token.
        expect(output.usageAmount).toBe(1000);
        expect(output.costOverride).toBe(2_000_000);
    });

    it('charges an estimate when a stream completes without a usage report', async () => {
        const metered = vi.spyOn(server.services.metering, 'batchIncrementUsages');

        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
            streamOf(async ({ chatStream }) => {
                const message = chatStream.message();
                const block = message.contentBlock({ type: 'text' });
                block.addText('y'.repeat(2000));
                // Provider sent no usage chunk — `end` with nothing to report.
                chatStream.end(undefined as never);
            }) as never,
        );

        const result = await startStream(driver);
        await drain(result.stream);

        const estimated = meteredUsages(metered).filter((u) =>
            u.usageType.includes('estimated_'),
        );
        expect(estimated.length).toBe(2);
    });

    it('does not charge when the stream failed before producing anything', async () => {
        const metered = vi.spyOn(server.services.metering, 'batchIncrementUsages');

        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
            streamOf(async () => {
                throw new Error('upstream refused the request');
            }) as never,
        );

        const result = await startStream(driver);
        await drain(result.stream);

        expect(
            meteredUsages(metered).filter((u) =>
                u.usageType.includes('estimated_'),
            ),
        ).toHaveLength(0);
    });

    // The provider metered, then died before `chatStream.end` — the one
    // path where the backstop used to charge a second, estimated time on
    // top of the real usage.
    it('does not double-charge a stream whose provider metered before it threw', async () => {
        const metered = vi.spyOn(server.services.metering, 'batchIncrementUsages');

        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
            streamOf(async ({ chatStream }) => {
                const message = chatStream.message();
                const block = message.contentBlock({ type: 'text' });
                block.addText('w'.repeat(4000));
                // Real usage was metered here (providers report the moment
                // they meter)...
                chatStream.reportUsage({ input_tokens: 10, output_tokens: 1000 });
                // ...then the stream died before reaching chatStream.end —
                // e.g. a malformed tool-call payload failing to parse.
                throw new Error('malformed tool-call payload');
            }) as never,
        );

        const result = await startStream(driver);
        await drain(result.stream);

        expect(
            meteredUsages(metered).filter((u) =>
                u.usageType.includes('estimated_'),
            ),
        ).toHaveLength(0);
    });

    // `end({})` meters nothing — an empty usage object must not pass for a
    // usage report, or a stream full of output goes out billed at zero.
    it('charges the estimate when the usage report is empty', async () => {
        const metered = vi.spyOn(server.services.metering, 'batchIncrementUsages');

        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
            streamOf(async ({ chatStream }) => {
                const message = chatStream.message();
                const block = message.contentBlock({ type: 'text' });
                block.addText('v'.repeat(2000));
                chatStream.end({} as never);
            }) as never,
        );

        const result = await startStream(driver);
        await drain(result.stream);

        expect(
            meteredUsages(metered).filter((u) =>
                u.usageType.includes('estimated_'),
            ),
        ).toHaveLength(2);
    });

    it('leaves a provider-reported stream alone', async () => {
        const metered = vi.spyOn(server.services.metering, 'batchIncrementUsages');

        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
            streamOf(async ({ chatStream }) => {
                const message = chatStream.message();
                const block = message.contentBlock({ type: 'text' });
                block.addText('z'.repeat(2000));
                chatStream.end({ input_tokens: 10, output_tokens: 500 });
            }) as never,
        );

        const result = await startStream(driver);
        await drain(result.stream);

        expect(
            meteredUsages(metered).filter((u) =>
                u.usageType.includes('estimated_'),
            ),
        ).toHaveLength(0);
    });
});

describe('ChatCompletionDriver reply metering backstop', () => {
    const replyWithoutUsage = (content: string) =>
        ({
            message: { role: 'assistant', content },
            finish_reason: 'stop',
        }) as unknown as IChatCompleteResult;

    const estimatedCosts = (spy: ReturnType<typeof vi.spyOn>) =>
        Object.fromEntries(
            meteredUsages(spy)
                .filter((u) => u.usageType.includes('estimated_'))
                .map((u) => [
                    u.usageType.slice(u.usageType.indexOf('estimated_')),
                    u.costOverride,
                ]),
        );

    it('prices a reply without usage at the service speed it was sent at', async () => {
        vi.mocked(FakeChatProvider.prototype.models).mockResolvedValue([
            { ...PRICED_MODEL, serviceSpeedRates: { fast: 2 } },
        ] as never);
        const fastDriver = await makeDriver();
        const run = async (serviceSpeed: 'standard' | 'fast') => {
            const metered = vi.spyOn(
                server.services.metering,
                'batchIncrementUsages',
            );
            vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
                replyWithoutUsage('x'.repeat(4000)) as never,
            );
            const result = (await withTestActor(() =>
                fastDriver.complete({
                    model: 'priced',
                    messages: [{ role: 'user', content: 'write me something' }],
                    serviceSpeed,
                }),
            )) as { usageDetails?: { serviceSpeed?: string } };
            const costs = estimatedCosts(metered);
            metered.mockRestore();
            return { costs, served: result.usageDetails?.serviceSpeed };
        };

        const standard = await run('standard');
        const fast = await run('fast');

        expect(fast.served).toBe('fast');
        expect(fast.costs.estimated_input_tokens).toBe(
            2 * standard.costs.estimated_input_tokens!,
        );
        expect(fast.costs.estimated_output_tokens).toBe(
            2 * standard.costs.estimated_output_tokens!,
        );
    });
});

const freeUser = () => ({
    user: {
        uuid: `chat-gate-${Math.random().toString(36).slice(2)}`,
        username: 'chat-gate-user',
        email: 'chat-gate@test.com',
    },
});

// The gate against the real MeteringService, no mocks: a free account whose
// month has already outrun its allowance must not reach a provider again.
describe('ChatCompletionDriver credit gate against real metering', () => {

    it('rejects a free account that has already spent its allowance', async () => {
        const actor = freeUser() as never;
        const metering = server.services.metering;
        const allowance = (await metering.getActorSubscription(actor))
            .monthUsageAllowance;

        await metering.incrementUsage(
            actor,
            'test:prior-spend',
            1,
            allowance + 1,
        );
        expect(await metering.getRemainingUsage(actor)).toBe(0);

        const completeSpy = vi.spyOn(FakeChatProvider.prototype, 'complete');

        await expect(
            withTestActor(
                () =>
                    driver.complete({
                        model: 'priced',
                        messages: [{ role: 'user', content: 'one more' }],
                    }),
                actor,
            ),
        ).rejects.toMatchObject({
            statusCode: 402,
            legacyCode: 'insufficient_funds',
        });
        expect(completeSpy).not.toHaveBeenCalled();
    });

    // The incident this exists for: usage is recorded when a completion
    // finishes, so a second request that starts while the first is still
    // running used to read a balance that had nothing in flight subtracted
    // from it, and was told it could spend the whole thing too. Concurrency,
    // not budget, was what bounded the spend.
    it('does not let a second request spend a balance the first already has in flight', async () => {
        const actor = freeUser() as never;
        const metering = server.services.metering;
        // Spent down to where one completion's worst case is the whole of
        // what's left — the shape of an expensive model against a small
        // allowance, which is when parallel requests overshoot.
        const allowance = (await metering.getActorSubscription(actor))
            .monthUsageAllowance;
        await metering.incrementUsage(
            actor,
            'test:prior-spend',
            1,
            Math.floor(allowance * 0.9),
        );

        let releaseFirst: (v: unknown) => void = () => {};
        const firstInFlight = new Promise((r) => {
            releaseFirst = r;
        });
        const completeSpy = vi
            .spyOn(FakeChatProvider.prototype, 'complete')
            .mockImplementationOnce(
                async () =>
                    firstInFlight.then(() => ({
                        message: {
                            role: 'assistant',
                            content: [{ type: 'text', text: 'ok' }],
                        },
                        usage: { input_tokens: 1, output_tokens: 1 },
                        finish_reason: 'stop',
                    })) as never,
            );

        const first = withTestActor(
            () =>
                driver.complete({
                    model: 'priced',
                    messages: [{ role: 'user', content: 'first request' }],
                }),
            actor,
        );
        // Let the first request clear the gate and take its hold.
        await vi.waitFor(() => expect(completeSpy).toHaveBeenCalledTimes(1));

        // Nothing is spent yet, only held: a retry once the first finishes is
        // the remedy, not a top-up.
        await expect(
            withTestActor(
                () =>
                    driver.complete({
                        model: 'priced',
                        messages: [{ role: 'user', content: 'second request' }],
                    }),
                actor,
            ),
        ).rejects.toMatchObject({
            statusCode: 429,
            legacyCode: 'too_many_requests',
            code: 'credits_reserved',
        });
        // The second request never reached a provider.
        expect(completeSpy).toHaveBeenCalledTimes(1);

        releaseFirst(undefined);
        await first;

        // And the hold is given back, so the account can spend again.
        expect(
            await server.services.metering.getRemainingUsage(actor),
        ).toBeGreaterThan(0);
    });

    it('holds no more than the balance for requests that start at the same moment', async () => {
        const actor = freeUser() as never;
        const metering = server.services.metering;
        const allowance = (await metering.getActorSubscription(actor))
            .monthUsageAllowance;
        await metering.incrementUsage(
            actor,
            'test:prior-spend',
            1,
            Math.floor(allowance * 0.9),
        );
        const { remaining: balance } = await metering.getAllowedUsage(actor);

        let finish: (v: unknown) => void = () => {};
        const inFlight = new Promise((r) => {
            finish = r;
        });
        const completeSpy = vi
            .spyOn(FakeChatProvider.prototype, 'complete')
            .mockImplementation(
                async () =>
                    inFlight.then(() => ({
                        message: {
                            role: 'assistant',
                            content: [{ type: 'text', text: 'ok' }],
                        },
                        usage: { input_tokens: 1, output_tokens: 1 },
                        finish_reason: 'stop',
                    })) as never,
            );

        // Each would take all that's left if it were alone.
        const requests = Array.from({ length: 6 }, (_, i) =>
            withTestActor(
                () =>
                    driver.complete({
                        model: 'priced',
                        messages: [{ role: 'user', content: `request ${i}` }],
                    }),
                actor,
            ).catch((error) => error),
        );
        await vi.waitFor(() => expect(completeSpy).toHaveBeenCalled());
        // Every request has either reached the provider or been refused.
        await vi.waitFor(async () => {
            const settled = await Promise.all(
                requests.map((request) =>
                    Promise.race([request, Promise.resolve('running')]),
                ),
            );
            expect(
                settled.filter((outcome) => outcome === 'running'),
            ).toHaveLength(completeSpy.mock.calls.length);
        });

        expect(await metering.getOutstandingHolds(actor)).toBeLessThanOrEqual(
            balance,
        );

        finish(undefined);
        await Promise.all(requests);
        completeSpy.mockRestore();
    });

    describe('a balance that changes while the gate reads it', () => {
        const okCompletion = {
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'ok' }],
            },
            usage: { input_tokens: 1, output_tokens: 1 },
            finish_reason: 'stop',
        };
        const complete = (actor: never) =>
            withTestActor(
                () =>
                    driver.complete({
                        model: 'priced',
                        messages: [{ role: 'user', content: 'hello' }],
                    }),
                actor,
            );

        it('is read again, beyond the tries a lost headroom gets', async () => {
            const actor = freeUser() as never;
            const completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValue(okCompletion as never);
            const reserve = vi.spyOn(server.stores.creditHold, 'reserve');
            reserve
                .mockResolvedValueOnce({ outcome: 'stale' })
                .mockResolvedValueOnce({ outcome: 'stale' })
                .mockResolvedValueOnce({ outcome: 'stale' });

            await complete(actor);

            expect(reserve).toHaveBeenCalledTimes(4);
            expect(completeSpy).toHaveBeenCalledTimes(1);
        });

        it('refuses without naming holds once it never holds still', async () => {
            const actor = freeUser() as never;
            const completeSpy = vi.spyOn(
                FakeChatProvider.prototype,
                'complete',
            );
            const reserve = vi
                .spyOn(server.stores.creditHold, 'reserve')
                .mockResolvedValue({ outcome: 'stale' });

            const error = await complete(actor).then(
                () => null,
                (e) => e,
            );

            expect(error).toMatchObject({
                statusCode: 429,
                legacyCode: 'too_many_requests',
            });
            expect(error.code).not.toBe('credits_reserved');
            expect(reserve).toHaveBeenCalledTimes(5);
            expect(completeSpy).not.toHaveBeenCalled();
            expect(
                await server.services.metering.getOutstandingHolds(actor),
            ).toBe(0);
        });
    });

    it('caps output to the balance left, so one call cannot run away with the month', async () => {
        const actor = freeUser() as never;
        const metering = server.services.metering;
        const allowance = (await metering.getActorSubscription(actor))
            .monthUsageAllowance;

        // Nine tenths spent — a tenth of the allowance is left to bound the
        // next completion's output.
        await metering.incrementUsage(
            actor,
            'test:prior-spend',
            1,
            Math.floor(allowance * 0.9),
        );
        const remaining = await metering.getRemainingUsage(actor);

        const completeSpy = vi
            .spyOn(FakeChatProvider.prototype, 'complete')
            .mockResolvedValueOnce({
                message: {
                    role: 'assistant',
                    content: [{ type: 'text', text: 'ok' }],
                },
                usage: { input_tokens: 1, output_tokens: 1 },
                finish_reason: 'stop',
            } as never);

        await withTestActor(
            () =>
                driver.complete({
                    model: 'priced',
                    messages: [{ role: 'user', content: 'go' }],
                    max_tokens: 100_000,
                }),
            actor,
        );

        const passed = completeSpy.mock.calls[0]![0] as { max_tokens?: number };
        // 2000 ucents per output token — the cap has to fit what's left.
        expect(passed.max_tokens).toBeDefined();
        expect(passed.max_tokens! * 2000).toBeLessThanOrEqual(remaining);
    });
});

describe('ChatCompletionDriver credit gate with an AI cost factor', () => {
    const FACTOR = 1.3;
    let seenKeys: string[];
    const listener = (key: string, event: { factor: number }) => {
        seenKeys.push(key);
        event.factor = FACTOR;
    };

    beforeEach(() => {
        seenKeys = [];
        server.clients.event.on('ai.cost.factor.*', listener as never);
    });

    afterEach(() => {
        server.clients.event.off('ai.cost.factor.*', listener as never);
    });

    const okResult = {
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: 'stop',
    } as never;

    // Usage is recorded at cost × factor, so a cap sized at the bare cost
    // lets a completion spend past what's left.
    it('caps output at the factored price', async () => {
        const actor = freeUser() as never;
        const metering = server.services.metering;
        const allowance = (await metering.getActorSubscription(actor))
            .monthUsageAllowance;
        await metering.incrementUsage(
            actor,
            'test:prior-spend',
            1,
            Math.floor(allowance * 0.9),
        );
        const remaining = await metering.getRemainingUsage(actor);
        const completeSpy = vi
            .spyOn(FakeChatProvider.prototype, 'complete')
            .mockResolvedValueOnce(okResult);

        await withTestActor(
            () =>
                driver.complete({
                    model: 'priced',
                    messages: [{ role: 'user', content: 'go' }],
                    max_tokens: 100_000,
                }),
            actor,
        );

        const passed = completeSpy.mock.calls[0]![0] as { max_tokens: number };
        expect(passed.max_tokens * 2000 * FACTOR).toBeLessThanOrEqual(
            remaining,
        );
        expect(passed.max_tokens).toBeGreaterThan(
            remaining / (2000 * FACTOR) - 10,
        );
    });

    it('reserves the factored worst case', async () => {
        const actor = freeUser() as never;
        const reserve = vi.spyOn(server.services.metering, 'reserveCredits');
        const completeSpy = vi
            .spyOn(FakeChatProvider.prototype, 'complete')
            .mockResolvedValueOnce(okResult);

        await withTestActor(
            () =>
                driver.complete({
                    model: 'priced',
                    messages: [{ role: 'user', content: 'go' }],
                    max_tokens: 10,
                }),
            actor,
        );

        const passed = completeSpy.mock.calls[0]![0] as { max_tokens: number };
        expect(passed.max_tokens).toBe(10);
        const [, held] = reserve.mock.calls[0]!;
        // At least the 10 capped output tokens at 2000 × factor.
        expect(held).toBeGreaterThanOrEqual(10 * 2000 * FACTOR);
    });

    // The factor is looked up by the key the provider records under, or a
    // per-model factor would price the gate and the charge differently.
    it('asks for the factor under the metering key the provider records with', async () => {
        const proto = FakeChatProvider.prototype as unknown as {
            meteringModelKey?: (id: string) => string;
        };
        proto.meteringModelKey = (id) => `fake-recorded:${id}`;
        try {
            vi.spyOn(
                FakeChatProvider.prototype,
                'complete',
            ).mockResolvedValueOnce(okResult);
            await withTestActor(
                () =>
                    driver.complete({
                        model: 'priced',
                        messages: [{ role: 'user', content: 'go' }],
                    }),
                freeUser() as never,
            );
            expect(seenKeys).toContain(
                'ai.cost.factor.ai-chat.fake-recorded:priced',
            );
        } finally {
            delete proto.meteringModelKey;
        }
    });
});

describe('ChatCompletionDriver credit gate on multimodal prompts', () => {
    it('prices attachments into the pre-flight affordability check', async () => {
        const actor = freeUser() as never;
        const metering = server.services.metering;
        const allowance = (await metering.getActorSubscription(actor))
            .monthUsageAllowance;

        // Leave half of what the frame below estimates to: a plain-text
        // prompt is still affordable, the same prompt carrying the frame is
        // not. (~150KB of base64 payload ≈ 1000 tokens at 1000 ucents each.)
        await metering.incrementUsage(
            actor,
            'test:prior-spend',
            1,
            allowance - 500_000,
        );

        const completeSpy = vi
            .spyOn(FakeChatProvider.prototype, 'complete')
            .mockResolvedValue({
                message: {
                    role: 'assistant',
                    content: [{ type: 'text', text: 'ok' }],
                },
                usage: { input_tokens: 1, output_tokens: 1 },
                finish_reason: 'stop',
            } as never);

        // Text alone clears the gate...
        await withTestActor(
            () =>
                driver.complete({
                    model: 'priced',
                    messages: [{ role: 'user', content: 'describe' }],
                    max_tokens: 10,
                }),
            actor,
        );
        expect(completeSpy).toHaveBeenCalledTimes(1);

        // ...the same prompt carrying a frame that used to price as ~nothing
        // does not.
        await expect(
            withTestActor(
                () =>
                    driver.complete({
                        model: 'priced',
                        messages: [
                            {
                                role: 'user',
                                content: [
                                    { type: 'text', text: 'describe' },
                                    {
                                        type: 'image_url',
                                        image_url: {
                                            url: `data:image/jpeg;base64,${'A'.repeat(200_000)}`,
                                        },
                                    },
                                ],
                            },
                        ],
                        max_tokens: 10,
                    }),
                actor,
            ),
        ).rejects.toMatchObject({
            statusCode: 402,
            legacyCode: 'insufficient_funds',
        });
        expect(completeSpy).toHaveBeenCalledTimes(1);
    });
});

describe('ChatCompletionDriver credit gate with a vendor token count', () => {
    const okCompletion = {
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: 'stop',
    };
    // 4,000 bytes, which the gate estimates at 1,034 tokens: 1,034,000 ucents
    // of prompt on the estimate, up to 4,000,000 at a token a byte.
    const prompt = 'word '.repeat(800);
    const ESTIMATED_PROMPT_COST = 1_034_000;

    /** A free account with `credits` left. */
    const accountWith = async (credits: number) => {
        const actor = freeUser() as never;
        const metering = server.services.metering;
        const allowance = (await metering.getActorSubscription(actor))
            .monthUsageAllowance;
        await metering.incrementUsage(
            actor,
            'test:prior-spend',
            1,
            allowance - credits,
        );
        return actor;
    };

    const complete = (
        actor: never,
        overrides: Record<string, unknown> = {},
        driverUnderTest = driver,
    ) =>
        withTestActor(
            () =>
                driverUnderTest.complete({
                    model: 'priced',
                    messages: [{ role: 'user', content: prompt }],
                    max_tokens: 1000,
                    ...overrides,
                }),
            actor,
        );

    const sentMaxTokens = (spy: { mock: { calls: unknown[][] } }) =>
        (spy.mock.calls[0]![0] as { max_tokens?: number }).max_tokens;

    /** A driver that also has the Claude provider, configured with `claude`. */
    const driverWithClaude = async (config: Record<string, unknown> = {}) => {
        const d = new ChatCompletionDriver(
            {
                providers: {
                    ollama: { enabled: false },
                    claude: { apiKey: 'test-key' },
                },
                ...config,
            } as never,
            server.clients,
            server.stores,
            server.services,
        );
        await d.onServerStart();
        return d;
    };

    describe('from the route’s own provider', () => {
        const countTokens = vi.fn<NonNullable<IChatProvider['countTokens']>>();
        const fakeProvider = FakeChatProvider.prototype as IChatProvider;

        beforeEach(() => {
            fakeProvider.countTokens = countTokens;
        });

        afterEach(() => {
            delete fakeProvider.countTokens;
            countTokens.mockReset();
        });

        it('prices the prompt on the count when the balance is close to the estimate', async () => {
            const actor = await accountWith(3_000_000);
            countTokens.mockResolvedValue(2900);
            const completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValue(okCompletion as never);

            await complete(actor);

            expect(countTokens).toHaveBeenCalledTimes(1);
            const [counted, opts] = countTokens.mock.calls[0]!;
            expect(counted).toMatchObject({
                model: 'priced',
                provider: 'fake-chat',
            });
            expect(opts).toEqual({
                preflight: true,
                signal: expect.any(AbortSignal),
            });
            // 2,900 tokens of prompt leave 100,000 ucents: 50 output tokens.
            expect(sentMaxTokens(completeSpy)).toBe(50);
        });

        it('refuses a prompt that counts past the balance', async () => {
            const actor = await accountWith(3_000_000);
            countTokens.mockResolvedValue(3500);
            const completeSpy = vi.spyOn(FakeChatProvider.prototype, 'complete');

            await expect(complete(actor)).rejects.toMatchObject({
                statusCode: 402,
                legacyCode: 'insufficient_funds',
            });
            expect(completeSpy).not.toHaveBeenCalled();
        });

        it('does not count a prompt its estimate already refuses', async () => {
            const actor = await accountWith(ESTIMATED_PROMPT_COST - 1);
            const completeSpy = vi.spyOn(FakeChatProvider.prototype, 'complete');

            await expect(complete(actor)).rejects.toMatchObject({
                statusCode: 402,
            });
            expect(countTokens).not.toHaveBeenCalled();
            expect(completeSpy).not.toHaveBeenCalled();
        });

        it('does not count when the balance covers the prompt at its largest', async () => {
            // 4,000,000 of prompt and 2,000,000 for the 1,000 tokens asked for.
            const actor = await accountWith(6_000_000);
            const completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValue(okCompletion as never);

            await complete(actor);

            expect(countTokens).not.toHaveBeenCalled();
            expect(sentMaxTokens(completeSpy)).toBe(1000);
        });

        it('counts once the balance is a credit short of that', async () => {
            const actor = await accountWith(6_000_000 - 1);
            countTokens.mockResolvedValue(1200);
            vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValue(
                okCompletion as never,
            );

            await complete(actor);

            expect(countTokens).toHaveBeenCalledTimes(1);
        });

        it('sizes an uncounted reply from the prompt at its largest', async () => {
            // Covers 4,000,000 of prompt and a 4,096-token reply (8,192,000),
            // short of the 8,000 tokens asked for.
            const actor = await accountWith(13_000_000);
            const completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValue(okCompletion as never);

            await complete(actor, { max_tokens: 8000 });

            expect(countTokens).not.toHaveBeenCalled();
            expect(sentMaxTokens(completeSpy)).toBe(
                (13_000_000 - 4_000_000) / 2000,
            );
        });

        it('sizes an uncounted reply at no less than the estimate’s rates', async () => {
            // Free output past 2,000 prompt tokens: the largest prompt's tier.
            vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValue([
                {
                    ...PRICED_MODEL,
                    pricingOverrides: [
                        { minPromptTokens: 2000, costs: { output_tokens: 0 } },
                    ],
                },
            ] as never);
            const tiered = await makeDriver();
            const actor = await accountWith(13_000_000);
            const completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValue(okCompletion as never);

            await complete(actor, { max_tokens: 8000 }, tiered);

            expect(sentMaxTokens(completeSpy)).toBe(
                (13_000_000 - 4_000_000) / 2000,
            );
        });

        it('asks for a top-up when the prompt at its largest would cut the reply short', async () => {
            // The estimate with 8,000 tokens of reply fits (17,034,000); the
            // largest prompt with them (20,000,000) does not.
            const actor = await accountWith(18_000_000);
            const refill = vi.fn();
            server.clients.event.on('metering.out-of-credits', refill);
            const completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValue(okCompletion as never);
            try {
                await complete(actor, { max_tokens: 8000 });
            } finally {
                server.clients.event.off('metering.out-of-credits', refill);
            }

            expect(refill).toHaveBeenCalledTimes(1);
            expect(countTokens).not.toHaveBeenCalled();
            expect(sentMaxTokens(completeSpy)).toBe(
                (18_000_000 - 4_000_000) / 2000,
            );
        });

        it('counts before asking for a top-up', async () => {
            // Short of the largest prompt with the reply (6,000,000), past
            // the counted one (3,200,000).
            const actor = await accountWith(5_000_000);
            countTokens.mockResolvedValue(1200);
            const refill = vi.fn();
            server.clients.event.on('metering.out-of-credits', refill);
            const completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValue(okCompletion as never);
            try {
                await complete(actor);
            } finally {
                server.clients.event.off('metering.out-of-credits', refill);
            }

            expect(countTokens).toHaveBeenCalledTimes(1);
            expect(refill).not.toHaveBeenCalled();
            expect(sentMaxTokens(completeSpy)).toBe(1000);
        });

        it('asks again on the counted prompt after a top-up the estimate needed', async () => {
            // Short of the estimate: the overdraft granted for it brings the
            // balance close, and the count needs more than it covers.
            const actor = await accountWith(500_000);
            countTokens.mockResolvedValue(2900);
            const relief = vi.fn(
                (_key: string, refusal: { required: number; overdraft?: number }) => {
                    refusal.overdraft = refusal.required;
                },
            );
            server.clients.event.on('metering.out-of-credits', relief);
            const completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValue(okCompletion as never);
            try {
                await complete(actor);
            } finally {
                server.clients.event.off('metering.out-of-credits', relief);
            }

            expect(countTokens).toHaveBeenCalledTimes(1);
            expect(relief).toHaveBeenCalledTimes(2);
            const required = relief.mock.calls[1]![1].required;
            expect(required).toBe(2_900_000 + 2000);
            expect(sentMaxTokens(completeSpy)).toBe(
                Math.floor((500_000 + required - 2_900_000) / 2000),
            );
        });

        it('refuses a subscriber-only model to a free account before counting', async () => {
            vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValue([
                { ...PRICED_MODEL, subscriberOnly: true },
            ] as never);
            const gated = await makeDriver();
            const actor = await accountWith(3_000_000);
            const relief = vi.fn();
            server.clients.event.on('metering.out-of-credits', relief);
            const completeSpy = vi.spyOn(FakeChatProvider.prototype, 'complete');
            try {
                await expect(complete(actor, {}, gated)).rejects.toMatchObject({
                    statusCode: 403,
                });
            } finally {
                server.clients.event.off('metering.out-of-credits', relief);
            }

            expect(countTokens).not.toHaveBeenCalled();
            expect(relief).not.toHaveBeenCalled();
            expect(completeSpy).not.toHaveBeenCalled();
        });

        it('asks for a top-up on the estimate when the count fails', async () => {
            const actor = await accountWith(3_000_000);
            countTokens.mockRejectedValue(new Error('count unavailable'));
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            const refill = vi.fn();
            server.clients.event.on('metering.out-of-credits', refill);
            vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValue(
                okCompletion as never,
            );
            try {
                await complete(actor);
            } finally {
                server.clients.event.off('metering.out-of-credits', refill);
            }

            expect(countTokens).toHaveBeenCalledTimes(1);
            expect(refill).toHaveBeenCalledTimes(1);
        });

        it('prices a fee that grows with the prompt at the prompt’s largest', async () => {
            // 1,000 per prompt token: 1,034,000 on the estimate, 4,000,000 at
            // the prompt's largest.
            const requestPricing = vi.fn<
                NonNullable<IChatProvider['requestPricing']>
            >(() => ({ extraCostPerPromptToken: 1000 }));
            fakeProvider.requestPricing = requestPricing;
            try {
                // Past the estimate's worst case (7,034,000) but short of
                // 4,000,000 + 4,000,000 + 2,000,000.
                const actor = await accountWith(8_000_000);
                countTokens.mockResolvedValue(1100);
                const completeSpy = vi
                    .spyOn(FakeChatProvider.prototype, 'complete')
                    .mockResolvedValue(okCompletion as never);

                await complete(actor);

                expect(countTokens).toHaveBeenCalledTimes(1);
                expect(sentMaxTokens(completeSpy)).toBe(1000);
            } finally {
                delete fakeProvider.requestPricing;
            }
        });

        it('prices on its estimate when the count fails', async () => {
            const actor = await accountWith(3_000_000);
            countTokens.mockRejectedValue(new Error('count unavailable'));
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValue(okCompletion as never);

            await complete(actor);

            expect(countTokens).toHaveBeenCalledTimes(1);
            expect(warn).toHaveBeenCalledWith(
                expect.stringContaining('token count failed'),
            );
            expect(sentMaxTokens(completeSpy)).toBe(
                Math.floor((3_000_000 - ESTIMATED_PROMPT_COST) / 2000),
            );
        });

        it('ignores a count that is not a number of tokens', async () => {
            const actor = await accountWith(3_000_000);
            countTokens.mockResolvedValue(Number.NaN);
            const completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValue(okCompletion as never);

            await complete(actor);

            expect(sentMaxTokens(completeSpy)).toBe(
                Math.floor((3_000_000 - ESTIMATED_PROMPT_COST) / 2000),
            );
        });

        it('counts once for a gate that runs again', async () => {
            const actor = await accountWith(3_000_000);
            countTokens.mockResolvedValue(2900);
            const completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValue(okCompletion as never);
            const reserve = vi.spyOn(server.stores.creditHold, 'reserve');
            reserve.mockResolvedValueOnce({ outcome: 'stale' });

            await complete(actor);

            expect(reserve).toHaveBeenCalledTimes(2);
            expect(countTokens).toHaveBeenCalledTimes(1);
            expect(sentMaxTokens(completeSpy)).toBe(50);
        });

        describe('with a document', () => {
            const CONTEXT = 5000;
            const withPart = (part: Record<string, unknown>) => ({
                messages: [{ role: 'user', content: [part] }],
            });
            const remoteDocument = withPart({
                type: 'document',
                source: { type: 'url', url: 'https://example.com/a.pdf' },
            });
            let documentDriver: ChatCompletionDriver;

            beforeEach(async () => {
                vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValue(
                    [{ ...PRICED_MODEL, context: CONTEXT }] as never,
                );
                documentDriver = await makeDriver();
            });

            it('needs credit for the whole context window when it is given by URL', async () => {
                const actor = await accountWith(CONTEXT * 1000);
                countTokens.mockResolvedValue(1500);
                const completeSpy = vi.spyOn(
                    FakeChatProvider.prototype,
                    'complete',
                );

                await expect(
                    complete(actor, remoteDocument, documentDriver),
                ).rejects.toMatchObject({
                    statusCode: 402,
                    legacyCode: 'insufficient_funds',
                    message: expect.stringContaining('document by URL'),
                });
                expect(countTokens).not.toHaveBeenCalled();
                expect(completeSpy).not.toHaveBeenCalled();
            });

            it('sizes the reply and the hold from the whole context window', async () => {
                const actor = await accountWith(CONTEXT * 1000 + 100_000);
                const completeSpy = vi
                    .spyOn(FakeChatProvider.prototype, 'complete')
                    .mockResolvedValue(okCompletion as never);
                const reserve = vi.spyOn(server.stores.creditHold, 'reserve');

                await complete(actor, remoteDocument, documentDriver);

                expect(sentMaxTokens(completeSpy)).toBe(50);
                expect(JSON.stringify(reserve.mock.calls[0])).toContain(
                    String(CONTEXT * 1000 + 100_000),
                );
            });

            it('adds the size of stored files to the estimate and the count', async () => {
                fakeProvider.puterFileTokens = vi.fn(async () => 1000);
                try {
                    // 1,500 flat and 1,000 measured on the estimate; the
                    // count's 1,600 leaves the measured part out as well.
                    const stored = withPart({ puter_path: '/user/a.pdf' });
                    const completeSpy = vi
                        .spyOn(FakeChatProvider.prototype, 'complete')
                        .mockResolvedValue(okCompletion as never);
                    await expect(
                        complete(
                            await accountWith(2_499_000),
                            stored,
                            documentDriver,
                        ),
                    ).rejects.toMatchObject({ statusCode: 402 });
                    expect(completeSpy).not.toHaveBeenCalled();

                    countTokens.mockResolvedValue(1600);
                    await complete(
                        await accountWith(2_700_000),
                        withPart({ puter_path: '/user/a.pdf' }),
                        documentDriver,
                    );
                    expect(countTokens).toHaveBeenCalledTimes(1);
                    expect(sentMaxTokens(completeSpy)).toBe(50);
                } finally {
                    delete fakeProvider.puterFileTokens;
                }
            });
        });

        it('adds the tool list to the estimate', async () => {
            const tools = [
                {
                    type: 'function',
                    function: {
                        name: 'lookup',
                        description: 'word '.repeat(800),
                        parameters: { type: 'object', properties: {} },
                    },
                },
            ];
            // Covers the prompt's estimate, not the tool list on top of it.
            const actor = await accountWith(ESTIMATED_PROMPT_COST + 500_000);
            const completeSpy = vi.spyOn(FakeChatProvider.prototype, 'complete');

            await expect(complete(actor, { tools })).rejects.toMatchObject({
                statusCode: 402,
            });
            expect(countTokens).not.toHaveBeenCalled();
            expect(completeSpy).not.toHaveBeenCalled();
        });
    });

    describe('from another route to the model', () => {
        const SHARED_MODEL = 'claude-haiku-4-5-20251001';
        let countTokens: ReturnType<typeof vi.spyOn>;
        let completeSpy: ReturnType<typeof vi.spyOn>;
        let shared: ChatCompletionDriver;

        beforeEach(async () => {
            vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValue([
                { ...PRICED_MODEL, id: SHARED_MODEL },
            ] as never);
            countTokens = vi
                .spyOn(ClaudeProvider.prototype, 'countTokens')
                .mockResolvedValue(2900);
            completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValue(okCompletion as never);
            shared = await driverWithClaude();
        });

        it('asks the route whose provider counts', async () => {
            const actor = await accountWith(3_000_000);

            await complete(
                actor,
                { model: SHARED_MODEL, provider: 'fake-chat' },
                shared,
            );

            expect(countTokens).toHaveBeenCalledTimes(1);
            expect(countTokens.mock.calls[0]![0]).toMatchObject({
                model: SHARED_MODEL,
                provider: 'claude',
            });
            expect(sentMaxTokens(completeSpy)).toBe(50);
        });

        it('keeps the prompt on the named route with fallback off', async () => {
            const actor = await accountWith(3_000_000);

            await complete(
                actor,
                { model: SHARED_MODEL, provider: 'fake-chat', fallback: false },
                shared,
            );

            expect(countTokens).not.toHaveBeenCalled();
            expect(sentMaxTokens(completeSpy)).toBe(
                Math.floor((3_000_000 - ESTIMATED_PROMPT_COST) / 2000),
            );
        });
    });

    describe('from a configured proxy model', () => {
        const PROXY_MODEL = 'claude-haiku-4-5-20251001';
        let countTokens: ReturnType<typeof vi.spyOn>;
        let completeSpy: ReturnType<typeof vi.spyOn>;

        beforeEach(() => {
            countTokens = vi
                .spyOn(ClaudeProvider.prototype, 'countTokens')
                .mockResolvedValue(2900);
            completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValue(okCompletion as never);
        });

        it('counts a model no route counts on the proxy model', async () => {
            const actor = await accountWith(3_000_000);
            const proxied = await driverWithClaude({
                chatTokenCountProxy: { provider: 'claude', model: PROXY_MODEL },
            });

            await complete(actor, {}, proxied);

            expect(countTokens).toHaveBeenCalledTimes(1);
            expect(countTokens.mock.calls[0]![0]).toMatchObject({
                model: PROXY_MODEL,
                provider: 'claude',
            });
            expect(sentMaxTokens(completeSpy)).toBe(50);
        });

        it('does not lower the estimate', async () => {
            const actor = await accountWith(3_000_000);
            countTokens.mockResolvedValue(100);
            const proxied = await driverWithClaude({
                chatTokenCountProxy: { provider: 'claude', model: PROXY_MODEL },
            });

            await complete(actor, {}, proxied);

            expect(countTokens).toHaveBeenCalledTimes(1);
            expect(sentMaxTokens(completeSpy)).toBe(
                Math.floor((3_000_000 - ESTIMATED_PROMPT_COST) / 2000),
            );
        });

        it('is not asked without the setting', async () => {
            const actor = await accountWith(3_000_000);

            await complete(actor, {}, await driverWithClaude());

            expect(countTokens).not.toHaveBeenCalled();
        });

        it.each([
            [
                'an image',
                {
                    type: 'image_url',
                    image_url: { url: 'data:image/png;base64,AAAA' },
                },
            ],
            [
                'audio',
                {
                    type: 'input_audio',
                    input_audio: { data: 'AAAA', format: 'wav' },
                },
            ],
            [
                'a PDF',
                {
                    type: 'document',
                    source: {
                        type: 'base64',
                        media_type: 'application/pdf',
                        data: 'JVBERi0xLjQK',
                    },
                },
            ],
        ])('is not asked about a prompt with %s', async (_name, part) => {
            const actor = await accountWith(3_000_000);
            const proxied = await driverWithClaude({
                chatTokenCountProxy: { provider: 'claude', model: PROXY_MODEL },
            });

            await complete(
                actor,
                {
                    messages: [
                        {
                            role: 'user',
                            content: [{ type: 'text', text: prompt }, part],
                        },
                    ],
                },
                proxied,
            );

            expect(countTokens).not.toHaveBeenCalled();
            expect(completeSpy).toHaveBeenCalledTimes(1);
        });

        it('is not asked with fallback off', async () => {
            const actor = await accountWith(3_000_000);
            const proxied = await driverWithClaude({
                chatTokenCountProxy: { provider: 'claude', model: PROXY_MODEL },
            });

            await complete(actor, { fallback: false }, proxied);

            expect(countTokens).not.toHaveBeenCalled();
        });

        it('is not asked for a model that is not this provider’s', async () => {
            const actor = await accountWith(3_000_000);
            const proxied = await driverWithClaude({
                chatTokenCountProxy: { provider: 'claude', model: 'priced' },
            });

            await complete(actor, {}, proxied);

            expect(countTokens).not.toHaveBeenCalled();
        });
    });
});

// `max_tokens` is a model's output limit and `context` its whole window; the
// cap is the lesser of the limit and what the window leaves after the prompt.
describe('ChatCompletionDriver output ceiling', () => {
    // ~15k estimated tokens: past an 8192-token output limit.
    const longPrompt = [{ role: 'user', content: 'x '.repeat(20_000) }];

    const withModel = async (model: Record<string, unknown>) => {
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValue([
            { ...PRICED_MODEL, ...model },
        ] as never);
        vi.spyOn(server.services.metering, 'getUsageHeadroom').mockResolvedValue({ balance: Number.MAX_SAFE_INTEGER, held: 0 });
        const completeSpy = vi
            .spyOn(FakeChatProvider.prototype, 'complete')
            .mockResolvedValue({
                message: { role: 'assistant', content: 'ok' },
                usage: { input_tokens: 1, output_tokens: 1 },
                finish_reason: 'stop',
            } as never);
        const d = await makeDriver();
        await withTestActor(() =>
            d.complete({ model: 'priced', messages: longPrompt }),
        );
        return (completeSpy.mock.calls[0]![0] as { max_tokens: number })
            .max_tokens;
    };

    it('serves a prompt longer than the output limit when the window fits it', async () => {
        expect(await withModel({ max_tokens: 8192, context: 200_000 })).toBe(
            8192,
        );
    });

    it('caps output at what the window leaves after the prompt', async () => {
        const maxTokens = await withModel({
            max_tokens: 32_000,
            context: 32_000,
        });
        expect(maxTokens).toBeGreaterThan(0);
        expect(maxTokens).toBeLessThan(32_000 - 10_000);
    });

    it('leaves a prompt estimated past the window for the provider to refuse', async () => {
        expect(await withModel({ max_tokens: 8192, context: 10_000 })).toBe(
            8192,
        );
    });
});

describe('ChatCompletionDriver when the balance runs out', () => {
    const spentToATenth = async () => {
        const actor = freeUser() as never;
        const metering = server.services.metering;
        const allowance = (await metering.getActorSubscription(actor))
            .monthUsageAllowance;
        await metering.incrementUsage(
            actor,
            'test:prior-spend',
            1,
            Math.floor(allowance * 0.9),
        );
        return actor;
    };

    /** A non-stream completion that reports `output(cap)` output tokens. */
    const completeWithOutput = async (
        actor: never,
        output: (cap: number) => number,
    ) => {
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockImplementationOnce(
            async (args) =>
                ({
                    message: { role: 'assistant', content: 'cut' },
                    usage: {
                        input_tokens: 1,
                        output_tokens: output(
                            (args as { max_tokens: number }).max_tokens,
                        ),
                    },
                    finish_reason: 'length',
                }) as never,
        );
        return withTestActor(async () => {
            await driver.complete({
                model: 'priced',
                messages: [{ role: 'user', content: 'go' }],
            });
            return Context.get('driverMetadata') as Record<string, unknown>;
        }, actor);
    };

    it('flags a completion that used all of a balance-bound cap', async () => {
        const metadata = await completeWithOutput(
            await spentToATenth(),
            (cap) => cap,
        );
        expect(metadata.usage_limited).toBe(true);
    });

    it('leaves a completion that stopped short of the cap alone', async () => {
        const metadata = await completeWithOutput(
            await spentToATenth(),
            (cap) => cap - 1,
        );
        expect(metadata.usage_limited).toBeUndefined();
    });

    it('does not flag a cap that only the account’s own holds shrank', async () => {
        const actor = freeUser() as never;
        const metering = server.services.metering;
        const allowance = (await metering.getActorSubscription(actor))
            .monthUsageAllowance;
        // The whole 8192-token limit is affordable from the balance...
        expect(allowance - 1000).toBeGreaterThan(8192 * 2000);
        // ...but a request in flight holds most of it.
        const hold = await metering.reserveCredits(
            actor,
            allowance - 8192 * 1000,
        );
        try {
            const metadata = await completeWithOutput(actor, (cap) => cap);
            expect(metadata.usage_limited).toBeUndefined();
        } finally {
            await hold.release();
        }
    });

    it('does not flag a held cap when the unreserved balance also limits output', async () => {
        const actor = await spentToATenth();
        const metering = server.services.metering;
        const { balance } = await metering.getUsageHeadroom(actor);
        const hold = await metering.reserveCredits(actor, balance / 2);
        try {
            const metadata = await completeWithOutput(actor, (cap) => cap);
            expect(metadata.usage_limited).toBeUndefined();
        } finally {
            await hold.release();
        }
    });

    it('marks the usage line of a stream that ran the balance out', async () => {
        const actor = await spentToATenth();
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockImplementationOnce(
            async (args) =>
                streamOf(async ({ chatStream }) => {
                    chatStream
                        .message()
                        .contentBlock({ type: 'text' })
                        .addText('cut');
                    chatStream.end({
                        input_tokens: 1,
                        output_tokens: (args as { max_tokens: number })
                            .max_tokens,
                    });
                }) as never,
        );
        const { stream } = (await withTestActor(
            () =>
                driver.complete({
                    model: 'priced',
                    messages: [{ role: 'user', content: 'go' }],
                    stream: true,
                }),
            actor,
        )) as unknown as { stream: Readable };

        let body = '';
        for await (const chunk of stream as AsyncIterable<Buffer>) {
            body += chunk.toString();
        }
        const usageLine = body
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l))
            .find((l) => l.type === 'usage');
        expect(usageLine.metadata).toEqual({ usage_limited: true });
    });

    it('refuses a reply of less than one token with 400, not as a lack of credits', async () => {
        const actor = freeUser() as never;
        for (const maxTokens of [0, -1, 0.5]) {
            await expect(
                withTestActor(
                    () =>
                        driver.complete({
                            model: 'priced',
                            messages: [{ role: 'user', content: 'go' }],
                            max_tokens: maxTokens,
                        }),
                    actor,
                ),
            ).rejects.toMatchObject({
                statusCode: 400,
                legacyCode: 'bad_request',
                message: 'The maximum number of output tokens must be at least 1',
            });
        }
    });

    it.each([
        {
            what: 'a short account asking for less than one token',
            headroom: { balance: 1_500, held: 0 },
            maxTokens: 0,
            refusal: { statusCode: 402, legacyCode: 'insufficient_funds' },
        },
        {
            what: 'an account whose running requests hold its credit',
            headroom: { balance: 1_000_000, held: 999_000 },
            maxTokens: undefined,
            refusal: { statusCode: 429, code: 'credits_reserved' },
        },
    ])('still refuses $what for its funds', async (c) => {
        const headroom = vi
            .spyOn(server.services.metering, 'getUsageHeadroom')
            .mockResolvedValue(c.headroom);
        try {
            await expect(
                withTestActor(
                    () =>
                        driver.complete({
                            model: 'priced',
                            messages: [{ role: 'user', content: 'go' }],
                            max_tokens: c.maxTokens,
                        }),
                    freeUser() as never,
                ),
            ).rejects.toMatchObject(c.refusal);
        } finally {
            headroom.mockRestore();
        }
    });

    it('refuses with 402, not the retryable 429, when nothing is held', async () => {
        const actor = freeUser() as never;
        const metering = server.services.metering;
        const allowance = (await metering.getActorSubscription(actor))
            .monthUsageAllowance;
        await metering.incrementUsage(actor, 'test:prior-spend', 1, allowance);
        await expect(
            withTestActor(
                () =>
                    driver.complete({
                        model: 'priced',
                        messages: [{ role: 'user', content: 'go' }],
                    }),
                actor,
            ),
        ).rejects.toMatchObject({
            statusCode: 402,
            legacyCode: 'insufficient_funds',
        });
    });
});

describe('ChatCompletionDriver when the caller hangs up', () => {
    it('does not start a provider request after cancellation', async () => {
        const abort = new AbortController();
        abort.abort();
        const complete = vi.spyOn(FakeChatProvider.prototype, 'complete');
        await expect(
            withTestActor(() => {
                Context.set('abortSignal', abort.signal);
                return driver.complete({
                    model: 'priced',
                    messages: [{ role: 'user', content: 'go' }],
                });
            }, freeUser() as never),
        ).rejects.toBe(abort.signal.reason);
        expect(complete).not.toHaveBeenCalled();
    });

    it('releases the hold without treating cancellation as a provider failure', async () => {
        clearUnhealthyRoutes();
        const actor = freeUser() as never;
        const abort = new AbortController();
        const reason = new DOMException('Cancelled', 'AbortError');
        const complete = vi
            .spyOn(FakeChatProvider.prototype, 'complete')
            .mockImplementationOnce(async () => {
                abort.abort(reason);
                throw abort.signal.reason;
            });
        try {
            await expect(
                withTestActor(() => {
                    Context.set('abortSignal', abort.signal);
                    return driver.complete({
                        model: 'priced',
                        messages: [{ role: 'user', content: 'go' }],
                    });
                }, actor),
            ).rejects.toBe(reason);
            expect(complete).toHaveBeenCalledTimes(1);
            expect(isRouteUnhealthy('fake-chat', 'priced')).toBe(false);
            expect(
                await server.services.metering.getOutstandingHolds(actor),
            ).toBe(0);
        } finally {
            clearUnhealthyRoutes();
        }
    });

    it('records the cost of a cancelled stream without announcing a completion', async () => {
        const abort = new AbortController();
        let resume!: () => void;
        const paused = new Promise<void>((resolve) => {
            resume = resolve;
        });
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
            streamOf(async ({ chatStream }) => {
                chatStream
                    .message()
                    .contentBlock({ type: 'text' })
                    .addText('partial');
                await paused;
                chatStream.end({ input_tokens: 1, output_tokens: 1 });
            }) as never,
        );
        const events = vi.spyOn(server.clients.event, 'emit');
        const { stream } = (await withTestActor(() => {
            Context.set('abortSignal', abort.signal);
            return driver.complete({
                model: 'priced',
                messages: [{ role: 'user', content: 'hi' }],
                stream: true,
            });
        }, freeUser() as never)) as unknown as { stream: Readable };
        abort.abort();
        resume();
        await drain(stream);
        expect(
            events.mock.calls.some(([key]) => key === 'ai.prompt.complete'),
        ).toBe(false);
        expect(
            events.mock.calls.some(
                ([key]) => key === 'ai.prompt.cost-calculated',
            ),
        ).toBe(true);
    });

    it('keeps generating after the hang-up and bills the reported usage', async () => {
        const actor = freeUser() as never;
        const metering = server.services.metering;
        const abort = new AbortController();
        let resume: () => void = () => {};
        const paused = new Promise<void>((r) => {
            resume = r;
        });
        let providerError: unknown;
        let finished = false;

        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
            streamOf(async ({ chatStream }) => {
                const block = chatStream.message().contentBlock({ type: 'text' });
                block.addText('first');
                await paused;
                try {
                    // An upstream still generating after the caller left.
                    for (let i = 0; i < 1000; i++) {
                        await chatStream.waitForDrain();
                        block.addText('more');
                    }
                    chatStream.end({ input_tokens: 3, output_tokens: 1001 });
                    finished = true;
                } catch (e) {
                    providerError = e;
                    throw e;
                }
            }) as never,
        );
        const metered = vi.spyOn(metering, 'batchIncrementUsages');
        const events = vi.spyOn(server.clients.event, 'emit');

        const { stream } = (await withTestActor(() => {
            Context.set('abortSignal', abort.signal);
            return driver.complete({
                model: 'priced',
                messages: [{ role: 'user', content: 'go' }],
                stream: true,
            });
        }, actor)) as unknown as { stream: Readable };
        expect(await metering.getOutstandingHolds(actor)).toBeGreaterThan(0);

        abort.abort();
        resume();

        let body = '';
        for await (const chunk of stream as AsyncIterable<Buffer>) {
            body += chunk.toString();
        }
        await new Promise((r) => setTimeout(r, 20));

        expect(providerError).toBeUndefined();
        expect(finished).toBe(true);
        // Nothing reaches a caller who has gone, including the usage line.
        expect(body).not.toContain('more');
        expect(body).not.toContain('"type":"usage"');
        await vi.waitFor(async () =>
            expect(await metering.getOutstandingHolds(actor)).toBe(0),
        );
        expect(
            meteredUsages(metered).some((u) =>
                u.usageType.includes('estimated_'),
            ),
        ).toBe(false);
        expect(
            events.mock.calls.some(
                ([key, data]) =>
                    key === 'ai.prompt.cost-calculated' &&
                    (data as { usage?: { output_tokens?: number } }).usage
                        ?.output_tokens === 1001,
            ),
        ).toBe(true);
    });

    it('bills a stream whose caller left before the first token', async () => {
        const actor = freeUser() as never;
        const abort = new AbortController();
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockImplementationOnce(
            async () => {
                // The caller hangs up while the upstream is still answering.
                abort.abort();
                return streamOf(async ({ chatStream }) => {
                    chatStream
                        .message()
                        .contentBlock({ type: 'text' })
                        .addText('answer');
                    chatStream.end({ input_tokens: 3, output_tokens: 2 });
                });
            },
        );
        const events = vi.spyOn(server.clients.event, 'emit');
        const { stream } = (await withTestActor(() => {
            Context.set('abortSignal', abort.signal);
            return driver.complete({
                model: 'priced',
                messages: [{ role: 'user', content: 'go' }],
                stream: true,
            });
        }, actor)) as unknown as { stream: Readable };
        await drain(stream);
        expect(
            events.mock.calls.some(
                ([key, data]) =>
                    key === 'ai.prompt.cost-calculated' &&
                    (data as { usage?: { output_tokens?: number } }).usage
                        ?.output_tokens === 2,
            ),
        ).toBe(true);
        await vi.waitFor(async () =>
            expect(await server.services.metering.getOutstandingHolds(actor)).toBe(0),
        );
    });

    it('cuts off an upstream that outlives its caller by the SDK timeout', async () => {
        const actor = freeUser() as never;
        const metering = server.services.metering;
        const abort = new AbortController();
        let upstreamAborted = false;
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
            streamOf(async ({ chatStream }) => {
                chatStream
                    .message()
                    .contentBlock({ type: 'text' })
                    .addText('x'.repeat(400));
                const signal = Context.get('upstreamSignal')!;
                // A stalled upstream: no more chunks until it's cut off.
                await new Promise((_resolve, reject) => {
                    signal.addEventListener('abort', () => {
                        upstreamAborted = true;
                        reject(signal.reason);
                    });
                });
            }) as never,
        );
        const metered = vi.spyOn(metering, 'batchIncrementUsages');
        const timers = vi.spyOn(globalThis, 'setTimeout');
        const { stream } = (await withTestActor(() => {
            Context.set('abortSignal', abort.signal);
            return driver.complete({
                model: 'priced',
                messages: [{ role: 'user', content: 'go' }],
                stream: true,
            });
        }, actor)) as unknown as { stream: Readable };

        abort.abort();
        const limit = timers.mock.calls.find(
            ([, ms]) => ms === SDK_TIMEOUT_MS,
        );
        expect(limit).toBeDefined();
        await new Promise((r) => setTimeout(r, 20));
        expect(upstreamAborted).toBe(false);

        (limit![0] as () => void)();
        await drain(stream);

        expect(upstreamAborted).toBe(true);
        expect(
            meteredUsages(metered).some((u) =>
                u.usageType.endsWith('estimated_output_tokens'),
            ),
        ).toBe(true);
        await vi.waitFor(async () =>
            expect(await metering.getOutstandingHolds(actor)).toBe(0),
        );
    });
});


describe('stream pump termination', () => {
    it('ends with an error if a provider returns without finishing its stream', async () => {
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
            streamOf(async ({ chatStream }) => {
                chatStream.message().contentBlock({ type: 'text' }).addText('partial');
            }) as never,
        );
        const result = await startStream(driver);
        let body = '';
        for await (const chunk of result.stream) body += chunk.toString();
        expect(body).toContain('Stream ended before completion');
        expect(body).not.toContain('"type":"usage"');
    });
    it('releases the hold even if final provider cleanup throws', async () => {
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce({
            ...streamOf(async ({ chatStream }) => chatStream.end({})),
            finally_fn: async () => { throw new Error('cleanup failed'); },
        } as never);
        const actor = freeUser() as never;
        const result = await withTestActor(() => driver.complete({
            model: 'priced', messages: [{ role: 'user', content: 'hi' }], stream: true,
        }), actor) as unknown as { stream: Readable };
        await drain(result.stream);
        await vi.waitFor(async () =>
            expect(await server.services.metering.getOutstandingHolds(actor)).toBe(0),
        );
        expect(warning).toHaveBeenCalledWith('Chat stream cleanup failed:', 'cleanup failed');
    });
});

// A list-price change can land while a completion is running. The attempt is
// held, metered and estimated at the rates in force when it started, so the
// hold covers what is charged and the charge doesn't jump mid-request.
describe('ChatCompletionDriver pricing across a scheduled rate change', () => {
    const REPRICED_MODEL = {
        ...PRICED_MODEL,
        id: 'repriced',
        pricingOverrides: [
            {
                startsAt: '2026-12-01T00:00:00Z',
                costs: { input_tokens: 2000, output_tokens: 4000 },
            },
        ],
    };
    const BEFORE = new Date('2026-11-30T23:59:59.000Z');
    const AFTER = new Date('2026-12-01T00:00:05.000Z');

    beforeEach(async () => {
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValue([
            REPRICED_MODEL,
            PRICED_MODEL,
        ] as never);
        driver = await makeDriver();
        vi.useFakeTimers({ toFake: ['Date'], now: BEFORE });
    });

    const listedOutputRate = async (id: string) => ({
        listed: (await driver.models()).find((m) => m.id === id)!.costs
            .output_tokens,
        reported: driver
            .getReportedCosts()
            .find((c) => String(c.usageType).endsWith(`:${id}:output_tokens`))!
            .ucentsPerUnit,
    });

    it('lists and reports the rates in force, before and after the change', async () => {
        expect(await listedOutputRate('repriced')).toEqual({
            listed: 2000,
            reported: 2000,
        });
        vi.setSystemTime(AFTER);
        expect(await listedOutputRate('repriced')).toEqual({
            listed: 4000,
            reported: 4000,
        });
        // A model with no scheduled change lists its own rates either way.
        expect(await listedOutputRate('priced')).toEqual({
            listed: 2000,
            reported: 2000,
        });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('holds, meters and estimates an in-flight stream at its start instant', async () => {
        const actor = freeUser() as never;
        const reserve = vi.spyOn(server.services.metering, 'reserveCredits');
        const metered = vi.spyOn(
            server.services.metering,
            'batchIncrementUsages',
        );
        const completeSpy = vi
            .spyOn(FakeChatProvider.prototype, 'complete')
            .mockImplementationOnce(async () => {
                vi.setSystemTime(AFTER);
                return streamOf(async ({ chatStream }) => {
                    chatStream
                        .message()
                        .contentBlock({ type: 'text' })
                        .addText('x'.repeat(4000));
                    chatStream.end(undefined as never);
                }) as never;
            });

        const result = (await withTestActor(
            () =>
                driver.complete({
                    model: 'repriced',
                    messages: [{ role: 'user', content: 'go' }],
                    stream: true,
                    max_tokens: 10,
                }),
            actor,
        )) as unknown as { stream: Readable };
        await drain(result.stream);

        expect(completeSpy.mock.calls[0]![2]).toEqual(BEFORE);
        const [, held] = reserve.mock.calls[0]!;
        expect(held).toBeGreaterThanOrEqual(10 * 2000);
        expect(held).toBeLessThan(10 * 4000);
        const output = meteredUsages(metered).find((u) =>
            u.usageType.endsWith('estimated_output_tokens'),
        )!;
        // 4000 characters at 4 chars/token, at the launch output rate.
        expect(output.costOverride).toBe(1000 * 2000);
    });

    it('prices an attempt that starts after the change at the new rates', async () => {
        vi.setSystemTime(AFTER);
        const reserve = vi.spyOn(server.services.metering, 'reserveCredits');
        const completeSpy = vi
            .spyOn(FakeChatProvider.prototype, 'complete')
            .mockResolvedValueOnce({
                message: { role: 'assistant', content: 'ok' },
                usage: { input_tokens: 1, output_tokens: 1 },
                finish_reason: 'stop',
            } as never);

        await withTestActor(
            () =>
                driver.complete({
                    model: 'repriced',
                    messages: [{ role: 'user', content: 'go' }],
                    max_tokens: 10,
                }),
            freeUser() as never,
        );

        expect(completeSpy.mock.calls[0]![2]).toEqual(AFTER);
        const [, held] = reserve.mock.calls[0]!;
        expect(held).toBeGreaterThanOrEqual(10 * 4000);
    });
});

describe('ChatCompletionDriver model map build', () => {
    it('keeps serving when a catalog makes the build fail', async () => {
        // Not a list, so assembling the map throws.
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValue(
            5 as never,
        );
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const failing = await makeDriver();

        await expect(failing.models()).resolves.toEqual([]);
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('model map build failed'),
        );
    });
});
