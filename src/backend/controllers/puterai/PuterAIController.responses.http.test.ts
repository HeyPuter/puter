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
import type { ResponseStreamEvent } from 'openai/resources/responses/responses';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
    upstream,
    type UpstreamReply,
} from '../../drivers/ai/shared/fuzzTestUtil.js';
import { setupPuterTestEnv, type PuterTestEnv } from '../../testUtil.js';

vi.mock('undici', async (importOriginal) => ({
    ...(await importOriginal<typeof import('undici')>()),
    fetch: (input: unknown, init?: RequestInit) => upstream.fetch(input, init),
}));

const realFetch = globalThis.fetch;

const MODEL = 'gpt-6.1-sol';

const usage = {
    input_tokens: 3,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 16,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 19,
};

const message = (text: string, status: 'completed' | 'incomplete') => ({
    type: 'message',
    id: 'msg_vendor',
    role: 'assistant',
    status,
    content: [{ type: 'output_text', text, annotations: [] }],
});

const vendorResponse = (ending: 'completed' | 'incomplete') => ({
    id: 'resp_vendor',
    object: 'response',
    created_at: 1,
    model: MODEL,
    status: ending,
    incomplete_details:
        ending === 'incomplete' ? { reason: 'max_output_tokens' } : null,
    output: [message('partial', ending)],
    output_text: 'partial',
    usage,
});

const vendorStream = (
    ending: 'completed' | 'incomplete',
): NonNullable<UpstreamReply['sse']> => {
    const events = [
        {
            type: 'response.created',
            response: {
                ...vendorResponse(ending),
                status: 'in_progress',
                incomplete_details: null,
                output: [],
                usage: null,
            },
        },
        {
            type: 'response.output_item.added',
            output_index: 0,
            item: {
                ...message('', ending),
                status: 'in_progress',
                content: [],
            },
        },
        {
            type: 'response.output_text.delta',
            item_id: 'msg_vendor',
            output_index: 0,
            content_index: 0,
            delta: 'partial',
        },
        {
            type: 'response.output_item.done',
            output_index: 0,
            item: message('partial', ending),
        },
        { type: `response.${ending}`, response: vendorResponse(ending) },
    ];
    return events.map((data, i) => ({
        event: data.type,
        data: { ...data, sequence_number: i },
    }));
};

describe('OpenAI-compatible Responses route', () => {
    let env: PuterTestEnv;
    let reply: UpstreamReply | undefined;

    const client = () =>
        new OpenAI({
            apiKey: env.users.user.apiToken,
            baseURL: `${env.apiOrigin}/puterai/openai/v1`,
            fetch: realFetch,
            defaultHeaders: { Origin: env.apiOrigin },
            maxRetries: 0,
        });

    beforeAll(async () => {
        upstream.install();
        upstream.respond = ({ url }) =>
            url.hostname === 'api.openai.com' &&
            url.pathname === '/v1/responses'
                ? reply
                : undefined;
        env = await setupPuterTestEnv({
            providers: { 'openai-completion': { apiKey: 'responses-key' } },
            meteringEnforcement: { subscriptions: false },
            unlimitedMetering: true,
        } as never);
        await vi.waitFor(async () => {
            const ids = (await env.server.drivers.aiChat.models()).map(
                (model) => model.id,
            );
            expect(ids).toContain(MODEL);
        });
    }, 120_000);

    afterAll(async () => {
        await env?.shutdown();
        upstream.uninstall();
    });

    describe('a reply cut off by max_output_tokens', () => {
        it('is incomplete, with the reason, when not streamed', async () => {
            reply = { body: vendorResponse('incomplete') };

            const response = await client().responses.create({
                model: MODEL,
                input: 'hi',
                max_output_tokens: 16,
            });

            expect(response.status).toBe('incomplete');
            expect(response.incomplete_details).toEqual({
                reason: 'max_output_tokens',
            });
            expect(response.output).toMatchObject([
                { type: 'message', status: 'incomplete' },
            ]);
            expect(response.output_text).toBe('partial');
        });

        it('ends the stream with response.incomplete', async () => {
            reply = { sse: vendorStream('incomplete') };

            const stream = client().responses.stream({
                model: MODEL,
                input: 'hi',
                max_output_tokens: 16,
            });
            const types: ResponseStreamEvent['type'][] = [];
            for await (const event of stream) types.push(event.type);
            const response = await stream.finalResponse();

            expect(types.at(-1)).toBe('response.incomplete');
            expect(types).not.toContain('response.completed');
            expect(response.status).toBe('incomplete');
            expect(response.incomplete_details).toEqual({
                reason: 'max_output_tokens',
            });
            expect(response.output).toMatchObject([
                { type: 'message', status: 'incomplete' },
            ]);
            expect(response.output_text).toBe('partial');
        });
    });

    describe('a reply that finished', () => {
        it('is completed when not streamed', async () => {
            reply = { body: vendorResponse('completed') };

            const response = await client().responses.create({
                model: MODEL,
                input: 'hi',
            });

            expect(response.status).toBe('completed');
            expect(response.incomplete_details).toBeNull();
            expect(response.output).toMatchObject([
                { type: 'message', status: 'completed' },
            ]);
        });

        it('ends the stream with response.completed', async () => {
            reply = { sse: vendorStream('completed') };

            const stream = client().responses.stream({
                model: MODEL,
                input: 'hi',
            });
            const types: ResponseStreamEvent['type'][] = [];
            for await (const event of stream) types.push(event.type);
            const response = await stream.finalResponse();

            expect(types.at(-1)).toBe('response.completed');
            expect(response.status).toBe('completed');
            expect(response.incomplete_details).toBeNull();
        });
    });
});
