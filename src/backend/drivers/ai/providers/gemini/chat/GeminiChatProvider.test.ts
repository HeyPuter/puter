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
 * Offline unit tests for GeminiChatProvider.
 *
 * Boots a real PuterServer (in-memory sqlite + dynamo + s3 + mock
 * redis) and constructs GeminiChatProvider directly against the live
 * wired `MeteringService` so the recording side is exercised end-to-
 * end. Gemini speaks the OpenAI-compatible API so the OpenAI SDK is
 * mocked at the module boundary; that's the real network egress
 * point. The companion integration test
 * (GeminiChatProvider.integration.test.ts) exercises the real Gemini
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

import { SYSTEM_ACTOR } from '../../../../../core/actor.js';
import type { MeteringService } from '../../../../../services/metering/MeteringService.js';
import { PuterServer } from '../../../../../server.js';
import { setupTestServer } from '../../../../../testUtil.js';
import { withTestActor } from '../../../shared/integrationTestUtil.js';
import { normalize_messages } from '../../../interfaces/chat/utils/Messages.js';
import { AIChatStream } from '../../../interfaces/chat/utils/Streaming.js';
import { UNMEASURED_ATTACHMENT_TOKENS } from '../../../interfaces/chat/utils/usageEstimate.js';
import { GEMINI_MODELS } from './models.js';
import { GeminiChatProvider } from './GeminiChatProvider.js';
import { modelLookupNames } from '../../../interfaces/chat/utils/modelRouting.js';
import { costsForRequest, listedCosts } from '../../../interfaces/chat/utils/pricing.js';

// ── OpenAI SDK mock ─────────────────────────────────────────────────
//
// GeminiChatProvider imports the openai default export and
// instantiates `openai.OpenAI` (not the named export), so the mock
// has to expose the constructor on the default export shape.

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

// The http→data-URL inliner does real fetches; stub it and assert on calls.
const { inlineHttpImageUrlsMock, inlineHttpVideoUrlsMock } = vi.hoisted(() => ({
    inlineHttpImageUrlsMock: vi.fn(async (_messages: unknown) => {}),
    inlineHttpVideoUrlsMock: vi.fn(async (_messages: unknown) => {}),
}));

vi.mock('../../../protocols/openaiCompatible/inlineImages.js', () => ({
    inlineHttpImageUrls: inlineHttpImageUrlsMock,
    inlineHttpVideoUrls: inlineHttpVideoUrlsMock,
}));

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
    const provider = new GeminiChatProvider(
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
    recordSpy = vi.spyOn(server.services.metering, 'utilRecordUsageObject');
});

afterEach(() => {
    vi.restoreAllMocks();
});

// ── Construction ────────────────────────────────────────────────────

describe('GeminiChatProvider construction', () => {
    it('points the OpenAI SDK at the Gemini OpenAI-compat base URL with the configured key', () => {
        makeProvider();
        expect(openAICtor).toHaveBeenCalledTimes(1);
        expect(openAICtor).toHaveBeenCalledWith({
            apiKey: 'test-key',
            baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
            maxRetries: 0,
            timeout: 10 * 60 * 1000,
        });
    });
});

// ── Model catalog ───────────────────────────────────────────────────

describe('GeminiChatProvider model catalog', () => {
    it('returns gemini-2.5-flash as the default', () => {
        const { provider } = makeProvider();
        expect(provider.getDefaultModel()).toBe('gemini-2.5-flash');
    });

    it('exposes the static GEMINI_MODELS list verbatim from models()', async () => {
        const { provider } = makeProvider();
        // models() is async on this provider.
        expect(await provider.models()).toBe(GEMINI_MODELS);
    });

    it('list() flattens canonical ids and aliases', async () => {
        const { provider } = makeProvider();
        const ids = modelLookupNames(await provider.models());
        for (const m of GEMINI_MODELS) {
            expect(ids).toContain(m.id);
            for (const a of m.aliases ?? []) {
                expect(ids).toContain(a);
            }
        }
        expect(ids).toContain('gemini-2.5-flash');
        expect(ids).toContain('google/gemini-2.5-flash');
    });

    // The assertion above is blind to duplicates: toContain passes just as
    // happily on a doubled id, and a doubled id is not hypothetical here --
    // gemini-3.7-flash was once declared twice with two different cache
    // prices. Catalog-wide uniqueness is enforced for every provider in
    // interfaces/chat/modelCatalogs.test.ts; this checks the other end, that the
    // provider actually routes through the deduplicating helper rather than
    // flattening the catalog itself.
    it('list() emits every id exactly once', async () => {
        const { provider } = makeProvider();
        const ids = modelLookupNames(await provider.models());
        expect(ids).toHaveLength(new Set(ids).size);
    });
});

// ── Request shape ──────────────────────────────────────────────────

