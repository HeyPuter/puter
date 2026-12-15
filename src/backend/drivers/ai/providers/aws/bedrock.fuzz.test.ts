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
 * Seeded fuzzing of the Bedrock chat connector below the AWS SDK: the SDK
 * really serializes each request and parses each reply, event-stream frames
 * included, while the HTTP handler plays Bedrock.
 */

import http2 from 'node:http2';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { EventStreamCodec } from '@smithy/core/event-streams';
import { HttpResponse, type HttpRequest } from '@smithy/protocol-http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../../../../core/actor.js';
import { isHttpError } from '../../../../core/http/HttpError.js';
import type { PuterServer } from '../../../../server.js';
import { setupTestServer } from '../../../../testUtil.js';
import { kv } from '../../../../util/kvSingleton.js';
import { isDriverStreamResult } from '../../../meta.js';
import { clearUnhealthyRoutes } from '../../interfaces/chat/utils/providerHealth.js';
import {
    caseRandom,
    Findings,
    fuzzCases,
    hostileValue,
    mutate,
    pick,
    type Random,
    unclassifiedFailure,
    upstream,
} from '../../shared/fuzzTestUtil.js';
import {
    readStreamResult,
    withTestActor,
} from '../../shared/integrationTestUtil.js';
import prices from './chat/fixtures/eu-north-1.json';

// The Bedrock client sends through its own copy of the HTTP/2 handler.
const sdkRequire = createRequire(
    createRequire(import.meta.url).resolve('@aws-sdk/client-bedrock-runtime'),
);
const { NodeHttp2Handler } = sdkRequire('@smithy/node-http-handler') as {
    NodeHttp2Handler: {
        prototype: {
            handle(request: HttpRequest): Promise<{ response: HttpResponse }>;
        };
    };
};
const realHttp2Connect = http2.connect;

const codec = new EventStreamCodec(
    (bytes) => Buffer.from(bytes).toString('utf8'),
    (text) => new Uint8Array(Buffer.from(text, 'utf8')),
);

const PNG =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const weatherTool = {
    type: 'function',
    function: {
        name: 'get_weather',
        description: 'Weather for a city',
        parameters: {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
        },
    },
};

const CORPUS: Record<string, unknown>[] = [
    { messages: [{ role: 'user', content: 'hi' }] },
    {
        messages: [
            { role: 'system', content: 'Be brief.' },
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'What is this?' },
                    { type: 'image_url', image_url: { url: PNG } },
                ],
            },
        ],
        max_tokens: 64,
        temperature: 0.5,
        top_p: 0.9,
        stop: ['END', 'STOP'],
        stream: true,
    },
    {
        messages: [
            { role: 'user', content: 'Weather in Paris and Rome?' },
            {
                role: 'assistant',
                content: 'Checking.',
                tool_calls: [
                    {
                        id: 'call_1',
                        type: 'function',
                        function: {
                            name: 'get_weather',
                            arguments: '{"city":"Paris"}',
                        },
                    },
                    {
                        id: 'call_2',
                        type: 'function',
                        function: {
                            name: 'get_weather',
                            arguments: '{"city":"Rome"}',
                        },
                    },
                ],
            },
            { role: 'tool', tool_call_id: 'call_1', content: 'Sunny' },
            {
                role: 'tool',
                tool_call_id: 'call_2',
                content: [{ type: 'text', text: 'Rain' }],
            },
        ],
        tools: [weatherTool],
        tool_choice: 'auto',
    },
    {
        messages: [
            { role: 'developer', content: 'Use tools.' },
            { role: 'user', content: 'Weather?' },
        ],
        tools: [weatherTool],
        tool_choice: { type: 'function', function: { name: 'get_weather' } },
        stream: true,
        stop: 'END',
    },
    {
        messages: [{ role: 'user', content: 'Weather?' }],
        tools: [weatherTool],
        tool_choice: 'required',
        max_tokens: 1,
    },
    {
        messages: [{ role: 'user', content: 'hi' }],
        tools: [weatherTool],
        tool_choice: 'none',
    },
];

