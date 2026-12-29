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
 * Offline unit tests for OpenAiResponsesChatProvider.
 *
 * Boots a real PuterServer (in-memory sqlite + dynamo + s3 + mock
 * redis) and constructs OpenAiResponsesChatProvider directly against
 * the live wired `MeteringService`, `stores`, and `FSService`. The
 * OpenAI SDK is mocked at the module boundary; that's the real network
 * egress point. Unlike the Chat Completions sibling, the Responses API
 * uses `responses.create`, returns `output`/`output_text` shapes,
 * streams typed `response.*` events, and counts tokens as
 * `input_tokens` / `output_tokens`. The companion integration test
 * (none yet) would exercise the real OpenAI Responses endpoint.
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

import { SYSTEM_ACTOR, type Actor } from '../../../../../core/actor.js';
import { v4 as uuidv4 } from 'uuid';
import { ChatCompletionDriver } from '../../../interfaces/chat/ChatCompletionDriver.js';
import type { MeteringService } from '../../../../../services/metering/MeteringService.js';
import { PuterServer } from '../../../../../server.js';
import { setupTestServer } from '../../../../../testUtil.js';
import {
    expectedIdentifierFields,
    makeActorMatrix,
    sentIdentifierFields,
    withTestActor,
} from '../../../shared/integrationTestUtil.js';
import { AIChatStream } from '../../../interfaces/chat/utils/Streaming.js';
import { estimatePromptTokens } from '../../../interfaces/chat/utils/usageEstimate.js';
import { OPEN_AI_MODELS } from './models.js';
import { OpenAiResponsesChatProvider } from './OpenAiChatResponsesProvider.js';
import { modelLookupNames } from '../../../interfaces/chat/utils/modelRouting.js';

// ── OpenAI SDK mock ─────────────────────────────────────────────────

const { responsesCreateMock, moderationsCreateMock, openAICtor } = vi.hoisted(
    () => ({
        responsesCreateMock: vi.fn(),
        moderationsCreateMock: vi.fn(),
        openAICtor: vi.fn(),
    }),
);

vi.mock('openai', () => {
    const OpenAICtor = vi.fn().mockImplementation(function (
        this: Record<string, unknown>,
        opts: unknown,
    ) {
        openAICtor(opts);
        this.responses = { create: responsesCreateMock };
        this.moderations = { create: moderationsCreateMock };
        // Some sibling providers boot via the same SDK module — give them
        // the chat shape too even though we don't drive it here.
        this.chat = { completions: { create: vi.fn() } };
    });
    return { OpenAI: OpenAICtor, default: { OpenAI: OpenAICtor } };
});

// ── Test harness ────────────────────────────────────────────────────

let server: PuterServer;
let recordSpy: MockInstance<MeteringService['utilRecordUsageObject']>;

beforeAll(async () => {
    server = await setupTestServer();
});

afterAll(async () => {
    await server?.shutdown();
});

const makeProvider = () => {
    const provider = new OpenAiResponsesChatProvider(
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
    responsesCreateMock.mockReset();
    moderationsCreateMock.mockReset();
    openAICtor.mockReset();
    recordSpy = vi.spyOn(server.services.metering, 'utilRecordUsageObject');
});

afterEach(() => {
    vi.restoreAllMocks();
});

// ── Construction ────────────────────────────────────────────────────

describe('OpenAiResponsesChatProvider construction', () => {
    it('constructs the OpenAI SDK with the configured API key', () => {
        makeProvider();
        expect(openAICtor).toHaveBeenCalledTimes(1);
        expect(openAICtor).toHaveBeenCalledWith({

            apiKey: 'test-key',

            maxRetries: 0,

            timeout: 10 * 60 * 1000,
            fetch: expect.any(Function),

        });
    });
});

// ── Model catalog ───────────────────────────────────────────────────

describe('OpenAiResponsesChatProvider model catalog', () => {
    it('returns gpt-6-luna as the default', () => {
        const { provider } = makeProvider();
        expect(provider.getDefaultModel()).toBe('gpt-6-luna');
    });

    it.each([
        'gpt-5',
        'gpt-5-2025-08-07',
        'gpt-5-mini',
        'gpt-5-nano',
        'gpt-5-pro',
        'o1',
        'o3',
        'o3-2025-04-16',
        'o3-mini',
        'o4-mini',
        'gpt-4.1-nano',
    ])('no longer lists the deprecated %s', (id) => {
        const { provider } = makeProvider();
        const ids = provider
            .models({ no_restrictions: true })
            .flatMap((m) => [m.id, ...(m.aliases ?? [])]);
        expect(ids).not.toContain(id);
        expect(ids).not.toContain(`openai/${id}`);
    });

    it('exposes GPT-6 Astra with its API metadata and pricing', () => {
        const { provider } = makeProvider();
        const astra = provider.models().find((m) => m.id === 'gpt-6-astra');

        expect(astra).toMatchObject({
            puterId: 'openai:openai/gpt-6-astra',
            modalities: { input: ['text', 'image'], output: ['text'] },
            knowledge: '2026-04-30',
            release_date: '2026-09-04',
            aliases: ['openai/gpt-6-astra'],
            costs_currency: 'usd-cents',
            costs: {
                tokens: 1_000_000,
                prompt_tokens: 1000,
                cached_tokens: 100,
                completion_tokens: 5000,
            },
            context: 1_050_000,
            max_tokens: 128_000,
            responses_api: true,
        });
        expect(astra).not.toHaveProperty('responses_api_only');
    });

    it('models() exposes Responses-only and dual-API entries', () => {
        const { provider } = makeProvider();
        const ids = provider.models().map((m: { id: string }) => m.id);
        expect(ids).toContain('gpt-5.6-sol');
        expect(ids).toContain('gpt-6-astra');
        expect(ids).not.toContain('gpt-5.2-2025-12-11');
    });

    it.each([
        ['gpt-6.1-terra', '2026-06-01', '2026-10-26', 100, 5, 500],
        ['gpt-6.1-sol', '2026-04-30', '2026-09-29', 200, 10, 1000],
        ['gpt-6-sol', '2026-04-20', '2026-09-22', 200, 20, 1000],
        ['gpt-6-luna', '2026-05-18', '2026-09-22', 10, 1, 50],
    ])(
        'exposes %s with current pricing and limits',
        (id, knowledge, releaseDate, input, cached, output) => {
            const { provider } = makeProvider();
            expect(
                provider.models().find((model) => model.id === id),
            ).toMatchObject({
                puterId: `openai:openai/${id}`,
                aliases: [`openai/${id}`],
                knowledge,
                release_date: releaseDate,
                modalities: { input: ['text', 'image'], output: ['text'] },
                costs_currency: 'usd-cents',
                costs: {
                    tokens: 1_000_000,
                    prompt_tokens: input,
                    cached_tokens: cached,
                    cache_write_tokens: input * 1.25,
                    cache_write_12h_tokens: input * 2.5,
                    completion_tokens: output,
                },
                context: 1_050_000,
                max_tokens: 128_000,
                responses_api: true,
            });
            expect(modelLookupNames(provider.models())).toEqual(
                expect.arrayContaining([id, `openai/${id}`]),
            );
        },
    );

    it('models({ no_restrictions: true }) returns the entire catalog (used by complete())', () => {
        const { provider } = makeProvider();
        const ids = provider
            .models({ no_restrictions: true })
            .map((m: { id: string }) => m.id);
        // Both responses-only AND chat-only ids should be present.
        expect(ids).toContain('gpt-5.6-sol');
        expect(ids).toContain('gpt-5.2-2025-12-11');
    });

    it('list() flattens canonical ids and aliases for Responses models', () => {
        const { provider } = makeProvider();
        const ids = modelLookupNames(provider.models());
        expect(ids).toContain('gpt-5.6-sol');
        expect(ids).toContain('openai/gpt-5.6-sol');
        expect(ids).toContain('gpt-6-astra');
        expect(ids).toContain('openai/gpt-6-astra');
    });
});

