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
 * Puter is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with Puter. If not, see <https://www.gnu.org/licenses/>.
 */

import OpenAI from 'openai';
import type { ChatCompletionStreamParams } from 'openai/lib/ChatCompletionStream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
    upstream,
    type UpstreamReply,
} from '../../drivers/ai/shared/fuzzTestUtil.js';
import {
    chatCompletionsToolStream,
    chatToolCallDeltas,
    STREAMED_TOOL_CALLS,
} from '../../drivers/ai/shared/toolCallStreamTestUtil.js';
import { setupPuterTestEnv, type PuterTestEnv } from '../../testUtil.js';

vi.mock('undici', async (importOriginal) => ({
    ...(await importOriginal<typeof import('undici')>()),
    fetch: (input: unknown, init?: RequestInit) => upstream.fetch(input, init),
}));

const realFetch = globalThis.fetch;

const chunk = (delta: object, finish: string | null) => ({
    id: 'chatcmpl-vendor',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'm',
    choices: [{ index: 0, delta, finish_reason: finish }],
});

const textStream = (pieces: string[]): UpstreamReply['sse'] => [
    { data: chunk({ role: 'assistant', content: '' }, null) },
    ...pieces.map((content) => ({ data: chunk({ content }, null) })),
    { data: chunk({}, 'stop') },
    {
        data: {
            ...chunk({}, null),
            choices: [],
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        },
    },
    { data: '[DONE]' },
];

describe('streamed chat completions through the official OpenAI SDK', () => {
    let env: PuterTestEnv;
    let reply: UpstreamReply['sse'];

    const finalCompletion = (extra: Partial<ChatCompletionStreamParams> = {}) =>
        new OpenAI({
            apiKey: env.users.user.apiToken,
            baseURL: `${env.apiOrigin}/puterai/openai/v1`,
            fetch: realFetch,
            defaultHeaders: { Origin: env.apiOrigin },
            maxRetries: 0,
        }).chat.completions
            .stream({
                model: 'deepseek-flash',
                messages: [{ role: 'user', content: 'hi' }],
                ...extra,
            })
            .finalChatCompletion();

    beforeAll(async () => {
        upstream.install();
        upstream.respond = ({ url }) =>
            `${url.hostname}${url.pathname}` ===
            'api.deepseek.com/chat/completions'
                ? { sse: reply }
                : undefined;
        env = await setupPuterTestEnv({
            providers: { deepseek: { apiKey: 'chat-stream-key' } },
            meteringEnforcement: { subscriptions: false },
            unlimitedMetering: true,
        } as never);
        await vi.waitFor(async () => {
            const ids = (await env.server.drivers.aiChat.models()).map(
                (model) => model.id,
            );
            expect(ids).toContain('deepseek-flash');
        });
    }, 120_000);

    afterAll(async () => {
        await env?.shutdown();
        upstream.uninstall();
    });

    it('rebuilds a text reply', async () => {
        reply = textStream(['Hel', 'lo']);

        const completion = await finalCompletion();

        expect(completion.choices[0]).toMatchObject({
            message: { role: 'assistant', content: 'Hello' },
            finish_reason: 'stop',
        });
    });

    it('rebuilds a reply that is only tool calls', async () => {
        reply = chatCompletionsToolStream(
            chatToolCallDeltas({ interleave: false }),
        );

        const completion = await finalCompletion({
            tools: STREAMED_TOOL_CALLS.map(({ name }) => ({
                type: 'function',
                function: { name, parameters: { type: 'object' } },
            })),
        });

        expect(completion.choices[0]).toMatchObject({
            message: {
                role: 'assistant',
                content: null,
                tool_calls: STREAMED_TOOL_CALLS.map(({ id, name, input }) => ({
                    id,
                    type: 'function',
                    function: { name, arguments: JSON.stringify(input) },
                })),
            },
            finish_reason: 'tool_calls',
        });
    });

    it('rebuilds a reply with no content', async () => {
        reply = textStream([]);

        const completion = await finalCompletion();

        expect(completion.choices[0]).toMatchObject({
            message: { role: 'assistant', content: null },
            finish_reason: 'stop',
        });
    });
});
