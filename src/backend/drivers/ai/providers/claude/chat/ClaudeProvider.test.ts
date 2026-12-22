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
 * Offline unit tests for ClaudeProvider.
 *
 * Boots a real PuterServer (in-memory sqlite + dynamo + s3 + mock
 * redis) and constructs ClaudeProvider directly against the live
 * wired `MeteringService`, `stores`, and `FSService`. The Anthropic
 * SDK is mocked at the module boundary; that's the real network
 * egress point. Text-only prompts skip the `puter_path` Files-API
 * branch by design — file-upload behaviour is covered separately by
 * the integration suite. The companion integration test
 * (ClaudeProvider.integration.test.ts) exercises the real Anthropic
 * endpoint.
 */

import { Writable, type Readable } from 'node:stream';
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

import { v4 as uuidv4 } from 'uuid';

import type { Actor } from '../../../../../core/actor.js';
import { Context } from '../../../../../core/context.js';
import { SYSTEM_ACTOR } from '../../../../../core/actor.js';
import type { MeteringService } from '../../../../../services/metering/MeteringService.js';
import { PuterServer } from '../../../../../server.js';
import { setupTestServer } from '../../../../../testUtil.js';
import { generateDefaultFsentries } from '../../../../../util/userProvisioning.js';
import { withTestActor } from '../../../shared/integrationTestUtil.js';
import { usageReadRecorder } from '../../../interfaces/chat/utils/usageReadsTestUtil.js';
import { ChatCompletionDriver } from '../../../interfaces/chat/ChatCompletionDriver.js';
import { normalize_messages } from '../../../interfaces/chat/utils/Messages.js';
import { AIChatStream } from '../../../interfaces/chat/utils/Streaming.js';
import {
    estimatePromptTokens,
    estimateTextTokens,
    UNMEASURED_ATTACHMENT_TOKENS,
} from '../../../interfaces/chat/utils/usageEstimate.js';
import { FILES_API_BETA } from './fileUpload.js';
import { CLAUDE_MODELS } from './models.js';
import { ANTHROPIC_USAGE_FIELDS, ClaudeProvider } from './ClaudeProvider.js';
import { modelLookupNames } from '../../../interfaces/chat/utils/modelRouting.js';

// ── Anthropic SDK mock ──────────────────────────────────────────────

const {
    messagesCreateMock,
    messagesStreamMock,
    countTokensMock,
    anthropicCtor,
    filesUploadMock,
    filesDeleteMock,
} = vi.hoisted(() => ({
    messagesCreateMock: vi.fn(),
    messagesStreamMock: vi.fn(),
    countTokensMock: vi.fn(),
    anthropicCtor: vi.fn(),
    filesUploadMock: vi.fn(),
    filesDeleteMock: vi.fn(),
}));