// ── Argument validation ─────────────────────────────────────────────

describe('OpenAiResponsesChatProvider.complete argument validation', () => {
    it('throws 400 when messages is not an array', async () => {
        const { provider } = makeProvider();
        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'gpt-5.6-sol',
                    messages: 'hello' as unknown as never,
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });

        expect(responsesCreateMock).not.toHaveBeenCalled();
    });
});

// ── Request shape ───────────────────────────────────────────────────

describe('OpenAiResponsesChatProvider.complete request shape', () => {
    const baseResponse = {
        output: [],
        output_text: 'hi',
        usage: { input_tokens: 1, output_tokens: 1 },
    };

    it('forwards model + input messages and renames max_tokens to max_output_tokens', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.6-sol',
                messages: [{ role: 'user', content: 'hello' }],
                max_tokens: 256,
                temperature: 0.4,
            }),
        );

        const [args] = responsesCreateMock.mock.calls[0]!;
        expect(args.model).toBe('gpt-5.6-sol');
        // Responses API takes `input`, not `messages`.
        expect(args.input).toEqual([{ role: 'user', content: 'hello' }]);
        expect(args.max_output_tokens).toBe(256);
        expect(args).not.toHaveProperty('temperature');
    });

    it.each([
        'gpt-5.6-sol',
        'gpt-5.6-terra',
        'gpt-5.6-luna',
        'gpt-6-sol',
        'gpt-6-luna',
        'gpt-6-astra',
        'gpt-6.1-sol',
        'gpt-6.2-sol',
        'gpt-6.2-astra',
        'gpt-6.1-terra',
        'gpt-5.6',
        'openai/gpt-5.6',
        'openai/gpt-5.6-luna',
        'openai/gpt-6-astra',
        undefined,
        'unknown-model',
    ])(
        'completes with unsupported sampling options omitted for %s',
        async (model) => {
            const { provider } = makeProvider();
            responsesCreateMock.mockImplementationOnce(async (args) => {
                expect(args).not.toHaveProperty('temperature');
                expect(args).not.toHaveProperty('top_p');
                expect(args.include).toEqual(['file_search_call.results']);
                return baseResponse;
            });

            const result = await withTestActor(() =>
                provider.complete({
                    model,
                    messages: [{ role: 'user', content: 'hello' }],
                    temperature: 0,
                    top_p: 0.9,
                    include: [
                        'message.output_text.logprobs',
                        'file_search_call.results',
                    ],
                }),
            );
            expect(result.message?.content).toBe('hi');
            expect(responsesCreateMock).toHaveBeenCalledTimes(1);
            expect(recordSpy).toHaveBeenCalledTimes(1);
        },
    );

    it.each(['gpt-5.6-luna', 'gpt-6-luna', 'gpt-6.1-terra'])(
        'preserves sampling with reasoning disabled for %s',
        async (model) => {
            const { provider } = makeProvider();
            responsesCreateMock.mockResolvedValue(baseResponse);
            for (const controls of [
                { reasoning: { effort: 'none' } },
                { reasoning: { effort: 'high' }, reasoning_effort: 'none' },
            ]) {
                await withTestActor(() =>
                    provider.complete({
                        model: `openai/${model}`,
                        messages: [{ role: 'user', content: 'hello' }],
                        temperature: 0,
                        top_p: 0,
                        include: ['message.output_text.logprobs'],
                        ...controls,
                    } as never),
                );
                expect(responsesCreateMock.mock.lastCall![0]).toMatchObject({
                    reasoning: { effort: 'none' },
                    temperature: 0,
                    top_p: 0,
                    include: ['message.output_text.logprobs'],
                });
            }
        },
    );

    it('omits sampling when flat reasoning overrides nested none', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce(baseResponse);
        await withTestActor(() =>
            provider.complete({
                model: 'gpt-6-luna',
                messages: [{ role: 'user', content: 'hello' }],
                reasoning: { effort: 'none' },
                reasoning_effort: 'high',
                temperature: 0.4,
                top_p: 0.9,
            } as never),
        );
        const [args] = responsesCreateMock.mock.lastCall!;
        expect(args.reasoning).toEqual({ effort: 'high' });
        expect(args).not.toHaveProperty('temperature');
        expect(args).not.toHaveProperty('top_p');
    });

    it.each([
        {
            model: 'gpt-6-luna',
            requestedEffort: 'minimal',
            sentEffort: 'none',
            sampling: true,
        },
        {
            model: 'gpt-6-astra',
            requestedEffort: 'none',
            sentEffort: 'low',
            sampling: false,
        },
    ] as const)(
        'filters sampling using the clamped effort for $model',
        async ({ model, requestedEffort, sentEffort, sampling }) => {
            const { provider } = makeProvider();
            responsesCreateMock.mockResolvedValueOnce(baseResponse);
            await withTestActor(() =>
                provider.complete({
                    model,
                    messages: [{ role: 'user', content: 'hello' }],
                    reasoning_effort: requestedEffort,
                    temperature: 0.4,
                    top_p: 0.9,
                }),
            );
            const [args] = responsesCreateMock.mock.lastCall!;
            expect(args.reasoning).toEqual({ effort: sentEffort });
            if (sampling) {
                expect(args).toMatchObject({ temperature: 0.4, top_p: 0.9 });
            } else {
                expect(args).not.toHaveProperty('temperature');
                expect(args).not.toHaveProperty('top_p');
            }
        },
    );

    it('preserves sampling for models without a restriction', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce(baseResponse);
        await withTestActor(() =>
            provider.complete({
                model: 'gpt-4.1',
                messages: [{ role: 'user', content: 'hello' }],
                temperature: 0,
                top_p: 0,
            }),
        );
        expect(responsesCreateMock.mock.lastCall![0]).toMatchObject({
            temperature: 0,
            top_p: 0,
        });
    });

    it('sends the actor uuid and effective app uid as user/safety_identifier', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValue(baseResponse);

        for (const actor of makeActorMatrix()) {
            await withTestActor(
                () =>
                    provider.complete({
                        model: 'gpt-5.6-sol',
                        messages: [{ role: 'user', content: 'hello' }],
                    }),
                actor,
            );
        }

        const fields = ['user', 'safety_identifier', 'prompt_cache_key'];
        expect(
            sentIdentifierFields(responsesCreateMock.mock.calls, fields),
        ).toEqual(expectedIdentifierFields(fields));
    });

    it('unravels function tools into the flat Responses API shape', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.6-sol',
                messages: [{ role: 'user', content: 'hi' }],
                tools: [
                    {
                        type: 'function',
                        function: {
                            name: 'lookup',
                            parameters: {
                                type: 'object',
                                properties: { q: { type: 'string' } },
                            },
                        },
                    },
                ] as never,
            }),
        );

        const [args] = responsesCreateMock.mock.calls[0]!;
        // Chat-style { type: 'function', function: { name, parameters } }
        // becomes { type: 'function', name, parameters } at the top level.
        expect(args.tools).toEqual([
            {
                type: 'function',
                name: 'lookup',
                parameters: {
                    type: 'object',
                    properties: { q: { type: 'string' } },
                },
            },
        ]);
    });

    it('passes through Responses-only knobs (tool_choice, parallel_tool_calls, include, store, top_p, truncation, etc.)', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.6-sol',
                messages: [{ role: 'user', content: 'hi' }],
                tools: [
                    {
                        type: 'function',
                        function: { name: 'lookup', parameters: {} },
                    },
                ],
                tool_choice: { type: 'auto' },
                parallel_tool_calls: false,
                include: ['file_search_call.results'],
                store: true,
                top_p: 0.9,
                truncation: 'auto',
                service_tier: 'default',
            } as never),
        );

        const [args] = responsesCreateMock.mock.calls[0]!;
        expect(args.tool_choice).toBe('auto');
        expect(args.parallel_tool_calls).toBe(false);
        expect(args.include).toEqual(['file_search_call.results']);
        expect(args.store).toBe(true);
        expect(args).not.toHaveProperty('top_p');
        expect(args.truncation).toBe('auto');
        expect(args.service_tier).toBe('default');
    });

    it.each([
        ['previous_response_id', 'resp_1'],
        ['conversation', 'conv_1'],
        ['prompt', { id: 'pmpt_1' }],
        ['background', true],
    ])('rejects %s (OpenAI-held state) without calling upstream', async (field, value) => {
        const { provider } = makeProvider();
        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'gpt-5.6-sol',
                    messages: [{ role: 'user', content: 'hi' }],
                    [field]: value,
                } as never),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(responsesCreateMock).not.toHaveBeenCalled();
    });

    it('maps reasoning_effort/verbosity to nested options for gpt-5, drops them for non-reasoning models', async () => {
        const { provider } = makeProvider();

        // gpt-5.2-pro: a reasoning-capable model → gets the nested controls,
        // same shape as gpt-6.
        responsesCreateMock.mockResolvedValueOnce(baseResponse);
        await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.2-pro-2025-12-11',
                messages: [{ role: 'user', content: 'hi' }],
                reasoning_effort: 'high',
                verbosity: 'high',
            } as never),
        );
        const [gpt5Args] = responsesCreateMock.mock.calls[0]!;
        expect(gpt5Args.reasoning).toEqual({ effort: 'high' });
        expect(gpt5Args.text).toEqual({ verbosity: 'high' });
        expect(gpt5Args).not.toHaveProperty('reasoning_effort');
        expect(gpt5Args).not.toHaveProperty('verbosity');

        // gpt-4.1: not a reasoning model → neither shape is sent, since the
        // Responses API 400s on an unsupported reasoning/verbosity control.
        responsesCreateMock.mockResolvedValueOnce(baseResponse);
        await withTestActor(() =>
            provider.complete({
                model: 'gpt-4.1',
                messages: [{ role: 'user', content: 'hi' }],
                reasoning_effort: 'medium',
                verbosity: 'low',
            } as never),
        );
        const [gpt41Args] = responsesCreateMock.mock.calls[1]!;
        expect(gpt41Args).not.toHaveProperty('reasoning');
        expect(gpt41Args).not.toHaveProperty('reasoning_effort');
        expect(gpt41Args).not.toHaveProperty('text');
        expect(gpt41Args).not.toHaveProperty('verbosity');
    });

    it.each([
        'gpt-6-astra',
        'gpt-6.1-sol',
        'gpt-6.2-sol',
        'gpt-6.2-astra',
        'gpt-6.1-terra',
        'gpt-6-sol',
        'gpt-6-luna',
    ])(
        'maps flat controls to Responses options for %s aliases',
        async (model) => {
            const { provider } = makeProvider();
            responsesCreateMock.mockResolvedValueOnce(baseResponse);
            await withTestActor(() =>
                provider.complete({
                    model: `openai/${model}`,
                    messages: [{ role: 'user', content: 'hi' }],
                    reasoning_effort: 'high',
                    verbosity: 'low',
                }),
            );
            const [args] = responsesCreateMock.mock.calls[0]!;
            expect(args.model).toBe(model);
            expect(args.reasoning).toEqual({ effort: 'high' });
            expect(args.text).toEqual({ verbosity: 'low' });
            expect(args).not.toHaveProperty('reasoning_effort');
            expect(args).not.toHaveProperty('verbosity');
            expect(recordSpy.mock.calls[0]![2]).toBe(`openai:${model}`);
        },
    );

    it('drops verbosity but keeps the clamped reasoning effort for a -codex model', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce(baseResponse);
        await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.3-codex',
                messages: [{ role: 'user', content: 'hi' }],
                reasoning_effort: 'high',
                verbosity: 'high',
            } as never),
        );
        const [args] = responsesCreateMock.mock.calls[0]!;
        expect(args.reasoning).toEqual({ effort: 'high' });
        expect(args).not.toHaveProperty('text');
    });

    it('preserves nested GPT-6 controls and gives flat options precedence', async () => {
        const { provider } = makeProvider();
        const reasoning = { effort: 'medium', summary: 'auto' };
        const text = { verbosity: 'high', format: { type: 'text' } };
        for (const flat of [false, true]) {
            responsesCreateMock.mockResolvedValueOnce(baseResponse);
            await withTestActor(() =>
                provider.complete({
                    model: 'gpt-6-sol',
                    messages: [{ role: 'user', content: 'hi' }],
                    reasoning,
                    text,
                    ...(flat
                        ? { reasoning_effort: 'low', verbosity: 'low' }
                        : {}),
                } as never),
            );
            const [args] = responsesCreateMock.mock.lastCall!;
            expect(args.reasoning).toEqual({
                ...reasoning,
                effort: flat ? 'low' : 'medium',
            });
            expect(args.text).toEqual({
                ...text,
                verbosity: flat ? 'low' : 'high',
            });
        }
    });
});

