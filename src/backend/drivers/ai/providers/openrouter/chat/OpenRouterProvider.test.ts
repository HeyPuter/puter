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
 * Offline unit tests for OpenRouterProvider.
 *
 * Boots a real PuterServer (in-memory sqlite + dynamo + s3 + mock redis) and
 * constructs OpenRouterProvider directly against the live wired
 * `MeteringService` so the recording side is exercised end-to- end. OpenRouter
 * is OpenAI-compatible, so the OpenAI SDK is mocked at the module boundary; the
 * model catalog is fetched via `axios` which is mocked at its module boundary
 * too. Both are the real network egress points. The companion integration test
 * (OpenRouterProvider.integration.test.ts) exercises the real OpenRouter
 * endpoint.
 */

import { Writable } from 'node:stream';
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
    type MockInstance,
} from 'vitest';

import { makeActor } from '../../../../../core/actor.js';
import type { MeteringService } from '../../../../../services/metering/MeteringService.js';
import { PuterServer } from '../../../../../server.js';
import { setupTestServer } from '../../../../../testUtil.js';
import { withTestActor } from '../../../shared/integrationTestUtil.js';
import { ChatCompletionDriver } from '../../../interfaces/chat/ChatCompletionDriver.js';
import { AIChatStream } from '../../../interfaces/chat/utils/Streaming.js';
import { OpenRouterProvider } from './OpenRouterProvider.js';
import { modelLookupNames } from '../../../interfaces/chat/utils/modelRouting.js';

// ── OpenAI SDK mock ─────────────────────────────────────────────────

const { createMock, openAICtor } = vi.hoisted(() => ({
    createMock: vi.fn(),
    openAICtor: vi.fn(),
}));

vi.mock('openai', () => {
    const OpenAICtor = vi.fn().mockImplementation(function (
        this: Record<string, unknown>,
        opts: unknown,
    ) {
        openAICtor(opts);
        this.chat = { completions: { create: createMock } };
    });
    return { OpenAI: OpenAICtor, default: { OpenAI: OpenAICtor } };
});

// ── axios mock (model catalog endpoint) ─────────────────────────────

const { axiosRequestMock } = vi.hoisted(() => ({
    axiosRequestMock: vi.fn(),
}));

vi.mock('axios', () => ({
    default: { request: axiosRequestMock },
    request: axiosRequestMock,
}));

// ── Test harness ────────────────────────────────────────────────────

let server: PuterServer;
let recordSpy: MockInstance<MeteringService['utilRecordUsageObject']>;

const SAMPLE_API_MODELS = [
    {
        id: 'openai/gpt-6-luna',
        name: 'GPT-6 Luna',
        created: 1714564800,
        context_length: 128000,
        pricing: { prompt: 0.00001, completion: 0.00003 },
        top_provider: { max_completion_tokens: 16000 },
    },
    {
        id: 'anthropic/claude-haiku-4.5',
        name: 'Claude Haiku 4.5',
        created: 1760529600,
        context_length: 200000,
        pricing: { prompt: 0.000002, completion: 0.00001 },
        top_provider: { max_completion_tokens: 8192 },
    },
    {
        // OpenRouter reports no separate output cap for some models.
        id: 'meta/muse-spark-1.2',
        name: 'Muse Spark 1.2',
        created: 1786032000,
        context_length: 1048576,
        pricing: { prompt: 0.00000125, completion: 0.00000425 },
        top_provider: { max_completion_tokens: null },
    },
    {
        // Long-context tiers arrive as a structured `overrides` list.
        id: 'openai/gpt-6.1-sol',
        name: 'GPT-6.1 Sol',
        created: 1790552874,
        context_length: 1050000,
        pricing: {
            prompt: '0.000002',
            completion: '0.00001',
            overrides: [
                {
                    min_prompt_tokens: 272000,
                    prompt: '0.000004',
                    completion: '0.000015',
                },
            ],
        },
        top_provider: { max_completion_tokens: 128000 },
    },
    {
        // Deprecated upstream: scheduled for removal, so it's filtered out.
        id: 'qwen/qwen3-max',
        name: 'Qwen3 Max',
        created: 1758672000,
        context_length: 262144,
        pricing: { prompt: 0.0000012, completion: 0.000006 },
        top_provider: { max_completion_tokens: 32768 },
        expiration_date: '2026-10-09',
    },
    {
        // Batch variants aren't served on chat/completions — filtered out.
        id: 'openai/gpt-6-luna:batch',
        name: 'GPT-6 Luna (batch)',
        created: 1714564800,
        context_length: 128000,
        pricing: { prompt: 0.000005, completion: 0.000015 },
        top_provider: { max_completion_tokens: 16000 },
    },
    {
        id: 'openai/gpt-6-luna:free',
        name: 'GPT-6 Luna (free)',
        created: 1714564800,
        context_length: 128000,
        pricing: { prompt: 0, completion: 0 },
        top_provider: { max_completion_tokens: 16000 },
    },
    {
        // Listed upstream but with no endpoint to serve it — filtered out.
        id: 'openai/gpt-5.2-chat',
        name: 'GPT-5.2 Chat',
        created: 1765389783,
        context_length: 128000,
        pricing: { prompt: 0.00000175, completion: 0.000014 },
        top_provider: { max_completion_tokens: 32000 },
    },
    {
        // 'openrouter/auto' is filtered out — disallowed.
        id: 'openrouter/auto',
        name: 'Auto',
        created: 1704067200,
        context_length: 32768,
        pricing: { prompt: 0, completion: 0 },
        top_provider: { max_completion_tokens: 4096 },
    },
];