const OPTION_NAMES = [
    'max_tokens',
    'max_completion_tokens',
    'temperature',
    'top_p',
    'stop',
    'tools',
    'tool_choice',
    'stream',
    'reasoning_effort',
    'response_format',
    'seed',
    'n',
];

// -- Bedrock stand-in --

type Frame = {
    type?: 'event' | 'exception';
    name: string;
    body: unknown;
};

interface BedrockReply {
    status?: number;
    headers?: Record<string, string>;
    /** JSON, a raw string, or event-stream frames. */
    json?: unknown;
    raw?: string | Uint8Array;
    frames?: Frame[];
    /** Cut the encoded stream after this many bytes. */
    truncate?: number;
}

interface BedrockRequest {
    path: string;
    body: Record<string, unknown>;
}

let respond: (request: BedrockRequest) => BedrockReply = () => ({
    status: 400,
    json: { message: 'no fixture' },
});
let served = 0;

const encodeFrames = (frames: Frame[]): Uint8Array => {
    const parts = frames.map((frame) => {
        const headers: Record<string, { type: 'string'; value: string }> = {
            ':message-type': { type: 'string', value: frame.type ?? 'event' },
            ':content-type': { type: 'string', value: 'application/json' },
        };
        headers[
            frame.type === 'exception' ? ':exception-type' : ':event-type'
        ] = { type: 'string', value: frame.name };
        const body =
            frame.body === undefined ? '' : (JSON.stringify(frame.body) ?? '');
        return codec.encode({
            headers,
            body: new Uint8Array(Buffer.from(body, 'utf8')),
        });
    });
    return new Uint8Array(Buffer.concat(parts));
};

const answer = async (request: HttpRequest): Promise<HttpResponse> => {
    let body: Record<string, unknown> = {};
    try {
        const text =
            typeof request.body === 'string'
                ? request.body
                : Buffer.from(request.body ?? '').toString('utf8');
        body = JSON.parse(text || '{}');
    } catch {
        body = {};
    }
    served++;
    const reply = respond({ path: decodeURIComponent(request.path), body });
    let bytes: Uint8Array;
    let contentType = 'application/json';
    if (reply.frames) {
        bytes = encodeFrames(reply.frames);
        contentType = 'application/vnd.amazon.eventstream';
    } else if (reply.raw !== undefined) {
        bytes =
            typeof reply.raw === 'string'
                ? new Uint8Array(Buffer.from(reply.raw))
                : reply.raw;
    } else {
        bytes = new Uint8Array(
            Buffer.from(JSON.stringify(reply.json) ?? 'null', 'utf8'),
        );
    }
    if (reply.truncate !== undefined) bytes = bytes.slice(0, reply.truncate);
    return new HttpResponse({
        statusCode: reply.status ?? 200,
        headers: {
            'content-type': contentType,
            'x-amzn-requestid': 'fuzz',
            ...reply.headers,
        },
        body: Readable.from([Buffer.from(bytes)]),
    });
};

// -- Healthy Bedrock --

const usage = { inputTokens: 12, outputTokens: 7, totalTokens: 19 };

const wantsTool = (body: Record<string, unknown>) =>
    Boolean((body.toolConfig as { tools?: unknown[] })?.tools?.length);

const converseReply = (body: Record<string, unknown>) => ({
    output: {
        message: {
            role: 'assistant',
            content: wantsTool(body)
                ? [
                      { text: 'Checking.' },
                      {
                          toolUse: {
                              toolUseId: 'tooluse_1',
                              name: 'get_weather',
                              input: { city: 'Paris' },
                          },
                      },
                  ]
                : [
                      { reasoningContent: { reasoningText: { text: 'hm' } } },
                      { text: 'Hello' },
                  ],
        },
    },
    stopReason: wantsTool(body) ? 'tool_use' : 'end_turn',
    usage,
    metrics: { latencyMs: 5 },
});

