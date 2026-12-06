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
import { MINIMAX_MODELS } from './models.js';
import { MiniMaxProvider } from './MiniMaxProvider.js';
import { modelLookupNames } from '../../../interfaces/chat/utils/modelRouting.js';

const { createMock, openAICtor } = vi.hoisted(() => {
    const createMock = vi.fn();
    const openAICtor = vi.fn();
    return { createMock, openAICtor };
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

let server: PuterServer;
let recordSpy: MockInstance<MeteringService['utilRecordUsageObject']>;

beforeAll(async () => {
    server = await setupTestServer();
});

afterAll(async () => {
    await server?.shutdown();
});

const makeProvider = () => {
    const provider = new MiniMaxProvider(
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

beforeEach(() => {
    createMock.mockReset();
    openAICtor.mockReset();
    recordSpy = vi.spyOn(server.services.metering, 'utilRecordUsageObject');
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('MiniMaxProvider construction', () => {
    it('points the OpenAI SDK at the MiniMax base URL with the configured key', () => {
        makeProvider();
        expect(openAICtor).toHaveBeenCalledTimes(1);
        expect(openAICtor).toHaveBeenCalledWith({
            apiKey: 'test-key',
            baseURL: 'https://api.minimax.io/v1',
            maxRetries: 0,
            timeout: 10 * 60 * 1000,
        });
    });

    it('allows overriding the MiniMax API base URL', () => {
        new MiniMaxProvider(
            {
                apiKey: 'test-key',
                apiBaseUrl: 'https://example.test/v1',
            },
            server.services.metering,
        );
        expect(openAICtor).toHaveBeenCalledWith({
            apiKey: 'test-key',
            baseURL: 'https://example.test/v1',
            maxRetries: 0,
            timeout: 10 * 60 * 1000,
        });
    });
});

describe('MiniMaxProvider model catalog', () => {
    it('returns minimax-m2.7 as the default', () => {
        const { provider } = makeProvider();
        expect(provider.getDefaultModel()).toBe('minimax-m2.7');
    });

    it('exposes the static MINIMAX_MODELS list verbatim from models()', () => {
        const { provider } = makeProvider();
        expect(provider.models()).toBe(MINIMAX_MODELS);
    });

    it('list() flattens canonical ids and aliases', () => {
        const { provider } = makeProvider();
        const ids = modelLookupNames(provider.models());
        for (const model of MINIMAX_MODELS) {
            expect(ids).toContain(model.id);
            for (const alias of model.aliases ?? []) {
                expect(ids).toContain(alias);
            }
        }
        expect(ids).toContain('minimax-m2.7');
        expect(ids).toContain('MiniMax-M2.7');
        expect(ids).toContain('minimax/minimax-m2.7');
    });

    it('uses MiniMax completion-token limits instead of the context window', () => {
        for (const model of MINIMAX_MODELS) {
            if (model.id === 'minimax-m4') {
                expect(model.context).toBe(1_000_000);
                expect(model.max_tokens).toBe(262_144);
                continue;
            }
            if (['minimax-m3', 'minimax-m3.1-flash'].includes(model.id)) {
                expect(model.context).toBe(1_048_576);
                expect(model.max_tokens).toBe(512_000);
                continue;
            }
            expect(model.context).toBe(204_800);
            expect(model.max_tokens).toBe(196_608);
        }
    });
});

describe('MiniMaxProvider.complete request shape', () => {
    const baseCompletion = {
        choices: [
            {
                message: { content: 'hi', role: 'assistant' },
                finish_reason: 'stop',
            },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
    };

    it.each(['low', 'medium', 'high', 'xhigh', 'max'] as const)(
        'routes the M4 alias with %s reasoning effort',
        async (effort) => {
            const { provider } = makeProvider();
            createMock.mockResolvedValueOnce(baseCompletion);
            await withTestActor(() =>
                provider.complete({
                    model: 'minimax/MiniMax-M4',
                    messages: [{ role: 'user', content: 'hello' }],
                    reasoning: { effort },
                    max_tokens: 300_000,
                }),
            );
            expect(createMock.mock.calls[0]![0]).toMatchObject({
                model: 'MiniMax-M4',
                reasoning_effort: effort,
                max_tokens: 262_144,
            });
        },
    );

    it('honors an explicit Flash effort and rejects disabled M4 reasoning', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);
        const messages = [{ role: 'user', content: 'hello' }];
        await withTestActor(() =>
            provider.complete({
                model: 'MiniMax-M3.1-Flash',
                messages,
                reasoning_effort: 'xhigh',
            }),
        );
        expect(createMock.mock.calls[0]![0].reasoning_effort).toBe('xhigh');
        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'MiniMax-M4',
                    messages,
                    reasoning_effort: 'none',
                }),
            ),
        ).rejects.toThrow('reasoning_effort');
        expect(createMock).toHaveBeenCalledTimes(1);
    });

    it('replays M4 tool reasoning and includes it in the prompt estimate', async () => {
        const { provider } = makeProvider();
        const model = provider
            .models()
            .find((entry) => entry.id === 'minimax-m4')!;
        const messages = [
            {
                role: 'assistant' as const,
                reasoning: 'look up the price',
                content: [
                    {
                        type: 'tool_use',
                        id: 'call-one',
                        name: 'price',
                        input: {},
                    },
                ],
            },
            {
                role: 'tool' as const,
                content: [
                    {
                        type: 'tool_result',
                        tool_use_id: 'call-one',
                        content: '43',
                    },
                ],
            },
        ];
        createMock.mockResolvedValueOnce(baseCompletion);
        const args = { model: 'MiniMax-M4', messages };
        await withTestActor(() => provider.complete(args));
        const wire = createMock.mock.calls[0]![0];
        expect(wire).not.toHaveProperty('reasoning_effort');
        expect(wire.messages[0]).toMatchObject({
            reasoning_content: 'look up the price',
            tool_calls: [{ id: 'call-one' }],
        });
        expect(wire.messages[0]).not.toHaveProperty('reasoning');
        expect(wire.messages[1].tool_call_id).toBe('call-one');
        expect(
            provider.requestPricing(args, model).additionalPromptTokens,
        ).toBeGreaterThan(0);
    });

    it('sends the case-sensitive upstream MiniMax model id', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'minimax-m2.7',
                messages: [{ role: 'user', content: 'hello' }],
            }),
        );

        const [args] = createMock.mock.calls[0]!;
        expect(args.model).toBe('MiniMax-M2.7');
        expect(args.messages).toEqual([{ role: 'user', content: 'hello' }]);
        expect(args.max_tokens).toBe(1000);
    });

    it('resolves the upstream-cased alias to the canonical API model', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'MiniMax-M2.7-highspeed',
                messages: [{ role: 'user', content: 'hello' }],
            }),
        );

        expect(createMock.mock.calls[0]![0].model).toBe(
            'MiniMax-M2.7-highspeed',
        );
        expect(recordSpy).toHaveBeenCalledWith(
            expect.any(Object),
            expect.anything(),
            'minimax:minimax-m2.7-highspeed',
            expect.any(Object),
        );
    });

    it('passes standard chat completion options through', async () => {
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
                model: 'minimax-m2.7',
                messages: [{ role: 'user', content: 'hi' }],
                tools,
                tool_choice: { type: 'auto' },
                max_tokens: 256,
                temperature: 0.4,
                top_p: 0.9,
            } as never),
        );

        const [args] = createMock.mock.calls[0]!;
        expect(args.tools).toEqual(tools);
        expect(args.tool_choice).toBe('auto');
        expect(args.max_tokens).toBe(256);
        expect(args.temperature).toBe(0.4);
        expect(args.top_p).toBe(0.9);
    });

    it('forwards only tool_choice out of the compat mapper', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'minimax-m2.7',
                messages: [{ role: 'user', content: 'hi' }],
                tools: [
                    {
                        type: 'function',
                        function: { name: 'lookup', parameters: {} },
                    },
                ],
                tool_choice: { type: 'any' },
                parallel_tool_calls: true,
                stopSequences: ['STOP'],
                outputFormat: {
                    type: 'json_schema',
                    schema: { type: 'object' },
                },
                reasoning_effort: 'high',
            } as never),
        );

        const [args] = createMock.mock.calls[0]!;
        expect(args.tool_choice).toBe('required');
        expect('parallel_tool_calls' in args).toBe(false);
        expect('stop' in args).toBe(false);
        expect('response_format' in args).toBe(false);
        expect('reasoning_effort' in args).toBe(false);
    });

    it('clamps oversized max_tokens to the MiniMax completion limit', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'minimax-m2.1',
                messages: [{ role: 'user', content: 'hi' }],
                max_tokens: 200_000,
            }),
        );

        const [args] = createMock.mock.calls[0]!;
        expect(args.model).toBe('MiniMax-M2.1');
        expect(args.max_tokens).toBe(196_608);
    });

    it('only sets stream_options.include_usage when streaming', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'minimax-m2.7',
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
                model: 'minimax-m2.7',
                messages: [{ role: 'user', content: 'hi' }],
                stream: true,
            }),
        );
        const [streamArgs] = createMock.mock.calls[1]!;
        expect(streamArgs.stream).toBe(true);
        expect(streamArgs.stream_options).toEqual({ include_usage: true });
    });
});