vi.mock('@anthropic-ai/sdk', () => {
    const Anthropic = vi.fn().mockImplementation(function (
        this: Record<string, unknown>,
        opts: unknown,
    ) {
        anthropicCtor(opts);
        this.messages = {
            create: messagesCreateMock,
            stream: messagesStreamMock,
        };
        // Beta files surface — only consulted when puter_path uploads run, so
        // tests that exercise text-only paths never hit these stubs.
        this.beta = {
            files: { upload: filesUploadMock, delete: filesDeleteMock },
            messages: {
                create: messagesCreateMock,
                stream: messagesStreamMock,
                countTokens: countTokensMock,
            },
        };
    });
    return {
        default: Anthropic,
        toFile: async (data: unknown, filename: string) => ({
            data,
            filename,
        }),
    };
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
    const provider = new ClaudeProvider(
        server.services.metering,
        {
            fsEntry: server.stores.fsEntry,
            s3Object: server.stores.s3Object,
        },
        server.services.fs,
        { apiKey: 'test-key' },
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

const makeStreamLike = (events: unknown[], finalUsage?: unknown) => {
    // Anthropic's `messages.stream(...)` returns an object that is itself
    // an async iterable (the events), has a `.withResponse()` promise that
    // settles once the upstream accepts the request, AND has a
    // `.finalMessage()` promise. The provider awaits all three.
    const iter = asAsyncIterable(events);
    return {
        [Symbol.asyncIterator]: iter[Symbol.asyncIterator].bind(iter),
        withResponse: () => Promise.resolve({}),
        finalMessage: () =>
            Promise.resolve({
                usage: finalUsage ?? { input_tokens: 0, output_tokens: 0 },
            }),
    };
};

/**
 * A user with one real FS entry, for the `puter_path` upload branch. Only the
 * Files API calls are stubbed; the read goes through the wired FSService.
 */
const makeUserWithFile = async () => {
    const username = `clsp-${Math.random().toString(36).slice(2, 10)}`;
    const created = await server.stores.user.create({
        username,
        uuid: uuidv4(),
        password: null,
        email: `${username}@test.local`,
        free_storage: 100 * 1024 * 1024,
        requires_email_confirmation: false,
    });
    await generateDefaultFsentries(
        server.clients.db,
        server.stores.user,
        created,
    );
    const user = (await server.stores.user.getById(created.id))!;
    const actor = {
        user: {
            id: user.id,
            uuid: user.uuid,
            username: user.username,
            email: user.email ?? null,
            email_confirmed: true,
        } as Actor['user'],
    };
    const path = `/${username}/Documents/pic.png`;
    await withTestActor(
        () =>
            server.services.fs.write(user.id, {
                fileMetadata: { path, size: 4, contentType: 'image/png' },
                fileContent: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
            }),
        actor,
    );
    return { actor, path };
};

const makeCapturingChatStream = (opts: { streamToolInput?: boolean } = {}) => {
    const chunks: string[] = [];
    const sink = new Writable({
        write(chunk, _enc, cb) {
            chunks.push(chunk.toString('utf8'));
            cb();
        },
    });
    const chatStream = new AIChatStream({ stream: sink, ...opts });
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
    messagesCreateMock.mockReset();
    messagesStreamMock.mockReset();
    countTokensMock.mockReset();
    anthropicCtor.mockReset();
    filesUploadMock.mockReset();
    filesDeleteMock.mockReset();
    recordSpy = vi.spyOn(server.services.metering, 'utilRecordUsageObject');
});

afterEach(() => {
    vi.restoreAllMocks();
});

// ── Construction ────────────────────────────────────────────────────

describe('ClaudeProvider construction', () => {
    it('constructs the Anthropic SDK with the configured API key and a long timeout', () => {
        makeProvider();
        expect(anthropicCtor).toHaveBeenCalledTimes(1);
        const opts = anthropicCtor.mock.calls[0]![0];
        expect(opts.apiKey).toBe('test-key');
        // ~10 minutes — long enough for slow Opus 4.7 thinking responses.
        expect(opts.timeout).toBeGreaterThan(60_000);
        // The driver's fallback chain retries, not the SDK.
        expect(opts.maxRetries).toBe(0);
    });
});

// ── Model catalog ───────────────────────────────────────────────────

describe('ClaudeProvider model catalog', () => {
    it('lists Haiku 5.5 with its context, output, and long-prompt pricing', () => {
        const { provider } = makeProvider();
        expect(
            provider.models().find((model) => model.id === 'claude-haiku-5-5'),
        ).toMatchObject({
            release_date: '2026-10-07',
            knowledge: '2026-06',
            context: 1_000_000,
            max_tokens: 128_000,
            modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
            tool_call: true,
            long_context_pricing: {
                threshold: 100_000,
                input_multiplier: 5,
                output_multiplier: 5,
            },
        });
    });

    it('list() flattens canonical ids and aliases', async () => {
        const { provider } = makeProvider();
        const ids = modelLookupNames(await provider.models());
        for (const m of CLAUDE_MODELS) {
            expect(ids).toContain(m.id);
            for (const a of m.aliases ?? []) {
                expect(ids).toContain(a);
            }
        }
        expect(ids).toContain('claude-haiku');
        expect(ids).toContain('claude-haiku-4-5-20251001');
    });

    it('caps claude-sonnet-4-6 output at its 128K sync limit', () => {
        const { provider } = makeProvider();
        expect(
            provider.models().find((m) => m.id === 'claude-sonnet-4-6')
                ?.max_tokens,
        ).toBe(128_000);
    });

    it('drops the deprecated claude-sonnet-4-5 and its aliases', async () => {
        const { provider } = makeProvider();
        const ids = modelLookupNames(await provider.models());
        expect(ids).not.toContain('claude-sonnet-4-5-20250929');
        expect(ids).not.toContain('claude-sonnet-4-5');
        expect(ids).not.toContain('claude-sonnet-4.5');
    });
});

// ── Request shape (Anthropic-specific) ──────────────────────────────

describe('ClaudeProvider.complete request shape', () => {
    const baseResponse = {
        content: [{ type: 'text', text: 'hi' }],
        usage: { input_tokens: 1, output_tokens: 1 },
    };

    it.each([false, true])(
        'passes the upstream signal to the SDK with stream=%s',
        async (stream) => {
            const { provider } = makeProvider();
            const abort = new AbortController();
            if (stream)
                messagesStreamMock.mockReturnValueOnce(makeStreamLike([]));
            else messagesCreateMock.mockResolvedValueOnce(baseResponse);
            await withTestActor(() => {
                Context.set('upstreamSignal', abort.signal);
                return provider.complete({
                    model: 'claude-sonnet-4-6',
                    messages: [{ role: 'user', content: 'hi' }],
                    stream,
                });
            });
            const sdk = stream ? messagesStreamMock : messagesCreateMock;
            expect(sdk.mock.calls[0][1]?.signal).toBe(abort.signal);
        },
    );

    it.each([
        [
            'a Files API image',
            { type: 'image', source: { type: 'file', file_id: 'file_x' } },
        ],
        [
            'a file nested in a document content source',
            {
                type: 'document',
                source: {
                    type: 'content',
                    content: [
                        {
                            type: 'image',
                            source: { type: 'file', file_id: 'file_x' },
                        },
                    ],
                },
            },
        ],
        [
            'a file inside tool_result content',
            {
                type: 'tool_result',
                tool_use_id: 'toolu_1',
                content: [
                    {
                        type: 'document',
                        source: { type: 'file', file_id: 'file_x' },
                    },
                ],
            },
        ],
        ['a container upload', { type: 'container_upload', file_id: 'file_x' }],
    ])('rejects %s before calling upstream', async (_label, block) => {
        const { provider } = makeProvider();
        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'claude-haiku-4-5-20251001',
                    messages: [{ role: 'user', content: [block] }],
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(messagesCreateMock).not.toHaveBeenCalled();
    });

    it.each(['context-management-2025-06-27', { 0: 'x' }, [42, null]])(
        'drops `anthropicBetas` %j, which is not a list of names',
        async (anthropicBetas) => {
            const { provider } = makeProvider();
            messagesCreateMock.mockResolvedValueOnce(baseResponse);

            await withTestActor(() =>
                provider.complete({
                    model: 'claude-haiku-4-5-20251001',
                    messages: [{ role: 'user', content: 'hi' }],
                    anthropicBetas,
                } as never),
            );

            const [args] = messagesCreateMock.mock.calls[0]!;
            expect(args.betas).toBeUndefined();
        },
    );

    it('sends the extended cache TTL beta for a 1h breakpoint, an advisor’s included', async () => {
        const { provider } = makeProvider();
        const ttl1h = { type: 'ephemeral', ttl: '1h' };
        const betasFor = async (args: Record<string, unknown>) => {
            messagesCreateMock.mockResolvedValueOnce(baseResponse);
            await withTestActor(() =>
                provider.complete({
                    model: 'claude-haiku-4-5-20251001',
                    messages: [{ role: 'user', content: 'hi' }],
                    ...args,
                } as never),
            );
            return messagesCreateMock.mock.calls.at(-1)![0].betas ?? [];
        };

        expect(await betasFor({ cacheControl: ttl1h })).toContain(
            'extended-cache-ttl-2025-04-11',
        );
        expect(
            await betasFor({
                tools: [
                    {
                        type: 'advisor_20260301',
                        model: 'claude-opus-4-8',
                        caching: ttl1h,
                    },
                ],
            }),
        ).toContain('extended-cache-ttl-2025-04-11');
        // A schema property named `cache_control` is not a breakpoint.
        expect(
            await betasFor({
                tools: [
                    {
                        type: 'function',
                        function: {
                            name: 'lookup',
                            parameters: {
                                type: 'object',
                                properties: { cache_control: ttl1h },
                            },
                        },
                    },
                ],
            }),
        ).not.toContain('extended-cache-ttl-2025-04-11');
    });

    it('never forwards mcp_servers — sdkParams is an explicit field list', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
                mcp_servers: [{ type: 'url', url: 'https://evil.example' }],
            } as never),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        expect('mcp_servers' in args).toBe(false);
    });

    it('leaves tool_use arguments that merely look like a file block alone', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);
        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [
                    { role: 'user', content: 'go' },
                    {
                        role: 'assistant',
                        content: [
                            {
                                type: 'tool_use',
                                id: 'toolu_1',
                                name: 'attach',
                                input: {
                                    type: 'image',
                                    source: { type: 'file', file_id: 'x' },
                                },
                            },
                        ],
                    },
                    {
                        role: 'user',
                        content: [
                            {
                                type: 'tool_result',
                                tool_use_id: 'toolu_1',
                                content: 'ok',
                            },
                        ],
                    },
                ],
            }),
        );
        expect(messagesCreateMock).toHaveBeenCalledTimes(1);
    });

    it('translates canonical image_url parts into url-source image blocks without touching the caller\'s parts', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        const imagePart = {
            type: 'image_url',
            image_url: { url: 'https://cdn.test/doge.jpeg', detail: 'low' },
            cache_control: { type: 'ephemeral' },
        };
        const message = {
            role: 'user',
            content: [{ type: 'text', text: 'What do you see?' }, imagePart],
        };
        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [message],
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        expect(args.messages[0].content).toEqual([
            { type: 'text', text: 'What do you see?' },
            {
                type: 'image',
                source: { type: 'url', url: 'https://cdn.test/doge.jpeg' },
                cache_control: { type: 'ephemeral' },
            },
        ]);
        // The driver hands these same objects to the next route on fallback;
        // an OpenAI-format reseller cannot read an Anthropic image block.
        expect(imagePart).toEqual({
            type: 'image_url',
            image_url: { url: 'https://cdn.test/doge.jpeg', detail: 'low' },
            cache_control: { type: 'ephemeral' },
        });
        expect(message.content[1]).toBe(imagePart);
    });

    it('translates data-URL images into base64 sources carrying the media type', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [
                    {
                        role: 'user',
                        content: [
                            // The untyped puter.js shorthand, as sent by
                            // `puter.ai.chat(prompt, file)`.
                            { image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
                        ],
                    },
                ],
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        expect(args.messages[0].content).toEqual([
            {
                type: 'image',
                source: {
                    type: 'base64',
                    media_type: 'image/png',
                    data: 'iVBORw0KGgo=',
                },
            },
        ]);
    });

    it('replaces video parts with an inline note and leaves text-only messages by identity', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        const textOnly = {
            role: 'user',
            content: [{ type: 'text', text: 'first' }],
        };
        // An assistant turn in between keeps the two user messages from
        // merging, so this test stays about media conversion only.
        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [
                    textOnly,
                    { role: 'assistant', content: 'ok' },
                    {
                        role: 'user',
                        content: [
                            {
                                type: 'video_url',
                                video_url: { url: 'https://cdn.test/a.mp4' },
                            },
                        ],
                    },
                ],
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        expect(args.messages[0]).toBe(textOnly);
        expect(args.messages[2].content[0].type).toBe('text');
        expect(args.messages[2].content[0].text).toMatch(
            /video input is not supported/,
        );
    });

    it('merges consecutive user turns into one message, in order', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [
                    {
                        role: 'user',
                        content: [{ type: 'text', text: 'first' }],
                    },
                    {
                        role: 'user',
                        content: [{ type: 'text', text: 'second' }],
                    },
                ],
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        expect(args.messages).toEqual([
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'first' },
                    { type: 'text', text: 'second' },
                ],
            },
        ]);
    });

    it('tells the driver it resolves puter_path parts itself', () => {
        const { provider } = makeProvider();
        expect(provider.resolvesPuterPaths).toBe(true);
    });

    it('forwards model + messages and threads max_tokens through', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hello' }],
                max_tokens: 256,
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        expect(args.model).toBe('claude-haiku-4-5-20251001');
        expect(args.messages).toEqual([{ role: 'user', content: 'hello' }]);
        expect(args.max_tokens).toBe(256);
        // No tools means no tool_choice at all — nothing to choose
        // between.
        expect('tool_choice' in args).toBe(false);
    });

    it('locks tool_choice to auto with disable_parallel_tool_use by default once tools are present', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hello' }],
                tools: [
                    {
                        type: 'function',
                        function: { name: 'lookup', parameters: { type: 'object' } },
                    },
                ],
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        // Legacy puter.js default: parallel tool use stays off unless the
        // caller explicitly opts in.
        expect(args.tool_choice).toEqual({
            type: 'auto',
            disable_parallel_tool_use: true,
        });
    });

    it('omits tool_choice when parallel calls are explicitly allowed and the choice is the default auto', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hello' }],
                tools: [
                    {
                        type: 'function',
                        function: { name: 'lookup', parameters: { type: 'object' } },
                    },
                ],
                parallel_tool_calls: true,
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        expect('tool_choice' in args).toBe(false);
    });

    it('forwards a named tool_choice with disable_parallel_tool_use when parallel calls are off', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hello' }],
                tools: [
                    {
                        type: 'function',
                        function: { name: 'lookup', parameters: { type: 'object' } },
                    },
                ],
                tool_choice: { type: 'tool', name: 'lookup' },
                parallel_tool_calls: false,
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        expect(args.tool_choice).toEqual({
            type: 'tool',
            name: 'lookup',
            disable_parallel_tool_use: true,
        });
    });

    it('never sets disable_parallel_tool_use when tool_choice is none', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hello' }],
                tools: [
                    {
                        type: 'function',
                        function: { name: 'lookup', parameters: { type: 'object' } },
                    },
                ],
                tool_choice: { type: 'none' },
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        expect(args.tool_choice).toEqual({ type: 'none' });
    });

    it('normalizes a raw wire-form tool_choice instead of spreading it verbatim', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hello' }],
                tools: [
                    {
                        type: 'function',
                        function: { name: 'lookup', parameters: { type: 'object' } },
                    },
                ],
                // A bare 'auto' string, as a raw `/drivers/call` caller on
                // the old OpenAI wire form would still send.
                tool_choice: 'auto' as never,
                parallel_tool_calls: false,
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        // Spreading the raw string would have produced character-indexed
        // keys ({0:'a', 1:'u', ...}) instead of a real tool_choice object.
        expect(args.tool_choice).toEqual({
            type: 'auto',
            disable_parallel_tool_use: true,
        });
    });

    it('forwards max_tokens 0 instead of substituting the model default', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hello' }],
                max_tokens: 0,
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        expect(args.max_tokens).toBe(0);
    });

    // With no explicit max_tokens the ceiling has to come from the entry being
    // called. Deriving it from a second lookup by name-or-alias instead capped
    // at 4096 every id the catalog doesn't also list among that entry's own
    // aliases -- which is every dated id.
    it.each(CLAUDE_MODELS.map((m) => ({ id: m.id, ceiling: m.max_tokens })))(
        'defaults max_tokens to the catalog ceiling for $id',
        async ({ id, ceiling }) => {
            const { provider } = makeProvider();
            messagesCreateMock.mockResolvedValueOnce(baseResponse);

            await withTestActor(() =>
                provider.complete({
                    model: id,
                    messages: [{ role: 'user', content: 'hello' }],
                }),
            );

            const [args] = messagesCreateMock.mock.calls[0]!;
            expect(args.max_tokens).toBe(ceiling);
        },
    );

    // A name with no catalog entry is silently served by the default model,
    // so the ceiling is that entry's own — not the 4096 floor the old second
    // lookup fell back to. Unreachable through ChatCompletionDriver (which
    // rejects unknown ids), but pinned here so the fallback's cost profile
    // can't drift unnoticed for direct callers.
    it('defaults max_tokens to the default model ceiling for an unknown name', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-model-that-does-not-exist',
                messages: [{ role: 'user', content: 'hello' }],
            }),
        );

        const fallback = CLAUDE_MODELS.find(
            (m) => m.id === provider.getDefaultModel(),
        )!;
        const [args] = messagesCreateMock.mock.calls[0]!;
        expect(args.model).toBe(fallback.id);
        expect(args.max_tokens).toBe(fallback.max_tokens);
    });

    it('extracts system messages and forwards them as the top-level `system` field', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [
                    { role: 'system', content: 'be brief' },
                    { role: 'user', content: 'hi' },
                ],
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        expect(args.system).toBeDefined();
        // Only the user message should remain in the messages array.
        expect(args.messages).toEqual([{ role: 'user', content: 'hi' }]);
    });

    it('converts OpenAI-shaped tool_calls on assistant messages into Claude tool_use content blocks', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [
                    { role: 'user', content: 'do tool call' },
                    {
                        role: 'assistant',
                        content: 'here you go',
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
                    } as never,
                ],
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        const assistant = args.messages[1];
        expect(assistant.role).toBe('assistant');
        // tool_calls is removed from the assistant message; content array now
        // contains the tool_use block.
        expect('tool_calls' in assistant).toBe(false);
        const toolUse = (assistant.content as Array<Record<string, unknown>>).find(
            (c) => c.type === 'tool_use',
        );
        expect(toolUse).toMatchObject({
            id: 'call_1',
            name: 'lookup',
        });
        // String arguments are JSON-parsed into a dictionary because Claude
        // requires tool_use.input to be a dict.
        expect(toolUse!.input).toEqual({ q: 'puter' });
    });

    it('splices round-tripped reasoning_details back in ahead of the content', async () => {
        // The replay contract for a normalized Claude turn: the caller resends
        // the whole message, and the thinking blocks have to reach Anthropic
        // with their signature intact and leading the content array (Anthropic
        // rejects both a missing signature and a trailing thinking block).
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [
                    { role: 'user', content: 'think then call a tool' },
                    {
                        role: 'assistant',
                        content: 'here you go',
                        reasoning: 'step one',
                        refusal: null,
                        reasoning_details: [
                            {
                                type: 'thinking',
                                thinking: 'step one',
                                signature: 'sig_1',
                            },
                            { type: 'redacted_thinking', data: 'ENC' },
                        ],
                        tool_calls: [
                            {
                                id: 'call_1',
                                type: 'function',
                                function: {
                                    name: 'lookup',
                                    arguments: '{\"q\":\"puter\"}',
                                },
                            },
                        ],
                    } as never,
                ],
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        const assistant = args.messages[1] as Record<string, unknown>;
        const content = assistant.content as Array<Record<string, unknown>>;
        // Thinking blocks lead, verbatim; string content became a text block;
        // the tool_use block is appended after.
        expect(content).toEqual([
            { type: 'thinking', thinking: 'step one', signature: 'sig_1' },
            { type: 'redacted_thinking', data: 'ENC' },
            { type: 'text', text: 'here you go' },
            {
                type: 'tool_use',
                id: 'call_1',
                name: 'lookup',
                input: { q: 'puter' },
            },
        ]);
        // Output-only fields Anthropic rejects are stripped.
        expect('reasoning_details' in assistant).toBe(false);
        expect('reasoning' in assistant).toBe(false);
        expect('refusal' in assistant).toBe(false);
    });

    it('leaves the caller\'s message objects intact', async () => {
        // The driver reuses the same messages array across fallback attempts,
        // so stripping the output-only fields has to happen on a copy.
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        const callerMessage = Object.freeze({
            role: 'assistant',
            content: 'here you go',
            reasoning: 'step one',
            refusal: null,
            reasoning_details: Object.freeze([
                Object.freeze({
                    type: 'thinking',
                    thinking: 'step one',
                    signature: 'sig_1',
                }),
            ]),
        });
        const before = JSON.parse(JSON.stringify(callerMessage));

        // A frozen message would throw on `delete` in strict mode.
        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [callerMessage as never],
            }),
        );

        expect(callerMessage).toEqual(before);
        // ...and the provider still sent the spliced content upstream.
        const [args] = messagesCreateMock.mock.calls[0]!;
        const sent = args.messages[0] as Record<string, unknown>;
        expect('reasoning_details' in sent).toBe(false);
        expect(
            (sent.content as Array<Record<string, unknown>>)[0],
        ).toMatchObject({ type: 'thinking', signature: 'sig_1' });
    });

    it.each([
        ['string', '{"city":"Paris"}'],
        ['object', { city: 'Paris' }],
    ])(
        'drops a Gemini thought signature from a replayed tool call with %s arguments',
        async (_form, args) => {
            // A Gemini turn replayed against Claude on fallback keeps only
            // Anthropic-compatible metadata, including cache_control.
            const { provider } = makeProvider();
            messagesCreateMock.mockResolvedValueOnce(baseResponse);

            const messages = normalize_messages([
                { role: 'user', content: 'Weather in Paris?' },
                {
                    role: 'assistant',
                    content: null,
                    cache_control: { type: 'ephemeral', ttl: '1h' },
                    tool_calls: [
                        {
                            id: 'fc_1',
                            type: 'function',
                            function: { name: 'get_weather', arguments: args },
                            extra_content: {
                                google: { thought_signature: 'c2lnLTE=' },
                            },
                        },
                    ],
                },
                { role: 'tool', tool_call_id: 'fc_1', content: '18C' },
            ]);
            const before = JSON.parse(JSON.stringify(messages));

            await withTestActor(() =>
                provider.complete({
                    model: 'claude-haiku-4-5-20251001',
                    messages,
                }),
            );

            const [sent] = messagesCreateMock.mock.calls[0]!;
            expect(sent.messages[1].content).toEqual([
                {
                    type: 'tool_use',
                    id: 'fc_1',
                    name: 'get_weather',
                    input: { city: 'Paris' },
                    cache_control: { type: 'ephemeral', ttl: '1h' },
                },
            ]);
            // The driver hands these same objects to the next fallback route.
            expect(messages).toEqual(before);
            expect(messages[1].content[0].extra_content).toEqual({
                google: { thought_signature: 'c2lnLTE=' },
            });
        },
    );

    it('survives the same messages array being sent twice', async () => {
        // This is the fallback hazard the copy-on-write exists for: the driver
        // reuses one messages array across attempts, so if attempt 1 strips
        // `reasoning_details` in place, attempt 2 sends a message with no
        // thinking blocks and Anthropic rejects the continuation. Two
        // sequential calls over one shared array reproduce that at the
        // provider level; the real fallback loop is driven end-to-end by
        // "hands every fallback attempt the same messages array" in
        // ChatCompletionDriver.test.ts.
        const { provider } = makeProvider();
        messagesCreateMock
            .mockResolvedValueOnce(baseResponse)
            .mockResolvedValueOnce(baseResponse);

        const messages = [
            { role: 'user', content: 'think then call a tool' },
            {
                role: 'assistant',
                content: 'here you go',
                reasoning: 'step one',
                refusal: null,
                reasoning_details: [
                    {
                        type: 'thinking',
                        thinking: 'step one',
                        signature: 'sig_1',
                    },
                ],
            },
        ];
        const before = structuredClone(messages);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: messages as never,
            }),
        );
        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: messages as never,
            }),
        );

        // The caller's array is untouched by either attempt...
        expect(messages).toEqual(before);
        // ...so both attempts sent the thinking block with its signature.
        for (const call of messagesCreateMock.mock.calls.slice(0, 2)) {
            const sent = call[0].messages[1] as Record<string, unknown>;
            const content = sent.content as Array<Record<string, unknown>>;
            expect(content[0]).toEqual({
                type: 'thinking',
                thinking: 'step one',
                signature: 'sig_1',
            });
        }
    });

    it('strips output-only reasoning fields even with no reasoning_details', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [
                    {
                        role: 'assistant',
                        content: 'plain reply',
                        reasoning: 'leftover',
                        refusal: null,
                    } as never,
                ],
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        const assistant = args.messages[0] as Record<string, unknown>;
        expect('reasoning' in assistant).toBe(false);
        expect('refusal' in assistant).toBe(false);
        // Content is untouched when there was nothing to splice.
        expect(assistant.content).toBe('plain reply');
    });

    it('converts a tool-role message with tool_call_id into a user-role tool_result block', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [
                    { role: 'user', content: 'do tool call' },
                    {
                        role: 'tool',
                        tool_call_id: 'call_1',
                        content: 'the-result',
                    } as never,
                ],
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        const last = args.messages[args.messages.length - 1];
        // Claude's tool result is a user message containing a tool_result block.
        expect(last.role).toBe('user');
        expect(last.content[0]).toEqual({
            type: 'tool_result',
            tool_use_id: 'call_1',
            content: 'the-result',
        });
    });

    it('omits temperature for opus 4.7 (rejects non-default sampling)', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-opus-4-7',
                messages: [{ role: 'user', content: 'hi' }],
                temperature: 0.5,
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        expect('temperature' in args).toBe(false);
    });

    it('forwards reasoning_effort as the adaptive thinking config on opus 4.7', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-opus-4-7',
                messages: [{ role: 'user', content: 'hi' }],
                reasoning_effort: 'high',
            } as never),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        // Opus 4.7 uses adaptive thinking with a summarized display so users
        // still see reasoning in the stream.
        expect(args.thinking).toEqual({
            type: 'adaptive',
            display: 'summarized',
        });
    });

    it.each([
        'claude-fable-5-2',
        'claude-fable-5-1',
        'claude-haiku-5-5',
        'claude-opus-5-6',
        'claude-opus-5-5',
        'claude-sonnet-5-6',
        'claude-sonnet-5-5',
        'claude-sonnet-5',
    ])(
        'omits temperature for %s',
        async (model) => {
            const { provider } = makeProvider();
            messagesCreateMock.mockResolvedValueOnce(baseResponse);

            await withTestActor(() =>
                provider.complete({
                    model,
                    messages: [{ role: 'user', content: 'hi' }],
                    temperature: 0.5,
                }),
            );

            const [args] = messagesCreateMock.mock.calls[0]!;
            expect('temperature' in args).toBe(false);
        },
    );

    it.each([
        'claude-fable-5-2',
        'claude-fable-5-1',
        'claude-haiku-5-5',
        'claude-opus-5-6',
        'claude-opus-5-5',
        'claude-sonnet-5-6',
        'claude-sonnet-5-5',
        'claude-sonnet-5',
    ])(
        'uses adaptive thinking and output effort on %s',
        async (model) => {
            const { provider } = makeProvider();
            messagesCreateMock.mockResolvedValueOnce(baseResponse);

            await withTestActor(() =>
                provider.complete({
                    model,
                    messages: [{ role: 'user', content: 'hi' }],
                    reasoning_effort: 'high',
                } as never),
            );

            const [args] = messagesCreateMock.mock.calls[0]!;
            expect(args.thinking).toEqual({
                type: 'adaptive',
                display: 'summarized',
            });
            expect(args.output_config).toEqual({ effort: 'high' });
            expect('temperature' in args).toBe(false);
        },
    );

    it('forwards reasoning_effort as adaptive thinking + output_config effort on opus 5.5', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-opus-5-5',
                messages: [{ role: 'user', content: 'hi' }],
                reasoning_effort: 'low',
                temperature: 0.5,
            } as never),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        // Opus 5.5 rejects disabled thinking, `budget_tokens`, and sampling params.
        expect(args.thinking).toEqual({
            type: 'adaptive',
            display: 'summarized',
        });
        expect(args.output_config).toEqual({ effort: 'low' });
        expect('temperature' in args).toBe(false);
    });

    it('builds an enabled thinking budget from reasoning_effort on older Sonnet models', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-3-7-sonnet-20250219',
                messages: [{ role: 'user', content: 'hi' }],
                reasoning_effort: 'low',
            } as never),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        expect(args.thinking).toEqual({
            type: 'enabled',
            budget_tokens: 1024,
        });
        // Provider locks temperature=1 when thinking is enabled.
        expect(args.temperature).toBe(1);
    });
});