const seedModelsCache = () =>
    axiosRequestMock.mockResolvedValue({ data: { data: SAMPLE_API_MODELS } });

beforeAll(async () => {
    server = await setupTestServer();
});

afterAll(async () => {
    await server?.shutdown();
});

const makeProvider = () => {
    const provider = new OpenRouterProvider(
        { apiKey: 'test-key' },
        server.services.metering,
    );
    return { provider };
};

const asAsyncIterable = <T>(items: T[]): AsyncIterable<T> => ({
    async *[Symbol.asyncIterator]() {
        for (const item of items) {
            yield item;
        }
    },
});

const makeCapturingChatStream = () => {
    const chunks: string[] = [];
    const sink = new Writable({
        write(chunk, _enc, cb) {
            chunks.push(chunk.toString('utf8'));
            cb();
        },
    });
    const chatStream = new AIChatStream({ stream: sink });
    return {
        chatStream,
        events: () =>
            chunks
                .join('')
                .split('\n')
                .filter(Boolean)
                .map((line) => JSON.parse(line)),
    };
};

beforeEach(() => {
    createMock.mockReset();
    openAICtor.mockReset();
    axiosRequestMock.mockReset();
    seedModelsCache();
    recordSpy = vi.spyOn(server.services.metering, 'utilRecordUsageObject');
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

// ── Construction ────────────────────────────────────────────────────

describe('OpenRouterProvider construction', () => {
    it('points the OpenAI SDK at the OpenRouter base URL with the configured key', () => {
        makeProvider();
        expect(openAICtor).toHaveBeenCalledTimes(1);
        expect(openAICtor).toHaveBeenCalledWith({
            apiKey: 'test-key',
            baseURL: 'https://openrouter.ai/api/v1',
            maxRetries: 0,
            timeout: 10 * 60 * 1000,
            fetch: expect.any(Function),
        });
    });

    it('honours an apiBaseUrl override', () => {
        new OpenRouterProvider(
            {
                apiKey: 'test-key',
                apiBaseUrl: 'https://custom.openrouter.example/api/v1',
            },
            server.services.metering,
        );
        expect(openAICtor).toHaveBeenLastCalledWith({
            apiKey: 'test-key',
            baseURL: 'https://custom.openrouter.example/api/v1',
            maxRetries: 0,
            timeout: 10 * 60 * 1000,
            fetch: expect.any(Function),
        });
    });
});

// ── Model catalog ───────────────────────────────────────────────────

describe('OpenRouterProvider model catalog', () => {
    it('returns the openrouter-prefixed default model id', () => {
        const { provider } = makeProvider();
        expect(provider.getDefaultModel()).toBe('openrouter:openai/gpt-6-luna');
    });

    it('list() prefixes ids with openrouter: and filters out openrouter/auto', async () => {
        const { provider } = makeProvider();
        const ids = modelLookupNames(await provider.models());
        expect(ids).toContain('openrouter:openai/gpt-6-luna');
        expect(ids).toContain('openrouter:anthropic/claude-haiku-4.5');
        expect(ids).not.toContain('openrouter:openrouter/auto');
    });

    it('filters out models OpenRouter has scheduled for expiration', async () => {
        const { provider } = makeProvider();
        const ids = modelLookupNames(await provider.models());
        expect(ids).not.toContain('openrouter:qwen/qwen3-max');
        expect(ids).not.toContain('qwen/qwen3-max');
    });

    it('filters out models OpenRouter lists with no endpoint', async () => {
        const { provider } = makeProvider();
        const ids = modelLookupNames(await provider.models());
        expect(ids).not.toContain('openrouter:openai/gpt-5.2-chat');
        expect(ids).not.toContain('openai/gpt-5.2-chat');
    });

    it('filters out batch variants and keeps their base model', async () => {
        const { provider } = makeProvider();
        const ids = modelLookupNames(await provider.models());
        expect(ids).not.toContain('openrouter:openai/gpt-6-luna:batch');
        expect(ids).not.toContain('openai/gpt-6-luna:batch');
        expect(ids).not.toContain('gpt-6-luna:batch');
        expect(ids).toContain('openrouter:openai/gpt-6-luna');
        expect(ids).toContain('gpt-6-luna');
        expect(ids).toContain('openrouter:openai/gpt-6-luna:free');
        expect(ids).toContain('gpt-6-luna:free');
    });

    it('coerces string prices and normalizes conditional tiers', async () => {
        const { provider } = makeProvider();
        const models = await provider.models();
        const sol = models.find(
            (m) => m.id === 'openrouter:openai/gpt-6.1-sol',
        )!;
        expect(sol.costs).toEqual({
            tokens: 1_000_000,
            prompt: 200,
            completion: 1000,
        });
        expect(sol.pricingOverrides).toEqual([
            {
                minPromptTokens: 272000,
                costs: { prompt: 400, completion: 1500 },
            },
        ]);
    });

    it('caches the coerced model list after the first axios round-trip', async () => {
        const { provider } = makeProvider();
        await provider.models();
        await provider.models();
        // Second call should be a cache hit, not a second axios request.
        expect(axiosRequestMock).toHaveBeenCalledTimes(1);
    });

    it('serves completions from the cached catalog and reuses its entries', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValue({
            choices: [
                {
                    message: { content: 'hi', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
        });
        const before = await provider.models();

        for (let i = 0; i < 3; i++) {
            await withTestActor(() =>
                provider.complete({
                    model: 'openrouter:openai/gpt-6-luna',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            );
        }

        expect(axiosRequestMock).toHaveBeenCalledTimes(1);
        // The same converted entries, not a catalog rebuilt per request.
        expect(await provider.models()).toBe(before);
    });

    it('falls back to the context window when no output cap is reported', async () => {
        const { provider } = makeProvider();
        const models = await provider.models();

        // A null max_completion_tokens previously landed on the model as-is,
        // which made the driver's cap arithmetic go negative and reject the
        // request as insufficient funds.
        const noCap = models.find(
            (m) => m.id === 'openrouter:meta/muse-spark-1.2',
        )!;
        expect(noCap.max_tokens).toBe(1048576);

        // A model that reports its own cap keeps it.
        const capped = models.find(
            (m) => m.id === 'openrouter:openai/gpt-6-luna',
        )!;
        expect(capped.max_tokens).toBe(16000);
    });

    it('does not reinterpret catalog-added timestamps as release dates', async () => {
        const { provider } = makeProvider();
        expect(
            (await provider.models()).every(
                (model) => model.release_date === undefined,
            ),
        ).toBe(true);
    });
});

// ── Disallowed model gate ───────────────────────────────────────────

describe('OpenRouterProvider disallowed models', () => {
    it('throws 400 when the caller asks for openrouter/auto explicitly', async () => {
        const { provider } = makeProvider();

        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'openrouter/auto',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });

        // We should never have reached the SDK.
        expect(createMock).not.toHaveBeenCalled();
        expect(recordSpy).not.toHaveBeenCalled();
    });
});

// ── Request shape ──────────────────────────────────────────────────

describe('OpenRouterProvider.complete request shape', () => {
    const baseCompletion = {
        choices: [
            {
                message: { content: 'hi', role: 'assistant' },
                finish_reason: 'stop',
            },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0 },
    };

    it('strips the openrouter: prefix from the wire model id', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'openrouter:openai/gpt-6-luna',
                messages: [{ role: 'user', content: 'hello' }],
            }),
        );

        const [args] = createMock.mock.calls[0]!;
        // openrouter: prefix is dropped before the SDK call.
        expect(args.model).toBe('openai/gpt-6-luna');
        // OpenRouter requires `usage: { include: true }` to surface the
        // cost field — the provider always sets this.
        expect(args.usage).toEqual({ include: true });
    });

    it('maps tool_choice/parallel_tool_calls/stop/reasoning_effort to the wire shape', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'openrouter:openai/gpt-6-luna',
                messages: [{ role: 'user', content: 'hi' }],
                tools: [
                    {
                        type: 'function',
                        function: { name: 'lookup', parameters: {} },
                    },
                ],
                tool_choice: { type: 'tool', name: 'lookup' },
                parallel_tool_calls: false,
                stopSequences: ['STOP'],
                reasoning_effort: 'high',
            } as never),
        );

        const [args] = createMock.mock.calls[0]!;
        expect(args.tool_choice).toEqual({
            type: 'function',
            function: { name: 'lookup' },
        });
        expect(args.parallel_tool_calls).toBe(false);
        expect(args.stop).toEqual(['STOP']);
        expect(args.reasoning).toEqual({ effort: 'high' });
    });

    it('keeps cache_control on messages (the one dialect that forwards Anthropic caching)', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'openrouter:anthropic/claude-haiku-4.5',
                messages: [
                    {
                        role: 'user',
                        content: [
                            {
                                type: 'text',
                                text: 'hi',
                                cache_control: { type: 'ephemeral' },
                            },
                        ],
                    },
                ],
            } as never),
        );

        const [args] = createMock.mock.calls[0]!;
        expect(args.messages[0].content[0].cache_control).toEqual({
            type: 'ephemeral',
        });
    });

    it('drops Anthropic-only typed tools and server-tool-use blocks', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'openrouter:openai/gpt-6-luna',
                messages: [
                    {
                        role: 'assistant',
                        content: [
                            {
                                type: 'server_tool_use',
                                id: 'srvtoolu_1',
                                name: 'web_search',
                                input: {},
                            },
                            { type: 'text', text: 'kept' },
                        ],
                    },
                ],
                tools: [{ type: 'web_search_20250305', name: 'web_search' }],
            } as never),
        );

        const [args] = createMock.mock.calls[0]!;
        expect(args.messages[0].content).toEqual([
            { type: 'text', text: 'kept' },
        ]);
        expect(args.tools).toBeUndefined();
    });

    it('forwards an OpenAI web_search tool, billed at the reported cost', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            ...baseCompletion,
            usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.02 },
        });

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'openrouter:openai/gpt-6-luna',
                messages: [{ role: 'user', content: 'hi' }],
                tools: [{ type: 'web_search' }],
            } as never),
        )) as { usage: Record<string, number> };

        const [args] = createMock.mock.calls[0]!;
        expect(args.tools).toEqual([{ type: 'web_search' }]);
        expect(args.usage).toEqual({ include: true });
        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage.billedUsage).toBe(1);
        expect(overrides.billedUsage).toBe(0.02 * 100_000_000);
        expect(result.usage.usd_cents).toBe(2);
    });

    it('only sets stream_options.include_usage when streaming', async () => {
        const { provider } = makeProvider();

        createMock.mockResolvedValueOnce(baseCompletion);
        await withTestActor(() =>
            provider.complete({
                model: 'openrouter:openai/gpt-6-luna',
                messages: [{ role: 'user', content: 'hi' }],
                stream: false,
            }),
        );
        expect(createMock.mock.calls[0]![0].stream).toBe(false);
        expect('stream_options' in createMock.mock.calls[0]![0]).toBe(false);

        createMock.mockReturnValueOnce(asAsyncIterable([]));
        await withTestActor(() =>
            provider.complete({
                model: 'openrouter:openai/gpt-6-luna',
                messages: [{ role: 'user', content: 'hi' }],
                stream: true,
            }),
        );
        expect(createMock.mock.calls[1]![0].stream_options).toEqual({
            include_usage: true,
        });
    });

    it('retries under the room left by the window when OpenRouter reports it', async () => {
        const { provider } = makeProvider();

        const ctxErr = {
            error: {
                message:
                    "This endpoint's maximum context length is 4096 tokens. However, you requested 5000 tokens (900 of text input, 4100 in the output).",
            },
        };
        createMock
            .mockRejectedValueOnce(ctxErr)
            .mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'openrouter:openai/gpt-6-luna',
                messages: [{ role: 'user', content: 'hi' }],
                max_tokens: 4100,
            }),
        );

        expect(createMock).toHaveBeenCalledTimes(2);
        // 4096 of window less the 900 input tokens the rejection reported.
        expect(createMock.mock.calls[1]![0].max_tokens).toBe(3196);
        expect(createMock.mock.calls[0]![0].max_tokens).toBe(4100);
    });

    it('sizes the retry from the prompt estimate when the rejection omits token counts', async () => {
        const { provider } = makeProvider();

        const ctxErr = {
            error: {
                message:
                    "This endpoint's maximum context length is 4096 tokens.",
            },
        };
        createMock
            .mockRejectedValueOnce(ctxErr)
            .mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'openrouter:openai/gpt-6-luna',
                // ~1000 estimated tokens, doubled: the retry assumes the
                // estimator's whitespace-poor worst case.
                messages: [{ role: 'user', content: 'x'.repeat(8000) }],
                max_tokens: 9999999,
            }),
        );

        expect(createMock).toHaveBeenCalledTimes(2);
        // 4096 of window less the 2000 the prompt is assumed to occupy.
        expect(createMock.mock.calls[1]![0].max_tokens).toBe(2096);
    });

    it('rethrows non-context-length errors without retrying', async () => {
        const { provider } = makeProvider();
        const apiError = { error: { message: 'Some other failure' } };
        createMock.mockRejectedValueOnce(apiError);

        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'openrouter:openai/gpt-6-luna',
                    messages: [{ role: 'user', content: 'boom' }],
                    max_tokens: 100,
                }),
            ),
        ).rejects.toBe(apiError);

        // Only one attempt was made.
        expect(createMock).toHaveBeenCalledTimes(1);
        expect(recordSpy).not.toHaveBeenCalled();
    });

    it('rethrows a transport error as itself rather than masking it', async () => {
        const { provider } = makeProvider();
        // No `.error` on the object: the shape a socket failure arrives in.
        const transportError = new Error('socket hang up');
        createMock.mockRejectedValueOnce(transportError);

        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'openrouter:openai/gpt-6-luna',
                    messages: [{ role: 'user', content: 'boom' }],
                    max_tokens: 100,
                }),
            ),
        ).rejects.toBe(transportError);

        expect(createMock).toHaveBeenCalledTimes(1);
    });
});