describe('GeminiChatProvider.complete request shape', () => {
    const baseCompletion = {
        choices: [
            {
                message: { content: 'hi', role: 'assistant' },
                finish_reason: 'stop',
            },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
    };

    it('forwards model + messages and renames max_tokens to max_completion_tokens', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'gemini-2.5-flash',
                messages: [{ role: 'user', content: 'hello' }],
                max_tokens: 256,
                temperature: 0.4,
            }),
        );

        const [args] = createMock.mock.calls[0]!;
        expect(args.model).toBe('gemini-2.5-flash');
        expect(args.messages).toEqual([{ role: 'user', content: 'hello' }]);
        expect(args.max_completion_tokens).toBe(256);
        expect(args.temperature).toBe(0.4);
    });

    it('forwards temperature 0 and max_tokens 0 instead of dropping them', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'gemini-2.5-flash',
                messages: [{ role: 'user', content: 'hello' }],
                max_tokens: 0,
                temperature: 0,
            }),
        );

        const [args] = createMock.mock.calls[0]!;
        expect(args.max_completion_tokens).toBe(0);
        expect(args.temperature).toBe(0);
    });

    it('omits max_completion_tokens and temperature when caller did not supply them', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'gemini-2.5-flash',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        const [args] = createMock.mock.calls[0]!;
        expect('max_completion_tokens' in args).toBe(false);
        expect('temperature' in args).toBe(false);
    });

    it('strips cache_control from messages before sending (Gemini does not understand it)', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'gemini-2.5-flash',
                messages: [
                    {
                        role: 'user',
                        content: 'hi',
                        cache_control: { type: 'ephemeral' },
                    } as never,
                ],
            }),
        );

        const [args] = createMock.mock.calls[0]!;
        expect('cache_control' in args.messages[0]).toBe(false);
    });

    it('replays a tool call with its thought signature', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'gemini-2.5-flash',
                messages: normalize_messages([
                    { role: 'user', content: 'Weather in Paris?' },
                    {
                        role: 'assistant',
                        content: null,
                        tool_calls: [
                            {
                                id: 'fc_1',
                                type: 'function',
                                function: {
                                    name: 'get_weather',
                                    arguments: '{"city":"Paris"}',
                                },
                                extra_content: {
                                    google: { thought_signature: 'c2lnLTE=' },
                                },
                            },
                        ],
                    },
                    { role: 'tool', tool_call_id: 'fc_1', content: '18C' },
                ]),
            }),
        );

        const [args] = createMock.mock.calls[0]!;
        expect(args.messages[1].tool_calls).toEqual([
            expect.objectContaining({
                id: 'fc_1',
                extra_content: { google: { thought_signature: 'c2lnLTE=' } },
            }),
        ]);
    });

    it('only sets stream_options.include_usage when streaming', async () => {
        const { provider } = makeProvider();

        createMock.mockResolvedValueOnce(baseCompletion);
        await withTestActor(() =>
            provider.complete({
                model: 'gemini-2.5-flash',
                messages: [{ role: 'user', content: 'hi' }],
                stream: false,
            }),
        );
        expect('stream_options' in createMock.mock.calls[0]![0]).toBe(false);

        createMock.mockReturnValueOnce(asAsyncIterable([]));
        await withTestActor(() =>
            provider.complete({
                model: 'gemini-2.5-flash',
                messages: [{ role: 'user', content: 'hi' }],
                stream: true,
            }),
        );
        expect(createMock.mock.calls[1]![0].stream_options).toEqual({
            include_usage: true,
        });
    });
});

// -- Image inlining --------------------------------------------------

describe('GeminiChatProvider.complete image inlining', () => {
    const baseCompletion = {
        choices: [
            {
                message: { content: 'Dog', role: 'assistant' },
                finish_reason: 'stop',
            },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
    };

    it('runs http image URLs through the inliner before the request is shaped', async () => {
        inlineHttpImageUrlsMock.mockClear();
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);
        const messages = [
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'What animal is this?' },
                    {
                        type: 'image_url',
                        image_url: { url: 'https://cdn.test/doge.jpeg' },
                    },
                ],
            },
        ];

        await withTestActor(() =>
            provider.complete({ model: 'gemini-3.5-flash', messages }),
        );

        // Gemini 3.1+ returns a bodiless 400 for http URLs on Google's
        // OpenAI-compatible endpoint; the inliner turns them into data URLs,
        // which every Gemini model accepts.
        expect(inlineHttpImageUrlsMock).toHaveBeenCalledTimes(1);
        expect(inlineHttpImageUrlsMock.mock.calls[0]![0]).toBe(messages);
        // And it runs before the OpenAI-shape pass, so what it rewrites is
        // what gets typed and sent.
        expect(inlineHttpImageUrlsMock.mock.invocationCallOrder[0]).toBeLessThan(
            createMock.mock.invocationCallOrder[0]!,
        );
    });
});

