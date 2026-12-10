import { Writable } from 'node:stream';
import {
    BedrockRuntimeClient,
    ConverseCommand,
    ConverseStreamCommand,
} from '@aws-sdk/client-bedrock-runtime';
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
import { setupTestServer } from '../../../../../testUtil.js';
import { ChatCompletionDriver } from '../../../interfaces/chat/ChatCompletionDriver.js';
import { AIChatStream } from '../../../interfaces/chat/utils/Streaming.js';
import { withTestActor } from '../../../shared/integrationTestUtil.js';
import { BedrockProvider } from './BedrockProvider.js';
import { BEDROCK_DEFAULT_MODEL } from './models.js';
import prices from './fixtures/eu-north-1.json';

let server: Awaited<ReturnType<typeof setupTestServer>>;
const reply = () => ({
    output: { message: { role: 'assistant', content: [{ text: 'Hello' }] } },
    stopReason: 'end_turn',
    usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
});
const config = { apiKey: 'bedrock-test-key', region: 'eu-north-1' };
const complete = (provider: BedrockProvider, extra = {}) =>
    withTestActor(() =>
        provider.complete({
            model: BEDROCK_DEFAULT_MODEL,
            messages: [{ role: 'user', content: 'Hi' }],
            ...extra,
        }),
    );