describe('OpenRouterProvider account policy block', () => {
    const POLICY_MESSAGE =
        'Policy Violation: this user has been blocked for a previous policy violation. Learn more: https://openrouter.ai/docs/policy (request id: req-secret)';

    // Shaped like the OpenAI SDK's APIError for OpenRouter's error body.
    const apiError = (status: number, body: Record<string, unknown>) =>
        Object.assign(new Error(`${status} ${String(body.message)}`), {
            status,
            error: body,
            code: body.code,
        });

    const complete = () =>
        withTestActor(() =>
            makeProvider().provider.complete({
                model: 'openrouter:openai/gpt-6-luna',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

    const expectModelUnavailable = async () => {
        const err = await complete().catch((e: unknown) => e);
        expect(err).toMatchObject({
            name: 'UpstreamResponseError',
            status: 403,
            code: 'model_not_found',
            provider: 'openrouter',
            message: 'Model not available: openrouter:openai/gpt-6-luna',
        });
        expect(JSON.stringify(err)).not.toMatch(/policy|http|request id/i);
        expect((err as Error).message).not.toMatch(/policy|http/i);
    };

    it('reports a numeric 403 policy block as the model being unavailable', async () => {
        createMock.mockRejectedValueOnce(
            apiError(403, { code: 403, message: POLICY_MESSAGE }),
        );
        await expectModelUnavailable();
        expect(createMock).toHaveBeenCalledTimes(1);
    });

    it('reports the in-band 403 policy block of a 200 with no choices the same way', async () => {
        createMock.mockResolvedValueOnce({
            error: { code: 403, message: POLICY_MESSAGE },
        });
        await expectModelUnavailable();
        expect(recordSpy).not.toHaveBeenCalled();
    });

    it.each([
        ['a generic 403', apiError(403, { code: 403, message: 'Forbidden' })],
        [
            'a key limit 403',
            apiError(403, {
                code: 403,
                message: 'Key limit exceeded (daily limit).',
            }),
        ],
        [
            'a moderation 403',
            apiError(403, {
                code: 403,
                message:
                    'Your chosen model requires moderation and your input was flagged',
                metadata: { reasons: ['violence'] },
            }),
        ],
        [
            'a similar 403 wording',
            apiError(403, {
                code: 403,
                message: 'Policy Violation: this key has been blocked.',
            }),
        ],
        [
            'the policy wording without its numeric code',
            apiError(403, { message: POLICY_MESSAGE }),
        ],
        [
            'the policy wording on a 401',
            apiError(401, { code: 401, message: POLICY_MESSAGE }),
        ],
        [
            'the policy wording on a 503',
            apiError(503, { code: 403, message: POLICY_MESSAGE }),
        ],
        [
            'a 402 credit exhaustion',
            apiError(402, { code: 402, message: 'Insufficient credits' }),
        ],
    ])('rethrows %s unchanged', async (_label, thrown) => {
        createMock.mockRejectedValueOnce(thrown);
        await expect(complete()).rejects.toBe(thrown);
    });

    it.each([
        ['no error body', {}, 'no completion was returned'],
        [
            'an in-band error with another code',
            { error: { code: 401, message: POLICY_MESSAGE } },
            POLICY_MESSAGE,
        ],
        [
            'an in-band error with other wording',
            { error: { code: 403, message: 'Provider returned error' } },
            'Provider returned error',
        ],
    ])(
        'keeps a no-choice completion with %s as bad_response',
        async (_label, completion, message) => {
            createMock.mockResolvedValueOnce(completion);
            await expect(complete()).rejects.toMatchObject({
                statusCode: 400,
                legacyCode: 'bad_response',
                message,
            });
        },
    );
});

// ── Non-stream completion: cost calculator branches ─────────────────

describe('OpenRouterProvider.complete non-stream output', () => {
    it('uses the cost-bearing branch when usage.cost is present', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'hi there', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
            usage: {
                prompt_tokens: 100,
                completion_tokens: 50,
                prompt_tokens_details: { cached_tokens: 10 },
                cost: 0.0001,
            },
        });

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'openrouter:openai/gpt-6-luna',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        )) as { usage: Record<string, number> };

        // The cost-bearing branch zeroes per-token costs and bills via a
        // single `billedUsage` line item priced at usage.cost * 1e8.
        expect(recordSpy).toHaveBeenCalledTimes(1);
        const [usage, , prefix, overrides] = recordSpy.mock.calls[0]!;
        expect(prefix).toBe('openrouter:openai/gpt-6-luna');
        expect(usage).toMatchObject({
            prompt: 100 - 10, // prompt_tokens - cached
            completion: 50,
            input_cache_read: 10,
            billedUsage: 1,
        });
        // All per-token costs are zeroed so OpenRouter's authoritative
        // cost is the only thing that bills.
        expect(overrides.prompt).toBe(0);
        expect(overrides.completion).toBe(0);
        expect(overrides.input_cache_read).toBe(0);
        expect(overrides.billedUsage).toBe(0.0001 * 100_000_000);
        // The returned usage exposes usd_cents derived from cost.
        expect(result.usage.usd_cents).toBe(0.0001 * 100);
    });

    it('falls back to per-token pricing when usage.cost is absent', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'ok', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
            // No `cost` on usage → fallback branch.
            usage: {
                prompt_tokens: 100,
                completion_tokens: 50,
                prompt_tokens_details: { cached_tokens: 10 },
            },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'openrouter:openai/gpt-6-luna',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        // Fixture pricing converted to microcents per token:
        // prompt=0.00001 → 0.00001 * 1_000_000 * 100 = 1000
        // completion=0.00003 → 3000
        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage).toMatchObject({
            prompt: 90,
            completion: 50,
            input_cache_read: 10,
        });
        expect(overrides.prompt).toBe(90 * 1000);
        expect(overrides.completion).toBe(50 * 3000);
    });
});