// ── Model resolution ────────────────────────────────────────────────

describe('OpenAiResponsesChatProvider model resolution', () => {
    const baseResponse = {
        output: [],
        output_text: 'ok',
        usage: { input_tokens: 1, output_tokens: 1 },
    };

    it('resolves the namespaced GPT-6 Astra alias', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'openai/gpt-6-astra',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        expect(responsesCreateMock.mock.calls[0]![0].model).toBe(
            'gpt-6-astra',
        );
        expect(recordSpy).toHaveBeenCalledWith(
            expect.any(Object),
            expect.anything(),
            'openai:gpt-6-astra',
            expect.any(Object),
        );
    });

    it('resolves an alias to its canonical id (across the entire model catalog)', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                // openai/gpt-5.6-sol is an alias of gpt-5.6-sol.
                model: 'openai/gpt-5.6-sol',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        expect(responsesCreateMock.mock.calls[0]![0].model).toBe('gpt-5.6-sol');
        expect(recordSpy).toHaveBeenCalledWith(
            expect.any(Object),
            expect.anything(),
            'openai:gpt-5.6-sol',
            expect.any(Object),
        );
    });

    it('resolves a bare undated alias (gpt-5.2) to its canonical snapshot id', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.2',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        // `gpt-5.2` is an alias of gpt-5.2-2025-12-11 in the catalog.
        expect(responsesCreateMock.mock.calls[0]![0].model).toBe(
            'gpt-5.2-2025-12-11',
        );
        expect(recordSpy).toHaveBeenCalledWith(
            expect.any(Object),
            expect.anything(),
            'openai:gpt-5.2-2025-12-11',
            expect.any(Object),
        );
    });
});