describe('GeminiChatProvider video and audio parts', () => {
    const baseCompletion = {
        choices: [
            {
                message: { content: 'Dog', role: 'assistant' },
                finish_reason: 'stop',
            },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
    };
    const VIDEO_URL = 'data:video/mp4;base64,dmlkZW8=';

    it('runs remote video URLs through the inliner', async () => {
        inlineHttpVideoUrlsMock.mockClear();
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);
        const messages = [
            {
                role: 'user',
                content: [
                    {
                        type: 'video_url',
                        video_url: { url: 'https://cdn.test/a.mp4' },
                    },
                ],
            },
        ];

        await withTestActor(() =>
            provider.complete({ model: 'gemini-3.5-flash', messages }),
        );

        expect(inlineHttpVideoUrlsMock).toHaveBeenCalledTimes(1);
        expect(inlineHttpVideoUrlsMock.mock.calls[0]![0]).toBe(messages);
    });

    it('sends a video data URL in the image_url part Google reads, leaving the caller part alone', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);
        const part = { type: 'video_url', video_url: { url: VIDEO_URL } };

        await withTestActor(() =>
            provider.complete({
                model: 'gemini-3.5-flash',
                messages: [{ role: 'user', content: [part] }],
            }),
        );

        expect(createMock.mock.calls.at(-1)![0].messages[0].content).toEqual([
            { type: 'image_url', image_url: { url: VIDEO_URL } },
        ]);
        expect(part).toEqual({
            type: 'video_url',
            video_url: { url: VIDEO_URL },
        });
    });

    it('sends audio inlined from a Puter file as bare base64 with a format Google accepts', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                model: 'gemini-3.5-flash',
                messages: [
                    {
                        role: 'user',
                        content: [
                            {
                                type: 'input_audio',
                                input_audio: {
                                    data: 'data:audio/mpeg;base64,YXVkaW8=',
                                    format: 'mpeg',
                                },
                            },
                        ],
                    },
                ],
            }),
        );

        expect(createMock.mock.calls.at(-1)![0].messages[0].content).toEqual([
            {
                type: 'input_audio',
                input_audio: { data: 'YXVkaW8=', format: 'mp3' },
            },
        ]);
    });

    it('reads a data URL scheme in any case', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);
        const video = 'DATA:video/mp4;base64,dmlkZW8=';

        await withTestActor(() =>
            provider.complete({
                model: 'gemini-3.5-flash',
                messages: [
                    {
                        role: 'user',
                        content: [
                            { type: 'video_url', video_url: { url: video } },
                            {
                                type: 'input_audio',
                                input_audio: {
                                    data: 'Data:audio/mpeg;base64,YXVkaW8=',
                                    format: 'mpeg',
                                },
                            },
                        ],
                    },
                ],
            }),
        );

        expect(createMock.mock.calls.at(-1)![0].messages[0].content).toEqual([
            { type: 'image_url', image_url: { url: video } },
            {
                type: 'input_audio',
                input_audio: { data: 'YXVkaW8=', format: 'mp3' },
            },
        ]);
    });
});

// ── Model resolution ────────────────────────────────────────────────