describe('MiniMaxProvider.complete output and metering', () => {
    it('returns the first choice and records MiniMax usage with model costs', async () => {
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
            },
        });

        const result = await withTestActor(() =>
            provider.complete({
                model: 'minimax-m2.7',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        expect(result).toMatchObject({
            message: { content: 'hi there', role: 'assistant' },
            finish_reason: 'stop',
        });
        expect((result as { usage: unknown }).usage).toEqual({
            prompt_tokens: 90,
            completion_tokens: 50,
            cached_tokens: 10,
        });

        expect(recordSpy).toHaveBeenCalledTimes(1);
        const [usage, actor, prefix, overrides] = recordSpy.mock.calls[0]!;
        expect(usage).toEqual({
            prompt_tokens: 90,
            completion_tokens: 50,
            cached_tokens: 10,
        });
        expect(actor).toBe(SYSTEM_ACTOR);
        expect(prefix).toBe('minimax:minimax-m2.7');
        expect(overrides).toEqual({
            prompt_tokens: 90 * 30,
            completion_tokens: 50 * 120,
            cached_tokens: 10 * 6,
        });
    });

    it.each([
        [511_999, 0, 20_000, 1, 17_759_970],
        [512_000, 0, 20_000, 1, 17_760_000],
        [512_001, 0, 20_000, 2, 35_520_060],
        [800_000, 0, 20_000, 2, 52_800_000],
        [800_000, 300_000, 20_000, 2, 38_400_000],
    ] as const)(
        'bills minimax-m3 for %i input tokens (%i cached) and %i output tokens at %ix the base rates',
        async (inputTokens, cachedTokens, outputTokens, multiplier, total) => {
            const { provider } = makeProvider();
            createMock.mockResolvedValueOnce({
                id: '066a33a7d290378f8a9e57a055812afa',
                choices: [
                    {
                        index: 0,
                        message: { content: 'hi', role: 'assistant' },
                        finish_reason: 'stop',
                    },
                ],
                created: 1780220779,
                model: 'MiniMax-M3',
                object: 'chat.completion',
                usage: {
                    total_tokens: inputTokens + outputTokens,
                    total_characters: 0,
                    prompt_tokens: inputTokens,
                    completion_tokens: outputTokens,
                    prompt_tokens_details: { cached_tokens: cachedTokens },
                },
                base_resp: { status_code: 0, status_msg: '' },
            });

            await withTestActor(() =>
                provider.complete({
                    model: 'minimax-m3',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            );

            const [, , prefix, overrides] = recordSpy.mock.calls[0]!;
            expect(prefix).toBe('minimax:minimax-m3');
            expect(overrides).toEqual({
                prompt_tokens: (inputTokens - cachedTokens) * 30 * multiplier,
                completion_tokens: outputTokens * 120 * multiplier,
                cached_tokens: cachedTokens * 6 * multiplier,
            });
            expect(
                Object.values(overrides as Record<string, number>).reduce(
                    (a, b) => a + b,
                    0,
                ),
            ).toBe(total);
        },
    );

    it('rethrows errors raised by the OpenAI client unchanged', async () => {
        const { provider } = makeProvider();
        const apiError = new Error('MiniMax exploded');
        createMock.mockRejectedValueOnce(apiError);

        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'minimax-m2.7',
                    messages: [{ role: 'user', content: 'boom' }],
                }),
            ),
        ).rejects.toBe(apiError);
        expect(recordSpy).not.toHaveBeenCalled();
    });
});

describe('MiniMaxProvider.checkModeration', () => {
    it('throws because MiniMax provider does not implement moderation', () => {
        const { provider } = makeProvider();
        expect(() => provider.checkModeration('anything')).toThrow(
            /not implemented/i,
        );
    });
});