// ── Non-stream completion ───────────────────────────────────────────

describe('OpenAiResponsesChatProvider.complete non-stream output', () => {
    it('returns output_text as message.content and meters input/output token costs with cached split', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce({
            output: [{ role: 'assistant' }],
            output_text: 'hi there',
            usage: {
                input_tokens: 100,
                output_tokens: 50,
                input_tokens_details: { cached_tokens: 10 },
            },
        });

        const result = await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.6-sol',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        // Responses API surfaces text via output_text — the helper
        // re-shapes it into the OpenAI Chat-style message.
        expect(result).toMatchObject({
            message: { content: 'hi there', role: 'assistant' },
            finish_reason: 'stop',
        });
        // The Responses provider's calculator subtracts cached_tokens from
        // input_tokens (matches Chat Completions semantics).
        expect((result as { usage: unknown }).usage).toEqual({
            prompt_tokens: 90,
            completion_tokens: 50,
            cached_tokens: 10,
        });

        expect(recordSpy).toHaveBeenCalledTimes(1);
        const [usage, actor, prefix, overrides] = recordSpy.mock.calls[0]!;
        expect(actor).toBe(SYSTEM_ACTOR);
        expect(prefix).toBe('openai:gpt-5.6-sol');
        expect(usage).toEqual({
            prompt_tokens: 90,
            completion_tokens: 50,
            cached_tokens: 10,
        });
        expect(overrides).toEqual({
            prompt_tokens: 90 * 500,
            completion_tokens: 50 * 3000,
            cached_tokens: 10 * 50,
        });
    });

    it('splits cache writes out of input and bills them at 1.25x input', async () => {
        const luna = OPEN_AI_MODELS.find((m) => m.id === 'gpt-6-luna')!;
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce({
            output: [{ role: 'assistant' }],
            output_text: 'hi',
            usage: {
                input_tokens: 5000,
                output_tokens: 20,
                input_tokens_details: {
                    cached_tokens: 1000,
                    cache_write_tokens: 3000,
                },
            },
        });

        const result = await withTestActor(() =>
            provider.complete({
                model: 'gpt-6-luna',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage).toEqual({
            prompt_tokens: 1000,
            completion_tokens: 20,
            cached_tokens: 1000,
            cache_write_tokens: 3000,
        });
        expect(luna.costs.cache_write_tokens).toBe(
            Number(luna.costs.prompt_tokens) * 1.25,
        );
        expect(overrides).toEqual({
            prompt_tokens: 1000 * Number(luna.costs.prompt_tokens),
            completion_tokens: 20 * Number(luna.costs.completion_tokens),
            cached_tokens: 1000 * Number(luna.costs.cached_tokens),
            cache_write_tokens: 3000 * Number(luna.costs.cache_write_tokens),
        });
        // Writes without a per-lifetime breakdown are OpenAI's default 30m
        // entries, and the neutral breakdown says so.
        expect((result as { usageDetails: unknown }).usageDetails).toEqual({
            inputTokens: 1000,
            outputTokens: 20,
            cacheReadTokens: 1000,
            cacheWrite30mTokens: 3000,
        });
    });

    it('bills 12h cache writes at 2.5x input and the other writes at 1.25x', async () => {
        const luna = OPEN_AI_MODELS.find((m) => m.id === 'gpt-6-luna')!;
        const { provider } = makeProvider();
        // One request can write both lifetimes: an explicit 12h breakpoint
        // plus the implicit 30m one OpenAI adds at the end of the prompt.
        responsesCreateMock.mockResolvedValueOnce({
            output: [{ role: 'assistant' }],
            output_text: 'ok',
            usage: {
                input_tokens: 6026,
                output_tokens: 5,
                input_tokens_details: {
                    cached_tokens: 0,
                    cache_write_tokens: 6023,
                    cache_write_tokens_details: {
                        ttl_12h_tokens: 6012,
                        ttl_30m_tokens: 11,
                    },
                },
            },
        });

        const result = await withTestActor(() =>
            provider.complete({
                model: 'gpt-6-luna',
                messages: [{ role: 'user', content: 'hi' }],
                prompt_cache_options: { ttl: '12h' },
            }),
        );

        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage).toEqual({
            prompt_tokens: 3,
            completion_tokens: 5,
            cached_tokens: 0,
            cache_write_tokens: 11,
            cache_write_12h_tokens: 6012,
        });
        expect(luna.costs.cache_write_12h_tokens).toBe(
            Number(luna.costs.prompt_tokens) * 2.5,
        );
        expect(overrides).toEqual({
            prompt_tokens: 3 * Number(luna.costs.prompt_tokens),
            completion_tokens: 5 * Number(luna.costs.completion_tokens),
            cached_tokens: 0,
            cache_write_tokens: 11 * Number(luna.costs.cache_write_tokens),
            cache_write_12h_tokens:
                6012 * Number(luna.costs.cache_write_12h_tokens),
        });
        expect((result as { usageDetails: unknown }).usageDetails).toEqual({
            inputTokens: 3,
            outputTokens: 5,
            cacheWrite30mTokens: 11,
            cacheWrite12hTokens: 6012,
        });
    });

    it('forwards prompt_cache_options and the wire spelling of prompt_cache_retention', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce({
            output: [{ role: 'assistant' }],
            output_text: 'ok',
            usage: { input_tokens: 1, output_tokens: 1 },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'gpt-6-luna',
                messages: [{ role: 'user', content: 'hi' }],
                prompt_cache_retention: 'in-memory',
                prompt_cache_options: {
                    mode: 'explicit',
                    ttl: '12h',
                    comparison_response_id: 'resp_1',
                } as never,
            }),
        );

        const [args] = responsesCreateMock.mock.calls[0]!;
        expect(args.prompt_cache_retention).toBe('in_memory');
        expect(args.prompt_cache_options).toEqual({
            mode: 'explicit',
            ttl: '12h',
        });
    });

    it('rejects a cache lifetime OpenAI does not offer before calling upstream', async () => {
        const { provider } = makeProvider();

        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'gpt-6-luna',
                    messages: [{ role: 'user', content: 'hi' }],
                    prompt_cache_options: { ttl: '2h' } as never,
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(responsesCreateMock).not.toHaveBeenCalled();
    });

    it.each([
        ['gpt-6-sol', 119],
        ['gpt-6.1-terra', 59],
    ] as const)(
        'bills %s at long-context rates past 272K input tokens',
        async (modelId, total) => {
            const model = OPEN_AI_MODELS.find((m) => m.id === modelId)!;
            const { provider } = makeProvider();
            responsesCreateMock.mockResolvedValueOnce({
                output: [{ role: 'assistant' }],
                output_text: 'hi',
                usage: {
                    input_tokens: 300_000,
                    output_tokens: 10_000,
                    input_tokens_details: {
                        cached_tokens: 50_000,
                        cache_write_tokens: 20_000,
                    },
                },
            });

            await withTestActor(() =>
                provider.complete({
                    model: modelId,
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            );

            const [, , , overrides] = recordSpy.mock.calls[0]!;
            expect(overrides).toEqual({
                prompt_tokens: 230_000 * Number(model.costs.prompt_tokens) * 2,
                cached_tokens: 50_000 * Number(model.costs.cached_tokens) * 2,
                cache_write_tokens:
                    20_000 * Number(model.costs.cache_write_tokens) * 2,
                completion_tokens:
                    10_000 * Number(model.costs.completion_tokens) * 1.5,
            });
            const totalCents =
                Object.values(overrides as Record<string, number>).reduce(
                    (a, b) => a + b,
                    0,
                ) / 1_000_000;
            expect(totalCents).toBeCloseTo(total);
        },
    );

    it.each([
        [200_000, 0, 10_000, 30, 180, 780_000_000],
        [272_000, 0, 10_000, 30, 180, 996_000_000],
        [272_001, 0, 10_000, 60, 270, 1_902_006_000],
        [300_000, 0, 10_000, 60, 270, 2_070_000_000],
        [300_000, 100_000, 10_000, 60, 270, 2_070_000_000],
        [900_000, 0, 50_000, 60, 270, 6_750_000_000],
    ] as const)(
        'bills gpt-5.5-pro for %i input tokens (%i cached) and %i output tokens at %i/%i USD per 1M',
        async (
            inputTokens,
            cachedTokens,
            outputTokens,
            inputUsd,
            outputUsd,
            total,
        ) => {
            const { provider } = makeProvider();
            responsesCreateMock.mockResolvedValueOnce({
                service_tier: 'default',
                output: [{ role: 'assistant' }],
                output_text: 'hi',
                usage: {
                    input_tokens: inputTokens,
                    input_tokens_details: { cached_tokens: cachedTokens },
                    output_tokens: outputTokens,
                    output_tokens_details: {
                        reasoning_tokens: outputTokens - 200,
                    },
                    total_tokens: inputTokens + outputTokens,
                },
            });

            await withTestActor(() =>
                provider.complete({
                    model: 'gpt-5.5-pro',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            );

            const [, , prefix, overrides] = recordSpy.mock.calls[0]!;
            expect(prefix).toBe('openai:gpt-5.5-pro-2026-04-23');
            expect(overrides).toEqual({
                prompt_tokens: (inputTokens - cachedTokens) * inputUsd * 100,
                cached_tokens: cachedTokens * inputUsd * 100,
                completion_tokens: outputTokens * outputUsd * 100,
            });
            expect(
                Object.values(overrides as Record<string, number>).reduce(
                    (a, b) => a + b,
                    0,
                ),
            ).toBe(total);
        },
    );

    it('bills cached tokens at the input rate when the model prices no cache read', async () => {
        // gpt-5.4-pro is responses-API-only and its catalogue entry has no
        // cached_tokens rate. Cached tokens are subtracted out of the input
        // count, so pricing them at zero bills them nowhere.
        const pro = OPEN_AI_MODELS.find((m) => m.id === 'gpt-5.4-pro')!;
        expect(pro.costs.cached_tokens).toBeUndefined();

        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce({
            output: [{ role: 'assistant' }],
            output_text: 'cached',
            usage: {
                input_tokens: 7761,
                output_tokens: 20,
                input_tokens_details: { cached_tokens: 7680 },
            },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.4-pro',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        const [, , , overrides] = recordSpy.mock.calls[0]!;
        const inputRate = Number(pro.costs.prompt_tokens);
        expect(overrides).toEqual({
            prompt_tokens: (7761 - 7680) * inputRate,
            completion_tokens: 20 * Number(pro.costs.completion_tokens),
            cached_tokens: 7680 * inputRate,
        });
        expect(
            (overrides as Record<string, number>).cached_tokens,
        ).toBeGreaterThan(0);
    });

    it('shapes function_call output items into OpenAI tool_calls on the response', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce({
            output: [
                {
                    type: 'function_call',
                    id: 'fc_internal',
                    call_id: 'call_1',
                    name: 'lookup',
                    arguments: '{"q":"puter"}',
                },
            ],
            // Empty output_text alongside a tool call must NOT trigger the
            // empty-response error — only when there are also no tool calls.
            output_text: '',
            usage: { input_tokens: 1, output_tokens: 1 },
        });

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.6-sol',
                messages: [{ role: 'user', content: 'do a tool call' }],
            }),
        )) as { message: { tool_calls?: unknown[] } };

        expect(result.message.tool_calls).toEqual([
            {
                id: 'call_1',
                type: 'function',
                function: { name: 'lookup', arguments: '{"q":"puter"}' },
                canonical_id: 'fc_internal',
            },
        ]);
    });

    it('throws 400 when output_text is empty AND no tool calls were produced', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce({
            output: [],
            output_text: '   ',
            usage: { input_tokens: 1, output_tokens: 0 },
        });

        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'gpt-5.6-sol',
                    messages: [{ role: 'user', content: 'silence' }],
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });
});