describe('OpenRouterProvider.complete without a usage block', () => {
    it('returns the completion unmetered', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'hi there', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
        });

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'openrouter:openai/gpt-6-luna',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        )) as { message: { content: string }; usage?: unknown };

        expect(result.message.content).toBe('hi there');
        expect(result.usage).toBeUndefined();
        expect(recordSpy).not.toHaveBeenCalled();
    });
});

describe('OpenRouterProvider billed cost through the driver', () => {
    const makeDriver = async () => {
        const driver = new ChatCompletionDriver(
            {
                providers: {
                    openrouter: { apiKey: 'test-key' },
                    ollama: { enabled: false },
                },
            } as never,
            server.clients,
            server.stores,
            server.services,
        );
        await driver.onServerStart();
        return driver;
    };

    /** Applies `factor` to every AI cost, as the hosted deployment does. */
    const withCostFactor = (factor: number) => {
        const listener = (_key: string, event: { factor: number }) => {
            event.factor = factor;
        };
        server.clients.event.on('ai.cost.factor.*', listener as never);
        return () =>
            server.clients.event.off('ai.cost.factor.*', listener as never);
    };

    /** Μ¢ the ledger was handed for every usage recorded so far. */
    const ledgerTotal = (
        spy: MockInstance<MeteringService['batchIncrementUsages']>,
    ) =>
        spy.mock.calls
            .flatMap(([, usages]) => usages)
            .reduce((total, usage) => total + (usage.costOverride ?? 0), 0);

    it('reports a billed completion to cost listeners split at the catalog rates', async () => {
        const driver = await makeDriver();
        const costEvents: Record<string, unknown>[] = [];
        vi.spyOn(server.clients.event, 'emit').mockImplementation(
            (key, data) => {
                if (key === 'ai.prompt.cost-calculated') {
                    costEvents.push(data as Record<string, unknown>);
                }
            },
        );
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'hi there', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
            usage: {
                prompt_tokens: 100,
                completion_tokens: 50,
                prompt_tokens_details: { cached_tokens: 10 },
                cost: 0.0001,
            },
        });

        try {
            await withTestActor(() =>
                driver.complete({
                    model: 'openrouter:openai/gpt-6-luna',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            );
        } finally {
            driver.onServerShutdown();
        }

        // At 1000/3000 µ¢ per prompt/completion token the 10,000 µ¢ bill
        // divides 90k + 10k (cached reads at the prompt rate) : 150k.
        expect(costEvents).toHaveLength(1);
        expect(costEvents[0]).toMatchObject({
            input_tokens: 90,
            output_tokens: 50,
            input_ucents: 4000,
            output_ucents: 6000,
            total_ucents: 10_000,
        });
    });

    it('charges an estimate for a reply without a usage block', async () => {
        const driver = await makeDriver();
        const content = 'x'.repeat(400);
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content, role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
        });

        let result: { message: { content: string } };
        try {
            result = (await withTestActor(() =>
                driver.complete({
                    model: 'openrouter:openai/gpt-6-luna',
                    messages: [
                        {
                            role: 'user',
                            content: 'Summarize the plot of a short story.',
                        },
                    ],
                }),
            )) as typeof result;
        } finally {
            driver.onServerShutdown();
        }

        expect(result.message.content).toBe(content);
        expect(recordSpy).toHaveBeenCalledTimes(1);
        const [usage, , prefix, costs] = recordSpy.mock.calls[0]!;
        expect(prefix).toBe('openrouter:openai/gpt-6-luna');
        expect(Object.keys(usage).sort()).toEqual([
            'estimated_completion',
            'estimated_prompt',
        ]);
        expect(usage.estimated_prompt).toBeGreaterThan(0);
        // 409 characters of output ('x' * 400 + 'assistant') at 4 per token.
        expect(usage.estimated_completion).toBe(103);
        expect(costs!.estimated_completion).toBe(103 * 3000);
    });

    it('reports what a billed completion was charged, after the cost factor', async () => {
        const driver = await makeDriver();
        const stopFactor = withCostFactor(1.6);
        const recorded = vi.spyOn(
            server.services.metering,
            'batchIncrementUsages',
        );
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'hi there', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0.0001 },
        });

        let result: { usage: Record<string, number> };
        try {
            result = (await withTestActor(() =>
                driver.complete({
                    model: 'openrouter:openai/gpt-6-luna',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            )) as typeof result;
            await vi.waitFor(() => expect(recorded).toHaveBeenCalled());
        } finally {
            stopFactor();
            driver.onServerShutdown();
        }

        expect(ledgerTotal(recorded)).toBe(16_000);
        expect(result.usage.cost).toBe(16_000);
        // The upstream's own price stays where it was.
        expect(result.usage.usd_cents).toBe(0.01);
    });

    it("keeps a completion's credit hold until its usage is recorded", async () => {
        const driver = await makeDriver();
        const actor = makeActor({
            user: {
                id: 94,
                uuid: `openrouter-hold-${Date.now()}`,
                username: 'openrouter-hold',
            },
        });
        vi.spyOn(
            server.services.metering,
            'getUsageHeadroom',
        ).mockResolvedValue({ balance: 1e12, held: 0 });
        // The gate looks the factor up first; hold back the recording's lookup.
        let lookups = 0;
        let landRecording = () => {};
        const recordingHeld = new Promise<void>((resolve) => {
            landRecording = resolve;
        });
        const slowFactor = async (_key: string, event: { factor: number }) => {
            if (++lookups === 2) await recordingHeld;
            event.factor = 1.6;
        };
        server.clients.event.on('ai.cost.factor.*', slowFactor as never);
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'hi there', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0.0001 },
        });

        try {
            await withTestActor(
                () =>
                    driver.complete({
                        model: 'openrouter:openai/gpt-6-luna',
                        messages: [{ role: 'user', content: 'hi' }],
                    }),
                actor,
            );
            expect(
                await server.stores.creditHold.outstanding(actor.user!.uuid),
            ).toBeGreaterThan(0);

            landRecording();
            await vi.waitFor(async () =>
                expect(
                    await server.stores.creditHold.outstanding(
                        actor.user!.uuid,
                    ),
                ).toBe(0),
            );
        } finally {
            server.clients.event.off('ai.cost.factor.*', slowFactor as never);
            driver.onServerShutdown();
        }
    });

    it('ends a stream with what it was charged at the catalog rates, after the cost factor', async () => {
        const driver = await makeDriver();
        const stopFactor = withCostFactor(1.6);
        const recorded = vi.spyOn(
            server.services.metering,
            'batchIncrementUsages',
        );
        createMock.mockReturnValueOnce(
            asAsyncIterable([
                { choices: [{ delta: { content: 'hello' } }] },
                {
                    choices: [{ delta: {} }],
                    usage: {
                        prompt_tokens: 100,
                        completion_tokens: 50,
                        prompt_tokens_details: { cached_tokens: 10 },
                    },
                },
            ]),
        );

        let usageLine: { usage: Record<string, number> } | undefined;
        try {
            const result = (await withTestActor(() =>
                driver.complete({
                    model: 'openrouter:openai/gpt-6-luna',
                    messages: [{ role: 'user', content: 'hi' }],
                    stream: true,
                }),
            )) as unknown as { stream: AsyncIterable<Buffer> };
            const chunks: Buffer[] = [];
            for await (const chunk of result.stream) chunks.push(chunk);
            usageLine = Buffer.concat(chunks)
                .toString('utf8')
                .split('\n')
                .filter(Boolean)
                .map((line) => JSON.parse(line))
                .find((line) => line.type === 'usage');
            await vi.waitFor(() => expect(recorded).toHaveBeenCalled());
        } finally {
            stopFactor();
            driver.onServerShutdown();
        }

        // 90·1000 + 50·3000 + 10·1000 (cached reads at the prompt rate), ×1.6.
        expect(ledgerTotal(recorded)).toBe(400_000);
        expect(usageLine?.usage.cost).toBe(400_000);
    });
});