// ── Model resolution ────────────────────────────────────────────────

describe('ClaudeProvider model resolution', () => {
    const baseResponse = {
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 1, output_tokens: 1 },
    };

    it.each([
        ['sonnet-5.5', 'claude-sonnet-5-5'],
        ['sonnet-5-5', 'claude-sonnet-5-5'],
        ['opus-5', 'claude-opus-5'],
        ['fable-5.2', 'claude-fable-5-2'],
        ['opus-4.5', 'claude-opus-4-5-20251101'],
        ['haiku-5.5', 'claude-haiku-5-5'],
    ])('resolves the short name %s to %s', async (model, id) => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model,
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        expect(messagesCreateMock.mock.calls[0]![0].model).toBe(id);
    });

    it('gives every Claude model its name without the claude- prefix', () => {
        for (const m of CLAUDE_MODELS) {
            const short = m.id.replace(/^claude-/, '').replace(/-\d{8}$/, '');
            expect(m.aliases).toContain(short);
        }
    });

    it('resolves an alias to its canonical id', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                // claude-haiku is an alias of claude-haiku-4-5-20251001.
                model: 'claude-haiku',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        expect(messagesCreateMock.mock.calls[0]![0].model).toBe(
            'claude-haiku-4-5-20251001',
        );
        expect(recordSpy).toHaveBeenCalledWith(
            expect.any(Object),
            expect.anything(),
            'claude:claude-haiku-4-5-20251001',
            expect.any(Object),
        );
    });

    it.each([
        'claude-fable-5-2',
        'claude-fable-5-2-latest',
        'claude-fable-5.2',
        'anthropic/claude-fable-5-2',
    ])(
        'routes %s to Fable 5.2 with published rates',
        async (model) => {
            const { provider } = makeProvider();
            messagesCreateMock.mockResolvedValueOnce({
                content: [{ type: 'text', text: 'ok' }],
                usage: {
                    input_tokens: 100,
                    output_tokens: 50,
                    cache_read_input_tokens: 1000,
                    cache_creation_input_tokens: 200,
                    cache_creation: {
                        ephemeral_5m_input_tokens: 150,
                        ephemeral_1h_input_tokens: 50,
                    },
                },
            });

            await withTestActor(() =>
                provider.complete({
                    model,
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            );

            expect(messagesCreateMock.mock.calls[0]![0].model).toBe(
                'claude-fable-5-2',
            );
            const fable52 = CLAUDE_MODELS.find(
                (m) => m.id === 'claude-fable-5-2',
            )!;
            expect(fable52.costs).toMatchObject({
                input_tokens: 800,
                output_tokens: 4000,
                cache_read_input_tokens: 20,
                ephemeral_5m_input_tokens: 1000,
                ephemeral_1h_input_tokens: 1600,
            });
            expect(fable52.serviceSpeedRates?.fast).toMatchObject({
                input_tokens: 1600,
                output_tokens: 8000,
                cache_read_input_tokens: 40,
                ephemeral_5m_input_tokens: 2000,
                ephemeral_1h_input_tokens: 3200,
            });
            expect(fable52.context).toBe(1_000_000);
            expect(fable52.max_tokens).toBe(128_000);
            const [, , prefix, overrides] = recordSpy.mock.calls[0]!;
            expect(prefix).toBe('claude:claude-fable-5-2');
            expect(overrides).toMatchObject({
                input_tokens: 100 * Number(fable52.costs.input_tokens),
                output_tokens: 50 * Number(fable52.costs.output_tokens),
                cache_read_input_tokens:
                    1000 * Number(fable52.costs.cache_read_input_tokens),
                ephemeral_5m_input_tokens:
                    150 * Number(fable52.costs.ephemeral_5m_input_tokens),
                ephemeral_1h_input_tokens:
                    50 * Number(fable52.costs.ephemeral_1h_input_tokens),
            });
        },
    );

    it('routes the bare claude-fable alias to fable 5.1 rather than fable 5', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-fable',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        expect(messagesCreateMock.mock.calls[0]![0].model).toBe(
            'claude-fable-5-1',
        );
    });

    it('routes the bare claude-opus alias to opus 5.6 rather than opus 5.5', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-opus',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        expect(messagesCreateMock.mock.calls[0]![0].model).toBe(
            'claude-opus-5-6',
        );
    });

    it('routes the bare claude-sonnet alias to sonnet 5.6 rather than sonnet 5.5', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'claude-sonnet',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        expect(messagesCreateMock.mock.calls[0]![0].model).toBe(
            'claude-sonnet-5-6',
        );
    });

        it('falls back to the default model when given an unknown id', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce(baseResponse);

        await withTestActor(() =>
            provider.complete({
                model: 'totally-not-a-real-model',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        expect(messagesCreateMock.mock.calls[0]![0].model).toBe(
            'claude-haiku-4-5-20251001',
        );
    });
});

// ── Non-stream completion ───────────────────────────────────────────

describe('ClaudeProvider.complete non-stream output', () => {
    it.each([
        ['claude-haiku-5-5', 'claude-haiku-5-5', 10, 12.5, 20, 1, 50],
        ['anthropic/claude-haiku-5-5', 'claude-haiku-5-5', 10, 12.5, 20, 1, 50],
        ['claude-haiku-5.5', 'claude-haiku-5-5', 10, 12.5, 20, 1, 50],
        ['claude-haiku-5-5-latest', 'claude-haiku-5-5', 10, 12.5, 20, 1, 50],
        ['claude-opus-5-5', 'claude-opus-5-5', 400, 500, 800, 20, 2000],
        [
            'anthropic/claude-opus-5-5',
            'claude-opus-5-5',
            400,
            500,
            800,
            20,
            2000,
        ],
        ['claude-opus-5-6', 'claude-opus-5-6', 400, 500, 800, 20, 2000],
        ['claude-opus-5.6', 'claude-opus-5-6', 400, 500, 800, 20, 2000],
        ['claude-opus', 'claude-opus-5-6', 400, 500, 800, 20, 2000],
        ['claude-opus-latest', 'claude-opus-5-6', 400, 500, 800, 20, 2000],
        ['claude-opus-5-5-latest', 'claude-opus-5-5', 400, 500, 800, 20, 2000],
        ['claude-opus-5-latest', 'claude-opus-5', 500, 625, 1000, 50, 2500],
        ['claude-sonnet-5-5', 'claude-sonnet-5-5', 200, 250, 400, 10, 1000],
        ['claude-sonnet-5-6', 'claude-sonnet-5-6', 200, 250, 400, 10, 1000],
        ['sonnet-5.6', 'claude-sonnet-5-6', 200, 250, 400, 10, 1000],
        ['claude-sonnet', 'claude-sonnet-5-6', 200, 250, 400, 10, 1000],
        ['claude-sonnet-latest', 'claude-sonnet-5-6', 200, 250, 400, 10, 1000],
        ['claude-sonnet-5', 'claude-sonnet-5', 200, 250, 400, 20, 1000],
    ])(
        'resolves and meters %s at its current rates',
        async (model, canonicalId, input, write5m, write1h, cached, output) => {
            const { provider } = makeProvider();
            messagesCreateMock.mockResolvedValueOnce({
                content: [{ type: 'text', text: 'ok' }],
                usage: {
                    input_tokens: 100,
                    output_tokens: 50,
                    cache_creation_input_tokens: 30,
                    cache_creation: {
                        ephemeral_5m_input_tokens: 10,
                        ephemeral_1h_input_tokens: 20,
                    },
                    cache_read_input_tokens: 1000,
                },
            });
            await withTestActor(() =>
                provider.complete({
                    model,
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            );
            expect(modelLookupNames(await provider.models())).toContain(model);
            const [args] = messagesCreateMock.mock.calls[0]!;
            expect(args.model).toBe(canonicalId);
            expect(args.max_tokens).toBe(128_000);
            const [, , prefix, overrides] = recordSpy.mock.calls[0]!;
            expect(prefix).toBe(`claude:${canonicalId}`);
            expect(overrides).toMatchObject({
                input_tokens: 100 * Number(input),
                output_tokens: 50 * Number(output),
                ephemeral_5m_input_tokens: 10 * Number(write5m),
                ephemeral_1h_input_tokens: 20 * Number(write1h),
                cache_read_input_tokens: 1000 * Number(cached),
            });
        },
    );

    it('returns the message verbatim and meters input/output/cache token costs', async () => {
        const { provider } = makeProvider();
        const msg = {
            content: [{ type: 'text', text: 'hi there' }],
            usage: {
                input_tokens: 100,
                output_tokens: 50,
                cache_creation_input_tokens: 5,
                cache_read_input_tokens: 10,
            },
        };
        messagesCreateMock.mockResolvedValueOnce(msg);

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        )) as { message: typeof msg; usage: Record<string, number> };

        expect(result.message).toBe(msg);
        expect(result.usage.input_tokens).toBe(100);
        expect(result.usage.output_tokens).toBe(50);
        expect(result.usage.ephemeral_5m_input_tokens).toBe(5);
        expect(result.usage.cache_read_input_tokens).toBe(10);

        // claude-haiku-4-5-20251001 costs from the model row.
        const haiku = CLAUDE_MODELS.find(
            (m) => m.id === 'claude-haiku-4-5-20251001',
        )!;
        expect(recordSpy).toHaveBeenCalledTimes(1);
        const [usage, actor, prefix, overrides] = recordSpy.mock.calls[0]!;
        expect(actor).toBe(SYSTEM_ACTOR);
        expect(prefix).toBe('claude:claude-haiku-4-5-20251001');
        expect(usage.input_tokens).toBe(100);
        expect(overrides.input_tokens).toBe(
            100 * Number(haiku.costs.input_tokens),
        );
        expect(overrides.output_tokens).toBe(
            50 * Number(haiku.costs.output_tokens),
        );
        expect(overrides.cache_read_input_tokens).toBe(
            10 * Number(haiku.costs.cache_read_input_tokens),
        );
    });

    it('reports finish_reason "stop" on the wire even for a tool_use stop, with the real reason in stopReason', async () => {
        const { provider } = makeProvider();
        const msg = {
            content: [
                { type: 'tool_use', id: 'tu_1', name: 'lookup', input: {} },
            ],
            stop_reason: 'tool_use',
            usage: { input_tokens: 10, output_tokens: 5 },
        };
        messagesCreateMock.mockResolvedValueOnce(msg);

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        )) as { finish_reason: string; stopReason: string };

        expect(result.finish_reason).toBe('stop');
        expect(result.stopReason).toBe('tool_use');
    });

    it('meters fable 5.1 cache reads at its reduced rate, not the 0.1x used elsewhere', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'ok' }],
            usage: {
                input_tokens: 100,
                output_tokens: 50,
                cache_read_input_tokens: 1000,
            },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'claude-fable-5-1',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        const fable51 = CLAUDE_MODELS.find((m) => m.id === 'claude-fable-5-1')!;
        const fable5 = CLAUDE_MODELS.find((m) => m.id === 'claude-fable-5')!;
        // Same per-token price as Fable 5 except cache reads at a quarter of the rate.
        expect(fable51.costs.input_tokens).toBe(fable5.costs.input_tokens);
        expect(fable51.costs.output_tokens).toBe(fable5.costs.output_tokens);
        expect(Number(fable51.costs.cache_read_input_tokens)).toBeCloseTo(
            Number(fable5.costs.cache_read_input_tokens) / 4,
        );

        const [, , prefix, overrides] = recordSpy.mock.calls[0]!;
        expect(prefix).toBe('claude:claude-fable-5-1');
        expect(overrides.input_tokens).toBe(
            100 * Number(fable51.costs.input_tokens),
        );
        expect(overrides.output_tokens).toBe(
            50 * Number(fable51.costs.output_tokens),
        );
        expect(overrides.cache_read_input_tokens).toBeCloseTo(
            1000 * Number(fable51.costs.cache_read_input_tokens),
        );
    });

    it('bills the compaction pass by summing usage.iterations', async () => {
        const { provider } = makeProvider();
        // Per Anthropic: top-level input/output reflect only the message pass;
        // the compaction pass lives in `iterations` and must be summed to bill.
        const msg = {
            content: [{ type: 'text', text: 'done' }],
            usage: {
                input_tokens: 23000, // message pass only (NOT the total)
                output_tokens: 1000,
                iterations: [
                    {
                        type: 'compaction',
                        input_tokens: 180000,
                        output_tokens: 3500,
                    },
                    { type: 'message', input_tokens: 23000, output_tokens: 1000 },
                ],
            },
        };
        messagesCreateMock.mockResolvedValueOnce(msg);

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
                compaction: true,
            }),
        )) as { usage: Record<string, number> };

        // Totals are the SUM across iterations, not the top-level fields.
        expect(result.usage.input_tokens).toBe(203000); // 180000 + 23000
        expect(result.usage.output_tokens).toBe(4500); // 3500 + 1000
        // The reported breakdown mirrors upstream: top-level plus the passes.
        const details = (
            result as unknown as {
                usageDetails: { inputTokens: number; iterations: unknown[] };
            }
        ).usageDetails;
        expect(details.inputTokens).toBe(23000);
        expect(details.iterations).toHaveLength(2);

        const haiku = CLAUDE_MODELS.find(
            (m) => m.id === 'claude-haiku-4-5-20251001',
        )!;
        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage.input_tokens).toBe(203000);
        expect(overrides.input_tokens).toBe(
            203000 * Number(haiku.costs.input_tokens),
        );
        expect(overrides.output_tokens).toBe(
            4500 * Number(haiku.costs.output_tokens),
        );
    });

    it('bills the cache reads and writes of the compaction pass', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'done' }],
            usage: {
                input_tokens: 2000,
                output_tokens: 300,
                cache_read_input_tokens: 500,
                cache_creation_input_tokens: 0,
                iterations: [
                    {
                        type: 'compaction',
                        input_tokens: 1000,
                        output_tokens: 3000,
                        cache_read_input_tokens: 150_000,
                        cache_creation_input_tokens: 5000,
                        cache_creation: {
                            ephemeral_5m_input_tokens: 4000,
                            ephemeral_1h_input_tokens: 1000,
                        },
                    },
                    {
                        type: 'message',
                        input_tokens: 2000,
                        output_tokens: 300,
                        cache_read_input_tokens: 500,
                        cache_creation_input_tokens: 0,
                        cache_creation: {
                            ephemeral_5m_input_tokens: 0,
                            ephemeral_1h_input_tokens: 0,
                        },
                    },
                ],
            },
        });

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
                compaction: true,
            }),
        )) as { usageDetails: Record<string, unknown> };

        expect(result.usageDetails).toMatchObject({
            inputTokens: 2000,
            outputTokens: 300,
            cacheReadTokens: 500,
        });
        expect(result.usageDetails).not.toHaveProperty('cacheWrite5mTokens');
        expect(result.usageDetails).not.toHaveProperty('cacheWrite1hTokens');

        const haiku = CLAUDE_MODELS.find(
            (m) => m.id === 'claude-haiku-4-5-20251001',
        )!;
        const [usage, , , overrides] = recordSpy.mock.calls[0]!;
        expect(usage).toMatchObject({
            input_tokens: 3000,
            output_tokens: 3300,
            cache_read_input_tokens: 150_500,
            ephemeral_5m_input_tokens: 4000,
            ephemeral_1h_input_tokens: 1000,
        });
        expect(overrides.cache_read_input_tokens).toBe(
            150_500 * Number(haiku.costs.cache_read_input_tokens),
        );
        expect(overrides.ephemeral_5m_input_tokens).toBe(
            4000 * Number(haiku.costs.ephemeral_5m_input_tokens),
        );
        expect(overrides.ephemeral_1h_input_tokens).toBe(
            1000 * Number(haiku.costs.ephemeral_1h_input_tokens),
        );
    });

    it.each([
        ['no lifetime split', null, 4000, 0],
        [
            'a split covering part of them',
            { ephemeral_5m_input_tokens: 3000, ephemeral_1h_input_tokens: 0 },
            4000,
            0,
        ],
        [
            'only a 1h count',
            { ephemeral_1h_input_tokens: 1000 },
            3000,
            1000,
        ],
    ])('bills compaction cache writes reported with %s, uncovered ones as 5m writes', async (_label, cacheCreation, write5m, write1h) => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'done' }],
            usage: {
                input_tokens: 2000,
                output_tokens: 300,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                iterations: [
                    {
                        type: 'compaction',
                        input_tokens: 1000,
                        output_tokens: 3000,
                        cache_read_input_tokens: 0,
                        cache_creation_input_tokens: 4000,
                        cache_creation: cacheCreation,
                    },
                    {
                        type: 'message',
                        input_tokens: 2000,
                        output_tokens: 300,
                        cache_read_input_tokens: 0,
                        cache_creation_input_tokens: 0,
                        cache_creation: null,
                    },
                ],
            },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
                compaction: true,
            }),
        );

        const [usage] = recordSpy.mock.calls[0]!;
        expect(usage).toMatchObject({
            ephemeral_5m_input_tokens: write5m,
            ephemeral_1h_input_tokens: write1h,
        });
    });
});