describe('GeminiChatProvider model resolution', () => {
    const baseCompletion = {
        choices: [
            {
                message: { content: 'ok', role: 'assistant' },
                finish_reason: 'stop',
            },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
    };

    it('resolves an alias to its canonical id', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(baseCompletion);

        await withTestActor(() =>
            provider.complete({
                // `google/gemini-2.5-flash` is an alias of `gemini-2.5-flash`.
                model: 'google/gemini-2.5-flash',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        expect(createMock.mock.calls[0]![0].model).toBe('gemini-2.5-flash');
        expect(recordSpy).toHaveBeenCalledWith(
            expect.any(Object),
            expect.anything(),
            'gemini:gemini-2.5-flash',
            expect.any(Object),
        );
    });

    it('rejects an unknown id instead of substituting the default', async () => {
        const { provider } = makeProvider();

        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'totally-not-a-real-model',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(createMock).not.toHaveBeenCalled();
    });

    it('drops the deprecated gemini-3.1-flash-lite-preview instead of redirecting it', async () => {
        const { provider } = makeProvider();
        const ids = modelLookupNames(await provider.models());
        expect(ids).not.toContain('gemini-3.1-flash-lite-preview');
        expect(ids).not.toContain('google/gemini-3.1-flash-lite-preview');
    });
});

// -- Scheduled and prompt-size pricing -------------------------------

describe('GeminiChatProvider pricing tiers', () => {
    const completion = (usage: Record<string, unknown>) => ({
        choices: [
            {
                message: { content: 'ok', role: 'assistant' },
                finish_reason: 'stop',
            },
        ],
        usage,
    });

    const settle = async (
        model: string,
        usage: Record<string, unknown>,
        pricingTime: Date,
    ) => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce(completion(usage));
        await withTestActor(() =>
            provider.complete(
                { model, messages: [{ role: 'user', content: 'hi' }] },
                undefined,
                pricingTime,
            ),
        );
        expect(createMock.mock.calls[0]![0].model).toBe(model);
        return recordSpy.mock.calls[0]![3];
    };

    // gemini-3.5-flash and gemini-3.7-flash are served by 3.6 and 3.8 Flash.
    const SCHEDULED = [
        'gemini-3.5-flash',
        'gemini-3.6-flash',
        'gemini-3.7-flash',
        'gemini-3.8-flash',
    ].flatMap((model) => [
        [model, '2026-12-31T23:59:59.999Z', 150, 750, 15] as const,
        [model, '2027-01-01T00:00:00.000Z', 150, 750, 15] as const,
    ]);

    it.each([
        ...SCHEDULED,
        ['gemini-robotics-er-2-preview', '2026-12-31T23:59:59.999Z', 200, 1000, 20] as const,
        ['gemini-robotics-er-2-preview', '2027-01-01T00:00:00.000Z', 200, 1000, 20] as const,
    ])(
        'settles %s started at %s at its rates in force',
        async (model, iso, input, output, cached) => {
            const overrides = await settle(
                model,
                {
                    prompt_tokens: 1000,
                    completion_tokens: 60,
                    completion_tokens_details: { reasoning_tokens: 20 },
                    prompt_tokens_details: { cached_tokens: 400 },
                },
                new Date(iso),
            );
            expect(overrides).toEqual({
                prompt_tokens: 600 * input,
                completion_tokens: 40 * output,
                cached_tokens: 400 * cached,
                thinking_tokens: 20 * output,
                grounding_requests: 0,
            });
        },
    );

    it.each(['gemini-3.6-flash', 'gemini-robotics-er-2-preview'])(
        'lists %s at standard rates on both sides of the former cutoff',
        (id) => {
            const model = GEMINI_MODELS.find((m) => m.id === id)!;
            const before = listedCosts(
                model,
                new Date('2026-12-31T23:59:59.999Z'),
            );
            const after = listedCosts(model, new Date('2027-01-01T00:00:00Z'));
            for (const key of [
                'prompt_tokens',
                'completion_tokens',
                'thinking_tokens',
                'cached_tokens',
            ]) {
                expect(after[key]).toBe(before[key]);
            }
            expect(after.grounding_requests).toBe(1_400_000);
        },
    );

    describe.each([
        'gemini-3.1-pro-preview',
        'gemini-3.1-pro-preview-customtools',
    ])('%s long-context tier', (model) => {
        const NOW = new Date('2026-10-14T12:00:00Z');

        it('bills a 200,000-token prompt, cached tokens included, at base rates', async () => {
            const overrides = await settle(
                model,
                {
                    prompt_tokens: 200_000,
                    completion_tokens: 100,
                    completion_tokens_details: { reasoning_tokens: 40 },
                    prompt_tokens_details: { cached_tokens: 150_000 },
                },
                NOW,
            );
            expect(overrides).toEqual({
                prompt_tokens: 50_000 * 200,
                completion_tokens: 60 * 1200,
                cached_tokens: 150_000 * 20,
                thinking_tokens: 40 * 1200,
                grounding_requests: 0,
            });
        });

        it('bills every token of a longer prompt at the long-context rates once', async () => {
            const overrides = await settle(
                model,
                {
                    prompt_tokens: 200_001,
                    completion_tokens: 100,
                    completion_tokens_details: { reasoning_tokens: 40 },
                    prompt_tokens_details: { cached_tokens: 150_000 },
                },
                NOW,
            );
            expect(overrides).toEqual({
                prompt_tokens: 50_001 * 400,
                completion_tokens: 60 * 1800,
                cached_tokens: 150_000 * 40,
                thinking_tokens: 40 * 1800,
                grounding_requests: 0,
            });
        });

        it('holds and lists by the same tier the request settles at', () => {
            const entry = GEMINI_MODELS.find((m) => m.id === model)!;
            expect(costsForRequest(entry, 200_000, NOW)).toMatchObject({
                prompt_tokens: 200,
                completion_tokens: 1200,
                cached_tokens: 20,
            });
            expect(costsForRequest(entry, 200_001, NOW)).toMatchObject({
                prompt_tokens: 400,
                completion_tokens: 1800,
                thinking_tokens: 1800,
                cached_tokens: 40,
                grounding_requests: 1_400_000,
            });
            expect(listedCosts(entry, NOW)).toBe(entry.costs);
        });
    });

    it.each([
        [undefined, '2026-11-30T23:59:59.999Z', 30, 250, 3, 3_500_000],
        [undefined, '2026-12-01T00:00:00.000Z', 30, 250, 3, 1_400_000],
        ['gemini-2.5-flash', '2026-12-01T00:00:00.000Z', 30, 250, 3, 1_400_000],
        [
            'google/gemini-2.5-flash',
            '2026-12-01T00:00:00.000Z',
            30,
            250,
            3,
            1_400_000,
        ],
        ['gemini-2.5-pro', '2026-11-30T23:59:59.999Z', 250, 1500, 25, 3_500_000],
        ['gemini-2.5-pro', '2026-12-01T00:00:00.000Z', 150, 750, 15, 1_400_000],
        [
            'google/gemini-2.5-pro',
            '2026-12-01T00:00:00.000Z',
            150,
            750,
            15,
            1_400_000,
        ],
        ['gemini-2.5-flash-lite', '2026-12-01T00:00:00.000Z', 10, 40, 1, 3_500_000],
    ] as const)(
        'settles legacy route %s at %s including grounding',
        async (model, iso, input, output, cached, grounding) => {
            const { provider } = makeProvider();
            createMock.mockResolvedValueOnce({
                choices: [
                    {
                        message: {
                            role: 'assistant',
                            content: 'OK',
                            extra_content: {
                                grounding_metadata: {
                                    web_search_queries: ['query'],
                                },
                            },
                        },
                        finish_reason: 'stop',
                    },
                ],
                usage: {
                    prompt_tokens: 200_001,
                    completion_tokens: 5,
                    completion_tokens_details: { reasoning_tokens: 2 },
                    prompt_tokens_details: { cached_tokens: 10 },
                },
            });
            await withTestActor(() =>
                provider.complete(
                    { model: model ?? provider.getDefaultModel(), messages: [{ role: 'user', content: 'Search' }] },
                    undefined,
                    new Date(iso),
                ),
            );
            expect(createMock.mock.calls[0]![0].model).toBe(
                model?.replace('google/', '') ?? 'gemini-2.5-flash',
            );
            expect(recordSpy.mock.calls[0]![3]).toMatchObject({
                prompt_tokens: 199_991 * input,
                completion_tokens: 3 * output,
                thinking_tokens: 2 * output,
                cached_tokens: 10 * cached,
                grounding_requests: grounding,
            });
            const entry = (await provider.models()).find(entry => entry.id === (model?.replace('google/', '') ?? provider.getDefaultModel()))!;
            expect(costsForRequest(entry, 200_001, new Date(iso))).toMatchObject({
                prompt_tokens: input,
                completion_tokens: output,
                cached_tokens: cached,
                grounding_requests: grounding,
            });
            if (new Date(iso) >= new Date('2026-12-01T00:00:00.000Z')) {
                expect(listedCosts(entry, new Date(iso))).toMatchObject({
                    prompt_tokens: input,
                    completion_tokens: output,
                    cached_tokens: cached,
                    grounding_requests: grounding,
                });
            }
        },
    );

    it('prices gemini-2.5-pro at its list rates on both sides of 200,000 tokens', () => {
        const entry = GEMINI_MODELS.find((m) => m.id === 'gemini-2.5-pro')!;
        const now = new Date('2026-10-14T12:00:00Z');
        expect(costsForRequest(entry, 200_000, now)).toMatchObject({
            prompt_tokens: 125,
            completion_tokens: 1000,
            thinking_tokens: 1000,
            cached_tokens: 12.5,
        });
        expect(costsForRequest(entry, 200_001, now)).toMatchObject({
            prompt_tokens: 250,
            completion_tokens: 1500,
            thinking_tokens: 1500,
            cached_tokens: 25,
            grounding_requests: 3_500_000,
        });
    });
});

// ── Non-stream completion ───────────────────────────────────────────

describe('GeminiChatProvider.complete non-stream output', () => {
    it('returns the first choice and runs the metered usage calculator with cached-token splitting', async () => {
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
                model: 'gemini-2.5-flash',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        expect(result).toMatchObject({
            message: { content: 'hi there', role: 'assistant' },
            finish_reason: 'stop',
        });
        // Gemini's calculator subtracts cached_tokens from prompt_tokens
        // (hosted Gemini bills these line items separately).
        expect((result as { usage: unknown }).usage).toEqual({
            prompt_tokens: 90,
            completion_tokens: 50,
            cached_tokens: 10,
            thinking_tokens: 0,
            grounding_requests: 0,
        });

        // gemini-2.5-flash costs: prompt=30, completion=250, cached=3.
        const flash = GEMINI_MODELS.find((m) => m.id === 'gemini-2.5-flash')!;
        expect(recordSpy).toHaveBeenCalledTimes(1);
        const [usage, actor, prefix, overrides] = recordSpy.mock.calls[0]!;
        expect(actor).toBe(SYSTEM_ACTOR);
        expect(prefix).toBe('gemini:gemini-2.5-flash');
        expect(usage).toEqual({
            prompt_tokens: 90,
            completion_tokens: 50,
            cached_tokens: 10,
            thinking_tokens: 0,
            grounding_requests: 0,
        });
        expect(overrides).toEqual({
            prompt_tokens: 90 * Number(flash.costs.prompt_tokens),
            completion_tokens: 50 * Number(flash.costs.completion_tokens),
            cached_tokens: 10 * Number(flash.costs.cached_tokens ?? 0),
            thinking_tokens: 0,
            grounding_requests: 0,
        });
    });

    it('bills cached tokens at the input rate when the model prices no cache read', async () => {
        // Every shipped entry currently prices cache reads, so drop the rate
        // off one for this call. Cached tokens are subtracted out of
        // prompt_tokens, so pricing them at zero bills them nowhere.
        const lite = GEMINI_MODELS.find(
            (m) => m.id === 'gemini-3.5-flash-lite',
        )!;
        const cachedRate = lite.costs.cached_tokens;
        delete lite.costs.cached_tokens;

        try {
            const { provider } = makeProvider();
            createMock.mockResolvedValueOnce({
                choices: [
                    {
                        message: { content: 'cached', role: 'assistant' },
                        finish_reason: 'stop',
                    },
                ],
                usage: {
                    prompt_tokens: 3000,
                    completion_tokens: 40,
                    prompt_tokens_details: { cached_tokens: 2900 },
                },
            });

            await withTestActor(() =>
                provider.complete({
                    model: 'gemini-3.5-flash-lite',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            );

            const [, , , overrides] = recordSpy.mock.calls[0]!;
            const inputRate = Number(lite.costs.prompt_tokens);
            expect(overrides).toMatchObject({
                prompt_tokens: (3000 - 2900) * inputRate,
                completion_tokens: 40 * Number(lite.costs.completion_tokens),
                cached_tokens: 2900 * inputRate,
            });
            expect(
                (overrides as Record<string, number>).cached_tokens,
            ).toBeGreaterThan(0);
        } finally {
            lite.costs.cached_tokens = cachedRate;
        }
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
                model: 'gemini-2.5-flash',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        const [usage] = recordSpy.mock.calls[0]!;
        expect(usage.cached_tokens).toBe(0);
        // No cached_tokens to subtract → prompt stays at 7.
        expect(usage.prompt_tokens).toBe(7);
    });
});

// ── Streaming deltas ────────────────────────────────────────────────

describe('GeminiChatProvider.complete streaming', () => {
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
                        prompt_tokens_details: { cached_tokens: 1 },
                    },
                },
            ]),
        );

        const result = await withTestActor(() =>
            provider.complete({
                model: 'gemini-2.5-flash',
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
            prompt_tokens: 3, // 4 - 1 cached
            completion_tokens: 2,
            cached_tokens: 1,
            thinking_tokens: 0,
            grounding_requests: 0,
        });

        const flash = GEMINI_MODELS.find((m) => m.id === 'gemini-2.5-flash')!;
        expect(recordSpy).toHaveBeenCalledTimes(1);
        const [, , prefix, overrides] = recordSpy.mock.calls[0]!;
        expect(prefix).toBe('gemini:gemini-2.5-flash');
        expect(overrides).toEqual({
            prompt_tokens: 3 * Number(flash.costs.prompt_tokens),
            completion_tokens: 2 * Number(flash.costs.completion_tokens),
            cached_tokens: 1 * Number(flash.costs.cached_tokens ?? 0),
            thinking_tokens: 0,
            grounding_requests: 0,
        });
    });
});