// ── Streaming deltas ────────────────────────────────────────────────

describe('OpenRouterProvider.complete streaming', () => {
    it('streams text deltas through to text events and meters final usage', async () => {
        const { provider } = makeProvider();
        createMock.mockReturnValueOnce(
            asAsyncIterable([
                { choices: [{ delta: { content: 'hel' } }] },
                { choices: [{ delta: { content: 'lo' } }] },
                {
                    choices: [{ delta: {} }],
                    usage: {
                        prompt_tokens: 4,
                        completion_tokens: 2,
                        cost: 0.00005,
                    },
                },
            ]),
        );

        const result = await withTestActor(() =>
            provider.complete({
                model: 'openrouter:openai/gpt-6-luna',
                messages: [{ role: 'user', content: 'say hi' }],
                stream: true,
            }),
        );
        expect((result as { stream: boolean }).stream).toBe(true);

        const harness = makeCapturingChatStream();
        await (
            result as {
                init_chat_stream: (p: { chatStream: unknown }) => Promise<void>;
            }
        ).init_chat_stream({ chatStream: harness.chatStream });

        const events = harness.events();
        const textEvents = events.filter((e) => e.type === 'text');
        expect(textEvents.map((e) => e.text)).toEqual(['hel', 'lo']);

        // Cost-branch metering on the final chunk.
        expect(recordSpy).toHaveBeenCalledTimes(1);
        const [, , prefix, overrides] = recordSpy.mock.calls[0]!;
        expect(prefix).toBe('openrouter:openai/gpt-6-luna');
        expect(overrides.billedUsage).toBe(0.00005 * 100_000_000);
    });
});

