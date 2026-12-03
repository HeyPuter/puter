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
 * Offline unit tests for AlibabaProvider.
 *
 * Boots a real PuterServer (in-memory sqlite + dynamo + s3 + mock redis) and
 * constructs AlibabaProvider directly against the live wired `MeteringService`
 * so the recording side is exercised end-to- end. Alibaba is OpenAI-compatible
 * so the OpenAI SDK is mocked at the module boundary; that's the real network
 * egress point. The companion integration test
 * (AlibabaProvider.integration.test.ts) exercises the real DashScope endpoint.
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

import { SYSTEM_ACTOR } from '../../../../../core/actor.js';
import type { MeteringService } from '../../../../../services/metering/MeteringService.js';
import { PuterServer } from '../../../../../server.js';
import { setupTestServer } from '../../../../../testUtil.js';
import { withTestActor } from '../../../shared/integrationTestUtil.js';
import { AIChatStream } from '../../../interfaces/chat/utils/Streaming.js';
import { costsForRequest } from '../../../interfaces/chat/utils/pricing.js';
import { mapAlibabaCatalogModel, type AlibabaApiModel } from './catalog.js';
import page1 from './fixtures/page1.test.json';
import page2 from './fixtures/page2.test.json';
import { CATALOG_TTL_MS } from '../../../shared/cachedRemoteCatalog.js';
import { ALIBABA_MODELS } from './models.js';
import { AlibabaProvider } from './AlibabaProvider.js';
import { modelLookupNames } from '../../../interfaces/chat/utils/modelRouting.js';

// ── OpenAI SDK mock ─────────────────────────────────────────────────

const { createMock, openAICtor, axiosGetMock } = vi.hoisted(() => {
    const createMock = vi.fn();
    const openAICtor = vi.fn();
    return { createMock, openAICtor, axiosGetMock: vi.fn() };
});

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

vi.mock('axios', () => ({ default: { get: axiosGetMock } }));

// ── Test harness ────────────────────────────────────────────────────

let server: PuterServer;
let recordSpy: MockInstance<MeteringService['utilRecordUsageObject']>;

beforeAll(async () => {
    server = await setupTestServer();
});

afterAll(async () => {
    await server?.shutdown();
});