// ── Thinking-token metering ─────────────────────────────────────────

describe('GeminiChatProvider.complete thinking token metering', () => {
    it('splits thinking tokens out of completion_tokens and bills each at its own rate', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'result', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
            usage: {
                prompt_tokens: 100,
                completion_tokens: 60,
                completion_tokens_details: { reasoning_tokens: 20 },
                prompt_tokens_details: { cached_tokens: 10 },
            },
        });

        const result = await withTestActor(() =>
            provider.complete({
                model: 'gemini-2.5-flash',
                messages: [{ role: 'user', content: 'think hard' }],
            }),
        );

        expect((result as { usage: unknown }).usage).toEqual({
            prompt_tokens: 90,       // 100 - 10 cached
            completion_tokens: 40,   // 60 - 20 thinking
            cached_tokens: 10,
            thinking_tokens: 20,
            grounding_requests: 0,
        });

        const flash = GEMINI_MODELS.find((m) => m.id === 'gemini-2.5-flash')!;
        expect(recordSpy).toHaveBeenCalledTimes(1);
        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage.thinking_tokens).toBe(20);
        expect(usage.completion_tokens).toBe(40);
        expect(overrides).toMatchObject({
            thinking_tokens: 20 * Number(flash.costs.thinking_tokens),
            completion_tokens: 40 * Number(flash.costs.completion_tokens),
        });
    });

    it.each([false, true])(
        'bills thoughts reported only in total_tokens, stream=%s',
        async (stream) => {
            const { provider } = makeProvider();
            const usage = {
                prompt_tokens: 100,
                completion_tokens: 2,
                total_tokens: 3070,
            };
            const choice = {
                message: { content: '18', role: 'assistant' },
                delta: { content: '18' },
                finish_reason: 'stop',
            };
            createMock.mockResolvedValueOnce(
                stream
                    ? (async function* () {
                          yield { choices: [choice], usage };
                      })()
                    : { choices: [choice], usage },
            );
            const result = await withTestActor(() =>
                provider.complete({
                    model: 'gemini-2.5-flash',
                    messages: [{ role: 'user', content: 'think hard' }],
                    stream,
                }),
            );
            if (stream) {
                await (
                    result as {
                        init_chat_stream: (options: {
                            chatStream: unknown;
                        }) => Promise<void>;
                    }
                ).init_chat_stream({
                    chatStream: makeCapturingChatStream().chatStream,
                });
            }
            expect(recordSpy.mock.calls[0]![0]).toMatchObject({
                prompt_tokens: 100,
                completion_tokens: 2,
                thinking_tokens: 2968,
            });
        },
    );

    it('sets thinking_tokens to 0 when completion_tokens_details is absent', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'ok', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 3 },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'gemini-2.5-flash',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        const [usage] = recordSpy.mock.calls[0]!;
        expect(usage.thinking_tokens).toBe(0);
        expect(usage.completion_tokens).toBe(3);
    });
});