const streamFrames = (body: Record<string, unknown>): Frame[] => [
    { name: 'messageStart', body: { role: 'assistant' } },
    ...(wantsTool(body)
        ? [
              {
                  name: 'contentBlockDelta',
                  body: { contentBlockIndex: 0, delta: { text: 'Checking.' } },
              },
              { name: 'contentBlockStop', body: { contentBlockIndex: 0 } },
              {
                  name: 'contentBlockStart',
                  body: {
                      contentBlockIndex: 1,
                      start: {
                          toolUse: {
                              toolUseId: 'tooluse_1',
                              name: 'get_weather',
                          },
                      },
                  },
              },
              {
                  name: 'contentBlockDelta',
                  body: {
                      contentBlockIndex: 1,
                      delta: { toolUse: { input: '{"city":' } },
                  },
              },
              {
                  name: 'contentBlockDelta',
                  body: {
                      contentBlockIndex: 1,
                      delta: { toolUse: { input: '"Paris"}' } },
                  },
              },
              { name: 'contentBlockStop', body: { contentBlockIndex: 1 } },
              { name: 'messageStop', body: { stopReason: 'tool_use' } },
          ]
        : [
              {
                  name: 'contentBlockDelta',
                  body: {
                      contentBlockIndex: 0,
                      delta: { reasoningContent: { text: 'hm' } },
                  },
              },
              {
                  name: 'contentBlockDelta',
                  body: { contentBlockIndex: 1, delta: { text: 'Hel' } },
              },
              {
                  name: 'contentBlockDelta',
                  body: { contentBlockIndex: 1, delta: { text: 'lo' } },
              },
              { name: 'contentBlockStop', body: { contentBlockIndex: 1 } },
              { name: 'messageStop', body: { stopReason: 'end_turn' } },
          ]),
    { name: 'metadata', body: { usage, metrics: { latencyMs: 5 } } },
];

const healthy = ({ path, body }: BedrockRequest): BedrockReply => {
    if (path.endsWith('/converse-stream'))
        return { frames: streamFrames(body) };
    if (path.endsWith('/converse')) return { json: converseReply(body) };
    return { status: 404, json: { message: 'unknown operation' } };
};

// -- Misbehaving Bedrock --

const AWS_ERRORS: [number, string][] = [
    [400, 'ValidationException'],
    [403, 'AccessDeniedException'],
    [404, 'ResourceNotFoundException'],
    [408, 'ModelTimeoutException'],
    [424, 'ModelErrorException'],
    [429, 'ThrottlingException'],
    [500, 'InternalServerException'],
    [503, 'ServiceUnavailableException'],
    [400, 'ModelNotReadyException'],
];

const STREAM_EXCEPTIONS = [
    'internalServerException',
    'modelStreamErrorException',
    'validationException',
    'throttlingException',
    'serviceUnavailableException',
    'somethingNewException',
];

const corrupt = (reply: BedrockReply, random: Random): BedrockReply => {
    const roll = random();
    if (roll < 0.12) {
        const [status, type] = pick(random, AWS_ERRORS);
        return {
            status,
            headers: {
                'x-amzn-errortype': `${type}:http://internal.amazon.com/`,
            },
            json:
                random() < 0.8
                    ? { message: 'private detail' }
                    : hostileValue(random),
        };
    }
    if (roll < 0.17)
        return {
            status: pick(random, [200, 502]),
            raw: pick(random, [
                '',
                '<html>Bad gateway</html>',
                '{',
                'null',
                '\u0000\u0001',
            ]),
        };
    if (reply.frames) {
        if (roll < 0.25)
            return { ...reply, truncate: Math.floor(random() * 400) };
        let frames = reply.frames.flatMap((frame): Frame[] => {
            const r = random();
            if (r < 0.08) return [];
            if (r < 0.14) return [frame, frame];
            if (r < 0.2) return [{ ...frame, body: hostileValue(random) }];
            if (r < 0.26)
                return [
                    {
                        ...frame,
                        name: pick(random, [
                            'contentBlockDelta',
                            'messageStop',
                            'metadata',
                            'contentBlockStart',
                            'unknownEvent',
                        ]),
                    },
                ];
            if (r < 0.5 && frame.body && typeof frame.body === 'object')
                return [
                    {
                        ...frame,
                        body: mutate(
                            frame.body as Record<string, unknown>,
                            random,
                        ),
                    },
                ];
            return [frame];
        });
        if (random() < 0.15) {
            const at = Math.floor(random() * (frames.length + 1));
            frames = [
                ...frames.slice(0, at),
                {
                    type: 'exception',
                    name: pick(random, STREAM_EXCEPTIONS),
                    body: {
                        message: 'private detail',
                        originalStatusCode: 500,
                    },
                },
                ...frames.slice(at),
            ];
        }
        if (random() < 0.15)
            frames = frames.slice(0, Math.floor(random() * frames.length));
        return { ...reply, frames };
    }
    if (roll < 0.3) return { ...reply, json: hostileValue(random) };
    if (reply.json && typeof reply.json === 'object')
        return {
            ...reply,
            json: mutate(reply.json as Record<string, unknown>, random),
        };
    return reply;
};