// ── Streaming deltas ────────────────────────────────────────────────

describe('OpenAiResponsesChatProvider.complete streaming', () => {
    it('streams response.output_text.delta as text events and meters usage from response.completed', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockReturnValueOnce(
            asAsyncIterable([
                { type: 'response.output_text.delta', delta: 'hel' },
                { type: 'response.output_text.delta', delta: 'lo' },
                {
                    type: 'response.completed',
                    response: {
                        usage: {
                            input_tokens: 4,
                            output_tokens: 2,
                            input_tokens_details: { cached_tokens: 1 },
                        },
                    },
                },
            ]),
        );

        const result = await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.6-sol',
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

        // Final usage event reflects metered shape with cached split.
        const usageEvent = events.find((e) => e.type === 'usage');
        expect(usageEvent?.usage).toEqual({
            prompt_tokens: 3,
            completion_tokens: 2,
            cached_tokens: 1,
        });

        expect(recordSpy).toHaveBeenCalledTimes(1);
        const [, , prefix, overrides] = recordSpy.mock.calls[0]!;
        expect(prefix).toBe('openai:gpt-5.6-sol');
        expect(overrides).toEqual({
            prompt_tokens: 3 * 500,
            completion_tokens: 2 * 3000,
            cached_tokens: 1 * 50,
        });
    });

    it('labels streamed cache writes by lifetime on the final usage chunk', async () => {
        const luna = OPEN_AI_MODELS.find((m) => m.id === 'gpt-6-luna')!;
        const { provider } = makeProvider();
        responsesCreateMock.mockReturnValueOnce(
            asAsyncIterable([
                { type: 'response.output_text.delta', delta: 'ok' },
                {
                    type: 'response.completed',
                    response: {
                        usage: {
                            input_tokens: 6026,
                            output_tokens: 5,
                            input_tokens_details: {
                                cached_tokens: 0,
                                cache_write_tokens: 6023,
                                cache_write_tokens_details: {
                                    ttl_12h_tokens: 6012,
                                    ttl_30m_tokens: 11,
                                },
                            },
                        },
                    },
                },
            ]),
        );

        const result = await withTestActor(() =>
            provider.complete({
                model: 'gpt-6-luna',
                messages: [{ role: 'user', content: 'say ok' }],
                stream: true,
                prompt_cache_options: { ttl: '12h' },
            }),
        );
        const harness = makeCapturingChatStream();
        await (
            result as {
                init_chat_stream: (p: { chatStream: unknown }) => Promise<void>;
            }
        ).init_chat_stream({ chatStream: harness.chatStream });

        const usageEvent = harness.events().find((e) => e.type === 'usage');
        expect(usageEvent?.usage).toEqual({
            prompt_tokens: 3,
            completion_tokens: 5,
            cached_tokens: 0,
            cache_write_tokens: 11,
            cache_write_12h_tokens: 6012,
        });
        expect(usageEvent?.usageDetails).toEqual({
            inputTokens: 3,
            outputTokens: 5,
            cacheWrite30mTokens: 11,
            cacheWrite12hTokens: 6012,
        });
        const [, , , overrides] = recordSpy.mock.calls[0]!;
        expect(overrides).toMatchObject({
            cache_write_tokens: 11 * Number(luna.costs.cache_write_tokens),
            cache_write_12h_tokens:
                6012 * Number(luna.costs.cache_write_12h_tokens),
        });
    });

    it('emits a tool_use block when response.output_item.done arrives with a function_call', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockReturnValueOnce(
            asAsyncIterable([
                {
                    type: 'response.output_item.done',
                    item: {
                        type: 'function_call',
                        id: 'fc_internal',
                        call_id: 'call_1',
                        name: 'lookup',
                        arguments: '{"q":"puter"}',
                    },
                },
                {
                    type: 'response.completed',
                    response: {
                        usage: { input_tokens: 1, output_tokens: 1 },
                    },
                },
            ]),
        );

        const result = await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.6-sol',
                messages: [{ role: 'user', content: 'tool call' }],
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

// ── Moderation ──────────────────────────────────────────────────────

describe('OpenAiResponsesChatProvider.checkModeration', () => {
    it('flags content when any category score exceeds 0.8', async () => {
        const { provider } = makeProvider();
        moderationsCreateMock.mockResolvedValueOnce({
            results: [
                { category_scores: { violence: 0.9, hate: 0.1 } },
            ],
        });

        const result = await provider.checkModeration('something risky');
        // The driver can't fall back from a moderation check, so it keeps
        // the SDK retries the completion clients turn off.
        expect(moderationsCreateMock).toHaveBeenCalledWith(
            { model: 'omni-moderation-latest', input: 'something risky' },
            { maxRetries: 2 },
        );
        expect(result.flagged).toBe(true);
    });

    it('does NOT flag when all category scores are at/under 0.8', async () => {
        const { provider } = makeProvider();
        moderationsCreateMock.mockResolvedValueOnce({
            results: [
                { category_scores: { violence: 0.8, hate: 0.5 } },
            ],
        });

        const result = await provider.checkModeration('borderline');
        expect(result.flagged).toBe(false);
    });
});

// -- Web search metering -----------------------------------------

describe('OpenAiResponsesChatProvider web_search metering', () => {
    it('requestPricing sizes a hold for one call at $10/1k calls — OpenAI meters every call at settlement', () => {
        const { provider } = makeProvider();
        const model = OPEN_AI_MODELS.find((m) => m.id === 'gpt-5.6-sol')!;
        const pricing = provider.requestPricing!(
            {
                model: model.id,
                messages: [],
                tools: [{ type: 'web_search' }],
            } as never,
            model,
            { promptTokenEstimate: 0 },
        );
        expect(pricing.extraCost).toBe(1_000_000);
    });

    it('requestPricing sizes a one-call web_search_preview hold at $25/1k on a non-reasoning model', () => {
        const { provider } = makeProvider();
        const model = OPEN_AI_MODELS.find((m) => m.id === 'gpt-4o')!;
        const pricing = provider.requestPricing!(
            {
                model: model.id,
                messages: [],
                tools: [{ type: 'web_search_preview' }],
            } as never,
            model,
            { promptTokenEstimate: 0 },
        );
        expect(pricing.extraCost).toBe(2_500_000);
    });

    it('requestPricing returns no extra cost without a web-search tool', () => {
        const { provider } = makeProvider();
        const model = OPEN_AI_MODELS.find((m) => m.id === 'gpt-5.6-sol')!;
        expect(
            provider.requestPricing!(
                { model: model.id, messages: [] } as never,
                model,
                { promptTokenEstimate: 0 },
            ),
        ).toEqual({});
    });

    it('meters web_search_call output items on the non-stream path', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce({
            output: [
                { type: 'web_search_call', id: 'ws_1', status: 'completed' },
                { type: 'web_search_call', id: 'ws_2', status: 'completed' },
                { role: 'assistant', type: 'message' },
            ],
            output_text: 'found it',
            usage: { input_tokens: 10, output_tokens: 5 },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.6-sol',
                messages: [{ role: 'user', content: 'search' }],
                tools: [{ type: 'web_search' }],
            }),
        );

        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage.web_search_calls).toBe(2);
        expect(overrides.web_search_calls).toBe(2 * 1_000_000);
    });

    it('meters web_search_call output items on the stream path', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockReturnValueOnce(
            asAsyncIterable([
                {
                    type: 'response.output_item.done',
                    item: { type: 'web_search_call', id: 'ws_1' },
                },
                { type: 'response.output_text.delta', delta: 'hi' },
                {
                    type: 'response.completed',
                    response: { usage: { input_tokens: 10, output_tokens: 5 } },
                },
            ]),
        );

        const result = await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.6-sol',
                messages: [{ role: 'user', content: 'search' }],
                tools: [{ type: 'web_search' }],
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
        expect(usage.web_search_calls).toBe(1);
        expect(overrides.web_search_calls).toBe(1 * 1_000_000);
    });

    it('carries the web-search cost into usageCosts, so the wire usd_cents reflects it (non-stream)', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce({
            output: [
                { type: 'web_search_call', id: 'ws_1', status: 'completed' },
                { role: 'assistant', type: 'message' },
            ],
            output_text: 'found it',
            usage: { input_tokens: 10, output_tokens: 5 },
        });

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.6-sol',
                messages: [{ role: 'user', content: 'search' }],
                tools: [{ type: 'web_search' }],
            }),
        )) as { usageCosts?: Record<string, number> };

        // 1,000,000 µ¢ = exactly 1 cent.
        expect(result.usageCosts?.web_search_calls).toBe(1_000_000);
    });

    it('carries the web-search cost into chatStream.usageCosts on the stream path', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockReturnValueOnce(
            asAsyncIterable([
                {
                    type: 'response.output_item.done',
                    item: { type: 'web_search_call', id: 'ws_1' },
                },
                { type: 'response.output_text.delta', delta: 'hi' },
                {
                    type: 'response.completed',
                    response: { usage: { input_tokens: 10, output_tokens: 5 } },
                },
            ]),
        );

        const result = await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.6-sol',
                messages: [{ role: 'user', content: 'search' }],
                tools: [{ type: 'web_search' }],
                stream: true,
            }),
        );
        const harness = makeCapturingChatStream();
        await (
            result as {
                init_chat_stream: (p: { chatStream: unknown }) => Promise<void>;
            }
        ).init_chat_stream({ chatStream: harness.chatStream });

        expect(harness.chatStream.usageCosts?.web_search_calls).toBe(1_000_000);
    });

    it('meters only the web search of a reply without usage (non-stream)', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce({
            status: 'completed',
            output: [
                {
                    type: 'web_search_call',
                    id: 'ws_1',
                    status: 'completed',
                    action: { type: 'search', query: 'weather' },
                },
                {
                    type: 'message',
                    id: 'msg_1',
                    role: 'assistant',
                    status: 'completed',
                    content: [
                        {
                            type: 'output_text',
                            text: 'found it',
                            annotations: [],
                        },
                    ],
                },
            ],
            output_text: 'found it',
        });

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.6-sol',
                messages: [{ role: 'user', content: 'search' }],
                tools: [{ type: 'web_search' }],
            }),
        )) as { usage?: unknown; usageDetails?: unknown };

        expect(result.usage).toBeUndefined();
        expect(result.usageDetails).toBeUndefined();
        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage.web_search_calls).toBe(1);
        expect(overrides.web_search_calls).toBe(1_000_000);
    });

    it('meters only the web search of a reply without usage (stream)', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockReturnValueOnce(
            asAsyncIterable([
                {
                    type: 'response.output_item.done',
                    output_index: 0,
                    item: {
                        type: 'web_search_call',
                        id: 'ws_1',
                        status: 'completed',
                        action: { type: 'search', query: 'weather' },
                    },
                },
                { type: 'response.output_text.delta', delta: 'hi' },
                {
                    type: 'response.completed',
                    response: { status: 'completed', output: [] },
                },
            ]),
        );

        const result = await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.6-sol',
                messages: [{ role: 'user', content: 'search' }],
                tools: [{ type: 'web_search' }],
                stream: true,
            }),
        );
        const harness = makeCapturingChatStream();
        await (
            result as {
                init_chat_stream: (p: { chatStream: unknown }) => Promise<void>;
            }
        ).init_chat_stream({ chatStream: harness.chatStream });

        expect(harness.chatStream.reportedUsage).toBeFalsy();
        expect(harness.chatStream.usageDetails).toBeFalsy();
        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage.web_search_calls).toBe(1);
        expect(overrides.web_search_calls).toBe(1_000_000);
    });

    it('does not bill an open_page action inside a web_search_call (non-stream)', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockResolvedValueOnce({
            output: [
                {
                    type: 'web_search_call',
                    id: 'ws_1',
                    status: 'completed',
                    action: { type: 'open_page' },
                },
                { type: 'web_search_call', id: 'ws_2', status: 'completed' },
                { role: 'assistant', type: 'message' },
            ],
            output_text: 'found it',
            usage: { input_tokens: 10, output_tokens: 5 },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.6-sol',
                messages: [{ role: 'user', content: 'search' }],
                tools: [{ type: 'web_search' }],
            }),
        );

        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage.web_search_calls).toBe(1);
        expect(overrides.web_search_calls).toBe(1_000_000);
    });

    it('does not bill an open_page action inside a web_search_call (stream)', async () => {
        const { provider } = makeProvider();
        responsesCreateMock.mockReturnValueOnce(
            asAsyncIterable([
                {
                    type: 'response.output_item.done',
                    item: {
                        type: 'web_search_call',
                        id: 'ws_1',
                        action: { type: 'open_page' },
                    },
                },
                {
                    type: 'response.output_item.done',
                    item: { type: 'web_search_call', id: 'ws_2' },
                },
                { type: 'response.output_text.delta', delta: 'hi' },
                {
                    type: 'response.completed',
                    response: { usage: { input_tokens: 10, output_tokens: 5 } },
                },
            ]),
        );

        const result = await withTestActor(() =>
            provider.complete({
                model: 'gpt-5.6-sol',
                messages: [{ role: 'user', content: 'search' }],
                tools: [{ type: 'web_search' }],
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
        expect(usage.web_search_calls).toBe(1);
        expect(overrides.web_search_calls).toBe(1_000_000);
    });
});

// ── Error mapping ───────────────────────────────────────────────────

describe('OpenAiResponsesChatProvider.complete error mapping', () => {
    it('rethrows errors raised by the OpenAI client unchanged', async () => {
        const { provider } = makeProvider();
        const apiError = new Error('OpenAI exploded');
        responsesCreateMock.mockRejectedValueOnce(apiError);

        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'gpt-5.6-sol',
                    messages: [{ role: 'user', content: 'boom' }],
                }),
            ),
        ).rejects.toBe(apiError);

        expect(recordSpy).not.toHaveBeenCalled();
    });
});