// ── Grounding-request metering ───────────────────────────────────────

describe('GeminiChatProvider.complete grounding request metering', () => {
    it('charges one grounding request when non-stream response contains grounding_metadata', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: {
                        content: 'result',
                        role: 'assistant',
                        extra_content: {
                            grounding_metadata: { web_search_queries: ['foo'] },
                        },
                    },
                    finish_reason: 'stop',
                },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'gemini-2.5-flash',
                messages: [{ role: 'user', content: 'search for foo' }],
            }),
        );

        const flash = GEMINI_MODELS.find((m) => m.id === 'gemini-2.5-flash')!;
        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage.grounding_requests).toBe(1);
        expect(overrides!.grounding_requests).toBe(
            Number(listedCosts(flash).grounding_requests),
        );
    });

    it('charges every grounding-capable model the per-generation request fee', async () => {
        // Flash-Lite serves grounded requests like the rest of its
        // generation; without its own rate the fee fell through to the input
        // token rate, which is several orders of magnitude below list.
        const lite = GEMINI_MODELS.find(
            (m) => m.id === 'gemini-3.5-flash-lite',
        )!;
        expect(lite.costs.grounding_requests).toBe(1_400_000);

        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: {
                        content: 'result',
                        role: 'assistant',
                        extra_content: {
                            grounding_metadata: { web_search_queries: ['foo'] },
                        },
                    },
                    finish_reason: 'stop',
                },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'gemini-3.5-flash-lite',
                messages: [{ role: 'user', content: 'search for foo' }],
            }),
        );

        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage.grounding_requests).toBe(1);
        expect(overrides!.grounding_requests).toBe(
            Number(lite.costs.grounding_requests),
        );
    });

    it('does not charge a grounding request when no grounding_metadata is present', async () => {
        const { provider } = makeProvider();
        createMock.mockResolvedValueOnce({
            choices: [
                {
                    message: { content: 'ok', role: 'assistant' },
                    finish_reason: 'stop',
                },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 3 },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'gemini-2.5-flash',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        const [usage] = recordSpy.mock.calls[0]!;
        expect(usage.grounding_requests).toBe(0);
    });

    it('charges one grounding request when streaming response contains grounding extra_content', async () => {
        const { provider } = makeProvider();
        createMock.mockReturnValueOnce(
            asAsyncIterable([
                { choices: [{ delta: { content: 'ans' } }] },
                {
                    choices: [
                        {
                            delta: {
                                extra_content: {
                                    grounding_metadata: {
                                        web_search_queries: ['bar'],
                                    },
                                },
                            },
                        },
                    ],
                },
                {
                    choices: [{ delta: {} }],
                    usage: { prompt_tokens: 8, completion_tokens: 4 },
                },
            ]),
        );

        const result = await withTestActor(() =>
            provider.complete({
                model: 'gemini-2.5-flash',
                messages: [{ role: 'user', content: 'search bar' }],
                stream: true,
            }),
        );

        const harness = makeCapturingChatStream();
        await (
            result as {
                init_chat_stream: (p: { chatStream: unknown }) => Promise<void>;
            }
        ).init_chat_stream({ chatStream: harness.chatStream });

        const flash = GEMINI_MODELS.find((m) => m.id === 'gemini-2.5-flash')!;
        expect(recordSpy).toHaveBeenCalledTimes(1);
        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage.grounding_requests).toBe(1);
        expect(overrides!.grounding_requests).toBe(
            Number(listedCosts(flash).grounding_requests),
        );
    });
});