const makeProvider = (config?: { apiKey?: string; apiBaseUrl?: string }) => {
    const provider = new AlibabaProvider(
        { apiKey: 'test-key', ...config },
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
    axiosGetMock.mockReset();
    axiosGetMock.mockRejectedValue(new Error('Catalog unavailable'));
    createMock.mockReset();
    openAICtor.mockReset();
    recordSpy = vi.spyOn(server.services.metering, 'utilRecordUsageObject');
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

// ── Construction ────────────────────────────────────────────────────

describe('AlibabaProvider construction', () => {
    it('points the OpenAI SDK at the DashScope base URL with the configured key', () => {
        makeProvider();
        expect(openAICtor).toHaveBeenCalledTimes(1);
        expect(openAICtor).toHaveBeenCalledWith({
            apiKey: 'test-key',
            baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
            maxRetries: 0,
            timeout: 10 * 60 * 1000,
        });
    });

    it('uses a custom base URL when configured', () => {
        makeProvider({ apiBaseUrl: 'https://custom.endpoint/v1' });
        expect(openAICtor).toHaveBeenCalledWith({
            apiKey: 'test-key',
            baseURL: 'https://custom.endpoint/v1',
            maxRetries: 0,
            timeout: 10 * 60 * 1000,
        });
    });
});

// ── Model catalog ───────────────────────────────────────────────────

describe('AlibabaProvider model catalog', () => {
    it('returns qwen-plus-latest as the default', () => {
        const { provider } = makeProvider();
        expect(provider.getDefaultModel()).toBe('qwen-plus-latest');
    });

    it('uses the curated catalog when the initial fetch fails', async () => {
        const { provider } = makeProvider();
        expect(await provider.models()).toBe(ALIBABA_MODELS);
    });

    it('list() flattens canonical ids and aliases', async () => {
        const { provider } = makeProvider();
        const ids = modelLookupNames(await provider.models());
        for (const m of ALIBABA_MODELS) {
            expect(ids).toContain(m.id);
            for (const a of m.aliases ?? []) {
                expect(ids).toContain(a);
            }
        }
        expect(ids).toContain('qwen-plus');
        expect(ids).toContain('qwen/qwen-plus');
        expect(ids).toContain('qwen-max');
        expect(ids).toContain('qwen/qwen-max');
    });

    it.each([
        ['qwen3.8-flash', 15, 47, 1.6],
        ['qwen3.8-omni-flash', 15, 47, 1.6],
        ['qwen3.8-max-0902', 200, 600, 25],
        ['qwen4-max', 150, 450, 7.5],
        ['qwen3.7-plus', 40, 160, 8],
        ['qwen3.7-flash', 3, 13, 0.6],
        // No cache discount: cached reads bill at the input rate.
        ['qwen3.7-max-2026-05-17', 250, 750, undefined],
        ['deepseek-v4.1-flash', 30, 120, undefined],
        ['qwen3.6-flash', 25, 150, undefined],
        ['qwen3.6-35b-a3b', 37.5, 225, undefined],
    ])('exposes %s at its list price', (id, input, output, cached) => {
        const model = ALIBABA_MODELS.find((m) => m.id === id);
        expect(model?.costs).toMatchObject({
            prompt_tokens: input,
            completion_tokens: output,
        });
        expect(model?.costs.cached_tokens).toBe(cached);
    });

    // [id, prompt tokens, input rate, output rate, cached rate]
    it.each([
        ['qwen-plus', 256_000, 40, 120, undefined],
        ['qwen-plus', 256_001, 120, 360, undefined],
        ['qwen-plus-2025-12-01', 256_001, 120, 360, undefined],
        ['qwen-plus-2025-07-14', 900_000, 40, 120, undefined],
        ['qwen3.5-plus', 256_001, 50, 300, undefined],
        ['qwen3.5-plus-2026-02-15', 256_001, 50, 300, undefined],
        ['qwen3.5-plus-2026-04-20', 256_001, 50, 300, undefined],
        ['qwen3.6-plus', 256_000, 50, 300, 5],
        ['qwen3.6-plus', 256_001, 200, 600, 20],
        ['qwen3.7-plus', 256_000, 40, 160, 8],
        ['qwen3.7-plus', 256_001, 120, 480, 24],
        ['qwen3.6-flash', 256_000, 25, 150, undefined],
        ['qwen3.6-flash', 256_001, 100, 400, undefined],
        ['qwen3.7-flash', 32_000, 3, 13, 0.6],
        ['qwen3.7-flash', 32_001, 10, 40, 2],
        ['qwen3.7-flash', 256_001, 20, 80, 4],
        ['qwen-flash', 256_000, 5, 40, undefined],
        ['qwen-flash', 256_001, 25, 200, undefined],
        ['qwen3-coder-flash', 32_000, 30, 150, undefined],
        ['qwen3-coder-flash', 32_001, 50, 250, undefined],
        ['qwen3-coder-flash', 128_001, 80, 400, undefined],
        ['qwen3-coder-flash', 256_001, 160, 960, undefined],
        ['qwen3-vl-plus', 32_000, 20, 160, undefined],
        ['qwen3-vl-plus', 32_001, 30, 240, undefined],
        ['qwen3-vl-plus', 128_001, 60, 480, undefined],
    ])(
        'prices %s at the tier of a %i-token prompt',
        (id, promptTokens, input, output, cached) => {
            const model = ALIBABA_MODELS.find((m) => m.id === id)!;
            const costs = costsForRequest(model, promptTokens);
            expect(costs).toMatchObject({
                prompt_tokens: input,
                completion_tokens: output,
            });
            expect(costs.cached_tokens).toBe(cached);
        },
    );

    it.each([
        'qwen3-max',
        'qwen3.6-max-preview',
        'qwen-turbo',
        'qwen3-vl-flash',
        'qwen3-coder-plus',
        'qwen-omni-turbo',
        'deepseek-v4-flash',
    ])('drops %s, which Model Studio is retiring', async (id) => {
        const { provider } = makeProvider();
        expect(modelLookupNames(await provider.models())).not.toContain(id);
    });
});

// ── Request shape ───────────────────────────────────────────────────

describe('AlibabaProvider.complete request shape', () => {
    const baseCompletion = {
        choices: [
            {
                message: { content: 'hi', role: 'assistant' },
                finish_reason: 'stop',
            },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
    };

    it('returns a completion without a usage block unmetered', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'hi', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
        });

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'qwen-plus',
                messages: [{ role: 'user', content: 'hello' }],
            }),
        )) as { message: { content: string }; usage?: unknown };

        expect(result.message.content).toBe('hi');
        expect(result.usage).toBeUndefined();
        expect(recordSpy).not.toHaveBeenCalled();
    });

    it('forwards model + messages and defaults max_tokens to 1000 when caller omits it', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'qwen-plus',
                messages: [{ role: 'user', content: 'hello' }],
            }),
        );

        const [args] = createMock.mock.calls[0]!;
        expect(args.model).toBe('qwen-plus');
        expect(args.messages).toEqual([{ role: 'user', content: 'hello' }]);
        expect(args.max_tokens).toBe(1000);
    });

    it('respects an explicit max_tokens override', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'qwen-plus',
                messages: [{ role: 'user', content: 'hi' }],
                max_tokens: 256,
            }),
        );

        expect(createMock.mock.calls[0]![0].max_tokens).toBe(256);
    });

    it('forwards max_tokens 0 instead of substituting the default 1000', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'qwen-plus',
                messages: [{ role: 'user', content: 'hi' }],
                max_tokens: 0,
            }),
        );

        expect(createMock.mock.calls[0]![0].max_tokens).toBe(0);
    });

    it('forwards temperature when supplied', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'qwen-plus',
                messages: [{ role: 'user', content: 'hi' }],
                temperature: 0.7,
            }),
        );

        expect(createMock.mock.calls[0]![0].temperature).toBe(0.7);
    });

    it('omits the `tools` key entirely when no tools are supplied', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'qwen-plus',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        const [args] = createMock.mock.calls[0]!;
        expect('tools' in args).toBe(false);
    });

    it('sends function tools in the OpenAI shape', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        const tools = [
            {
                type: 'function',
                function: {
                    name: 'lookup',
                    parameters: { type: 'object', properties: {} },
                },
            },
        ];
        await withTestActor(() =>
            provider.complete({
                model: 'qwen-plus',
                messages: [{ role: 'user', content: 'hi' }],
                tools,
            }),
        );

        expect(createMock.mock.calls[0]![0].tools).toEqual(tools);
    });

    it('only sets stream_options.include_usage when streaming', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);
        await withTestActor(() =>
            provider.complete({
                model: 'qwen-plus',
                messages: [{ role: 'user', content: 'hi' }],
                stream: false,
            }),
        );
        const [nonStreamArgs] = createMock.mock.calls[0]!;
        expect(nonStreamArgs.stream).toBe(false);
        expect('stream_options' in nonStreamArgs).toBe(false);

        createMock.mockReturnValueOnce(asAsyncIterable([]));
        await withTestActor(() =>
            provider.complete({
                model: 'qwen-plus',
                messages: [{ role: 'user', content: 'hi' }],
                stream: true,
            }),
        );
        const [streamArgs] = createMock.mock.calls[1]!;
        expect(streamArgs.stream).toBe(true);
        expect(streamArgs.stream_options).toEqual({ include_usage: true });
    });

    it('hoists Puter-style tool_use blocks into OpenAI tool_calls before sending', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'qwen-plus',
                messages: [
                    {
                        role: 'assistant',
                        content: [
                            {
                                type: 'tool_use',
                                id: 'call_1',
                                name: 'lookup',
                                input: { q: 'puter' },
                            },
                        ],
                    },
                ],
            }),
        );

        const [args] = createMock.mock.calls[0]!;
        expect(args.messages[0].content).toBeNull();
        expect(args.messages[0].tool_calls).toEqual([
            {
                id: 'call_1',
                type: 'function',
                function: {
                    name: 'lookup',
                    arguments: JSON.stringify({ q: 'puter' }),
                },
            },
        ]);
    });
});

