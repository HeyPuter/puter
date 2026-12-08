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

import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MeteringService } from '../../../../services/metering/MeteringService.js';
import type {
    IChatMessageResult,
    IChatModel,
    ICompleteArguments,
} from '../../interfaces/chat/types.js';
import {
    type OpenAICompatOptions,
    OpenAICompatProvider,
} from './OpenAICompatProvider.js';
// @ts-expect-error — sibling JS module without an adjacent .d.ts
import { AIChatStream } from '../../interfaces/chat/utils/Streaming.js';

const CATALOG: IChatModel[] = [
    {
        id: 'acme:Org/Model-X',
        aliases: ['model-x'],
        context: 1000,
        costs_currency: 'usd-cents',
        input_cost_key: 'prompt_tokens',
        output_cost_key: 'completion_tokens',
        costs: {
            tokens: 1_000_000,
            prompt_tokens: 10,
            completion_tokens: 20,
            cached_tokens: 1,
        },
        max_tokens: 500,
    },
];

const completion = {
    choices: [
        {
            message: { role: 'assistant', content: 'hi' },
            finish_reason: 'stop',
        },
    ],
    usage: {
        prompt_tokens: 100,
        completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 40 },
    },
};

/** An upstream that records what it was sent and answers from `replies`. */
const fakeUpstream = (...replies: unknown[]) => {
    const sent: Record<string, unknown>[] = [];
    return {
        sent,
        client: {
            chat: {
                completions: {
                    create: async (params: Record<string, unknown>) => {
                        sent.push(params);
                        const reply = replies.shift() ?? completion;
                        if (reply instanceof Error) throw reply;
                        return reply;
                    },
                },
            },
        },
    };
};

const recordingMetering = () => {
    const calls: unknown[][] = [];
    const metering = {
        utilRecordUsageObject: (...args: unknown[]) => {
            calls.push(args);
            return Promise.resolve({ total: 0 });
        },
    } as unknown as MeteringService;
    return { calls, metering };
};

const makeProvider = (
    options: Partial<OpenAICompatOptions>,
    ...replies: unknown[]
) => {
    const upstream = fakeUpstream(...replies);
    const { calls, metering } = recordingMetering();
    const provider = new OpenAICompatProvider(metering, {
        client: upstream.client as never,
        defaultModel: 'acme:Org/Model-X',
        models: () => CATALOG,
        ...options,
    });
    return { provider, sent: upstream.sent, meteringCalls: calls };
};

const complete = (
    provider: OpenAICompatProvider,
    args: Partial<ICompleteArguments>,
) =>
    provider.complete({
        messages: [{ role: 'user', content: 'hi' }],
        model: 'model-x',
        ...args,
    } as ICompleteArguments) as Promise<IChatMessageResult>;