describe('OpenRouter catalog refresh validation', () => {
    it('keeps missing model fields and prices unknown and blocks unpriced inference', async () => {
        axiosRequestMock.mockResolvedValue({
            data: { data: [{ id: 'fixture/model', name: 'Fixture' }] },
        });
        const { provider } = makeProvider();
        const [model] = await provider.models();
        expect(model.costs).toEqual({ tokens: 1_000_000 });
        expect(model.context).toBeUndefined();
        expect(model.max_tokens).toBe(0);
        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'openrouter:fixture/model',
                    messages: [],
                }),
            ),
        ).rejects.toMatchObject({ legacyCode: 'model_pricing_unavailable' });
        expect(createMock).not.toHaveBeenCalled();
    });

    it.each(['malformed', 'failed', 'ambiguous conditional price'])(
        'retains last-good data after a %s refresh',
        async (failure) => {
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            const { provider } = makeProvider();
            const good = await provider.models();
            vi.advanceTimersByTime(15 * 60 * 1000 + 1);
            if (failure === 'failed')
                axiosRequestMock.mockRejectedValueOnce(
                    new Error('unavailable'),
                );
            else if (failure === 'malformed')
                axiosRequestMock.mockResolvedValueOnce({ data: {} });
            else
                axiosRequestMock.mockResolvedValueOnce({
                    data: {
                        data: [
                            {
                                ...SAMPLE_API_MODELS[0],
                                pricing: {
                                    prompt: '0.000002',
                                    overrides: [
                                        { min_prompt_tokens: 10, prompt: '' },
                                    ],
                                },
                            },
                        ],
                    },
                });
            expect(await provider.models()).toBe(good);
        },
    );
});