// ── Model resolution ────────────────────────────────────────────────

describe('AlibabaProvider model resolution', () => {
    const baseCompletion = {
        choices: [
            {
                message: { content: 'ok', role: 'assistant' },
                finish_reason: 'stop',
            },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
    };

    it('resolves an exact canonical id', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'qwen-max',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        expect(createMock.mock.calls[0]![0].model).toBe('qwen-max');
        expect(recordSpy).toHaveBeenCalledWith(
            expect.any(Object),
            expect.anything(),
            'alibaba:qwen-max',
            expect.any(Object),
        );
    });

    it('resolves an alias to its canonical id (alias rewriting)', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'qwen/qwen-plus',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        expect(createMock.mock.calls[0]![0].model).toBe('qwen-plus');
        expect(recordSpy).toHaveBeenCalledWith(
            expect.any(Object),
            expect.anything(),
            'alibaba:qwen-plus',
            expect.any(Object),
        );
    });
});

// ── Non-stream completion ───────────────────────────────────────────

describe('AlibabaProvider.complete non-stream output', () => {
    it('returns the first choice and runs the metered usage calculator', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'hi there', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 50 },
        });

        const result = await withTestActor(() =>
            provider.complete({
                model: 'qwen-plus',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        expect(result).toMatchObject({
            message: { content: 'hi there', role: 'assistant' },
            finish_reason: 'stop',
        });
        expect((result as { usage: unknown }).usage).toEqual({
            prompt_tokens: 100,
            completion_tokens: 50,
            cached_tokens: 0,
        });

        const qwenPlus = ALIBABA_MODELS.find((m) => m.id === 'qwen-plus')!;
        expect(recordSpy).toHaveBeenCalledTimes(1);
        const [usage, actor, prefix, overrides] = recordSpy.mock.calls[0]!;
        expect(usage).toEqual({
            prompt_tokens: 100,
            completion_tokens: 50,
            cached_tokens: 0,
        });
        expect(actor).toBe(SYSTEM_ACTOR);
        expect(prefix).toBe('alibaba:qwen-plus');
        expect(overrides).toEqual({
            prompt_tokens: 100 * Number(qwenPlus.costs.prompt_tokens),
            completion_tokens: 50 * Number(qwenPlus.costs.completion_tokens),
            cached_tokens: 0,
        });
    });

    it('preserves OpenAI-shaped tool_calls on the assistant response', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: {
                        role: 'assistant',
                        content: null,
                        tool_calls: [
                            {
                                id: 'call_1',
                                type: 'function',
                                function: {
                                    name: 'lookup',
                                    arguments: '{"q":"puter"}',
                                },
                            },
                        ],
                    },
                    finish_reason: 'tool_calls',
                },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
        });

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'qwen-plus',
                messages: [{ role: 'user', content: 'do a tool call' }],
                tools: [
                    {
                        type: 'function',
                        function: { name: 'lookup', parameters: {} },
                    },
                ],
            }),
        )) as { message: { tool_calls?: unknown[] }; finish_reason: string };

        expect(result.finish_reason).toBe('tool_calls');
        expect(result.message.tool_calls).toEqual([
            {
                id: 'call_1',
                type: 'function',
                function: { name: 'lookup', arguments: '{"q":"puter"}' },
            },
        ]);
    });

    it('zeroes cached_tokens when prompt_tokens_details is missing', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'ok', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
            usage: { prompt_tokens: 7, completion_tokens: 3 },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'qwen-plus',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage.cached_tokens).toBe(0);
        expect(overrides).toMatchObject({ cached_tokens: 0 });
    });

    it.each(['qwen3.8-max', 'qwen4-max'])(
        'accounts for cached tokens in %s completions',
        async (modelId) => {
            axiosGetMock.mockResolvedValueOnce({
                data: {
                    success: true,
                    output: {
                        total: 1,
                        page_no: 1,
                        models: [{ model: modelId, capabilities: ['TG'] }],
                    },
                },
            });
            const { provider } = makeProvider();
            createMock.mockResolvedValueOnce({
                choices: [
                    {
                        message: { content: 'ok', role: 'assistant' },
                        finish_reason: 'stop',
                    },
                ],
                usage: {
                    prompt_tokens: 50,
                    completion_tokens: 20,
                    prompt_tokens_details: { cached_tokens: 15 },
                },
            });

            await withTestActor(() =>
                provider.complete({
                    model: modelId,
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            );

            const model = ALIBABA_MODELS.find((m) => m.id === modelId)!;
            const [usage, , prefix, overrides] = recordSpy.mock.calls[0]!;
            // Cached reads come out of `prompt_tokens`; they're priced once.
            expect(usage).toEqual({
                prompt_tokens: 35,
                completion_tokens: 20,
                cached_tokens: 15,
            });
            expect(prefix).toBe(`alibaba:${modelId}`);
            expect(overrides).toEqual({
                prompt_tokens: 35 * Number(model.costs.prompt_tokens),
                completion_tokens: 20 * Number(model.costs.completion_tokens),
                cached_tokens: 15 * Number(model.costs.cached_tokens ?? 0),
            });
        },
    );

    it.each([
        ['qwen3-omni-flash', 381],
        ['qwen3.5-omni-flash', 300],
        ['qwen3.5-omni-plus', 1100],
    ])('bills prompt audio on %s at its audio rate', async (modelId, audioRate) => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'ok', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
            usage: {
                prompt_tokens: 176,
                completion_tokens: 96,
                prompt_tokens_details: {
                    cached_tokens: 0,
                    audio_tokens: 114,
                    text_tokens: 62,
                },
            },
        });

        const result = await withTestActor(() =>
            provider.complete({
                model: modelId,
                messages: [{ role: 'user', content: 'transcribe' }],
            }),
        );

        const model = ALIBABA_MODELS.find((m) => m.id === modelId)!;
        expect(model.costs.audio_tokens).toBe(audioRate);
        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage).toEqual({
            prompt_tokens: 62,
            audio_tokens: 114,
            completion_tokens: 96,
            cached_tokens: 0,
        });
        expect(overrides).toEqual({
            prompt_tokens: 62 * Number(model.costs.prompt_tokens),
            audio_tokens: 114 * audioRate,
            completion_tokens:
                96 *
                Number(
                    model.costs.multimodal_output_tokens ??
                        model.costs.completion_tokens,
                ),
            cached_tokens: 0,
        });
        expect(
            (result as { usageDetails?: unknown }).usageDetails,
        ).toMatchObject({ inputTokens: 176, outputTokens: 96 });
    });

    it('bills a prompt past a tier boundary at that tier, cached reads included', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'ok', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
            usage: {
                prompt_tokens: 300_000,
                completion_tokens: 20,
                prompt_tokens_details: { cached_tokens: 100_000 },
            },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'qwen3.6-plus',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        const [, , , overrides] = recordSpy.mock.calls[0]!;
        expect(overrides).toEqual({
            prompt_tokens: 200_000 * 200,
            completion_tokens: 20 * 600,
            cached_tokens: 100_000 * 20,
        });
    });

    it.each([
        [{ image_tokens: 27, text_tokens: 11 }, { image_tokens: 27 }],
        [
            { video_tokens: 130, audio_tokens: 27, text_tokens: 7 },
            { video_tokens: 130, audio_tokens: 27 },
        ],
    ])(
        'bills prompt media and its output on qwen3-omni-flash at their own rates (%o)',
        async (details, media) => {
            const { provider } = makeProvider();
            const promptTokens = Object.values(details).reduce(
                (a, b) => a + b,
                0,
            );
            createMock.mockResolvedValueOnce({
                choices: [
                    {
                        message: { content: 'ok', role: 'assistant' },
                        finish_reason: 'stop',
                    },
                ],
                usage: {
                    prompt_tokens: promptTokens,
                    completion_tokens: 30,
                    prompt_tokens_details: details,
                    completion_tokens_details: { text_tokens: 30 },
                },
            });

            const result = await withTestActor(() =>
                provider.complete({
                    model: 'qwen3-omni-flash',
                    messages: [{ role: 'user', content: 'describe' }],
                }),
            );

            const [usage, , , overrides] = recordSpy.mock.calls[0]!;
            expect(usage).toEqual({
                prompt_tokens: details.text_tokens,
                audio_tokens: 0,
                ...media,
                completion_tokens: 30,
                cached_tokens: 0,
            });
            const rates = { image_tokens: 78, video_tokens: 78, audio_tokens: 381 };
            expect(overrides).toEqual({
                prompt_tokens: details.text_tokens * 43,
                audio_tokens: 0,
                ...Object.fromEntries(
                    Object.entries(media).map(([key, tokens]) => [
                        key,
                        tokens * rates[key as keyof typeof rates],
                    ]),
                ),
                completion_tokens: 30 * 306,
                cached_tokens: 0,
            });
            expect(
                (result as { usageDetails?: unknown }).usageDetails,
            ).toMatchObject({ inputTokens: promptTokens, outputTokens: 30 });
        },
    );

    it('keeps the text output rate on qwen3-omni-flash for a text-only prompt', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'ok', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
            usage: {
                prompt_tokens: 10,
                completion_tokens: 30,
                prompt_tokens_details: { text_tokens: 10 },
            },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'qwen3-omni-flash',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        const [, , , overrides] = recordSpy.mock.calls[0]!;
        expect(overrides).toMatchObject({ completion_tokens: 30 * 166 });
    });

    it('keeps one input rate for prompt images on a model with no image rate', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'ok', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
            usage: {
                prompt_tokens: 77,
                completion_tokens: 30,
                prompt_tokens_details: { image_tokens: 66, text_tokens: 11 },
            },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'qwen3-vl-plus',
                messages: [{ role: 'user', content: 'describe' }],
            }),
        );

        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage).toEqual({
            prompt_tokens: 77,
            completion_tokens: 30,
            cached_tokens: 0,
        });
        expect(overrides).toMatchObject({ completion_tokens: 30 * 160 });
    });

    it('never splits out a negative media count when cached reads exceed the prompt', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'ok', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
            usage: {
                prompt_tokens: 10,
                completion_tokens: 0,
                prompt_tokens_details: { cached_tokens: 20, image_tokens: 5 },
            },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'qwen3-omni-flash',
                messages: [{ role: 'user', content: 'describe' }],
            }),
        );

        const [usage] = recordSpy.mock.calls[0]!;
        expect(usage.image_tokens).toBe(0);
    });

    it('prices the credit hold of a media prompt at the multimodal output rate', () => {
        const { provider } = makeProvider();
        const omni = ALIBABA_MODELS.find((m) => m.id === 'qwen3-omni-flash')!;
        const vl = ALIBABA_MODELS.find((m) => m.id === 'qwen3-vl-plus')!;
        const image = [
            {
                role: 'user',
                content: [
                    {
                        type: 'image_url',
                        image_url: { url: 'https://example.com/a.png' },
                    },
                ],
            },
        ];
        const text = [{ role: 'user', content: 'hi' }];
        const pricing = (messages: unknown[], model: typeof omni) =>
            provider.requestPricing({ messages } as never, model);

        expect(pricing(image, omni)).toEqual({
            outputKey: 'multimodal_output_tokens',
        });
        expect(pricing(text, omni)).toEqual({});
        expect(pricing(image, vl)).toEqual({});
    });

    it('bills streamed prompt audio at the audio rate when the live catalog lists the model', async () => {
        axiosGetMock.mockResolvedValueOnce({
            data: {
                success: true,
                output: {
                    total: 1,
                    page_no: 1,
                    models: [
                        {
                            model: 'qwen3.5-omni-flash',
                            capabilities: ['TG', 'VU'],
                            inference_metadata: {
                                request_modality: [
                                    'Text',
                                    'Image',
                                    'Audio',
                                    'Video',
                                ],
                                response_modality: ['Text', 'Audio'],
                            },
                        },
                    ],
                },
            },
        });
        const { provider } = makeProvider();
        createMock.mockReturnValueOnce(
            asAsyncIterable([
                { choices: [{ delta: { content: 'ok' } }] },
                {
                    choices: [],
                    usage: {
                        prompt_tokens: 176,
                        completion_tokens: 96,
                        prompt_tokens_details: { audio_tokens: 114 },
                    },
                },
            ]),
        );

        const result = await withTestActor(() =>
            provider.complete({
                model: 'qwen3.5-omni-flash',
                messages: [{ role: 'user', content: 'transcribe' }],
                stream: true,
            }),
        );
        const harness = makeCapturingChatStream();
        await (
            result as {
                init_chat_stream: (p: { chatStream: unknown }) => Promise<void>;
            }
        ).init_chat_stream({ chatStream: harness.chatStream });

        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage).toMatchObject({ prompt_tokens: 62, audio_tokens: 114 });
        expect(overrides).toMatchObject({ audio_tokens: 114 * 300 });
    });

    it('keeps one input rate for prompt audio on qwen3.8-omni-flash', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'ok', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
            usage: {
                prompt_tokens: 176,
                completion_tokens: 96,
                prompt_tokens_details: { cached_tokens: 0, audio_tokens: 114 },
            },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'qwen3.8-omni-flash',
                messages: [{ role: 'user', content: 'transcribe' }],
            }),
        );

        const [usage] = recordSpy.mock.calls[0]!;
        expect(usage).toEqual({
            prompt_tokens: 176,
            completion_tokens: 96,
            cached_tokens: 0,
        });
    });
});