// -- Harness --

let server: PuterServer;
let actor: Actor;
const charges: string[] = [];

const checkCharges = (usages: unknown[]) => {
    for (const usage of usages as Record<string, unknown>[]) {
        for (const [name, value] of [
            ['amount', usage?.usageAmount],
            ['cost', usage?.costOverride],
        ] as const) {
            if (value === undefined || value === null) continue;
            if (
                typeof value !== 'number' ||
                !Number.isFinite(value) ||
                value < 0 ||
                value > 1e12
            )
                charges.push(`${name} ${usage?.usageType} ${String(value)}`);
        }
    }
};

beforeAll(async () => {
    upstream.install();
    upstream.respond = ({ url }) =>
        url.hostname === 'pricing.us-east-1.amazonaws.com'
            ? { body: prices }
            : undefined;
    vi.spyOn(NodeHttp2Handler.prototype, 'handle').mockImplementation(
        async (request) => ({ response: await answer(request) }),
    );
    http2.connect = ((authority: unknown) => {
        throw new Error(`fuzz suite reached the network: ${String(authority)}`);
    }) as typeof http2.connect;
    server = await setupTestServer({
        providers: {
            bedrock: { apiKey: 'fuzz-key', region: 'eu-north-1' },
        },
        unlimitedMetering: true,
    } as never);
    const metering = server.services.metering as unknown as Record<string, any>;
    const realBatch = metering.batchIncrementUsages.bind(metering);
    metering.batchIncrementUsages = (who: unknown, usages: unknown[]) => {
        checkCharges(usages ?? []);
        return realBatch(who, usages);
    };
    const realRecord = metering.utilRecordUsageObject.bind(metering);
    metering.utilRecordUsageObject = (
        usageObject: Record<string, unknown>,
        who: unknown,
        key: string,
        costs: Record<string, unknown>,
    ) => {
        for (const [name, value] of Object.entries({
            ...usageObject,
            ...costs,
        })) {
            if (
                typeof value !== 'number' ||
                !Number.isFinite(value) ||
                value < 0
            )
                charges.push(`usage ${key} ${name} ${String(value)}`);
        }
        return realRecord(usageObject, who, key, costs);
    };
    const user = await server.stores.user.create({
        username: 'bedrock-fuzz',
        uuid: '3c3b0a52-8f61-4d1e-9a8e-8d5a2f2c0b17',
        password: null,
        email: 'bedrock-fuzz@test.local',
        requires_email_confirmation: false,
    });
    actor = {
        user: {
            id: user.id,
            uuid: user.uuid,
            username: user.username,
            email: user.email ?? null,
            email_confirmed: true,
        } as Actor['user'],
    };
}, 120_000);

afterAll(async () => {
    await server?.shutdown();
    upstream.uninstall();
    http2.connect = realHttp2Connect;
    vi.restoreAllMocks();
});

const chatDriver = () =>
    (server.drivers as unknown as Record<string, any>).aiChat;

let chatModels: string[] = [];

const CRASH =
    /Cannot read|is not a function|is not iterable|undefined|Unexpected token|Invalid array|Maximum call stack|toString/;