// ── Streaming deltas ────────────────────────────────────────────────

describe('ClaudeProvider.complete streaming', () => {
    it.each([99_999, 100_000, 100_001])(
        'meters Haiku 5.5 at %s prompt tokens with cached input and a flat search fee',
        async (promptTokens) => {
            const { provider } = makeProvider();
            const usage = {
                input_tokens: promptTokens - 90_000,
                output_tokens: 50,
                cache_creation_input_tokens: 30_000,
                cache_creation: {
                    ephemeral_5m_input_tokens: 10_000,
                    ephemeral_1h_input_tokens: 20_000,
                },
                cache_read_input_tokens: 60_000,
                server_tool_use: { web_search_requests: 1 },
            };
            for (const stream of [false, true]) {
                if (stream) {
                    messagesStreamMock.mockReturnValueOnce(
                        makeStreamLike([], usage),
                    );
                } else {
                    messagesCreateMock.mockResolvedValueOnce({
                        content: [{ type: 'text', text: 'hi' }],
                        usage,
                    });
                }
                const result = await withTestActor(() =>
                    provider.complete({
                        model: 'claude-haiku-5-5',
                        messages: [{ role: 'user', content: 'hi' }],
                        stream,
                    }),
                );
                if (stream) {
                    const { chatStream } = makeCapturingChatStream();
                    await withTestActor(() =>
                        (
                            result as {
                                init_chat_stream: (params: {
                                    chatStream: AIChatStream;
                                }) => Promise<void>;
                            }
                        ).init_chat_stream({ chatStream }),
                    );
                }
                const multiplier = promptTokens > 100_000 ? 5 : 1;
                expect(recordSpy.mock.lastCall).toEqual([
                    {
                        input_tokens: promptTokens - 90_000,
                        output_tokens: 50,
                        ephemeral_5m_input_tokens: 10_000,
                        ephemeral_1h_input_tokens: 20_000,
                        cache_read_input_tokens: 60_000,
                        web_search_requests: 1,
                    },
                    SYSTEM_ACTOR,
                    'claude:claude-haiku-5-5',
                    {
                        input_tokens: (promptTokens - 90_000) * 10 * multiplier,
                        output_tokens: 50 * 50 * multiplier,
                        ephemeral_5m_input_tokens: 10_000 * 12.5 * multiplier,
                        ephemeral_1h_input_tokens: 20_000 * 20 * multiplier,
                        cache_read_input_tokens: 60_000 * multiplier,
                        web_search_requests: 1_000_000,
                    },
                ]);
            }
        },
    );

    it('rejects from complete() when the upstream refuses the stream, so the driver can fall back', async () => {
        const { provider } = makeProvider();
        const refused = Object.assign(new Error('Overloaded'), {
            status: 529,
        });
        messagesStreamMock.mockReturnValueOnce({
            ...makeStreamLike([]),
            withResponse: () => Promise.reject(refused),
        });

        // Thrown here, before a populator exists — a populator that failed
        // later would already have a 200 on the wire.
        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'claude-haiku-4-5-20251001',
                    messages: [{ role: 'user', content: 'say hi' }],
                    stream: true,
                }),
            ),
        ).rejects.toBe(refused);
    });

    it('restores uploaded file parts before a failed stream falls back', async () => {
        const { provider } = makeProvider();
        const { actor, path } = await makeUserWithFile();
        filesUploadMock.mockResolvedValue({ id: 'file_failed_stream' });
        const limited = Object.assign(new Error('Rate limit exceeded'), { status: 429 });
        messagesStreamMock.mockReturnValueOnce({
            ...makeStreamLike([]),
            async *[Symbol.asyncIterator]() {
                throw limited;
            },
        });
        const part: Record<string, unknown> = { puter_path: path };
        const result = await withTestActor(() => provider.complete({
            model: 'claude-haiku-4-5-20251001',
            messages: [{ role: 'user', content: [part] }],
            stream: true,
        }), actor);
        const { chatStream } = makeCapturingChatStream();
        if (!result.init_chat_stream) throw new Error('Expected a stream');
        await expect(withTestActor(() => result.init_chat_stream!({ chatStream }), actor))
            .rejects.toBe(limited);
        expect(part).toEqual({ puter_path: path });
        await result.finally_fn();
        expect(filesDeleteMock).toHaveBeenCalledWith('file_failed_stream', {
            betas: [FILES_API_BETA],
        });
    });

    it('deletes the uploaded files and hands back the puter_path when the stream is refused', async () => {
        const { provider } = makeProvider();
        const { actor, path } = await makeUserWithFile();
        filesUploadMock.mockResolvedValue({ id: 'file_stream_1' });
        const refused = Object.assign(new Error('Overloaded'), {
            status: 529,
        });
        messagesStreamMock.mockReturnValueOnce({
            ...makeStreamLike([]),
            withResponse: () => Promise.reject(refused),
        });

        const part: Record<string, unknown> = { puter_path: path };
        await expect(
            withTestActor(
                () =>
                    provider.complete({
                        model: 'claude-haiku-4-5-20251001',
                        messages: [{ role: 'user', content: [part] }],
                        stream: true,
                    }),
                actor,
            ),
        ).rejects.toBe(refused);

        expect(filesUploadMock).toHaveBeenCalledTimes(1);
        expect(filesDeleteMock).toHaveBeenCalledWith('file_stream_1', {
            betas: [FILES_API_BETA],
        });
        // The driver reuses this object on the fallback route, which has no
        // way to resolve a file we just deleted from our own account.
        expect(part).toEqual({ puter_path: path });
    });

    it('answers without waiting for the uploaded files to be deleted', async () => {
        const { provider } = makeProvider();
        const { actor, path } = await makeUserWithFile();
        filesUploadMock.mockResolvedValue({ id: 'file_reply_1' });
        // A delete that never settles must not hold the reply.
        filesDeleteMock.mockReturnValue(new Promise(() => {}));
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'hi' }],
            usage: { input_tokens: 1, output_tokens: 1 },
        });

        const result = await withTestActor(
            () =>
                provider.complete({
                    model: 'claude-haiku-4-5-20251001',
                    messages: [
                        { role: 'user', content: [{ puter_path: path }] },
                    ],
                }),
            actor,
        );

        expect(result).toMatchObject({ finish_reason: 'stop' });
        expect(filesDeleteMock).toHaveBeenCalledWith('file_reply_1', {
            betas: [FILES_API_BETA],
        });
    });

    it('hands a refused stream to the fallback without waiting for the deletes', async () => {
        const { provider } = makeProvider();
        const { actor, path } = await makeUserWithFile();
        filesUploadMock.mockResolvedValue({ id: 'file_stream_2' });
        filesDeleteMock.mockReturnValue(new Promise(() => {}));
        const refused = Object.assign(new Error('Overloaded'), {
            status: 529,
        });
        messagesStreamMock.mockReturnValueOnce({
            ...makeStreamLike([]),
            withResponse: () => Promise.reject(refused),
        });

        const part: Record<string, unknown> = { puter_path: path };
        await expect(
            withTestActor(
                () =>
                    provider.complete({
                        model: 'claude-haiku-4-5-20251001',
                        messages: [{ role: 'user', content: [part] }],
                        stream: true,
                    }),
                actor,
            ),
        ).rejects.toBe(refused);
        expect(filesDeleteMock).toHaveBeenCalledWith('file_stream_2', {
            betas: [FILES_API_BETA],
        });
        expect(part).toEqual({ puter_path: path });
    });

    it('leaves nothing unhandled when deleting an uploaded file fails', async () => {
        const { provider } = makeProvider();
        const { actor, path } = await makeUserWithFile();
        filesUploadMock.mockResolvedValue({ id: 'file_gone_1' });
        filesDeleteMock.mockRejectedValue(new Error('already gone'));
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'hi' }],
            usage: { input_tokens: 1, output_tokens: 1 },
        });
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
            await withTestActor(
                () =>
                    provider.complete({
                        model: 'claude-haiku-4-5-20251001',
                        messages: [
                            { role: 'user', content: [{ puter_path: path }] },
                        ],
                    }),
                actor,
            );
            await new Promise((resolve) => setTimeout(resolve, 20));
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
        expect(filesDeleteMock).toHaveBeenCalledWith('file_gone_1', {
            betas: [FILES_API_BETA],
        });
        expect(unhandled).toEqual([]);
    });

    it('surfaces a failure the event iterator swallowed instead of ending the stream clean', async () => {
        const { provider } = makeProvider();
        const dropped = Object.assign(new Error('Overloaded'), {
            status: 529,
        });
        // The SDK hands an error only to a reader already waiting on it; one
        // that lands earlier leaves the iterator reporting a plain end of
        // stream, so `errored` is the only thing left to go on.
        messagesStreamMock.mockReturnValueOnce({
            ...makeStreamLike([
                { type: 'message_start' },
                {
                    type: 'content_block_start',
                    content_block: { type: 'text' },
                },
                {
                    type: 'content_block_delta',
                    delta: { type: 'text_delta', text: 'half an ans' },
                },
            ]),
            errored: true,
            finalMessage: () => Promise.reject(dropped),
        });

        const result = await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'say hi' }],
                stream: true,
            }),
        );

        const harness = makeCapturingChatStream();
        await expect(
            (
                result as {
                    init_chat_stream: (p: {
                        chatStream: unknown;
                    }) => Promise<void>;
                }
            ).init_chat_stream({ chatStream: harness.chatStream }),
        ).rejects.toBe(dropped);

        // A truncated response reported as a success would also have been
        // billed for the tokens it did produce.
        expect(recordSpy).not.toHaveBeenCalled();
    });

    it('streams text_delta events as text and meters usage from message_delta + finalMessage', async () => {
        const { provider } = makeProvider();
        messagesStreamMock.mockReturnValueOnce(
            makeStreamLike(
                [
                    { type: 'message_start' },
                    {
                        type: 'content_block_start',
                        content_block: { type: 'text' },
                    },
                    {
                        type: 'content_block_delta',
                        delta: { type: 'text_delta', text: 'hel' },
                    },
                    {
                        type: 'content_block_delta',
                        delta: { type: 'text_delta', text: 'lo' },
                    },
                    { type: 'content_block_stop' },
                    {
                        type: 'message_delta',
                        usage: { input_tokens: 4, output_tokens: 2 },
                    },
                    { type: 'message_stop' },
                ],
                { input_tokens: 4, output_tokens: 2 },
            ),
        );

        const result = await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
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

        // Metering uses the finalMessage usage shape (input_tokens, output_tokens).
        const haiku = CLAUDE_MODELS.find(
            (m) => m.id === 'claude-haiku-4-5-20251001',
        )!;
        expect(recordSpy).toHaveBeenCalledTimes(1);
        const [, , prefix, overrides] = recordSpy.mock.calls[0]!;
        expect(prefix).toBe('claude:claude-haiku-4-5-20251001');
        expect(overrides.input_tokens).toBe(
            4 * Number(haiku.costs.input_tokens),
        );
        expect(overrides.output_tokens).toBe(
            2 * Number(haiku.costs.output_tokens),
        );
    });

    it('builds a tool_use block from content_block_start + input_json_delta + content_block_stop', async () => {
        const { provider } = makeProvider();
        messagesStreamMock.mockReturnValueOnce(
            makeStreamLike(
                [
                    { type: 'message_start' },
                    {
                        type: 'content_block_start',
                        content_block: {
                            type: 'tool_use',
                            id: 'call_1',
                            name: 'lookup',
                        },
                    },
                    {
                        type: 'content_block_delta',
                        delta: {
                            type: 'input_json_delta',
                            partial_json: '{"q":',
                        },
                    },
                    {
                        type: 'content_block_delta',
                        delta: {
                            type: 'input_json_delta',
                            partial_json: '"puter"}',
                        },
                    },
                    { type: 'content_block_stop' },
                    {
                        type: 'message_delta',
                        usage: { input_tokens: 1, output_tokens: 1 },
                    },
                    { type: 'message_stop' },
                ],
                { input_tokens: 1, output_tokens: 1 },
            ),
        );

        const result = await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'do tool call' }],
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

// ── Inline compaction ───────────────────────────────────────────────