// ── Streaming deltas ────────────────────────────────────────────────

describe('AlibabaProvider.complete streaming', () => {
    it('streams text deltas through to text events and meters final usage', async () => {
        const { provider } = makeProvider();
        createMock.mockReturnValueOnce(
            asAsyncIterable([
                { choices: [{ delta: { content: 'hel' } }] },
                { choices: [{ delta: { content: 'lo' } }] },
                {
                    choices: [{ delta: {} }],
                    usage: { prompt_tokens: 4, completion_tokens: 2 },
                },
            ]),
        );

        const result = await withTestActor(() =>
            provider.complete({
                model: 'qwen-plus',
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

        const usageEvent = events.find((e) => e.type === 'usage');
        expect(usageEvent?.usage).toEqual({
            prompt_tokens: 4,
            completion_tokens: 2,
            cached_tokens: 0,
        });

        const qwenPlus = ALIBABA_MODELS.find((m) => m.id === 'qwen-plus')!;
        expect(recordSpy).toHaveBeenCalledTimes(1);
        const [, , prefix, overrides] = recordSpy.mock.calls[0]!;
        expect(prefix).toBe('alibaba:qwen-plus');
        expect(overrides).toEqual({
            prompt_tokens: 4 * Number(qwenPlus.costs.prompt_tokens),
            completion_tokens: 2 * Number(qwenPlus.costs.completion_tokens),
            cached_tokens: 0,
        });
    });

    it('builds a tool_use block from streamed function-call deltas', async () => {
        const { provider } = makeProvider();
        createMock.mockReturnValueOnce(
            asAsyncIterable([
                {
                    choices: [
                        {
                            delta: {
                                tool_calls: [
                                    {
                                        index: 0,
                                        id: 'call_1',
                                        function: {
                                            name: 'lookup',
                                            arguments: '{"q":',
                                        },
                                    },
                                ],
                            },
                        },
                    ],
                },
                {
                    choices: [
                        {
                            delta: {
                                tool_calls: [
                                    {
                                        index: 0,
                                        function: { arguments: '"puter"}' },
                                    },
                                ],
                            },
                        },
                    ],
                },
                {
                    choices: [{ delta: {} }],
                    usage: { prompt_tokens: 1, completion_tokens: 1 },
                },
            ]),
        );

        const result = await withTestActor(() =>
            provider.complete({
                model: 'qwen-plus',
                messages: [{ role: 'user', content: 'do tool call' }],
                tools: [
                    {
                        type: 'function',
                        function: { name: 'lookup', parameters: {} },
                    },
                ],
                stream: true,
            }),
        );

        const harness = makeCapturingChatStream();
        await (
            result as {
                init_chat_stream: (p: { chatStream: unknown }) => Promise<void>;
            }
        ).init_chat_stream({ chatStream: harness.chatStream });

        const events = harness.events();
        const toolEvent = events.find((e) => e.type === 'tool_use');
        expect(toolEvent).toBeDefined();
        expect(toolEvent?.id).toBe('call_1');
        expect(toolEvent?.name).toBe('lookup');
        expect(toolEvent?.input).toEqual({ q: 'puter' });
    });
});

// ── Error mapping ───────────────────────────────────────────────────

describe('AlibabaProvider.complete error mapping', () => {
    it('rethrows errors raised by the OpenAI client unchanged', async () => {
        const { provider } = makeProvider();
        const apiError = new Error('DashScope exploded');
        createMock.mockRejectedValueOnce(apiError);

        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'qwen-plus',
                    messages: [{ role: 'user', content: 'boom' }],
                }),
            ),
        ).rejects.toBe(apiError);

        expect(recordSpy).not.toHaveBeenCalled();
    });
});