describe('OpenRouter service speed offerings', () => {
    it('loads and caches tier prices while reserving for endpoint and context differences', async () => {
        const { provider } = makeProvider();
        const base = {
            ...(await provider.models())[0],
            provider: 'openrouter',
        };
        axiosRequestMock.mockClear();
        axiosRequestMock.mockResolvedValueOnce({
            data: {
                data: {
                    endpoints: [
                        {
                            service_tier: 'priority',
                            pricing: {
                                prompt: '0.000004',
                                completion: '0.00002',
                                input_cache_read: '0.0000002',
                            },
                        },
                        {
                            service_tier: 'priority',
                            pricing: {
                                prompt: '0.000005',
                                completion: '0.00001',
                            },
                        },
                        {
                            service_tier: 'ultrafast',
                            pricing: {
                                prompt: '0.000012',
                                completion: '0.00006',
                                overrides: [
                                    {
                                        min_prompt_tokens: 272000,
                                        prompt: '0.000024',
                                        completion: '0.00009',
                                    },
                                ],
                            },
                        },
                        {
                            service_tier: 'priority',
                            pricing: { prompt: 'invalid' },
                        },
                    ],
                },
            },
        });
        const offers = await provider.serviceSpeedModels(base);
        expect(offers.fast?.costs).toMatchObject({
            prompt: 500,
            completion: 2000,
            input_cache_read: 20,
        });
        expect(offers.ultrafast?.costs).toMatchObject({
            prompt: 2400,
            completion: 9000,
        });
        expect(await provider.serviceSpeedModels(base)).toBe(offers);
        expect(axiosRequestMock).toHaveBeenCalledTimes(1);
    });

    it('uses standard when the tier catalog cannot be fetched', async () => {
        const { provider } = makeProvider();
        const base = {
            ...(await provider.models())[0],
            provider: 'openrouter',
        };
        axiosRequestMock.mockRejectedValueOnce(new Error('Unavailable'));
        expect(await provider.serviceSpeedModels(base)).toEqual({});
    });
});