describe('ChatCompletionDriver OpenAI billing', () => {
    const makeBillingUser = async () => {
        const user = await server.stores.user.create({
            username: `billing-${uuidv4().slice(0, 8)}`,
            uuid: uuidv4(),
            password: null,
            email: null,
            free_storage: 1000000,
            requires_email_confirmation: false,
        });
        return { user: { ...user, email_confirmed: true } } as Actor;
    };
    const makeBillingDriver = async () => {
        const driver = new ChatCompletionDriver(
            {
                providers: {
                    ollama: { enabled: false },
                    'openai-completion': { apiKey: 'test-key' },
                },
            } as never,
            server.clients,
            server.stores,
            server.services,
        );
        await driver.onServerStart();
        return driver;
    };
    it('meters an empty Responses completion before returning its error', async () => {
        const actor = await makeBillingUser();
        const driver = await makeBillingDriver();
        const before = await server.services.metering.getRemainingUsage(actor);
        responsesCreateMock.mockResolvedValueOnce({
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            output: [],
            output_text: '',
            usage: {
                input_tokens: 1200,
                output_tokens: 2000,
                output_tokens_details: { reasoning_tokens: 2000 },
            },
        });
        await expect(
            withTestActor(
                () =>
                    driver.complete({
                        model: 'gpt-5.4-mini',
                        provider: 'openai-responses',
                        messages: [{ role: 'user', content: 'hello' }],
                        max_tokens: 1,
                        fallback: false,
                    }),
                actor,
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(responsesCreateMock).toHaveBeenCalledTimes(1);
        expect(recordSpy).toHaveBeenCalledTimes(1);
        expect(recordSpy.mock.calls[0][0]).toMatchObject({
            prompt_tokens: 1200,
            completion_tokens: 2000,
        });
        await Promise.all(recordSpy.mock.results.map((result) => result.value));
        expect(
            await server.services.metering.getRemainingUsage(actor),
        ).toBeLessThan(before);
    });
    it('prices a raw priority tier with the same rate card as fast service', async () => {
        const actor = await makeBillingUser();
        const driver = await makeBillingDriver();
        const charges: number[] = [];
        for (const extra of [
            {},
            { service_tier: 'priority' },
            { serviceSpeed: 'fast' },
        ]) {
            responsesCreateMock.mockResolvedValueOnce({
                output: [],
                output_text: 'hi',
                service_tier: Object.keys(extra).length
                    ? 'priority'
                    : 'default',
                usage: { input_tokens: 100, output_tokens: 100 },
            });
            const before =
                await server.services.metering.getRemainingUsage(actor);
            await withTestActor(
                () =>
                    driver.complete({
                        model: 'gpt-6.1-terra',
                        provider: 'openai-responses',
                        messages: [{ role: 'user', content: 'hello' }],
                        max_tokens: 100,
                        fallback: false,
                        ...extra,
                    } as never),
                actor,
            );
            await Promise.all(
                recordSpy.mock.results.map((result) => result.value),
            );
            charges.push(
                before -
                    (await server.services.metering.getRemainingUsage(actor)),
            );
        }
        expect(responsesCreateMock.mock.calls[1][0].service_tier).toBe(
            'priority',
        );
        expect(charges[0]).toBeGreaterThan(0);
        expect(charges[1]).toBe(charges[2]);
        expect(charges[2]).toBe(charges[0] * 2);
    });
    it.each([
        [330_000, 60, 270],
        [200_000, 30, 180],
    ] as const)(
        'holds credit for a gpt-5.5-pro prompt of %i words at %i/%i USD per 1M tokens',
        async (words, inputUsd, outputUsd) => {
            const actor = await makeBillingUser();
            const driver = await makeBillingDriver();
            const messages = [{ role: 'user', content: 'x '.repeat(words) }];
            const promptTokens = estimatePromptTokens(messages);
            expect(promptTokens > 272_000).toBe(inputUsd === 60);
            vi.spyOn(
                server.services.metering,
                'getUsageHeadroom',
            ).mockResolvedValue({ balance: Number.MAX_SAFE_INTEGER, held: 0 });
            const reserve = vi.spyOn(
                server.services.metering,
                'reserveCredits',
            );
            responsesCreateMock.mockResolvedValueOnce({
                service_tier: 'default',
                output: [{ role: 'assistant' }],
                output_text: 'hi',
                usage: {
                    input_tokens: promptTokens,
                    input_tokens_details: { cached_tokens: 0 },
                    output_tokens: 10,
                    output_tokens_details: { reasoning_tokens: 0 },
                    total_tokens: promptTokens + 10,
                },
            });

            await withTestActor(
                () =>
                    driver.complete({
                        model: 'gpt-5.5-pro',
                        provider: 'openai-responses',
                        messages,
                        max_tokens: 10_000,
                        fallback: false,
                    }),
                actor,
            );
            await Promise.all(
                recordSpy.mock.results.map((result) => result.value),
            );

            const [, held] = reserve.mock.calls[0]!;
            expect(held).toBe(
                promptTokens * inputUsd * 100 + 10_000 * outputUsd * 100,
            );
        },
    );
    it('refuses a gpt-5.5-pro prompt past 272K tokens when the balance covers it only at the short-context rate', async () => {
        const actor = await makeBillingUser();
        const driver = await makeBillingDriver();
        const messages = [{ role: 'user', content: 'x '.repeat(330_000) }];
        const promptTokens = estimatePromptTokens(messages);
        expect(promptTokens).toBeGreaterThan(272_000);
        vi.spyOn(
            server.services.metering,
            'getUsageHeadroom',
        ).mockResolvedValue({ balance: promptTokens * 45 * 100, held: 0 });
        responsesCreateMock.mockResolvedValueOnce({
            service_tier: 'default',
            output: [{ role: 'assistant' }],
            output_text: 'hi',
            usage: {
                input_tokens: promptTokens,
                input_tokens_details: { cached_tokens: 0 },
                output_tokens: 10,
                output_tokens_details: { reasoning_tokens: 0 },
                total_tokens: promptTokens + 10,
            },
        });

        await expect(
            withTestActor(
                () =>
                    driver.complete({
                        model: 'gpt-5.5-pro',
                        provider: 'openai-responses',
                        messages,
                        max_tokens: 10_000,
                        fallback: false,
                    }),
                actor,
            ),
        ).rejects.toMatchObject({
            statusCode: 402,
            legacyCode: 'insufficient_funds',
        });
        expect(responsesCreateMock).not.toHaveBeenCalled();
    });
});