// ── Moderation ──────────────────────────────────────────────────────

describe('AlibabaProvider.checkModeration', () => {
    it('throws — Alibaba provider does not implement moderation', () => {
        const { provider } = makeProvider();
        expect(() => provider.checkModeration('anything')).toThrow(
            /not implemented/i,
        );
    });
});

describe('Alibaba official catalog', () => {
    const seedPages = () => {
        axiosGetMock.mockReset();
        axiosGetMock
            .mockResolvedValueOnce({ data: page1 })
            .mockResolvedValueOnce({ data: page2 });
    };

    it('fetches all official pages, deduplicates ids and preserves curated aliases and prices', async () => {
        seedPages();
        const { provider } = makeProvider();
        const [models, concurrent] = await Promise.all([
            provider.models(),
            provider.models(),
        ]);
        expect(concurrent).toBe(models);
        expect(axiosGetMock).toHaveBeenCalledTimes(2);
        expect(axiosGetMock.mock.calls.map((call) => call[0])).toEqual([
            'https://dashscope-intl.aliyuncs.com/api/v1/models',
            'https://dashscope-intl.aliyuncs.com/api/v1/models',
        ]);
        expect(
            axiosGetMock.mock.calls.map((call) => call[1].params.page_no),
        ).toEqual([1, 2]);
        expect(axiosGetMock.mock.calls[0][1]).toMatchObject({
            headers: { Authorization: 'Bearer test-key' },
            params: { page_size: 100, language: 'en-US' },
            signal: expect.any(AbortSignal),
        });
        expect(
            models.filter((model) => model.id === 'qwen-catalog-fixture'),
        ).toHaveLength(1);
        expect(models.some((model) => model.id === 'qwen-image-fixture')).toBe(
            false,
        );
        const fixture = models.find(
            (model) => model.id === 'qwen-catalog-fixture',
        )!;
        expect(fixture.puterId).toBe('alibaba:qwen/qwen-catalog-fixture');
        expect(modelLookupNames(models)).toContain('qwen-catalog-fixture');
        const plus = models.find((model) => model.id === 'qwen-plus')!;
        const original = ALIBABA_MODELS.find(
            (model) => model.id === 'qwen-plus',
        )!;
        expect(plus.costs).toBe(original.costs);
        expect(plus.aliases).toEqual(original.aliases);
        expect(plus.puterId).toBe(original.puterId);
        expect(plus.release_date).toBe(original.release_date);
        expect(models.some((model) => model.id === 'qwen-max')).toBe(true);
        expect(await provider.models()).toBe(models);
        expect(axiosGetMock).toHaveBeenCalledTimes(2);
    });

    it('normalizes capabilities, limits, release and retirement metadata', () => {
        const model = mapAlibabaCatalogModel(
            page1.output.models[1] as AlibabaApiModel,
        );
        expect(model).toMatchObject({
            id: 'qwen-catalog-fixture',
            context: 131072,
            max_tokens: 16384,
            maxInputTokens: 130048,
            maxReasoningTokens: 8192,
            reasoningMaxInputTokens: 64000,
            reasoningMaxOutputTokens: 8192,
            tool_call: true,
            modalities: { input: ['text', 'image'], output: ['text'] },
            release_date: '2026-08-01',
            equivalentSnapshot: 'qwen-catalog-fixture-0801',
            retirementDates: { international: '2027-01-01 00:00:00' },
        });
    });

    it('normalizes unit denominators and preserves unknown currency, cache prices and abbreviated boundaries', () => {
        const model = mapAlibabaCatalogModel(
            page1.output.models[1] as AlibabaApiModel,
        )!;
        expect(model.costs).toEqual({ tokens: 1_000_000 });
        expect(model.catalogPricing).toMatchObject([
            {
                minInputTokensExclusive: 0,
                maxInputTokensInclusive: 32768,
                prices: [
                    { amount: 0.002, tokens: 1000, perMillionTokens: 2 },
                    { amount: 8, tokens: 1_000_000, perMillionTokens: 8 },
                    { amount: undefined, perMillionTokens: undefined },
                ],
            },
            { name: '32k<Input<=128k' },
        ]);
        const tiers =
            model.catalogPricing as import('./catalog.js').AlibabaCatalogTier[];
        expect(tiers[0].prices[0].currency).toBeUndefined();
        expect(tiers[1].minInputTokensExclusive).toBeUndefined();
        expect(tiers[1].maxInputTokensInclusive).toBeUndefined();
    });

    it.each([null, '', -1, 'TBD'])(
        'keeps ambiguous price %s unknown',
        (value) => {
            const model = mapAlibabaCatalogModel({
                model: 'fixture',
                capabilities: ['TG'],
                prices: [
                    {
                        range_name: 'Default',
                        prices: [
                            {
                                type: 'input_token',
                                price: value,
                                price_unit: 'per million tokens',
                            },
                        ],
                    },
                ],
            })!;
            expect(model.catalogPricing).toMatchObject([
                {
                    prices: [
                        { amount: undefined, perMillionTokens: undefined },
                    ],
                },
            ]);
            expect(model.costs).toEqual({ tokens: 1_000_000 });
        },
    );

    it('does not infer limits or release dates from missing, null or zero fields', () => {
        const model = mapAlibabaCatalogModel({
            model: 'fixture',
            capabilities: ['TG'],
            published_time: '0',
            model_info: { context_window: null, max_output_tokens: 0 },
        })!;
        expect(model.release_date).toBeUndefined();
        expect(model.context).toBeUndefined();
        expect(model.max_tokens).toBe(0);
        expect(model.costs).toEqual({ tokens: 1_000_000 });
    });

    it.each([
        ['qwen3.9-plus-2027-01-01', 'alibaba:qwen/qwen3.9-plus-2027-01-01'],
        ['kimi/kimi-k3', 'alibaba:kimi/kimi-k3'],
        [
            'deepseek-v4.1-flash-1017',
            'alibaba:deepseek/deepseek-v4.1-flash-1017',
        ],
        ['glm-5.3-prime', 'alibaba:zhipu/glm-5.3-prime'],
        ['decision-model-preview', 'alibaba:qwen/decision-model-preview'],
    ])(
        'gives uncurated model %s a puterId in the alibaba:<vendor>/<id> form',
        (id, puterId) => {
            const model = mapAlibabaCatalogModel({
                model: id,
                capabilities: ['TG'],
            })!;
            expect(model.puterId).toBe(puterId);
        },
    );

    it('skips a vendor-prefixed spelling of a curated model', () => {
        const model = mapAlibabaCatalogModel({
            model: 'zhipu/glm-5.2',
            capabilities: ['TG', 'Reasoning'],
            inference_metadata: {
                request_modality: ['Text'],
                response_modality: ['Text'],
            },
        });
        expect(model).toBeNull();
    });

    it.each([
        ['qwen3.6-plus-2026-04-02', 'qwen3.6-plus'],
        ['qwen-plus-latest', 'qwen-plus-2025-12-01'],
    ])(
        'lists %s once, as the priced %s, and keeps its alibaba: name routable',
        async (alias, curatedId) => {
            axiosGetMock.mockReset();
            axiosGetMock.mockResolvedValueOnce({
                data: {
                    success: true,
                    output: {
                        page_no: 1,
                        total: 1,
                        models: [
                            {
                                model: alias,
                                capabilities: ['TG', 'Reasoning'],
                                inference_metadata: {
                                    request_modality: ['Text'],
                                    response_modality: ['Text'],
                                },
                            },
                        ],
                    },
                },
            });
            const { provider } = makeProvider();
            const models = await provider.models();
            expect(models.some((model) => model.id === alias)).toBe(false);
            const curated = ALIBABA_MODELS.find(
                (model) => model.id === curatedId,
            )!;
            const listed = models.filter(
                (model) => model.puterId === curated.puterId,
            );
            expect(listed).toHaveLength(1);
            expect(listed[0].costs).toBe(curated.costs);
            // The chat driver routes by aliases, so the alibaba: spelling must
            // stay one.
            expect(listed[0].aliases).toContain(`alibaba:qwen/${alias}`);
            expect(curated.aliases).not.toContain(`alibaba:qwen/${alias}`);
        },
    );

    it.each([
        [
            'ASR',
            {
                capabilities: ['ASR'],
                inference_metadata: {
                    request_modality: ['Audio'],
                    response_modality: ['Text'],
                },
            },
        ],
        [
            'rerank',
            {
                capabilities: ['TR'],
                inference_metadata: {
                    request_modality: ['Text'],
                    response_modality: ['Text'],
                },
            },
        ],
        [
            'image generation',
            {
                capabilities: ['IG'],
                inference_metadata: {
                    request_modality: ['Text'],
                    response_modality: ['Text', 'Image'],
                },
            },
        ],
        [
            'realtime omni',
            {
                capabilities: ['Realtime-Omni'],
                inference_metadata: {
                    request_modality: ['Text', 'Image', 'Audio', 'Video'],
                    response_modality: ['Text', 'Audio'],
                },
            },
        ],
        [
            'TTS',
            {
                capabilities: ['TTS'],
                inference_metadata: {
                    request_modality: ['Audio'],
                    response_modality: ['Text'],
                },
            },
        ],
    ])('rejects %s models that cannot serve chat completions', (_kind, raw) => {
        expect(
            mapAlibabaCatalogModel({
                model: 'non-chat-fixture',
                ...(raw as AlibabaApiModel),
            }),
        ).toBeNull();
    });

    it('admits a vision model', () => {
        const model = mapAlibabaCatalogModel({
            model: 'vision-fixture',
            capabilities: ['VU'],
            inference_metadata: {
                request_modality: ['Text', 'Image'],
                response_modality: ['Text'],
            },
        })!;
        expect(model.modalities?.input).toEqual(['text', 'image']);
    });

    it('does not admit an uncurated entry without capability or modality data', () => {
        expect(mapAlibabaCatalogModel({ model: 'mystery-model' })).toBeNull();
        expect(mapAlibabaCatalogModel({ model: 'qwen-plus' })).not.toBeNull();
    });

    it('refuses inference with unverified catalog prices', async () => {
        seedPages();
        const { provider } = makeProvider();
        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'qwen-catalog-fixture',
                    messages: [],
                }),
            ),
        ).rejects.toMatchObject({ legacyCode: 'model_pricing_unavailable' });
        expect(createMock).not.toHaveBeenCalled();
        expect(recordSpy).not.toHaveBeenCalled();
    });

    it.each(['failed', 'malformed', 'empty', 'repeated'])(
        'keeps the full last-good catalog after a %s refresh page',
        async (failure) => {
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            seedPages();
            const { provider } = makeProvider();
            const good = await provider.models();
            vi.advanceTimersByTime(CATALOG_TTL_MS + 1);
            axiosGetMock.mockResolvedValueOnce({ data: page1 });
            if (failure === 'failed')
                axiosGetMock.mockRejectedValueOnce(new Error('unavailable'));
            else if (failure === 'malformed')
                axiosGetMock.mockResolvedValueOnce({
                    data: { success: false },
                });
            else if (failure === 'empty')
                axiosGetMock.mockResolvedValueOnce({
                    data: {
                        success: true,
                        output: { total: 4, page_no: 2, models: [] },
                    },
                });
            else
                axiosGetMock.mockResolvedValueOnce({
                    data: { ...page1, output: { ...page1.output, page_no: 2 } },
                });
            expect(await provider.models()).toBe(good);
            expect(await provider.models()).toBe(good);
            expect(axiosGetMock).toHaveBeenCalledTimes(4);
        },
    );
});