/** The failure a call ended with, its stream's in-band error included. */
const run = async (
    call: () => Promise<unknown>,
): Promise<{
    error?: unknown;
    streamError?: { message?: string; status?: number };
}> => {
    try {
        const result = await withTestActor(call, actor);
        if (isDriverStreamResult(result)) {
            const text = (await readStreamResult(result)).toString('utf8');
            const errorLine = text
                .split('\n')
                .map((line) => {
                    try {
                        return JSON.parse(line);
                    } catch {
                        return undefined;
                    }
                })
                .find((event) => event?.type === 'error');
            return { streamError: errorLine };
        }
        return {};
    } catch (error) {
        return { error };
    }
};

const judge = (
    findings: Findings,
    index: number,
    label: string,
    input: unknown,
    outcome: Awaited<ReturnType<typeof run>>,
    { allow5xx }: { allow5xx: boolean },
) => {
    const { error, streamError } = outcome;
    if (error) {
        const unclassified = unclassifiedFailure(error);
        if (unclassified) findings.add(unclassified, index, label, input);
        else if (!allow5xx && isHttpError(error) && error.statusCode >= 500) {
            const attempts = (error.fields?.attempts ?? []) as {
                status?: number;
                error: string;
            }[];
            findings.add(
                `${error.statusCode} ${error.legacyCode}: ${error.message} [${attempts.map((a) => `${a.status ?? 'no status'} ${a.error}`).join(' | ')}]`,
                index,
                label,
                input,
            );
        }
    }
    if (streamError) {
        if (CRASH.test(String(streamError.message)))
            findings.add(
                `stream crash ${streamError.status}: ${streamError.message}`,
                index,
                label,
                input,
            );
        else if (!allow5xx && (streamError.status ?? 500) >= 500)
            findings.add(
                `stream ${streamError.status}: ${streamError.message}`,
                index,
                label,
                input,
            );
    }
    if (
        /private detail/.test(
            JSON.stringify({
                m: (error as Error)?.message,
                s: streamError?.message,
            }),
        )
    )
        findings.add(
            'upstream message leaked to the caller',
            index,
            label,
            input,
        );
};

describe('Bedrock connector seeded fuzzing', () => {
    it('lists the Bedrock catalog', async () => {
        chatModels = (await chatDriver().models())
            .filter(
                (model: { provider?: string }) => model.provider === 'bedrock',
            )
            .map((model: { id: string }) => model.id);
        expect(chatModels.length).toBeGreaterThan(2);
    });

    it('answers or rejects a malformed chat request with a classified 4xx', async () => {
        respond = healthy;
        const findings = new Findings();
        let answered = 0;
        for (let index = 0; index < fuzzCases(3000); index++) {
            const random = caseRandom(0xbed0, index);
            const args = {
                ...mutate(pick(random, CORPUS), random, OPTION_NAMES),
                provider: 'bedrock',
                model: pick(random, chatModels),
            };
            const outcome = await run(() =>
                chatDriver().complete(structuredClone(args)),
            );
            if (!outcome.error && !outcome.streamError) answered++;
            judge(findings, index, String(args.model), args, outcome, {
                allow5xx: false,
            });
            for (const marked of kv.keys('aiChat:unhealthyRoute:*'))
                findings.add(
                    `marked unhealthy ${marked}`,
                    index,
                    String(args.model),
                    args,
                );
            clearUnhealthyRoutes();
        }
        findings.assertNone();
        expect(answered).toBeGreaterThan(0);
        expect(charges).toEqual([]);
    }, 600_000);

    it('ends every chat request with an answer or a classified error when Bedrock misbehaves', async () => {
        const findings = new Findings();
        for (let index = 0; index < fuzzCases(3000); index++) {
            const random = caseRandom(0xbed1, index);
            const replies: BedrockReply[] = [];
            respond = (request) => {
                const reply = corrupt(healthy(request), random);
                replies.push(reply);
                return reply;
            };
            const args = {
                ...structuredClone(pick(random, CORPUS)),
                stream: random() < 0.5,
                provider: 'bedrock',
                model: pick(random, chatModels),
            };
            const outcome = await run(() => chatDriver().complete(args));
            judge(findings, index, String(args.model), replies, outcome, {
                allow5xx: true,
            });
            clearUnhealthyRoutes();
        }
        findings.assertNone();
        expect(charges).toEqual([]);
        expect(served).toBeGreaterThan(0);
    }, 600_000);
});
