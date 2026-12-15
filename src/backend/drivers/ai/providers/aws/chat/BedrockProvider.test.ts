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
import { clearUnhealthyRoutes } from '../../../interfaces/chat/utils/providerHealth.js';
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
            if (kind === 'throttled') throw Object.assign(new Error('private'), { name: 'ThrottlingException', $fault: 'client', $metadata: {} });
            if (kind === 'sdk-error') throw Object.assign(new Error('private'), { $metadata: { httpStatusCode: 503 } });
        }
        vi.mocked(BedrockRuntimeClient.prototype.send).mockResolvedValueOnce({ stream: events() } as never);
        const result = await complete(new BedrockProvider(config, server.services.metering), { stream: true });
        const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
        await expect(result.init_chat_stream!({ chatStream: new AIChatStream({ stream: sink }) })).rejects.toBeDefined();
    });

    it('reports an exception inside a stream with its status and without its message', async () => {
        async function* events() {
            yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'Hi' } } };
            throw Object.assign(new Error('private'), { name: 'ThrottlingException', $fault: 'client', $metadata: {} });
        }
        vi.mocked(BedrockRuntimeClient.prototype.send).mockResolvedValueOnce({ stream: events() } as never);
        const result = await complete(new BedrockProvider(config, server.services.metering), { stream: true });
        const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
        const failure = await result.init_chat_stream!({ chatStream: new AIChatStream({ stream: sink }) }).catch((e: unknown) => e);
        expect(failure).toMatchObject({ status: 429, code: 'ThrottlingException' });
        expect((failure as Error).message).not.toContain('private');
    });

    it.each([
        ['tool_calls that are not an array', [{ role: 'assistant', content: 'Hi', tool_calls: false }, { role: 'user', content: 'Hi' }]],
        ['an image part without a URL', [{ role: 'user', content: [{ type: 'image_url' }] }]],
        ['tool_calls given as an object', [{ role: 'assistant', content: 'Hi', tool_calls: { id: 'call_1' } }, { role: 'user', content: 'Hi' }]],
        ['a null tool call', [{ role: 'assistant', content: 'Hi', tool_calls: [null] }, { role: 'user', content: 'Hi' }]],
    ])('rejects %s with a 400 before calling Bedrock', async (_name, messages) => {
        await expect(complete(new BedrockProvider(config, server.services.metering), { messages })).rejects.toMatchObject({ statusCode: 400 });
        expect(BedrockRuntimeClient.prototype.send).not.toHaveBeenCalled();
    });

    it('sends a tool result given as text parts as its text', async () => {
        await complete(new BedrockProvider(config, server.services.metering), {
            messages: [
                { role: 'user', content: 'Weather?' },
                { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{}' } }] },
                { role: 'tool', tool_call_id: 'call_1', content: [{ type: 'text', text: 'Sun' }, { type: 'text', text: 'ny' }] },
            ],
        });
        const command = vi.mocked(BedrockRuntimeClient.prototype.send).mock.calls[0][0] as ConverseCommand;
        expect(command.input.messages?.at(-1)?.content).toEqual([{ toolResult: { toolUseId: 'call_1', content: [{ text: 'Sunny' }] } }]);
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

    describe('next to the first-party Claude provider', () => {
        const haiku = 'bedrock:anthropic.claude-haiku-4-5-20251001-v1:0';
        const anthropicCalls: string[] = [];
        let driver: ChatCompletionDriver;
        beforeEach(async () => {
            anthropicCalls.length = 0;
            vi.stubGlobal(
                'fetch',
                vi.fn(async (input: string | URL | Request) => {
                    const url = new URL(input instanceof Request ? input.url : String(input));
                    if (url.hostname !== 'api.anthropic.com') return Response.json(prices);
                    anthropicCalls.push(url.pathname);
                    if (url.pathname.endsWith('/count_tokens')) return Response.json({ input_tokens: 3 });
                    return Response.json({
                        id: 'msg_1',
                        type: 'message',
                        role: 'assistant',
                        model: 'claude-haiku-4-5-20251001',
                        content: [{ type: 'text', text: 'From Anthropic' }],
                        stop_reason: 'end_turn',
                        stop_sequence: null,
                        usage: { input_tokens: 3, output_tokens: 2 },
                    });
                }),
            );
            driver = new ChatCompletionDriver(
                { providers: { bedrock: config, claude: { apiKey: 'anthropic-test-key' }, ollama: { enabled: false } } } as never,
                server.clients,
                server.stores,
                server.services,
            );
            driver.onServerStart();
            await driver.models();
        });
        afterEach(() => {
            driver.onServerShutdown();
            clearUnhealthyRoutes();
        });
        // Anthropic answers in its own block format, Bedrock with a string.
        const ask = async (args: Record<string, unknown>) => {
            const result = (await withTestActor(() => driver.complete({ messages: [{ role: 'user', content: 'Hi' }], max_tokens: 16, ...args } as never))) as { message: { content: string | { text: string }[] } };
            const { content } = result.message;
            return typeof content === 'string' ? content : content.map((part) => part.text).join('');
        };
        const refuseAccess = () =>
            vi.mocked(BedrockRuntimeClient.prototype.send).mockRejectedValue(
                Object.assign(new Error('Model use case details have not been submitted'), {
                    name: 'ResourceNotFoundException',
                    $fault: 'client',
                    $metadata: { httpStatusCode: 404 },
                }) as never,
            );

        it('serves a model named by its Bedrock id on Bedrock', async () => {
            expect(await ask({ model: haiku })).toBe('Hello');
            expect(anthropicCalls).toEqual([]);
        });

        it('falls back to Anthropic when Bedrock refuses the model', async () => {
            refuseAccess();
            expect(await ask({ model: haiku })).toBe('From Anthropic');
            expect(BedrockRuntimeClient.prototype.send).toHaveBeenCalledOnce();
            expect(anthropicCalls).toContain('/v1/messages');
        });

        it('returns the Bedrock failure with fallback off', async () => {
            refuseAccess();
            await expect(ask({ model: haiku, fallback: false })).rejects.toBeDefined();
            expect(anthropicCalls).not.toContain('/v1/messages');
        });

        it('keeps the vendor model name on Anthropic', async () => {
            expect(await ask({ model: 'claude-haiku-4-5' })).toBe('From Anthropic');
            expect(BedrockRuntimeClient.prototype.send).not.toHaveBeenCalled();
        });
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