it('keeps previously discovered Alibaba models when a successful refresh omits them', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    axiosGetMock.mockReset();
    axiosGetMock.mockResolvedValueOnce({ data: page1 }).mockResolvedValueOnce({ data: page2 });
    const { provider } = makeProvider();
    await provider.models();
    vi.advanceTimersByTime(CATALOG_TTL_MS + 1);
    axiosGetMock.mockResolvedValueOnce({ data: { success: true, output: { total: 0, page_no: 1, models: [] } } });
    expect((await provider.models()).some(model => model.id === 'qwen-catalog-fixture')).toBe(true);
});


it.each([
    ['per token', 1, 2000], ['per thousand tokens', 1000, 2],
    ['per million tokens', 1_000_000, 0.002], ['per image', undefined, undefined],
])('normalizes Alibaba unit %s without assigning a currency', (unit, tokens, perMillionTokens) => {
    const model = mapAlibabaCatalogModel({ model: 'fixture', capabilities: ['TG'], prices: [{
        range_name: 'Default', prices: [{ type: 'input_token', price: '0.002', price_unit: unit }],
    }] })!;
    const [tier] = model.catalogPricing as import('./catalog.js').AlibabaCatalogTier[];
    expect(tier.prices[0].tokens).toBe(tokens);
    expect(tier.prices[0].perMillionTokens).toBe(perMillionTokens);
    expect(tier.prices[0].currency).toBeUndefined();
});

it.each(['100<Input<=10', '9007199254740992<Input<=9007199254740993'])('keeps invalid Alibaba range %s unresolved', range => {
    const model = mapAlibabaCatalogModel({ model: 'fixture', capabilities: ['TG'], prices: [{ range_name: range }] })!;
    const [tier] = model.catalogPricing as import('./catalog.js').AlibabaCatalogTier[];
    expect(tier.minInputTokensExclusive).toBeUndefined();
    expect(tier.maxInputTokensInclusive).toBeUndefined();
});


it('uses the official Alibaba catalog path behind a configured proxy prefix', async () => {
    axiosGetMock.mockReset();
    axiosGetMock.mockResolvedValueOnce({ data: page1 }).mockResolvedValueOnce({ data: page2 });
    const { provider } = makeProvider({ apiBaseUrl: 'https://custom.endpoint/proxy/compatible-mode/v1' });
    await provider.models();
    expect(axiosGetMock.mock.calls[0][0]).toBe('https://custom.endpoint/proxy/api/v1/models');
});