describe('OpenRouter speed billing', () => {
    it('requires an authoritative bill instead of charging the reservation ceiling', async () => {
        const { selectServiceSpeed } =
            await import('../../../interfaces/chat/utils/serviceSpeed.js');
        const { provider } = makeProvider();
        const base = {
            ...(await provider.models())[0],
            provider: 'openrouter',
        };
        const selected = selectServiceSpeed(
            base,
            {
                model: base.id,
                messages: [{ role: 'user', content: 'Hello' }],
                serviceSpeed: 'fast',
            },
            () => undefined,
            {
                fast: {
                    ...base,
                    costs: { ...base.costs, prompt: 500, completion: 2000 },
                },
            },
        );
        const completion = {
            choices: [
                {
                    index: 0,
                    message: { role: 'assistant', content: 'OK' },
                    finish_reason: 'stop',
                },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 1 },
        };
        createMock.mockResolvedValueOnce({
            ...completion,
            service_tier: 'priority',
            usage: { ...completion.usage, cost: undefined },
        });
        await expect(
            withTestActor(() =>
                provider.complete(selected.args, selected.model),
            ),
        ).rejects.toMatchObject({ legacyCode: 'model_pricing_unavailable' });
        expect(recordSpy).not.toHaveBeenCalled();
    });
});