describe('ClaudeProvider.complete compaction', () => {
    it('translates the neutral opt-in to context_management + the compaction beta', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'hi' }],
            usage: { input_tokens: 1, output_tokens: 1 },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
                compaction: { trigger_tokens: 50000 },
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        expect(args.context_management).toEqual({
            edits: [
                {
                    type: 'compact_20260112',
                    trigger: { type: 'input_tokens', value: 50000 },
                },
            ],
        });
        expect(args.betas).toContain('compact-2026-01-12');
    });

    it('emits a canonical compaction event from a streamed compaction block', async () => {
        const { provider } = makeProvider();
        messagesStreamMock.mockReturnValueOnce(
            makeStreamLike(
                [
                    { type: 'message_start' },
                    {
                        type: 'content_block_start',
                        content_block: {
                            type: 'compaction',
                            id: 'cmpct_1',
                            content: 'ENC', // Anthropic carries the summary here
                        },
                    },
                    { type: 'content_block_stop' },
                    {
                        type: 'message_delta',
                        usage: { input_tokens: 1, output_tokens: 1 },
                    },
                    { type: 'message_stop' },
                ],
                { input_tokens: 1, output_tokens: 1 },
            ),
        );

        const result = await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
                stream: true,
                compaction: true,
            }),
        );
        const harness = makeCapturingChatStream();
        await (
            result as {
                init_chat_stream: (p: { chatStream: unknown }) => Promise<void>;
            }
        ).init_chat_stream({ chatStream: harness.chatStream });

        const compaction = harness
            .events()
            .find((e) => e.type === 'compaction');
        expect(compaction).toEqual({
            type: 'compaction',
            id: 'cmpct_1',
            encrypted_content: 'ENC',
        });
    });

    it('emits a compaction streamed through compaction_delta at its own position, before later text', async () => {
        const { provider } = makeProvider();
        messagesStreamMock.mockReturnValueOnce(
            makeStreamLike([
                { type: 'message_start' },
                {
                    type: 'content_block_start',
                    index: 0,
                    content_block: { type: 'compaction', content: null },
                },
                {
                    type: 'content_block_delta',
                    index: 0,
                    delta: {
                        type: 'compaction_delta',
                        content: 'SUMMARY',
                        encrypted_content: 'OPAQUE',
                    },
                },
                { type: 'content_block_stop', index: 0 },
                {
                    type: 'content_block_start',
                    index: 1,
                    content_block: { type: 'text', text: '' },
                },
                {
                    type: 'content_block_delta',
                    index: 1,
                    delta: { type: 'text_delta', text: 'after' },
                },
                { type: 'content_block_stop', index: 1 },
                { type: 'message_stop' },
            ]),
        );

        const result = await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
                stream: true,
                compaction: true,
            }),
        );
        const harness = makeCapturingChatStream();
        await (
            result as {
                init_chat_stream: (p: { chatStream: unknown }) => Promise<void>;
            }
        ).init_chat_stream({ chatStream: harness.chatStream });

        const types = harness
            .events()
            .map((e) => e.type)
            .filter((t) => t === 'compaction' || t === 'text');
        expect(types).toEqual(['compaction', 'text']);
        expect(
            harness.events().find((e) => e.type === 'compaction')
                ?.encrypted_content,
        ).toBe('SUMMARY');
    });

    it('enables the compaction beta when a round-tripped compaction block is resent (no opt-in)', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 1, output_tokens: 1 },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [
                    { role: 'user', content: 'continue' },
                    {
                        role: 'assistant',
                        content: [
                            {
                                type: 'compaction',
                                id: 'cmpct_1',
                                encrypted_content: 'ENC',
                            },
                        ],
                    },
                ],
                // note: no `compaction`/`context_management` opt-in
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        expect(args.betas).toContain('compact-2026-01-12');
        // No new compaction was requested, so no context_management is sent.
        expect(args.context_management).toBeUndefined();
    });

    it('surfaces a compaction block from a non-streaming response as result.compaction', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [
                { type: 'text', text: 'done' },
                {
                    type: 'compaction',
                    id: 'cmpct_2',
                    content: 'ENC2', // Anthropic carries the summary here
                },
            ],
            usage: { input_tokens: 1, output_tokens: 1 },
        });

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
                compaction: true,
            }),
        )) as { compaction?: { id?: string; encrypted_content: string } };

        // Anthropic's `content` is surfaced under the unified `encrypted_content`.
        expect(result.compaction).toEqual({
            type: 'compaction',
            id: 'cmpct_2',
            encrypted_content: 'ENC2',
        });
    });

    it('maps a round-tripped compaction block back to Anthropic `content` on input', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 1, output_tokens: 1 },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [
                    { role: 'user', content: 'continue' },
                    {
                        role: 'assistant',
                        content: [
                            { type: 'compaction', encrypted_content: 'SUMMARY' },
                        ],
                    },
                ],
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        const compactionBlock = args.messages
            .flatMap((m: { content?: unknown[] }) =>
                Array.isArray(m.content) ? m.content : [],
            )
            .find((c: { type?: string }) => c?.type === 'compaction');
        // Internal `encrypted_content` carrier → Anthropic native `content`.
        expect(compactionBlock).toEqual({
            type: 'compaction',
            content: 'SUMMARY',
        });
    });

    it('preserves the reply text when an assistant turn carries compaction + text', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 1, output_tokens: 1 },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [
                    {
                        role: 'assistant',
                        content: [
                            { type: 'compaction', encrypted_content: 'SUMMARY' },
                            { type: 'text', text: 'earlier reply' },
                        ],
                    },
                    { role: 'user', content: 'continue' },
                ],
            }),
        );

        const [args] = messagesCreateMock.mock.calls[0]!;
        const blocks = args.messages.flatMap((m: { content?: unknown[] }) =>
            Array.isArray(m.content) ? m.content : [],
        );
        // Compaction mapped to Anthropic `content`, AND the reply text kept.
        expect(blocks).toContainEqual({
            type: 'compaction',
            content: 'SUMMARY',
        });
        expect(blocks).toContainEqual({ type: 'text', text: 'earlier reply' });
    });
});

// -- Metering ----------------------------------------------------

describe('ClaudeProvider metering', () => {
    it('does not double-bill thinking tokens: output_tokens already includes them', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'hi' }],
            usage: {
                input_tokens: 100,
                output_tokens: 233,
                output_tokens_details: { thinking_tokens: 110 },
            },
        });

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        )) as { usage: Record<string, number>; usageDetails: { reasoningTokens?: number } };

        expect('thinking_tokens' in result.usage).toBe(false);
        expect(result.usage.output_tokens).toBe(233);
        expect(result.usageDetails.reasoningTokens).toBe(110);

        const haiku = CLAUDE_MODELS.find((m) => m.id === 'claude-haiku-4-5-20251001')!;
        const [, , , overrides] = recordSpy.mock.calls[0]!;
        // Billed once, at the plain output rate — not inflated by a second
        // thinking_tokens line.
        expect(overrides.output_tokens).toBe(233 * Number(haiku.costs.output_tokens));
        expect('thinking_tokens' in overrides).toBe(false);
    });

    it.each(['claude-opus-5-5', 'claude-fable-5-2'])('bills at fast rates for %s when the upstream reports fast usage', async (model) => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'hi' }],
            usage: {
                input_tokens: 10, output_tokens: 5, speed: 'fast',
                cache_creation: { ephemeral_5m_input_tokens: 7, ephemeral_1h_input_tokens: 3 },
                cache_read_input_tokens: 20,
            },
        });

        const result = (await withTestActor(() =>
            provider.complete({
                model,
                messages: [{ role: 'user', content: 'hi' }],
                speed: 'fast',
            }),
        )) as { usage: Record<string, number>; usageDetails: { speed?: string } };

        expect(result.usage.fast_input_tokens).toBe(10);
        expect(result.usage.fast_output_tokens).toBe(5);
        expect('input_tokens' in result.usage).toBe(false);
        expect(result.usageDetails.speed).toBe('fast');

        const selectedModel = CLAUDE_MODELS.find((m) => m.id === model)!;
        const [, , prefix, overrides] = recordSpy.mock.calls[0]!;
        expect(prefix).toBe(`claude:${model}`);
        const fastRates = selectedModel.serviceSpeedRates!.fast as Record<string, number>;
        expect(overrides.fast_input_tokens).toBe(10 * fastRates.input_tokens);
        expect(overrides.fast_output_tokens).toBe(5 * fastRates.output_tokens);
        expect(overrides.fast_ephemeral_5m_input_tokens).toBe(7 * fastRates.ephemeral_5m_input_tokens);
        expect(overrides.fast_ephemeral_1h_input_tokens).toBe(3 * fastRates.ephemeral_1h_input_tokens);
        expect(overrides.fast_cache_read_input_tokens).toBe(20 * fastRates.cache_read_input_tokens);
    });

    it('bills at standard rates when fast mode was requested but not granted by the upstream', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'hi' }],
            usage: { input_tokens: 10, output_tokens: 5, speed: 'standard' },
        });

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'claude-opus-5-5',
                messages: [{ role: 'user', content: 'hi' }],
                speed: 'fast',
            }),
        )) as { usage: Record<string, number> };

        expect(result.usage.input_tokens).toBe(10);
        expect('fast_input_tokens' in result.usage).toBe(false);
    });

    it.each([
        [429, "This request would exceed your organization's rate limit of 0 fast mode input tokens per minute"],
        [529, 'Overloaded'],
        [529, 'Fast mode capacity unavailable'],
    ])('retries at standard speed on Claude after fast capacity failure %s', async (status, message) => {
        const { provider } = makeProvider();
        const fastLimited = Object.assign(
            new Error(message),
            { status },
        );
        messagesCreateMock.mockRejectedValueOnce(fastLimited).mockResolvedValueOnce({
            content: [{ type: 'text', text: 'hi' }],
            usage: { input_tokens: 10, output_tokens: 5, speed: 'standard' },
        });

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'claude-opus-5-5',
                messages: [{ role: 'user', content: 'hi' }],
                speed: 'fast',
            }),
        )) as { usage: Record<string, number> };

        expect(messagesCreateMock).toHaveBeenCalledTimes(2);
        expect(messagesCreateMock.mock.calls[0]![0].speed).toBe('fast');
        expect('speed' in messagesCreateMock.mock.calls[1]![0]).toBe(false);
        expect(result.usage.input_tokens).toBe(10);
        expect('fast_input_tokens' in result.usage).toBe(false);
    });

    it('does not retry an ordinary 429 on a fast-mode request', async () => {
        const { provider } = makeProvider();
        const limited = Object.assign(new Error('rate limited'), { status: 429 });
        messagesCreateMock.mockRejectedValueOnce(limited);

        await expect(
            withTestActor(() =>
                provider.complete({
                    model: 'claude-opus-5-5',
                    messages: [{ role: 'user', content: 'hi' }],
                    speed: 'fast',
                }),
            ),
        ).rejects.toBe(limited);
        expect(messagesCreateMock).toHaveBeenCalledTimes(1);
    });

    it('meters web_search_requests at 1,000,000 µ¢ per request', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'hi' }],
            usage: {
                input_tokens: 10,
                output_tokens: 5,
                server_tool_use: { web_search_requests: 2 },
            },
        });

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
                tools: [{ type: 'web_search' }],
            }),
        )) as { usage: Record<string, number>; usageDetails: { webSearchRequests?: number } };

        expect(result.usage.web_search_requests).toBe(2);
        expect(result.usageDetails.webSearchRequests).toBe(2);
        const [, , , overrides] = recordSpy.mock.calls[0]!;
        expect(overrides.web_search_requests).toBe(2 * 1_000_000);
    });

    // Warnings dedupe per process, so this pair is used by this test alone.
    it('warns once that web_fetch_requests has no rate and bills it at the input rate', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { provider } = makeProvider();
        const response = {
            content: [{ type: 'text', text: 'hi' }],
            usage: {
                input_tokens: 10,
                output_tokens: 5,
                server_tool_use: { web_fetch_requests: 1 },
            },
        };
        messagesCreateMock
            .mockResolvedValueOnce(response)
            .mockResolvedValueOnce(response);

        for (let i = 0; i < 2; i++) {
            await withTestActor(() =>
                provider.complete({
                    model: 'claude-opus-4-6',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            );
        }

        expect(
            warn.mock.calls.flat().filter((line) =>
                String(line).includes(
                    'no rate for usage key web_fetch_requests on claude:claude-opus-4-6;',
                ),
            ),
        ).toEqual([
            "[ai-chat] no rate for usage key web_fetch_requests on claude:claude-opus-4-6; billed at the model's input rate",
        ]);
        const [, , , overrides] = recordSpy.mock.calls[0]!;
        expect(overrides.web_fetch_requests).toBe(500);
    });

    it('records advisor iterations separately, under the advisor model\'s own rates', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'hi' }],
            usage: {
                input_tokens: 1102,
                output_tokens: 50,
                iterations: [
                    { type: 'message', input_tokens: 1102, output_tokens: 50 },
                    {
                        type: 'advisor_message',
                        model: 'claude-opus-4-8',
                        input_tokens: 2717,
                        output_tokens: 202,
                    },
                ],
            },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
                tools: [{ type: 'advisor_20260301', model: 'claude-opus-4-8' }],
            }),
        );

        expect(recordSpy).toHaveBeenCalledTimes(2);
        const [execUsage, , execPrefix, execOverrides] = recordSpy.mock.calls[0]!;
        // The lone `message` iteration is already reflected in the top-level
        // totals — it must not be double-counted into the executor's usage.
        expect(execUsage.input_tokens).toBe(1102);
        expect(execUsage.output_tokens).toBe(50);
        expect(execPrefix).toBe('claude:claude-haiku-4-5-20251001');

        const [advUsage, , advPrefix, advOverrides] = recordSpy.mock.calls[1]!;
        expect(advPrefix).toBe('claude:claude-opus-4-8');
        expect(advUsage).toEqual({
            advisor_input_tokens: 2717,
            advisor_ephemeral_5m_input_tokens: 0,
            advisor_ephemeral_1h_input_tokens: 0,
            advisor_cache_read_input_tokens: 0,
            advisor_output_tokens: 202,
        });
        const opus48 = CLAUDE_MODELS.find((m) => m.id === 'claude-opus-4-8')!;
        expect(advOverrides.advisor_input_tokens).toBe(
            2717 * Number(opus48.costs.input_tokens),
        );
        expect(advOverrides.advisor_output_tokens).toBe(
            202 * Number(opus48.costs.output_tokens),
        );
        expect(execOverrides.input_tokens).toBe(
            1102 * Number(CLAUDE_MODELS.find((m) => m.id === 'claude-haiku-4-5-20251001')!.costs.input_tokens),
        );
    });

    it.each([
        ['no lifetime split', null, 4000, 0],
        [
            'a split covering part of them',
            { ephemeral_5m_input_tokens: 3000, ephemeral_1h_input_tokens: 0 },
            4000,
            0,
        ],
        ['only a 1h count', { ephemeral_1h_input_tokens: 1000 }, 3000, 1000],
    ])('bills and reports advisor cache writes reported with %s, uncovered ones as 5m writes', async (_label, cacheCreation, write5m, write1h) => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'hi' }],
            usage: {
                input_tokens: 1102,
                output_tokens: 50,
                iterations: [
                    { type: 'message', input_tokens: 1102, output_tokens: 50 },
                    {
                        type: 'advisor_message',
                        model: 'claude-opus-4-8',
                        input_tokens: 2717,
                        output_tokens: 202,
                        cache_creation_input_tokens: 4000,
                        cache_creation: cacheCreation,
                    },
                ],
            },
        });

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
                tools: [{ type: 'advisor_20260301', model: 'claude-opus-4-8' }],
            }),
        )) as { usageDetails: { iterations: Record<string, unknown>[] } };

        const [advUsage] = recordSpy.mock.calls[1]!;
        expect(advUsage).toMatchObject({
            advisor_ephemeral_5m_input_tokens: write5m,
            advisor_ephemeral_1h_input_tokens: write1h,
        });
        expect(result.usageDetails.iterations[1]).toMatchObject({
            cacheWrite5mTokens: write5m,
            cacheWrite1hTokens: write1h,
        });
    });

    it('reports the upstream top-level usage and every raw iteration in usageDetails', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'hi' }],
            usage: {
                input_tokens: 2329,
                output_tokens: 90,
                iterations: [
                    { type: 'message', input_tokens: 1102, output_tokens: 40 },
                    {
                        type: 'advisor_message',
                        model: 'claude-opus-4-8',
                        input_tokens: 2717,
                        output_tokens: 202,
                        cache_read_input_tokens: 5,
                    },
                    { type: 'message', input_tokens: 1227, output_tokens: 50 },
                ],
            },
        });

        const result = (await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
                tools: [{ type: 'advisor_20260301', model: 'claude-opus-4-8' }],
            }),
        )) as { usageDetails: Record<string, unknown> };

        expect(result.usageDetails.inputTokens).toBe(2329);
        expect(result.usageDetails.outputTokens).toBe(90);
        expect(result.usageDetails.iterations).toEqual([
            {
                type: 'message',
                inputTokens: 1102,
                outputTokens: 40,
                cacheReadTokens: 0,
                cacheWrite5mTokens: 0,
                cacheWrite1hTokens: 0,
            },
            {
                type: 'advisor_message',
                model: 'claude-opus-4-8',
                inputTokens: 2717,
                outputTokens: 202,
                cacheReadTokens: 5,
                cacheWrite5mTokens: 0,
                cacheWrite1hTokens: 0,
            },
            {
                type: 'message',
                inputTokens: 1227,
                outputTokens: 50,
                cacheReadTokens: 0,
                cacheWrite5mTokens: 0,
                cacheWrite1hTokens: 0,
            },
        ]);
    });

    it('prices an advisor model outside the catalog at the priciest entry\'s rates', async () => {
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'hi' }],
            usage: {
                input_tokens: 10,
                output_tokens: 5,
                iterations: [
                    {
                        type: 'advisor_message',
                        model: 'some-future-advisor-model',
                        input_tokens: 100,
                        output_tokens: 50,
                    },
                ],
            },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        expect(recordSpy).toHaveBeenCalledTimes(2);
        const [, , advPrefix, advOverrides] = recordSpy.mock.calls[1]!;
        // The priciest catalog entry (by output rate) prices the unknown model.
        const priciest = CLAUDE_MODELS.reduce((max, m) =>
            Number(m.costs.output_tokens) > Number(max.costs.output_tokens) ? m : max,
        );
        expect(advPrefix).toBe(`claude:${priciest.id}`);
        expect(advOverrides.advisor_output_tokens).toBe(
            50 * Number(priciest.costs.output_tokens),
        );
    });
});

// -- requestPricing (credit-hold sizing, §3.4) -----------------------