// ── Error mapping ───────────────────────────────────────────────────

describe('GeminiChatProvider.complete error mapping', () => {
    it('rethrows errors raised by the OpenAI client unchanged', async () => {
        const { provider } = makeProvider();
        const apiError = new Error('Gemini exploded');
        createMock.mockRejectedValueOnce(apiError);

        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'gemini-2.5-flash',
                    messages: [{ role: 'user', content: 'boom' }],
                }),
            ),
        ).rejects.toBe(apiError);

        expect(recordSpy).not.toHaveBeenCalled();
    });
});

// ── Moderation ──────────────────────────────────────────────────────

describe('GeminiChatProvider.countTokens', () => {
    const MODEL = 'gemini-2.5-flash';
    const COUNT_URL = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:countTokens`;
    const PNG = 'iVBORw0KGgo=';

    const answerWith = (totalTokens: unknown) =>
        vi
            .spyOn(globalThis, 'fetch')
            .mockResolvedValueOnce(Response.json({ totalTokens }));

    const sentBody = (fetchSpy: MockInstance<typeof fetch>) =>
        JSON.parse(String(fetchSpy.mock.calls[0]![1]!.body));

    const request = () => ({
        model: MODEL,
        max_tokens: 500,
        messages: [
            { role: 'system', content: 'be brief' },
            {
                role: 'user',
                cache_control: { type: 'ephemeral' },
                content: [
                    { type: 'text', text: 'what is in these?' },
                    {
                        type: 'image_url',
                        image_url: { url: `data:image/png;base64,${PNG}` },
                    },
                    {
                        type: 'image_url',
                        image_url: { url: 'https://example.com/cat.png' },
                    },
                    {
                        type: 'video_url',
                        video_url: { url: 'https://example.com/clip.mp4' },
                    },
                    { puter_path: '/user/Desktop/scan.pdf' },
                ],
            },
            {
                role: 'assistant',
                content: [
                    { type: 'text', text: 'looking it up' },
                    {
                        type: 'tool_use',
                        id: 'call_1',
                        name: 'lookup',
                        input: { query: 'cats' },
                    },
                ],
            },
            {
                role: 'user',
                content: [
                    {
                        type: 'tool_result',
                        tool_use_id: 'call_1',
                        content: 'a cat',
                    },
                ],
            },
        ],
        tools: [
            {
                type: 'function',
                function: {
                    name: 'lookup',
                    description: 'Looks things up',
                    parameters: {
                        type: 'object',
                        properties: { query: { type: 'string' } },
                    },
                },
            },
        ],
    });

    it('counts the request generateContent would be sent', async () => {
        const { provider } = makeProvider();
        const fetchSpy = answerWith(321);

        const tokens = await provider.countTokens!(request() as never);

        // The remote image, the remote video and the Puter file.
        expect(tokens).toBe(321 + 3 * UNMEASURED_ATTACHMENT_TOKENS);
        const [url, init] = fetchSpy.mock.calls[0]!;
        expect(url).toBe(COUNT_URL);
        expect(new Headers(init!.headers).get('x-goog-api-key')).toBe(
            'test-key',
        );
        const { generateContentRequest: sent } = sentBody(fetchSpy);
        expect(sent.model).toBe(`models/${MODEL}`);
        expect(sent.systemInstruction).toEqual({
            parts: [{ text: 'be brief' }],
        });
        expect(sent.tools).toEqual([
            {
                functionDeclarations: [
                    {
                        name: 'lookup',
                        description: 'Looks things up',
                        parametersJsonSchema: {
                            type: 'object',
                            properties: { query: { type: 'string' } },
                        },
                    },
                ],
            },
        ]);
        expect(sent.contents.map((c: { role: string }) => c.role)).toEqual([
            'user',
            'model',
            'user',
        ]);
        const [first, call, result] = sent.contents;
        expect(first.parts[0]).toEqual({ text: 'what is in these?' });
        expect(first.parts[1]).toEqual({
            inlineData: { mimeType: 'image/png', data: PNG },
        });
        expect(JSON.stringify(first.parts)).not.toContain('example.com');
        // Text beside a replayed tool call isn't sent, so it isn't counted.
        expect(call.parts).toHaveLength(1);
        expect(call.parts[0].functionCall).toMatchObject({
            name: 'lookup',
            args: { query: 'cats' },
        });
        expect(result.parts[0].functionResponse).toMatchObject({
            name: 'lookup',
            response: { result: 'a cat' },
        });
    });

    it('leaves the request as it was', async () => {
        const { provider } = makeProvider();
        answerWith(321);
        const args = request();
        const before = structuredClone(args);

        await provider.countTokens!(args as never, { preflight: true });

        expect(args).toEqual(before);
    });

    it('leaves tool calls kept beside text as they were', async () => {
        const { provider } = makeProvider();
        answerWith(321);
        const toolCalls = [
            {
                id: 'call_1',
                type: 'function',
                function: { name: 'lookup', arguments: '{}' },
            },
        ];
        const args = {
            model: MODEL,
            messages: [
                { role: 'user', content: 'look twice' },
                {
                    role: 'assistant',
                    content: [
                        { type: 'text', text: 'looking' },
                        {
                            type: 'tool_use',
                            id: 'call_2',
                            name: 'lookup',
                            input: {},
                        },
                    ],
                    tool_calls: toolCalls,
                },
            ],
        };

        await provider.countTokens!(args as never, { preflight: true });

        expect(args.messages[1]!.tool_calls).toHaveLength(1);
        expect(args.messages[1]!.content).toHaveLength(2);
    });

    it('counts text blocks a completion keeps', async () => {
        const { provider } = makeProvider();
        const fetchSpy = answerWith(321);
        const header = 'x-anthropic-billing-header: cc_version=2.1';

        await provider.countTokens!({
            model: MODEL,
            messages: [
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: header },
                        { type: 'text', text: 'hello' },
                    ],
                },
            ],
        } as never);

        expect(
            JSON.stringify(sentBody(fetchSpy).generateContentRequest.contents),
        ).toContain(header);
    });

    it('fails on a reply without a count', async () => {
        const { provider } = makeProvider();
        answerWith(undefined);

        await expect(
            provider.countTokens!(request() as never),
        ).rejects.toMatchObject({ statusCode: 502 });
    });

    it('is not offered through a custom endpoint', () => {
        const provider = new GeminiChatProvider(
            { apiKey: 'test-key', apiBaseUrl: 'https://proxy.example.com/v1/' },
            server.services.metering,
        );
        expect(provider.countTokens).toBeUndefined();
    });
});

describe('GeminiChatProvider.requestPricing', () => {
    const model = (id: string) => GEMINI_MODELS.find((m) => m.id === id)!;
    const withPart = (part: Record<string, unknown>) => ({
        messages: [
            { role: 'user', content: [{ type: 'text', text: 'what is this?' }, part] },
        ],
    });
    const audio = withPart({
        type: 'input_audio',
        input_audio: { data: 'AAAA', format: 'wav' },
    });
    const video = withPart({
        type: 'video_url',
        video_url: { url: 'data:video/mp4;base64,AAAA' },
    });

    it('prices a prompt with audio or video at the audio rate', () => {
        const { provider } = makeProvider();
        const flash = model('gemini-2.5-flash');
        expect(provider.requestPricing(audio as never, flash).inputKey).toBe(
            'audio_tokens',
        );
        expect(provider.requestPricing(video as never, flash).inputKey).toBe(
            'audio_tokens',
        );
        expect(
            provider.requestPricing(
                { messages: [{ role: 'user', content: 'hi' }] } as never,
                flash,
            ).inputKey,
        ).toBeUndefined();
    });

    it('keeps the prompt rate for a model without an audio rate, or through a custom endpoint', () => {
        const { provider } = makeProvider();
        expect(
            provider.requestPricing(audio as never, model('gemini-2.5-pro'))
                .inputKey,
        ).toBeUndefined();
        const proxied = new GeminiChatProvider(
            { apiKey: 'test-key', apiBaseUrl: 'https://proxy.example.com/v1/' },
            server.services.metering,
        );
        expect(
            proxied.requestPricing(video as never, model('gemini-2.5-flash'))
                .inputKey,
        ).toBeUndefined();
    });

    it('never has an audio rate below the prompt rate', () => {
        for (const m of GEMINI_MODELS) {
            if (m.costs.audio_tokens === undefined) continue;
            for (const costs of [
                m.costs,
                ...(m.pricingOverrides ?? []).map((o) => ({
                    ...m.costs,
                    ...o.costs,
                })),
            ]) {
                expect(Number(costs.audio_tokens)).toBeGreaterThanOrEqual(
                    Number(costs.prompt_tokens),
                );
            }
        }
    });
});

describe('GeminiChatProvider.checkModeration', () => {
    it('throws — Gemini provider does not implement moderation', () => {
        const { provider } = makeProvider();
        expect(() => provider.checkModeration('anything')).toThrow(
            /not implemented/i,
        );
    });
});