beforeAll(async () => {
    server = await setupTestServer();
});
afterAll(async () => {
    await server?.shutdown();
});
beforeEach(() => {
    vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json(prices)),
    );
    vi.spyOn(BedrockRuntimeClient.prototype, 'send').mockResolvedValue(
        reply() as never,
    );
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('Bedrock chat', () => {
    it.each(['max_tokens', 'guardrail_intervened', 'content_filtered'])('maps the stop reason %s', async (stopReason) => {
        vi.mocked(BedrockRuntimeClient.prototype.send).mockResolvedValueOnce({ ...reply(), stopReason } as never);
        expect(await complete(new BedrockProvider(config, server.services.metering))).toMatchObject({ finish_reason: stopReason === 'max_tokens' ? 'length' : 'content_filter' });
    });

    it.each(['truncated', 'throttled', 'sdk-error'])('rejects a failed stream: %s', async (kind) => {
        async function* events() {
            if (kind === 'throttled') yield { throttlingException: { message: 'private' } };
            if (kind === 'sdk-error') throw Object.assign(new Error('private'), { $metadata: { httpStatusCode: 503 } });
        }
        vi.mocked(BedrockRuntimeClient.prototype.send).mockResolvedValueOnce({ stream: events() } as never);
        const result = await complete(new BedrockProvider(config, server.services.metering), { stream: true });
        const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
        await expect(result.init_chat_stream!({ chatStream: new AIChatStream({ stream: sink }) })).rejects.toBeDefined();
    });

    it('keeps a usable default when regional pricing is unavailable', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
        const provider = new BedrockProvider(config, server.services.metering);
        const models = await provider.models();
        expect(models.map((model) => model.id)).toContain(provider.getDefaultModel());
        expect(models.every((model) => model.id.includes('anthropic.'))).toBe(true);
    });
    it('registers and completes through the real driver with regional prices', async () => {
        const driver = new ChatCompletionDriver(
            {
                providers: { bedrock: config, ollama: { enabled: false } },
            } as never,
            server.clients,
            server.stores,
            server.services,
        );
        driver.onServerStart();
        try {
            const models = await driver.models();
            expect(
                models.find((m) => m.id === BEDROCK_DEFAULT_MODEL),
            ).toMatchObject({
                provider: 'bedrock',
                costs: { prompt_tokens: 3.8, completion_tokens: 15.2 },
            });
            const result = await withTestActor(() =>
                driver.complete({
                    model: BEDROCK_DEFAULT_MODEL,
                    messages: [{ role: 'user', content: 'Hello' }],
                    max_tokens: 16,
                }),
            );
            expect(result).toMatchObject({
                message: { role: 'assistant', content: 'Hello' },
                finish_reason: 'stop',
            });
            const command = vi.mocked(BedrockRuntimeClient.prototype.send).mock
                .calls[0][0];
            expect(command).toBeInstanceOf(ConverseCommand);
            expect(command.input).toMatchObject({
                modelId: 'eu.amazon.nova-micro-v1:0',
                inferenceConfig: { maxTokens: 16 },
            });
        } finally {
            driver.onServerShutdown();
        }
    });

    it('caches public pricing and applies the Claude geographic premium', async () => {
        const provider = new BedrockProvider(config, server.services.metering);
        const models = await provider.models();
        await provider.models();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(
            models.find((m) => m.id.includes('haiku'))!.costs.prompt_tokens,
        ).toBeCloseTo(110);
    });

    it('preserves system messages, images, assistant text, and parallel tool results', async () => {
        const provider = new BedrockProvider(config, server.services.metering);
        await complete(provider, {
            model: 'bedrock:amazon.nova-lite-v1:0',
            messages: [
                { role: 'system', content: 'Be concise' },
                {
                    role: 'user',
                    content: [
                        {
                            type: 'image_url',
                            image_url: {
                                url: 'data:image/png;base64,aGVsbG8=',
                            },
                        },
                    ],
                },
                {
                    role: 'assistant',
                    content: [
                        { type: 'text', text: 'Looking' },
                        {
                            type: 'tool_use',
                            id: 'a',
                            name: 'lookup',
                            input: { x: 1 },
                        },
                        {
                            type: 'tool_use',
                            id: 'b',
                            name: 'lookup',
                            input: { x: 2 },
                        },
                    ],
                },
                { role: 'tool', tool_call_id: 'a', content: 'one' },
                { role: 'tool', tool_call_id: 'b', content: 'two' },
            ],
            tools: [
                {
                    type: 'function',
                    function: {
                        name: 'lookup',
                        parameters: { type: 'object' },
                    },
                },
            ],
            tool_choice: { type: 'any' },
            stopSequences: ['END'],
            temperature: 0.3,
            top_p: 0.9,
        });
        const input = vi.mocked(BedrockRuntimeClient.prototype.send).mock
            .calls[0][0].input;
        expect(input).toMatchObject({
            system: [{ text: 'Be concise' }],
            toolConfig: { toolChoice: { any: {} } },
            inferenceConfig: {
                stopSequences: ['END'],
                temperature: 0.3,
                topP: 0.9,
            },
        });
        expect(input.messages).toHaveLength(3);
        expect(input.messages[0].content[0].image.source.bytes).toEqual(
            Buffer.from('hello'),
        );
        expect(input.messages[1].content).toHaveLength(3);
        expect(input.messages[2].content).toHaveLength(2);
    });

    it.each([
        'none',
        'auto',
        'required',
        { type: 'function', function: { name: 'lookup' } },
    ])('maps wire tool choice %j', async (choice) => {
        const provider = new BedrockProvider(config, server.services.metering);
        await complete(provider, {
            tools: [
                {
                    type: 'function',
                    function: { name: 'lookup', parameters: {} },
                },
            ],
            tool_choice:
                typeof choice === 'string'
                    ? { type: choice === 'required' ? 'any' : choice }
                    : { type: 'tool', name: 'lookup' },
        });
        const input = vi.mocked(BedrockRuntimeClient.prototype.send).mock
            .calls[0][0].input;
        expect(input.toolConfig).toEqual(
            choice === 'none'
                ? undefined
                : expect.objectContaining({
                      toolChoice:
                          choice === 'auto'
                              ? { auto: {} }
                              : choice === 'required'
                                ? { any: {} }
                                : { tool: { name: 'lookup' } },
                  }),
        );
    });

    it('returns tool calls and reasoning in the shared chat shape', async () => {
        vi.mocked(BedrockRuntimeClient.prototype.send).mockResolvedValueOnce({
            ...reply(),
            stopReason: 'tool_use',
            output: {
                message: {
                    role: 'assistant',
                    content: [
                        {
                            reasoningContent: {
                                reasoningText: {
                                    text: 'Plan',
                                    signature: 'sig',
                                },
                            },
                        },
                        {
                            toolUse: {
                                toolUseId: 'a',
                                name: 'lookup',
                                input: { x: 1 },
                            },
                        },
                    ],
                },
            },
        } as never);
        expect(
            await complete(
                new BedrockProvider(config, server.services.metering),
            ),
        ).toMatchObject({
            finish_reason: 'tool_calls',
            message: {
                reasoning: 'Plan',
                tool_calls: [
                    {
                        id: 'a',
                        function: { name: 'lookup', arguments: '{"x":1}' },
                    },
                ],
            },
        });
    });

    it('streams text, reasoning, tool arguments and final usage', async () => {
        async function* events() {
            yield {
                contentBlockDelta: {
                    contentBlockIndex: 0,
                    delta: { text: 'Hello' },
                },
            };
            yield {
                contentBlockDelta: {
                    contentBlockIndex: 1,
                    delta: { reasoningContent: { text: 'Plan' } },
                },
            };
            yield {
                contentBlockStart: {
                    contentBlockIndex: 2,
                    start: { toolUse: { toolUseId: 'a', name: 'lookup' } },
                },
            };
            yield {
                contentBlockDelta: {
                    contentBlockIndex: 2,
                    delta: { toolUse: { input: '{"x":1}' } },
                },
            };
            yield { messageStop: { stopReason: 'tool_use' } };
            yield { metadata: { usage: reply().usage } };
        }
        vi.mocked(BedrockRuntimeClient.prototype.send).mockResolvedValueOnce({
            stream: events(),
        } as never);
        const result = await complete(
            new BedrockProvider(config, server.services.metering),
            { stream: true },
        );
        expect(
            vi.mocked(BedrockRuntimeClient.prototype.send).mock.calls[0][0],
        ).toBeInstanceOf(ConverseStreamCommand);
        const chunks: string[] = [];
        const sink = new Writable({
            write(chunk, _encoding, callback) {
                chunks.push(chunk.toString());
                callback();
            },
        });
        await result.init_chat_stream!({
            chatStream: new AIChatStream({ stream: sink }),
        });
        const output = chunks.join('');
        expect(output).toContain('Hello');
        expect(output).toContain('lookup');
        expect(output).toContain('Plan');
        await result.finally_fn?.();
    });

    it.each([undefined, { output: {} }, { ...reply(), usage: undefined }])(
        'rejects malformed upstream responses %j',
        async (response) => {
            vi.mocked(
                BedrockRuntimeClient.prototype.send,
            ).mockResolvedValueOnce(response as never);
            await expect(
                complete(new BedrockProvider(config, server.services.metering)),
            ).rejects.toMatchObject({ statusCode: 502 });
        },
    );

    it.each([400, 403, 429, 503])(
        'preserves upstream status %i without exposing request details',
        async (status) => {
            vi.mocked(
                BedrockRuntimeClient.prototype.send,
            ).mockRejectedValueOnce(
                Object.assign(new Error('secret-key'), {
                    name: 'AccessDeniedException',
                    $metadata: { httpStatusCode: status },
                }),
            );
            await expect(
                complete(new BedrockProvider(config, server.services.metering)),
            ).rejects.toMatchObject({
                status,
                message: 'Bedrock request failed',
            });
        },
    );

    it('rejects unsupported and oversized images before calling AWS', async () => {
        for (const url of [
            'data:image/svg+xml;base64,aA==',
            `data:image/png;base64,${Buffer.alloc(3_932_161).toString('base64')}`,
        ]) {
            await expect(
                complete(
                    new BedrockProvider(config, server.services.metering),
                    {
                        model: 'bedrock:amazon.nova-lite-v1:0',
                        messages: [
                            {
                                role: 'user',
                                content: [
                                    { type: 'image_url', image_url: { url } },
                                ],
                            },
                        ],
                    },
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        }
        expect(BedrockRuntimeClient.prototype.send).not.toHaveBeenCalled();
    });
});