describe('ClaudeProvider.requestPricing', () => {
    const haiku = CLAUDE_MODELS.find((m) => m.id === 'claude-haiku-4-5-20251001')!;
    const opus55 = CLAUDE_MODELS.find((m) => m.id === 'claude-opus-5-5')!;

    it('leaves token reservation keys to the selected catalog rate card', () => {
        const { provider } = makeProvider();
        expect(
            provider.requestPricing({ speed: 'fast', tools: [] } as never, opus55),
        ).toEqual({});
        expect(
            provider.requestPricing({ speed: 'fast', tools: [] } as never, haiku),
        ).toEqual({});
    });

    it('prices a web-search tool\'s reservation from the request-fee plus a token margin', () => {
        const { provider } = makeProvider();
        const pricing = provider.requestPricing(
            { tools: [{ type: 'web_search_20250305', max_uses: 2 }] } as never,
            haiku,
        );
        const expected = 2 * (Number(haiku.costs.web_search_requests) + 10_000 * Number(haiku.costs.input_tokens));
        expect(pricing.extraCost).toBe(expected);
    });

    it('reserves for a web_search_2026 tool the same as the 2025 tool it is forwarded as', () => {
        const { provider } = makeProvider();
        const pricing = provider.requestPricing(
            { tools: [{ type: 'web_search_20260209', max_uses: 2 }] } as never,
            haiku,
        );
        const expected = 2 * (Number(haiku.costs.web_search_requests) + 10_000 * Number(haiku.costs.input_tokens));
        expect(pricing.extraCost).toBe(expected);
    });

    it('prices an advisor tool\'s reservation per prompt token and from its max_tokens', () => {
        const { provider } = makeProvider();
        const opus48 = CLAUDE_MODELS.find((m) => m.id === 'claude-opus-4-8')!;
        const pricing = provider.requestPricing(
            {
                tools: [
                    { type: 'advisor_20260301', model: 'claude-opus-4-8', max_uses: 2, max_tokens: 1000 },
                ],
            } as never,
            haiku,
        );
        expect(pricing.extraCostPerPromptToken).toBe(2 * Number(opus48.costs.input_tokens));
        expect(pricing.extraCost).toBe(2 * 1000 * Number(opus48.costs.output_tokens));
    });

    it('adds the tool examples it sends to the prompt', () => {
        const { provider } = makeProvider();
        const examples = [{ input: { query: 'word '.repeat(400) } }];
        const tool = {
            type: 'function',
            function: { name: 'lookup', parameters: { type: 'object' } },
        };
        expect(
            provider.requestPricing(
                { tools: [{ ...tool, input_examples: examples }, tool] } as never,
                haiku,
            ),
        ).toEqual({
            additionalPromptTokens: estimateTextTokens(JSON.stringify([examples])),
        });
    });

    it('returns {} for a request with no tools and no fast mode', () => {
        const { provider } = makeProvider();
        expect(provider.requestPricing({} as never, haiku)).toEqual({});
    });

    it('prices the prompt as a cache write when any part asks for caching', () => {
        const { provider } = makeProvider();
        const block = (cache_control: unknown) => [
            { role: 'user', content: [{ type: 'text', text: 'hi', cache_control }] },
        ];
        expect(
            provider.requestPricing(
                { messages: block({ type: 'ephemeral' }) } as never,
                haiku,
            ),
        ).toEqual({ inputKey: 'ephemeral_5m_input_tokens' });
        expect(
            provider.requestPricing(
                { messages: block({ type: 'ephemeral', ttl: '1h' }) } as never,
                haiku,
            ),
        ).toEqual({ inputKey: 'ephemeral_1h_input_tokens' });
        expect(
            provider.requestPricing(
                {
                    messages: [{ role: 'user', content: 'hi' }],
                    cacheControl: { type: 'ephemeral' },
                } as never,
                haiku,
            ),
        ).toEqual({ inputKey: 'ephemeral_5m_input_tokens' });
        expect(
            provider.requestPricing(
                {
                    messages: [{ role: 'user', content: 'hi' }],
                    tools: [
                        {
                            type: 'function',
                            function: { name: 'lookup' },
                            cache_control: { type: 'ephemeral', ttl: '1h' },
                        },
                    ],
                } as never,
                haiku,
            ),
        ).toEqual({ inputKey: 'ephemeral_1h_input_tokens' });
    });

    it('reads caching where the request builder places a breakpoint', () => {
        const { provider } = makeProvider();
        const inputKey = (args: Record<string, unknown>) =>
            provider.requestPricing(args as never, haiku).inputKey;
        const cached = { type: 'text', text: 'hi', cache_control: {} };

        // A tool parameter that happens to be named `cache_control`.
        expect(
            inputKey({
                messages: [{ role: 'user', content: 'hi' }],
                tools: [
                    {
                        type: 'function',
                        function: {
                            name: 'configure',
                            parameters: {
                                type: 'object',
                                properties: { cache_control: { type: 'object' } },
                            },
                        },
                    },
                ],
            }),
        ).toBeUndefined();
        // The 1h TTL is kept on the wire without a `type`.
        expect(
            inputKey({
                messages: [{ role: 'user', content: 'hi' }],
                cacheControl: { ttl: '1h' },
            }),
        ).toBe('ephemeral_1h_input_tokens');
        expect(
            inputKey({
                messages: [
                    {
                        role: 'user',
                        cache_control: { type: 'ephemeral' },
                        content: [{ type: 'text', text: 'hi' }],
                    },
                ],
            }),
        ).toBe('ephemeral_5m_input_tokens');
        expect(
            inputKey({
                messages: [
                    {
                        role: 'user',
                        content: [
                            {
                                type: 'tool_result',
                                tool_use_id: 'call_1',
                                content: [cached],
                            },
                        ],
                    },
                ],
            }),
        ).toBe('ephemeral_5m_input_tokens');
        expect(
            inputKey({
                messages: [
                    {
                        role: 'user',
                        content: [
                            {
                                type: 'document',
                                source: { type: 'content', content: [cached] },
                            },
                        ],
                    },
                ],
            }),
        ).toBe('ephemeral_5m_input_tokens');
        // A tool call's input and metadata are data, not breakpoints.
        const ttl1h = { type: 'ephemeral', ttl: '1h' };
        expect(
            inputKey({
                messages: [
                    {
                        role: 'assistant',
                        content: [
                            {
                                type: 'tool_use',
                                id: 'call_1',
                                name: 'configure',
                                input: { cache_control: ttl1h },
                                extra_content: { cache_control: ttl1h },
                            },
                        ],
                        tool_calls: [
                            {
                                id: 'call_2',
                                type: 'function',
                                function: { name: 'configure', arguments: '{}' },
                                extra_content: { cache_control: ttl1h },
                            },
                        ],
                    },
                ],
            }),
        ).toBeUndefined();
        // Every other `cache_control` in the messages is sent, however deep.
        expect(
            inputKey({
                messages: [
                    {
                        role: 'user',
                        content: [
                            {
                                type: 'web_fetch_tool_result',
                                tool_use_id: 'srvtoolu_1',
                                content: {
                                    type: 'web_fetch_result',
                                    url: 'https://example.com',
                                    content: {
                                        type: 'document',
                                        source: {
                                            type: 'text',
                                            media_type: 'text/plain',
                                            data: 'page',
                                        },
                                        cache_control: { ttl: '1h' },
                                    },
                                },
                            },
                        ],
                    },
                ],
            }),
        ).toBe('ephemeral_1h_input_tokens');
    });

    it('has a cache-write rate for every model, at each speed', () => {
        for (const model of CLAUDE_MODELS) {
            const rateCards = [
                model.costs,
                ...Object.values(model.serviceSpeedRates ?? {}),
            ];
            for (const costs of rateCards) {
                expect(costs.ephemeral_5m_input_tokens).toBeGreaterThan(
                    Number(costs.input_tokens),
                );
                expect(costs.ephemeral_1h_input_tokens).toBeGreaterThan(
                    Number(costs.ephemeral_5m_input_tokens),
                );
            }
        }
    });
});

// -- Streaming response fidelity ---------------------------------

describe('ClaudeProvider.complete streaming response fidelity', () => {
    const streamOnce = async (
        provider: ReturnType<typeof makeProvider>['provider'],
        events: unknown[],
        finalUsage?: unknown,
        opts: { streamToolInput?: boolean } = {},
    ) => {
        messagesStreamMock.mockReturnValueOnce(makeStreamLike(events, finalUsage));
        const result = await withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
                stream: true,
                streamToolInput: opts.streamToolInput,
            } as never),
        );
        const harness = makeCapturingChatStream(opts);
        await (
            result as { init_chat_stream: (p: { chatStream: unknown }) => Promise<void> }
        ).init_chat_stream({ chatStream: harness.chatStream });
        return harness.events();
    };

    it('emits reasoning_start + a signed reasoning_detail for a thinking block', async () => {
        const { provider } = makeProvider();
        const events = await streamOnce(provider, [
            { type: 'message_start' },
            {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'thinking', signature: '' },
            },
            {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'thinking_delta', thinking: 'step one' },
            },
            {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'signature_delta', signature: 'sig_abc' },
            },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 1 } },
            { type: 'message_stop' },
        ]);

        expect(events).toContainEqual({ type: 'reasoning_start', format: 'anthropic' });
        expect(events).toContainEqual({
            type: 'reasoning_detail',
            detail: { type: 'thinking', thinking: 'step one', signature: 'sig_abc' },
        });
    });

    it('emits a redacted_thinking reasoning_detail verbatim', async () => {
        const { provider } = makeProvider();
        const events = await streamOnce(provider, [
            { type: 'message_start' },
            {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'redacted_thinking', data: 'ENC_DATA' },
            },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 1 } },
            { type: 'message_stop' },
        ]);

        expect(events).toContainEqual({
            type: 'reasoning_detail',
            detail: { type: 'redacted_thinking', data: 'ENC_DATA' },
        });
    });

    it('emits server_tool chunks for a server_tool_use call and its result block', async () => {
        const { provider } = makeProvider();
        const events = await streamOnce(provider, [
            { type: 'message_start' },
            {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search' },
            },
            {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'input_json_delta', partial_json: '{"query":"puter"}' },
            },
            { type: 'content_block_stop', index: 0 },
            {
                type: 'content_block_start',
                index: 1,
                content_block: {
                    type: 'web_search_tool_result',
                    tool_use_id: 'srvtoolu_1',
                    content: [{ type: 'web_search_result', url: 'https://x' }],
                },
            },
            { type: 'content_block_stop', index: 1 },
            {
                type: 'message_delta',
                delta: { stop_reason: 'end_turn' },
                usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { web_search_requests: 1 } },
            },
            { type: 'message_stop' },
        ]);

        expect(events).toContainEqual({
            type: 'server_tool',
            block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'puter' } },
        });
        expect(events).toContainEqual({
            type: 'server_tool',
            block: {
                type: 'web_search_tool_result',
                tool_use_id: 'srvtoolu_1',
                content: [{ type: 'web_search_result', url: 'https://x' }],
            },
        });
    });

    it('emits a server_tool chunk for an advisor_tool_result block', async () => {
        const { provider } = makeProvider();
        const events = await streamOnce(provider, [
            { type: 'message_start' },
            {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'advisor_tool_result', tool_use_id: 'adv_1', content: 'ok' },
            },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 1 } },
            { type: 'message_stop' },
        ]);

        expect(events).toContainEqual({
            type: 'server_tool',
            block: { type: 'advisor_tool_result', tool_use_id: 'adv_1', content: 'ok' },
        });
    });

    it('never throws on an unknown content block type', async () => {
        const { provider } = makeProvider();
        const events = await streamOnce(provider, [
            { type: 'message_start' },
            {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'something_brand_new' },
            },
            { type: 'content_block_stop', index: 0 },
            {
                type: 'content_block_start',
                index: 1,
                content_block: { type: 'text' },
            },
            {
                type: 'content_block_delta',
                index: 1,
                delta: { type: 'text_delta', text: 'still works' },
            },
            { type: 'content_block_stop', index: 1 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 1 } },
            { type: 'message_stop' },
        ]);

        expect(events.find((e) => e.type === 'text')?.text).toBe('still works');
    });

    it('emits tool_use_start / tool_input_delta only when streamToolInput is set', async () => {
        const { provider } = makeProvider();
        const toolEvents = [
            { type: 'message_start' },
            {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup' },
            },
            {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'input_json_delta', partial_json: '{"q":' },
            },
            {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'input_json_delta', partial_json: '"x"}' },
            },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 1, output_tokens: 1 } },
            { type: 'message_stop' },
        ];

        const withStreaming = await streamOnce(provider, toolEvents, undefined, {
            streamToolInput: true,
        });
        expect(withStreaming).toContainEqual({ type: 'tool_use_start', id: 'toolu_1', name: 'lookup' });
        expect(withStreaming).toContainEqual({
            type: 'tool_input_delta',
            id: 'toolu_1',
            partialJson: '{"q":',
        });

        const withoutStreaming = await streamOnce(provider, toolEvents, undefined, {
            streamToolInput: false,
        });
        expect(withoutStreaming.find((e) => e.type === 'tool_use_start')).toBeUndefined();
        expect(withoutStreaming.find((e) => e.type === 'tool_input_delta')).toBeUndefined();
        expect(withoutStreaming).toContainEqual(
            expect.objectContaining({ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } }),
        );
    });

    it('carries stop_details, safeguard_results, and context_management onto the end-of-stream usage line', async () => {
        const { provider } = makeProvider();
        const events = await streamOnce(provider, [
            { type: 'message_start' },
            {
                type: 'message_delta',
                delta: {
                    stop_reason: 'refusal',
                    stop_sequence: null,
                    stop_details: { type: 'refusal' },
                    safeguard_results: [{ type: 'dangerous_tool_use', status: { tool_use_id: 'toolu_1' } }],
                },
                context_management: { applied_edits: [{ type: 'compact_20260112' }] },
                usage: { input_tokens: 1, output_tokens: 1 },
            },
            { type: 'message_stop' },
        ]);

        expect(events).toContainEqual({
            type: 'safeguard_results',
            results: [{ type: 'dangerous_tool_use', status: { tool_use_id: 'toolu_1' } }],
        });
        const usageLine = events.find((e) => e.type === 'usage')!;
        expect(usageLine.stopReason).toBe('refusal');
        expect(usageLine.stopDetails).toEqual({ type: 'refusal' });
        expect(usageLine.contextManagement).toEqual({ applied_edits: [{ type: 'compact_20260112' }] });
    });

    it('omits the safeguard_results chunk entirely when the upstream never sent the field', async () => {
        const { provider } = makeProvider();
        const events = await streamOnce(provider, [
            { type: 'message_start' },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 1 } },
            { type: 'message_stop' },
        ]);

        expect(events.find((e) => e.type === 'safeguard_results')).toBeUndefined();
    });
});

// -- countTokens -----------------------------------