describe('OpenAICompatProvider', () => {
    it('resolves an id case-insensitively and sends the catalog casing without the id prefix', async () => {
        const { provider, sent } = makeProvider({ idPrefix: 'acme:' });
        // The driver lowercases ids when it builds its model map.
        await complete(provider, { model: 'acme:org/model-x' });
        expect(sent[0]!.model).toBe('Org/Model-X');
    });

    it('rejects an unknown id instead of substituting the default', async () => {
        const { provider, sent } = makeProvider({});
        await expect(
            complete(provider, { model: 'totally-not-a-real-model' }),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(sent).toHaveLength(0);
    });

    it('builds the shared request from the vendor options', async () => {
        const { provider, sent } = makeProvider({
            defaultMaxTokens: 1000,
            maxTokensParam: 'max_completion_tokens',
            passthrough: ['temperature'],
        });
        await complete(provider, { temperature: 0.3, top_p: 0.9 });
        expect(sent[0]).toEqual({
            messages: [{ role: 'user', content: 'hi' }],
            model: 'acme:Org/Model-X',
            max_completion_tokens: 1000,
            temperature: 0.3,
            stream: false,
        });
    });

    it('sends function tools without Anthropic-only extras and drops server tools', async () => {
        const { provider, sent } = makeProvider({});
        const fn = {
            type: 'function',
            function: { name: 'lookup', parameters: { type: 'object' } },
        };
        await complete(provider, {
            tools: [
                { ...fn, cache_control: { type: 'ephemeral' } },
                { type: 'web_search_20250305', name: 'web_search' },
            ],
        });
        expect(sent[0]!.tools).toEqual([fn]);

        await complete(provider, {
            tools: [{ type: 'web_search_20250305', name: 'web_search' }],
        });
        expect('tools' in sent[1]!).toBe(false);
    });

    it('sends web_search tools only for a vendor that opts in', async () => {
        const fn = { type: 'function', function: { name: 'lookup' } };
        const search = { type: 'web_search', web_search: { enable: true } };
        const args = {
            tools: [fn, search, { type: 'web_search_preview' }],
            tool_choice: { type: 'auto' as const },
        };

        const plain = makeProvider({ compatParams: { only: ['tool_choice'] } });
        await complete(plain.provider, args);
        expect(plain.sent[0]!.tools).toEqual([fn]);
        await complete(plain.provider, { ...args, tools: [search] });
        expect(plain.sent[1]).not.toHaveProperty('tools');
        expect(plain.sent[1]).not.toHaveProperty('tool_choice');

        const billed = makeProvider({ webSearch: true });
        await complete(billed.provider, args);
        expect(billed.sent[0]!.tools).toEqual([
            fn,
            search,
            { type: 'web_search_preview' },
        ]);
    });

    it("drops a replayed tool call's Gemini extra_content", async () => {
        const { provider, sent } = makeProvider({});
        await complete(provider, {
            messages: [
                { role: 'user', content: 'Weather?' },
                {
                    role: 'assistant',
                    content: [
                        {
                            type: 'tool_use',
                            id: 'fc_1',
                            name: 'get_weather',
                            input: {},
                            extra_content: {
                                google: { thought_signature: 'c2lnLTE=' },
                            },
                        },
                    ],
                },
            ] as ICompleteArguments['messages'],
        });
        const messages = sent[0]!.messages as Array<{
            tool_calls?: Array<Record<string, unknown>>;
        }>;
        expect(messages[1]!.tool_calls![0]).not.toHaveProperty('extra_content');
    });

    it('asks for stream usage only when the vendor reports it in-band', async () => {
        const stream = { async *[Symbol.asyncIterator]() {} };
        const reporting = makeProvider({}, stream);
        await complete(reporting.provider, { stream: true });
        expect(reporting.sent[0]!.stream_options).toEqual({
            include_usage: true,
        });

        const own = makeProvider({ streamUsage: false }, stream);
        await complete(own.provider, { stream: true });
        expect('stream_options' in own.sent[0]!).toBe(false);
    });

    it('maps the normalized fields only for a vendor that takes them', async () => {
        const args = {
            tools: [{ type: 'function', function: { name: 'f' } }],
            tool_choice: { type: 'any' as const },
            stopSequences: ['END'],
        };
        const none = makeProvider({});
        await complete(none.provider, args);
        expect(none.sent[0]).not.toHaveProperty('tool_choice');
        expect(none.sent[0]).not.toHaveProperty('stop');

        const toolChoiceOnly = makeProvider({
            compatParams: { only: ['tool_choice'] },
        });
        await complete(toolChoiceOnly.provider, args);
        expect(toolChoiceOnly.sent[0]!.tool_choice).toBe('required');
        expect(toolChoiceOnly.sent[0]).not.toHaveProperty('stop');
    });

    it('retries a context-length rejection only when the vendor opts in', async () => {
        const overflow = Object.assign(
            new Error(
                'The maximum context length (1000) is exceeded: input token count (300) plus max_tokens (1000).',
            ),
            { status: 400 },
        );

        const retrying = makeProvider(
            { retryOnContextLength: true },
            overflow,
            completion,
        );
        await complete(retrying.provider, { max_tokens: 1000 });
        expect(retrying.sent).toHaveLength(2);
        expect(retrying.sent[1]!.max_tokens).toBe(700);

        const plain = makeProvider({}, overflow);
        await expect(
            complete(plain.provider, { max_tokens: 1000 }),
        ).rejects.toBe(overflow);
        expect(plain.sent).toHaveLength(1);
    });

    it('meters cached reads once and reports the recorded costs', async () => {
        const { provider, meteringCalls } = makeProvider({
            meteringPrefix: 'acme',
        });
        const result = await complete(provider, {});

        expect(meteringCalls).toEqual([
            [
                { prompt_tokens: 60, completion_tokens: 10, cached_tokens: 40 },
                undefined,
                'acme:acme:Org/Model-X',
                {
                    prompt_tokens: 600,
                    completion_tokens: 200,
                    cached_tokens: 40,
                },
            ],
        ]);
        expect(result.usage).toEqual({
            prompt_tokens: 60,
            completion_tokens: 10,
            cached_tokens: 40,
        });
        expect(result.usageCosts).toEqual({
            prompt_tokens: 600,
            completion_tokens: 200,
            cached_tokens: 40,
        });
    });

    it('lets a vendor adjust the request last', async () => {
        class Vendor extends OpenAICompatProvider {
            protected override vendorParams(params: Record<string, unknown>) {
                return { ...params, model: 'wire-name', extra: true };
            }
        }
        const upstream = fakeUpstream();
        const provider = new Vendor(recordingMetering().metering, {
            client: upstream.client as never,
            defaultModel: 'acme:Org/Model-X',
            models: () => CATALOG,
        });
        await complete(provider, {});
        expect(upstream.sent[0]).toMatchObject({
            model: 'wire-name',
            extra: true,
        });
    });
});

// Warnings dedupe per process by provider and field, so each test meters
// under a provider of its own.
describe('OpenAICompatProvider unread usage fields', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    const unreadWarnings = () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        return () =>
            warn.mock.calls
                .flat()
                .map(String)
                .filter((line) => line.includes('is not read by metering'));
    };
    const withUsage = (usage: Record<string, unknown>) => ({
        ...completion,
        usage,
    });
    const newVendorFields = {
        ...completion.usage,
        prompt_tokens_details: { cached_tokens: 40, audio_tokens: 40_000 },
        completion_tokens_details: { image_tokens: 9_000 },
        web_search_requests: 3,
    };

    it('warns once per field a completion reports beyond what it meters, and bills it the same', async () => {
        const warnings = unreadWarnings();
        const plain = makeProvider({ meteringPrefix: 'acme' });
        await complete(plain.provider, {});
        const { provider, meteringCalls } = makeProvider(
            { meteringPrefix: 'acme' },
            withUsage(newVendorFields),
            withUsage(newVendorFields),
        );
        await complete(provider, {});
        await complete(provider, {});

        expect(warnings()).toEqual([
            '[ai-chat] usage field prompt_tokens_details.audio_tokens on acme:acme:Org/Model-X is not read by metering',
            '[ai-chat] usage field completion_tokens_details.image_tokens on acme:acme:Org/Model-X is not read by metering',
            '[ai-chat] usage field web_search_requests on acme:acme:Org/Model-X is not read by metering',
        ]);
        expect(meteringCalls).toEqual([
            plain.meteringCalls[0],
            plain.meteringCalls[0],
        ]);
    });

    it('stays quiet for fields it meters, counts inside them, and zero or non-count new fields', async () => {
        const warnings = unreadWarnings();
        const { provider } = makeProvider(
            { meteringPrefix: 'quiet' },
            withUsage({
                prompt_tokens: 100,
                completion_tokens: 10,
                total_tokens: 110,
                prompt_tokens_details: {
                    cached_tokens: 40,
                    cache_write_tokens: 5,
                    audio_tokens: 0,
                },
                completion_tokens_details: {
                    reasoning_tokens: 4,
                    audio_tokens: null,
                },
                web_search_requests: 'none',
                service_tier: 'default',
            }),
        );
        await complete(provider, {});
        expect(warnings()).toEqual([]);
    });

    it("checks a streamed completion's final usage", async () => {
        const warnings = unreadWarnings();
        const { provider } = makeProvider(
            { meteringPrefix: 'streamed' },
            (async function* () {
                yield { choices: [{ delta: { content: 'hi' } }] };
                yield {
                    choices: [{ delta: {}, finish_reason: 'stop' }],
                    usage: { ...completion.usage, web_search_requests: 2 },
                };
            })(),
        );
        const result = (await complete(provider, {
            stream: true,
        })) as unknown as {
            init_chat_stream: (p: { chatStream: unknown }) => Promise<void>;
        };
        await result.init_chat_stream({
            chatStream: new AIChatStream({
                stream: new Writable({ write: (_c, _e, done) => done() }),
            }),
        });
        expect(warnings()).toEqual([
            '[ai-chat] usage field web_search_requests on streamed:acme:Org/Model-X is not read by metering',
        ]);
    });

    it("reads a vendor's own field list, or none", async () => {
        const warnings = unreadWarnings();
        const usage = withUsage({ ...completion.usage, energy_kwh: 2 });
        const listed = makeProvider(
            {
                meteringPrefix: 'listed',
                usageFields: new Set(['prompt_tokens', 'energy_kwh']),
            },
            usage,
        );
        const unchecked = makeProvider(
            { meteringPrefix: 'unchecked', usageFields: null },
            usage,
        );
        await complete(listed.provider, {});
        await complete(unchecked.provider, {});
        expect(warnings()).toEqual([
            '[ai-chat] usage field completion_tokens on listed:acme:Org/Model-X is not read by metering',
            '[ai-chat] usage field prompt_tokens_details.cached_tokens on listed:acme:Org/Model-X is not read by metering',
        ]);
    });
});