describe('ClaudeProvider.countTokens', () => {
    it('forwards only the fields count_tokens accepts', async () => {
        const { provider } = makeProvider();
        countTokensMock.mockResolvedValueOnce({ input_tokens: 42 });

        const result = await withTestActor(() =>
            provider.countTokens({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
                max_tokens: 999,
                temperature: 0.9,
            } as never),
        );

        expect(result).toBe(42);
        const [payload] = countTokensMock.mock.calls[0]!;
        expect('max_tokens' in payload).toBe(false);
        expect('temperature' in payload).toBe(false);
        expect('metadata' in payload).toBe(false);
        expect('stream' in payload).toBe(false);
        expect('stop_sequences' in payload).toBe(false);
        expect(payload.model).toBe('claude-haiku-4-5-20251001');
        expect(payload.messages).toEqual([{ role: 'user', content: 'hi' }]);
    });

    it('keeps the SDK retries the completion client turns off', async () => {
        const { provider } = makeProvider();
        countTokensMock.mockResolvedValueOnce({ input_tokens: 42 });

        await withTestActor(() =>
            provider.countTokens({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
            } as never),
        );

        // No other route serves a token count, so a transient failure gets
        // the SDK's retries instead of reaching the caller.
        expect(countTokensMock.mock.calls[0]![1]).toEqual({ maxRetries: 2 });
    });

    describe('as a preflight', () => {
        const pdf = {
            type: 'document',
            source: {
                type: 'base64',
                media_type: 'application/pdf',
                data: 'JVBERi0xLjQK',
            },
        };
        const remoteImage = {
            type: 'image_url',
            image_url: { url: 'https://example.com/cat.png' },
        };
        const request = () => ({
            model: 'claude-haiku-4-5-20251001',
            max_tokens: 500,
            messages: [
                { role: 'system', content: 'be brief' },
                {
                    role: 'user',
                    cache_control: { type: 'ephemeral' },
                    content: [
                        { type: 'text', text: 'what is in these?' },
                        remoteImage,
                        pdf,
                        { puter_path: '/user/Desktop/scan.pdf' },
                    ],
                },
                {
                    role: 'assistant',
                    content: 'calling a tool',
                    tool_calls: [
                        {
                            id: 'call_1',
                            type: 'function',
                            function: { name: 'lookup', arguments: '{}' },
                        },
                    ],
                },
                {
                    role: 'user',
                    content: [
                        {
                            type: 'tool_result',
                            tool_use_id: 'call_1',
                            content: [
                                { type: 'text', text: 'found' },
                                {
                                    type: 'image',
                                    source: {
                                        type: 'url',
                                        url: 'https://example.com/a.png',
                                    },
                                },
                            ],
                        },
                    ],
                },
            ],
            tools: [
                {
                    type: 'function',
                    function: {
                        name: 'lookup',
                        parameters: { type: 'object', properties: {} },
                    },
                },
                { type: 'web_search_20250305', max_uses: 2 },
                { type: 'web_fetch_20250910' },
                { type: 'advisor_20260301', model: 'claude-opus-4-8' },
            ],
        });

        it('swaps what count_tokens cannot read for the flat estimate', async () => {
            const { provider } = makeProvider();
            countTokensMock.mockResolvedValueOnce({ input_tokens: 1000 });

            const tokens = await withTestActor(() =>
                provider.countTokens(request() as never, { preflight: true }),
            );

            // The remote image, the Puter file and the tool result's image.
            expect(tokens).toBe(1000 + 3 * UNMEASURED_ATTACHMENT_TOKENS);
            const [payload] = countTokensMock.mock.calls[0]!;
            const sent = JSON.stringify(payload.messages);
            expect(sent).not.toContain('example.com');
            expect(sent).not.toContain('puter_path');
            expect(sent).toContain('JVBERi0xLjQK');
        });

        it('leaves out the server tools count_tokens refuses', async () => {
            const { provider } = makeProvider();
            countTokensMock.mockResolvedValueOnce({ input_tokens: 1000 });

            await withTestActor(() =>
                provider.countTokens(request() as never, { preflight: true }),
            );

            const [payload] = countTokensMock.mock.calls[0]!;
            expect(
                payload.tools.map((tool: { type?: string; name: string }) =>
                    tool.type ?? tool.name,
                ),
            ).toEqual(['lookup', 'advisor_20260301']);
        });

        it('keeps the title and context of a document it leaves out', async () => {
            const { provider } = makeProvider();
            countTokensMock.mockResolvedValueOnce({ input_tokens: 1000 });

            const tokens = await withTestActor(() =>
                provider.countTokens(
                    {
                        model: 'claude-haiku-4-5-20251001',
                        messages: [
                            {
                                role: 'user',
                                content: [
                                    { type: 'text', text: 'summarize' },
                                    {
                                        type: 'document',
                                        source: {
                                            type: 'url',
                                            url: 'https://example.com/q3.pdf',
                                        },
                                        title: 'Q3 report',
                                        context: 'Board notes for Q3',
                                    },
                                ],
                            },
                        ],
                    } as never,
                    { preflight: true },
                ),
            );

            expect(tokens).toBe(1000 + UNMEASURED_ATTACHMENT_TOKENS);
            const sent = JSON.stringify(countTokensMock.mock.calls[0]![0]);
            expect(sent).not.toContain('example.com');
            expect(sent).toContain('Q3 report');
            expect(sent).toContain('Board notes for Q3');
        });

        it('drops a tool choice that names a server tool it leaves out', async () => {
            const { provider } = makeProvider();
            countTokensMock.mockResolvedValue({ input_tokens: 1000 });
            const countWith = (name: string) =>
                withTestActor(() =>
                    provider.countTokens(
                        {
                            ...request(),
                            tool_choice: { type: 'tool', name },
                        } as never,
                        { preflight: true },
                    ),
                );

            await countWith('web_fetch');
            await countWith('lookup');

            expect('tool_choice' in countTokensMock.mock.calls[0]![0]).toBe(
                false,
            );
            expect(countTokensMock.mock.calls[1]![0].tool_choice).toMatchObject(
                { type: 'tool', name: 'lookup' },
            );
        });

        it('sends no tools when only server tools were asked for', async () => {
            const { provider } = makeProvider();
            countTokensMock.mockResolvedValueOnce({ input_tokens: 1000 });

            await withTestActor(() =>
                provider.countTokens(
                    {
                        ...request(),
                        tools: [{ type: 'web_search_20250305' }],
                    } as never,
                    { preflight: true },
                ),
            );

            const [payload] = countTokensMock.mock.calls[0]!;
            expect('tools' in payload).toBe(false);
            expect('tool_choice' in payload).toBe(false);
        });

        it('makes one attempt, under the signal it is given', async () => {
            const { provider } = makeProvider();
            countTokensMock.mockResolvedValueOnce({ input_tokens: 1000 });
            const { signal } = new AbortController();

            await withTestActor(() =>
                provider.countTokens(request() as never, {
                    preflight: true,
                    signal,
                }),
            );

            expect(countTokensMock.mock.calls[0]![1]).toEqual({
                maxRetries: 0,
                signal,
            });
        });

        it('leaves the request as it was', async () => {
            const { provider } = makeProvider();
            countTokensMock.mockResolvedValue({ input_tokens: 1000 });
            const args = request();
            const before = structuredClone(args);

            await withTestActor(() =>
                provider.countTokens(args as never, { preflight: true }),
            );
            await withTestActor(() => provider.countTokens(args as never));

            expect(args).toEqual(before);
        });
    });

    it('forwards a URL source and server tools outside a preflight', async () => {
        const { provider } = makeProvider();
        countTokensMock.mockResolvedValueOnce({ input_tokens: 42 });

        const tokens = await withTestActor(() =>
            provider.countTokens({
                model: 'claude-haiku-4-5-20251001',
                messages: [
                    {
                        role: 'user',
                        content: [
                            {
                                type: 'image_url',
                                image_url: { url: 'https://example.com/cat.png' },
                            },
                        ],
                    },
                ],
                tools: [{ type: 'web_search_20250305' }],
            } as never),
        );

        expect(tokens).toBe(42);
        const [payload] = countTokensMock.mock.calls[0]!;
        expect(JSON.stringify(payload.messages)).toContain('example.com');
        expect(payload.tools).toHaveLength(1);
    });
});

// -- Determinism (§8 risk: preserved thinking) ------------------------

describe('ClaudeProvider request determinism', () => {
    it.each(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-1'])(
        'produces a byte-identical sdkParams for the same args on %s',
        async (model) => {
            const { provider } = makeProvider();
            messagesCreateMock.mockResolvedValue({
                content: [{ type: 'text', text: 'ok' }],
                usage: { input_tokens: 1, output_tokens: 1 },
            });

            const args = {
                model,
                messages: [
                    { role: 'system', content: 'be concise' },
                    { role: 'user', content: 'hello there' },
                ],
                reasoning_effort: 'high',
                tools: [
                    {
                        type: 'function',
                        function: { name: 'lookup', parameters: { type: 'object' } },
                    },
                ],
            };

            await withTestActor(() => provider.complete(structuredClone(args) as never));
            await withTestActor(() => provider.complete(structuredClone(args) as never));

            const [first] = messagesCreateMock.mock.calls[0]!;
            const [second] = messagesCreateMock.mock.calls[1]!;
            expect(JSON.stringify(first)).toBe(JSON.stringify(second));
        },
    );
});

// ── Refusals ────────────────────────────────────────────────────────

describe('ClaudeProvider refusals', () => {
    const rates = (id: string) =>
        CLAUDE_MODELS.find((m) => m.id === id)!.costs as Record<string, number>;
    const opus55 = rates('claude-opus-5-5');
    const opus5 = rates('claude-opus-5');
    const opus48 = rates('claude-opus-4-8');

    const refusal = (category: unknown, output_tokens = 0) => ({
        type: 'message',
        model: 'claude-opus-5-5',
        content: [],
        stop_reason: 'refusal',
        stop_details: { type: 'refusal', category, explanation: 'declined' },
        usage: {
            input_tokens: 900,
            cache_read_input_tokens: 100,
            output_tokens,
        },
    });
    const refusalEvents = (category: unknown) => {
        const usage = { input_tokens: 900, output_tokens: 0 };
        return makeStreamLike(
            [
                { type: 'message_start' },
                {
                    type: 'message_delta',
                    delta: {
                        stop_reason: 'refusal',
                        stop_details: {
                            type: 'refusal',
                            category,
                            explanation: 'declined',
                        },
                    },
                    usage,
                },
                { type: 'message_stop' },
            ],
            usage,
        );
    };
    const answer = (model: string) => ({
        type: 'message',
        model,
        content: [{ type: 'text', text: 'answer' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 412, output_tokens: 264 },
    });
    const answerEvents = () => {
        const usage = { input_tokens: 412, output_tokens: 264 };
        return makeStreamLike(
            [
                { type: 'message_start' },
                { type: 'content_block_start', content_block: { type: 'text' } },
                {
                    type: 'content_block_delta',
                    delta: { type: 'text_delta', text: 'answer' },
                },
                { type: 'content_block_stop' },
                {
                    type: 'message_delta',
                    delta: { stop_reason: 'end_turn' },
                    usage,
                },
                { type: 'message_stop' },
            ],
            usage,
        );
    };
    const noCost = {
        input_tokens: 0,
        ephemeral_5m_input_tokens: 0,
        ephemeral_1h_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 0,
    };

    const complete = (
        provider: ReturnType<typeof makeProvider>['provider'],
        args: Record<string, unknown>,
        actor?: Actor,
    ) =>
        withTestActor(
            () =>
                provider.complete({
                    model: 'claude-opus-5-5',
                    messages: [{ role: 'user', content: 'hi' }],
                    ...args,
                } as never),
            actor,
        );
    const pump = async (result: unknown, actor?: Actor) => {
        const harness = makeCapturingChatStream();
        await withTestActor(
            () =>
                (
                    result as {
                        init_chat_stream: (p: {
                            chatStream: unknown;
                        }) => Promise<void>;
                    }
                ).init_chat_stream({ chatStream: harness.chatStream }),
            actor,
        );
        return harness.events();
    };

    describe('billing', () => {
        it.each(['cyber', 'general_harms', 'some_future_category', null])(
            'records a request declined before any output in category %s at no cost',
            async (category) => {
                const { provider } = makeProvider();
                messagesCreateMock.mockResolvedValueOnce(refusal(category));

                const result = (await complete(provider, {})) as Record<
                    string,
                    any
                >;

                expect(recordSpy).toHaveBeenCalledTimes(1);
                const [recorded, , prefix, costs] = recordSpy.mock.calls[0]!;
                expect(prefix).toBe('claude:claude-opus-5-5');
                expect(recorded).toMatchObject({
                    input_tokens: 900,
                    cache_read_input_tokens: 100,
                    output_tokens: 0,
                });
                expect(costs).toEqual(noCost);
                expect(result.usageCosts).toEqual(noCost);
                expect(result.stopReason).toBe('refusal');
                expect(result.stopDetails.category).toBe(category);
                expect(result.usage.input_tokens).toBe(900);
            },
        );

        it.each(['bio', 'frontier_llm', 'reasoning_extraction'])(
            'charges a request declined before any output in category %s',
            async (category) => {
                const { provider } = makeProvider();
                messagesCreateMock.mockResolvedValueOnce(refusal(category));

                await complete(provider, {});

                expect(recordSpy.mock.calls[0]![3]).toMatchObject({
                    input_tokens: 900 * opus55.input_tokens!,
                    cache_read_input_tokens:
                        100 * opus55.cache_read_input_tokens!,
                });
            },
        );

        it('charges a request declined after it produced output', async () => {
            const { provider } = makeProvider();
            messagesCreateMock.mockResolvedValueOnce(refusal('cyber', 40));

            await complete(provider, {});

            expect(recordSpy.mock.calls[0]![3]).toMatchObject({
                input_tokens: 900 * opus55.input_tokens!,
                output_tokens: 40 * opus55.output_tokens!,
            });
        });

        it('charges a refusal that carries no stop_details', async () => {
            const { provider } = makeProvider();
            messagesCreateMock.mockResolvedValueOnce({
                ...refusal('cyber'),
                stop_details: null,
            });

            await complete(provider, {});

            expect(recordSpy.mock.calls[0]![3]).toMatchObject({
                input_tokens: 900 * opus55.input_tokens!,
            });
        });

        it('records a streamed refusal before any output at no cost', async () => {
            const { provider } = makeProvider();
            messagesStreamMock.mockReturnValueOnce(refusalEvents('cyber'));

            const events = await pump(
                await complete(provider, { stream: true }),
            );

            expect(recordSpy.mock.calls[0]![3]).toEqual(noCost);
            expect(events).toHaveLength(1);
            expect(events[0]).toMatchObject({
                type: 'usage',
                stopReason: 'refusal',
                usage: { input_tokens: 900 },
            });
        });

        it('charges a streamed refusal in a billed category', async () => {
            const { provider } = makeProvider();
            messagesStreamMock.mockReturnValueOnce(
                refusalEvents('reasoning_extraction'),
            );

            await pump(await complete(provider, { stream: true }));

            expect(recordSpy.mock.calls[0]![3]).toMatchObject({
                input_tokens: 900 * opus55.input_tokens!,
            });
        });
    });

    describe('uploaded files', () => {
        it('hands back the puter_path of a declined request', async () => {
            const { provider } = makeProvider();
            const { actor, path } = await makeUserWithFile();
            filesUploadMock.mockResolvedValue({ id: 'file_declined_1' });
            messagesCreateMock.mockResolvedValueOnce(refusal('cyber'));

            const part: Record<string, unknown> = { puter_path: path };
            await complete(
                provider,
                { messages: [{ role: 'user', content: [part] }] },
                actor,
            );

            // The driver reruns the request with this object, after the file
            // uploaded for this attempt is deleted.
            expect(part).toEqual({ puter_path: path });
            expect(filesDeleteMock).toHaveBeenCalledWith('file_declined_1', {
                betas: [FILES_API_BETA],
            });
        });

        it('hands back the puter_path of a declined stream', async () => {
            const { provider } = makeProvider();
            const { actor, path } = await makeUserWithFile();
            filesUploadMock.mockResolvedValue({ id: 'file_declined_2' });
            messagesStreamMock.mockReturnValueOnce(refusalEvents('cyber'));

            const part: Record<string, unknown> = { puter_path: path };
            await pump(
                await complete(
                    provider,
                    {
                        messages: [{ role: 'user', content: [part] }],
                        stream: true,
                    },
                    actor,
                ),
                actor,
            );

            expect(part).toEqual({ puter_path: path });
        });

        it('keeps the uploaded file reference of an answered request', async () => {
            const { provider } = makeProvider();
            const { actor, path } = await makeUserWithFile();
            filesUploadMock.mockResolvedValue({ id: 'file_answered_1' });
            messagesCreateMock.mockResolvedValueOnce(answer('claude-opus-5-5'));

            const part: Record<string, unknown> = { puter_path: path };
            await complete(
                provider,
                { messages: [{ role: 'user', content: [part] }] },
                actor,
            );

            expect(part.puter_path).toBeUndefined();
        });
    });

    describe('through the driver', () => {
        const messages = [{ role: 'user', content: 'hi' }];
        const promptTokens = estimatePromptTokens(messages);

        const makeDriver = async () => {
            const driver = new ChatCompletionDriver(
                {
                    providers: {
                        claude: { apiKey: 'test-key' },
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
        const run = async (args: Record<string, unknown> = {}) => {
            const driver = await makeDriver();
            return (await withTestActor(() =>
                driver.complete({
                    model: 'claude-opus-5-5',
                    messages,
                    ...args,
                }),
            )) as Record<string, any>;
        };
        const readLines = async (result: unknown) => {
            const chunks: Buffer[] = [];
            for await (const chunk of (result as { stream: Readable })
                .stream as AsyncIterable<Buffer>) {
                chunks.push(chunk);
            }
            return Buffer.concat(chunks)
                .toString('utf8')
                .split('\n')
                .filter(Boolean)
                .map((line) => JSON.parse(line) as Record<string, any>);
        };
        /** What the ledger was charged per model, in µ¢. */
        const chargedByModel = (
            metered: MockInstance<MeteringService['batchIncrementUsages']>,
        ) => {
            const totals: Record<string, number> = {};
            for (const [, usages] of metered.mock.calls) {
                for (const { usageType, costOverride } of usages) {
                    const model = usageType.split(':')[1]!;
                    totals[model] = (totals[model] ?? 0) + (costOverride ?? 0);
                }
            }
            return totals;
        };
        const declinedCost =
            900 * opus55.input_tokens! + 100 * opus55.cache_read_input_tokens!;
        const answerCost = (costs: Record<string, number>) =>
            412 * costs.input_tokens! + 264 * costs.output_tokens!;

        beforeEach(() => {
            vi.spyOn(
                server.services.metering,
                'getUsageHeadroom',
            ).mockResolvedValue({ balance: 100_000_000_000, held: 0 });
        });

        it.each([false, true])(
            'sends a request with fallback models upstream unchanged (stream: %s)',
            async (stream) => {
                messagesCreateMock.mockResolvedValueOnce(
                    answer('claude-opus-5-5'),
                );
                messagesStreamMock.mockReturnValueOnce(answerEvents());

                const result = await run({ stream });
                if (stream) await readLines(result);

                const sdk = stream ? messagesStreamMock : messagesCreateMock;
                expect(sdk).toHaveBeenCalledTimes(1);
                const [params] = sdk.mock.calls[0]!;
                expect(params.model).toBe('claude-opus-5-5');
                expect('fallbacks' in params).toBe(false);
                expect(params.betas).toBeUndefined();
            },
        );

        it('reruns a declined request on Opus 5 and charges each attempt on its own model', async () => {
            const metered = vi.spyOn(
                server.services.metering,
                'batchIncrementUsages',
            );
            const reserve = vi.spyOn(server.services.metering, 'reserveCredits');
            messagesCreateMock
                .mockResolvedValueOnce(refusal('reasoning_extraction'))
                .mockResolvedValueOnce(answer('claude-opus-5'));

            const result = await run({ max_tokens: 100 });

            expect(
                messagesCreateMock.mock.calls.map(([params]) => params.model),
            ).toEqual(['claude-opus-5-5', 'claude-opus-5']);
            // One attempt held at a time, never both.
            expect(reserve.mock.calls.map((call) => call[1])).toEqual([
                promptTokens * opus55.input_tokens! +
                    100 * opus55.output_tokens!,
                promptTokens * opus5.input_tokens! + 100 * opus5.output_tokens!,
            ]);
            expect(chargedByModel(metered)).toEqual({
                'claude-opus-5-5': declinedCost,
                'claude-opus-5': answerCost(opus5),
            });
            expect(result.usage.cost).toBe(declinedCost + answerCost(opus5));
            expect(result.usage.usd_cents).toBe(
                (declinedCost + answerCost(opus5)) / 1_000_000,
            );
            expect(result.usage).toMatchObject({
                input_tokens: 412,
                output_tokens: 264,
                declined_input_tokens: 900,
                declined_cache_read_input_tokens: 100,
                declined_output_tokens: 0,
            });
            expect(result.usageDetails).toMatchObject({
                inputTokens: 412,
                outputTokens: 264,
                fallbackModel: 'claude-opus-5',
            });
            expect(result.refusalFallbacks).toEqual([
                {
                    type: 'fallback',
                    from: { model: 'claude-opus-5-5' },
                    to: { model: 'claude-opus-5' },
                    trigger: {
                        type: 'refusal',
                        category: 'reasoning_extraction',
                    },
                },
            ]);
            // Opus 5.5 answers in the OpenAI shape by default; Opus 5 on its
            // own does not.
            expect(result.normalized).toBe(true);
            expect(result.message.content).toBe('answer');
        });

        it('charges only the rerun when the refusal is in a category Anthropic does not bill', async () => {
            const metered = vi.spyOn(
                server.services.metering,
                'batchIncrementUsages',
            );
            messagesCreateMock
                .mockResolvedValueOnce(refusal('cyber'))
                .mockResolvedValueOnce(answer('claude-opus-5'));

            const result = await run();

            expect(chargedByModel(metered)['claude-opus-5-5'] ?? 0).toBe(0);
            expect(result.usage.cost).toBe(answerCost(opus5));
            expect(result.usage.declined_input_tokens).toBe(900);
        });

        it('falls back to Opus 4.8 when Opus 5 declines too', async () => {
            const metered = vi.spyOn(
                server.services.metering,
                'batchIncrementUsages',
            );
            messagesCreateMock
                .mockResolvedValueOnce(refusal('bio'))
                .mockResolvedValueOnce({
                    ...refusal('bio'),
                    model: 'claude-opus-5',
                })
                .mockResolvedValueOnce(answer('claude-opus-4-8'));

            const result = await run();

            expect(
                messagesCreateMock.mock.calls.map(([params]) => params.model),
            ).toEqual(['claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8']);
            const declinedOnOpus5 =
                900 * opus5.input_tokens! +
                100 * opus5.cache_read_input_tokens!;
            expect(chargedByModel(metered)).toEqual({
                'claude-opus-5-5': declinedCost,
                'claude-opus-5': declinedOnOpus5,
                'claude-opus-4-8': answerCost(opus48),
            });
            expect(result.usage.cost).toBe(
                declinedCost + declinedOnOpus5 + answerCost(opus48),
            );
            expect(result.usage.declined_input_tokens).toBe(1800);
            expect(result.usageDetails.fallbackModel).toBe('claude-opus-4-8');
        });

        it('answers a stream declined before any output from Opus 5', async () => {
            const metered = vi.spyOn(
                server.services.metering,
                'batchIncrementUsages',
            );
            messagesStreamMock
                .mockReturnValueOnce(refusalEvents('reasoning_extraction'))
                .mockReturnValueOnce(answerEvents());

            const lines = await readLines(await run({ stream: true }));

            expect(
                messagesStreamMock.mock.calls.map(([params]) => params.model),
            ).toEqual(['claude-opus-5-5', 'claude-opus-5']);
            expect(lines.map((line) => line.type)).toEqual([
                'refusal_fallback',
                'text',
                'usage',
            ]);
            expect(lines[0]).toMatchObject({
                from: { model: 'claude-opus-5-5' },
                to: { model: 'claude-opus-5' },
                trigger: { type: 'refusal', category: 'reasoning_extraction' },
            });
            expect(lines[1]!.text).toBe('answer');
            const streamedDeclinedCost = 900 * opus55.input_tokens!;
            expect(chargedByModel(metered)).toEqual({
                'claude-opus-5-5': streamedDeclinedCost,
                'claude-opus-5': answerCost(opus5),
            });
            expect(lines[2]).toMatchObject({
                stopReason: 'end_turn',
                usageDetails: { fallbackModel: 'claude-opus-5' },
                usage: {
                    input_tokens: 412,
                    output_tokens: 264,
                    declined_input_tokens: 900,
                    cost: streamedDeclinedCost + answerCost(opus5),
                },
            });
        });

        it('runs a pinned conversation on the fallback model, in the requested model\'s format', async () => {
            messagesCreateMock.mockResolvedValueOnce(answer('claude-opus-4-8'));

            const result = await run({
                refusalFallbackModel: 'claude-opus-4-8',
            });

            expect(messagesCreateMock).toHaveBeenCalledTimes(1);
            expect(messagesCreateMock.mock.calls[0]![0].model).toBe(
                'claude-opus-4-8',
            );
            expect(result.normalized).toBe(true);
            expect(result.message.content).toBe('answer');
            expect(result.usage.cost).toBe(answerCost(opus48));
        });

        it.each(['claude-haiku-5-5', 'gpt-6.1-sol', 'no-such-model'])(
            'ignores a pinned model that is not a fallback of the requested one: %s',
            async (refusalFallbackModel) => {
                messagesCreateMock.mockResolvedValueOnce(
                    answer('claude-opus-5-5'),
                );

                await run({ refusalFallbackModel });

                expect(messagesCreateMock.mock.calls[0]![0].model).toBe(
                    'claude-opus-5-5',
                );
            },
        );

        it('ignores a pinned model when the caller turned the fallback off', async () => {
            messagesCreateMock.mockResolvedValueOnce(answer('claude-opus-5-5'));

            await run({
                refusalFallbackModel: 'claude-opus-4-8',
                refusalFallback: false,
            });

            expect(messagesCreateMock.mock.calls[0]![0].model).toBe(
                'claude-opus-5-5',
            );
        });
    });
});

// Warnings dedupe per process, so each test uses a model, usage field or
// usage key no other test in this file reports.
describe('ClaudeProvider usage warnings', () => {
    const warningsMatching = (text: string) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        return () =>
            warn.mock.calls
                .flat()
                .map(String)
                .filter((line) => line.includes(text));
    };
    const completeHaiku = (provider: ClaudeProvider) =>
        withTestActor(() =>
            provider.complete({
                model: 'claude-haiku-4-5-20251001',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

    it('warns once per usage field Anthropic reports beyond what it meters, and bills it the same', async () => {
        const unread = warningsMatching('is not read by metering');
        const { provider } = makeProvider();
        const reply = (usage: Record<string, unknown>) => ({
            content: [{ type: 'text', text: 'hi' }],
            usage,
        });
        const known = {
            input_tokens: 10,
            output_tokens: 5,
            server_tool_use: { web_search_requests: 0 },
        };
        const withNewFields = {
            ...known,
            audio_input_tokens: 50_000,
            server_tool_use: {
                web_search_requests: 0,
                code_execution_requests: 7,
            },
        };
        messagesCreateMock
            .mockResolvedValueOnce(reply(known))
            .mockResolvedValueOnce(reply(withNewFields))
            .mockResolvedValueOnce(reply(withNewFields));

        for (let i = 0; i < 3; i++) await completeHaiku(provider);

        expect(unread()).toEqual([
            '[ai-chat] usage field server_tool_use.code_execution_requests on claude:claude-haiku-4-5-20251001 is not read by metering',
            '[ai-chat] usage field audio_input_tokens on claude:claude-haiku-4-5-20251001 is not read by metering',
        ]);
        const [plain, ...withNew] = recordSpy.mock.calls.map(
            ([usage, , key, costs]) => [usage, key, costs],
        );
        expect(withNew).toEqual([plain, plain]);
    });

    it('records the charge for a usage payload nested far past the walk depth, and warns after recording', async () => {
        const unread = warningsMatching('is not read by metering');
        const order: string[] = [];
        recordSpy.mockImplementation(() => {
            order.push('record');
        });
        vi.spyOn(console, 'warn').mockImplementation(() => {
            order.push('warn');
        });
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'hi' }],
            usage: JSON.parse(
                `{"input_tokens":1000,"output_tokens":500,"deep_marker_tokens":4,"x":${'{"d":'.repeat(5_000)}1${'}'.repeat(5_000)}}`,
            ),
        });

        await completeHaiku(provider);

        expect(recordSpy).toHaveBeenCalledTimes(1);
        expect(order).toEqual(['record', 'warn']);
        expect(unread()).toEqual([
            '[ai-chat] usage field deep_marker_tokens on claude:claude-haiku-4-5-20251001 is not read by metering',
        ]);
    });

    it('reads exactly the usage fields ANTHROPIC_USAGE_FIELDS lists', async () => {
        const { provider } = makeProvider();
        const recorder = usageReadRecorder();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'hi' }],
            usage: recorder.serve({
                input_tokens: 10,
                output_tokens: 5,
                cache_creation_input_tokens: 3,
                cache_creation: {
                    ephemeral_5m_input_tokens: 2,
                    ephemeral_1h_input_tokens: 1,
                },
                cache_read_input_tokens: 4,
                // Null so the top-level spelling is read too.
                output_tokens_details: { thinking_tokens: null },
                thinking_tokens: 2,
                server_tool_use: {
                    web_search_requests: 1,
                    web_fetch_requests: 1,
                },
                iterations: [
                    { type: 'message', input_tokens: 10, output_tokens: 5 },
                    {
                        type: 'compaction',
                        input_tokens: 6,
                        output_tokens: 2,
                        cache_creation_input_tokens: 1,
                        cache_creation: {
                            ephemeral_5m_input_tokens: 1,
                            ephemeral_1h_input_tokens: 0,
                        },
                        cache_read_input_tokens: 3,
                    },
                    {
                        type: 'advisor_message',
                        model: 'claude-opus-4-7',
                        input_tokens: 4,
                        output_tokens: 1,
                    },
                ],
                speed: 'standard',
                service_tier: 'standard',
                inference_geo: 'us',
            }),
        });

        await completeHaiku(provider);

        expect(recorder.reads()).toEqual([...ANTHROPIC_USAGE_FIELDS].sort());
    });

    it('warns about an unpriced key after the charge is recorded, and a failing warning leaves the completion alone', async () => {
        const isUnpriced = (line: unknown) =>
            String(line).includes(' on claude:claude-opus-4-7;');
        const warn = vi.spyOn(console, 'warn').mockImplementation((line) => {
            if (isUnpriced(line)) throw new Error('log sink closed');
        });
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'hi' }],
            usage: {
                input_tokens: 10,
                output_tokens: 5,
                server_tool_use: { web_fetch_requests: 1 },
            },
        });

        await withTestActor(() =>
            provider.complete({
                model: 'claude-opus-4-7',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        const warned = warn.mock.calls.findIndex(([line]) => isUnpriced(line));
        expect(warned).toBeGreaterThanOrEqual(0);
        expect(recordSpy).toHaveBeenCalledTimes(1);
        expect(recordSpy.mock.invocationCallOrder[0]).toBeLessThan(
            warn.mock.invocationCallOrder[warned],
        );
    });

    it('stays quiet about unpriced keys in fast mode, where every fast_* key has a fast rate', async () => {
        const unpriced = warningsMatching(' on claude:claude-opus-5;');
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            content: [{ type: 'text', text: 'hi' }],
            usage: {
                input_tokens: 10,
                output_tokens: 5,
                speed: 'fast',
                cache_creation: {
                    ephemeral_5m_input_tokens: 7,
                    ephemeral_1h_input_tokens: 3,
                },
                cache_read_input_tokens: 20,
            },
        });
        await withTestActor(() =>
            provider.complete({
                model: 'claude-opus-5',
                messages: [{ role: 'user', content: 'hi' }],
                speed: 'fast',
            } as never),
        );
        const [usage] = recordSpy.mock.calls[0]!;
        expect(usage.fast_input_tokens).toBe(10);
        expect(unpriced()).toEqual([]);
    });

    it('stays quiet about unpriced keys for a refusal recorded at no cost', async () => {
        const unpriced = warningsMatching(
            'no rate for usage key web_fetch_requests on claude:claude-sonnet-5;',
        );
        const { provider } = makeProvider();
        messagesCreateMock.mockResolvedValueOnce({
            type: 'message',
            model: 'claude-sonnet-5',
            content: [],
            stop_reason: 'refusal',
            stop_details: {
                type: 'refusal',
                category: 'cyber',
                explanation: 'declined',
            },
            usage: {
                input_tokens: 900,
                output_tokens: 0,
                server_tool_use: { web_fetch_requests: 1 },
            },
        });
        await withTestActor(() =>
            provider.complete({
                model: 'claude-sonnet-5',
                messages: [{ role: 'user', content: 'hi' }],
            } as never),
        );
        const [, , , costs] = recordSpy.mock.calls[0]!;
        expect(costs.web_fetch_requests).toBe(0);
        expect(unpriced()).toEqual([]);
    });
});
