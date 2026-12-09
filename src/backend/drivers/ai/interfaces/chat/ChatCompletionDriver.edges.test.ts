/**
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
 * Provider registration, fallback classification, and streaming failure
 * handling for the chat driver.
 *
 * The sibling ChatCompletionDriver.test.ts runs against a driver where
 * `fake-chat` is the only registered provider. Here the driver is booted with
 * every provider credentialed, which is what exercises the registration map,
 * cross-provider fallback, and the error envelope a caller sees when a whole
 * fallback chain is exhausted. No request leaves the process: provider
 * `complete` methods are stubbed at their class boundary.
 */

import { Readable } from 'node:stream';
import { OpenAI } from 'openai';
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

import { Context } from '../../../../core/context.js';
import { HttpError } from '../../../../core/http/HttpError.js';
import { PuterServer } from '../../../../server.js';
import { setupTestServer } from '../../../../testUtil.js';
import { withTestActor } from '../../shared/integrationTestUtil.js';
import { ChatCompletionDriver } from './ChatCompletionDriver.js';
import { FakeChatProvider } from '../../providers/fake/chat/FakeChatProvider.js';
import { InfronProvider } from '../../providers/infron/chat/InfronProvider.js';
import { NeuralwattProvider } from '../../providers/neuralwatt/chat/NeuralwattProvider.js';
import { OpenAiChatProvider } from '../../providers/openai/chat/OpenAiChatCompletionsProvider.js';
import { OpenRouterProvider } from '../../providers/openrouter/chat/OpenRouterProvider.js';
import { TogetherAIProvider } from '../../providers/together/chat/TogetherAIProvider.js';
import { XAI_CHAT_MODELS } from '../../providers/xai/chat/catalog.js';
import { XAIProvider } from '../../providers/xai/chat/XAIProvider.js';
import { handle_completion_output } from '../../protocols/openaiCompatible/OpenAIUtil.js';
import { clearUnhealthyRoutes, isRouteUnhealthy } from './utils/providerHealth.js';

let server: PuterServer;

/** Every provider credentialed, so the registration map is fully populated. */
const FULL_PROVIDER_CONFIG = {
    providers: {
        claude: { apiKey: 'k' },
        'openai-completion': { apiKey: 'k' },
        gemini: { apiKey: 'k' },
        meta: { apiKey: 'k' },
        groq: { apiKey: 'k' },
        deepseek: { apiKey: 'k' },
        mistral: { apiKey: 'k' },
        xai: { apiKey: 'k' },
        moonshot: { apiKey: 'k' },
        minimax: { apiKey: 'k', apiBaseUrl: 'https://minimax.test' },
        zai: { secret_key: 'k' },
        alibaba: { apiKey: 'k' },
        'together-ai': { apiKey: 'k' },
        openrouter: { apiKey: 'k', apiBaseUrl: 'https://openrouter.test' },
        infron: { apiKey: 'k' },
        byteplus: { apiKey: 'k' },
        neuralwatt: { apiKey: 'k' },
        hoonify: { apiKey: 'k' },
        // Suppress auto-discovery of a developer's local Ollama.
        ollama: { enabled: false },
    },
};

const makeDriver = async (config: Record<string, unknown>) => {
    const d = new ChatCompletionDriver(
        config as never,
        server.clients,
        server.stores,
        server.services,
    );
    await d.onServerStart();
    return d;
};

let fullDriver: ChatCompletionDriver;
let fakeOnlyDriver: ChatCompletionDriver;

beforeAll(async () => {
    server = await setupTestServer();
    // The three aggregators discover their catalog over HTTP. Stub that one
    // call so registration is exercised without leaving the process; every
    // other provider ships a static catalog.
    const aggregatorCatalog = (id: string) => [
        {
            id,
            name: id,
            aliases: [],
            costs_currency: 'usd-cents',
            costs: { tokens: 1_000_000, input_tokens: 10, output_tokens: 20 },
        },
    ];
    vi.spyOn(TogetherAIProvider.prototype, 'models').mockResolvedValue(
        aggregatorCatalog('together-only-model') as never,
    );
    // OpenRouter also resells gpt-4o, the second route the fallback tests
    // climb to.
    vi.spyOn(OpenRouterProvider.prototype, 'models').mockResolvedValue([
        ...aggregatorCatalog('openrouter-only-model'),
        {
            ...aggregatorCatalog('openrouter:openai/gpt-4o')[0],
            aliases: ['gpt-4o'],
        },
    ] as never);
    vi.spyOn(InfronProvider.prototype, 'models').mockResolvedValue(
        aggregatorCatalog('infron-only-model') as never,
    );
    vi.spyOn(NeuralwattProvider.prototype, 'models').mockResolvedValue(
        aggregatorCatalog('neuralwatt-only-model') as never,
    );
    // xAI reprices its curated catalog over HTTP; serve the curated one.
    vi.spyOn(XAIProvider.prototype, 'models').mockResolvedValue(
        XAI_CHAT_MODELS,
    );
    fullDriver = await makeDriver(FULL_PROVIDER_CONFIG);
    fakeOnlyDriver = await makeDriver({
        providers: { ollama: { enabled: false } },
    });
});

afterAll(async () => {
    await server?.shutdown();
});

afterEach(() => {
    vi.restoreAllMocks();
});

const completeFake = (args: Record<string, unknown>) =>
    withTestActor(() =>
        fakeOnlyDriver.complete({
            model: 'fake',
            messages: [{ role: 'user', content: 'hi' }],
            ...args,
        } as never),
    );

const errorFor = async (
    thrown: unknown,
    args: Record<string, unknown> = {},
): Promise<HttpError> => {
    vi.spyOn(FakeChatProvider.prototype, 'complete').mockRejectedValue(thrown);
    try {
        await completeFake(args);
    } catch (e) {
        return e as HttpError;
    }
    throw new Error('expected the completion to reject');
};

// -- Provider registration -------------------------------------------

describe('ChatCompletionDriver provider registration', () => {
    it('routes test mode to fake-chat without calling the selected upstream provider', async () => {
        const upstream = vi.spyOn(OpenAiChatProvider.prototype, 'complete');
        const fake = vi.spyOn(FakeChatProvider.prototype, 'complete');

        const result = await withTestActor(() =>
            fullDriver.complete({
                model: 'gpt-4o',
                provider: 'openai-completion',
                messages: [{ role: 'user', content: 'hi' }],
                test_mode: true,
            }),
        );

        expect(upstream).not.toHaveBeenCalled();
        expect(fake).toHaveBeenCalledOnce();
        expect(fake.mock.calls[0]![0].model).toBe('fake');
        expect('message' in result && result.message.model).toBe('fake');
    });

    it('registers a model surface spanning every credentialed provider', async () => {
        const models = await fullDriver.models();
        const providers = new Set(models.map((m) => m.provider));

        for (const expected of [
            'claude',
            'openai-completion',
            'gemini',
            'meta',
            'groq',
            'deepseek',
            'mistral',
            'xai',
            'moonshotai',
            'minimax',
            'zai',
            'alibaba',
            'together-ai',
            'openrouter',
            'infron',
            'byteplus',
            'neuralwatt',
            'hoonify',
            'fake-chat',
        ]) {
            expect(providers).toContain(expected);
        }
        // Ollama was explicitly disabled.
        expect(providers).not.toContain('ollama');
    });

    it('registers the Responses sibling alongside the Chat Completions provider', async () => {
        const providers = new Set(
            (await fullDriver.models()).map((m) => m.provider),
        );
        // Codex-family models are Responses-only, so they can only appear
        // via the sibling provider wired during registration.
        expect(providers).toContain('openai-responses');
    });

    it('accepts `secret_key` as an alias for `apiKey`', async () => {
        const driver = await makeDriver({
            providers: {
                claude: { secret_key: 'k' },
                ollama: { enabled: false },
            },
        });
        const providers = new Set(
            (await driver.models()).map((m) => m.provider),
        );
        expect(providers).toContain('claude');
    });

    it('reads keys from the same fields as the other AI drivers', async () => {
        const driver = await makeDriver({
            providers: {
                deepseek: { api_key: 'k' },
                // An empty `apiKey` falls through to the next field.
                meta: { apiKey: '', key: 'k' },
                ollama: { enabled: false },
            },
        });
        const providers = new Set(
            (await driver.models()).map((m) => m.provider),
        );
        expect(providers).toContain('deepseek');
        expect(providers).toContain('meta');
    });

    it('registers ollama when the config does not disable it', async () => {
        const driver = await makeDriver({
            providers: {
                claude: { apiKey: 'k' },
                ollama: { apiBaseUrl: 'http://ollama.invalid:11434' },
            },
        });
        // The local server is unreachable in tests, so its catalog is empty —
        // registration still happened, which is what the config gate decides.
        expect((await driver.models()).length).toBeGreaterThan(0);
    });

    it('reports per-model cost lines for every registered provider', async () => {
        // The catalog loads in the background; this waits for it.
        await fullDriver.models();
        const rows = fullDriver.getReportedCosts() as Array<{
            usageType: string;
            ucentsPerUnit: number;
            unit: string;
            source: string;
        }>;
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) {
            // A per-call count (Claude's `web_search_requests`, Gemini's
            // `grounding_requests`) is billed per request, not per token;
            // every other row still is.
            const costKey = row.usageType.split(':').pop()!;
            expect(row.unit).toBe(costKey.endsWith('_requests') ? 'request' : 'token');
            expect(row.source.startsWith('driver:aiChat/')).toBe(true);
            expect(Number.isFinite(row.ucentsPerUnit)).toBe(true);
            // `tokens` is a scale descriptor, never a billable line.
            expect(row.usageType.endsWith(':tokens')).toBe(false);
        }
        const claudeRows = rows.filter((r) => r.source.endsWith('/claude'));
        expect(claudeRows.length).toBeGreaterThan(0);
    });
});

// -- Input validation ------------------------------------------------

describe('ChatCompletionDriver malformed input', () => {
    it.each([
        ['missing messages', { messages: undefined }],
        [
            'a null content item',
            { messages: [{ role: 'user', content: [null] }] },
        ],
        ['a null tool entry', { tools: [null] }],
    ])('rejects %s with 400 before any provider runs', async (_label, args) => {
        const fake = vi.spyOn(FakeChatProvider.prototype, 'complete');
        await expect(completeFake(args)).rejects.toMatchObject({
            statusCode: 400,
        });
        expect(fake).not.toHaveBeenCalled();
    });
});

// -- Failure classification ------------------------------------------

describe('ChatCompletionDriver exhausted-chain classification', () => {
    const attemptsFrom = (err: HttpError) =>
        (
            err as unknown as {
                fields: {
                    attempts: Array<{
                        error: string;
                        status?: number;
                        code?: string;
                    }>;
                };
            }
        ).fields.attempts;

    it('maps an upstream 402 to alerted credit exhaustion and redacts its URL', async () => {
        const warn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);
        const err = await errorFor(
            Object.assign(
                new Error(
                    'Insufficient credits. Add more using https://openrouter.ai/settings/credits',
                ),
                { status: 402 },
            ),
        );

        expect(err).toMatchObject({
            statusCode: 503,
            legacyCode: 'upstream_credits_exhausted',
            message: 'AI provider out of credits',
        });
        expect(err.noAlarm).toBeFalsy();
        expect(attemptsFrom(err)[0]!.error).toBe(
            'Insufficient credits. Add more using',
        );
        expect(JSON.stringify(attemptsFrom(err))).not.toContain('http');
        const failureLog = warn.mock.calls.find((call) =>
            String(call[0]).startsWith('[ai-chat] all routes failed'),
        );
        expect(failureLog).toBeDefined();
        expect(String(failureLog![0])).not.toContain('http');
    });

    it('classifies a 403 used-up credit message before authentication failures', async () => {
        const err = await errorFor(
            Object.assign(
                new Error(
                    'Your current credits have been used up and we are unable to process further requests. Please visit https://openrouter.ai/settings/credits to add credits.',
                ),
                { status: 403 },
            ),
        );

        expect(err).toMatchObject({
            statusCode: 503,
            legacyCode: 'upstream_credits_exhausted',
        });
        expect(err.legacyCode).not.toBe('upstream_auth_failed');
    });

    it('alerts on a free model whose required team balance is missing', async () => {
        const warn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);
        const err = await errorFor(
            Object.assign(
                new Error(
                    'Free model requires Team balance greater than $4.999999. (request id: 20260921210512505339070jYB)',
                ),
                { status: 429 },
            ),
        );

        expect(err).toMatchObject({
            statusCode: 503,
            legacyCode: 'upstream_credits_exhausted',
        });
        expect(err.noAlarm).toBeFalsy();
        expect(attemptsFrom(err)[0]!.error).toBe(
            'Free model requires Team balance greater than $4.999999.',
        );
        expect(JSON.stringify(attemptsFrom(err))).not.toMatch(/request id/i);
        expect(
            warn.mock.calls.some((call) =>
                String(call[0]).startsWith('[ai-chat] all routes failed'),
            ),
        ).toBe(true);
    });

    it('classifies the OpenAI insufficient_quota code before rate limits', async () => {
        const err = await errorFor({
            status: 429,
            message: 'quota exhausted',
            error: { code: 'insufficient_quota' },
        });

        expect(err).toMatchObject({
            statusCode: 503,
            legacyCode: 'upstream_credits_exhausted',
        });
        expect(err.legacyCode).not.toBe('upstream_rate_limited');
    });

    it('strips HTML, URLs and request ids from serialized attempt details', async () => {
        const err = await errorFor(
            Object.assign(
                new Error(
                    '<html><body>Insufficient credits. Visit https://vendor.test/top-up (request id: req-secret)</body></html>',
                ),
                { status: 402 },
            ),
        );
        const serialized = JSON.stringify(attemptsFrom(err));

        expect(err.legacyCode).toBe('upstream_credits_exhausted');
        expect(serialized).not.toContain('<');
        expect(serialized).not.toContain('http');
        expect(serialized).not.toMatch(/request id/i);
    });

    it('maps an upstream 429 to 429 upstream_rate_limited', async () => {
        const err = await errorFor(
            Object.assign(new Error('slow down'), { status: 429 }),
        );
        expect(err.statusCode).toBe(429);
        expect(err).toMatchObject({ legacyCode: 'upstream_rate_limited' });
        expect(err.message).toBe('AI provider rate limit exceeded');
    });

    it('mutes the alarm when every rate-limited attempt was on a free model', async () => {
        // `fake` is priced at zero throughout: an upstream throttle there is
        // expected and costs nobody anything, so the caller still gets the
        // 429 but nothing is recorded.
        const warn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);
        const err = await errorFor(
            Object.assign(new Error('slow down'), { status: 429 }),
        );
        expect(err.noAlarm).toBe(true);
        // Nothing to act on means nothing to log either.
        expect(
            warn.mock.calls.some((c) =>
                String(c[0]).startsWith('[ai-chat] all routes failed'),
            ),
        ).toBe(false);
    });

    it('keeps the alarm when a paid model is the one being rate limited', async () => {
        const err = await errorFor(
            Object.assign(new Error('slow down'), { status: 429 }),
            { model: 'costly' },
        );
        expect(err).toMatchObject({ legacyCode: 'upstream_rate_limited' });
        expect(err.noAlarm).toBe(false);
    });

    it('leaves non-rate-limit failures on a free model alarming as usual', async () => {
        const err = await errorFor(
            Object.assign(new Error('invalid api key'), { status: 401 }),
        );
        expect(err.noAlarm).toBeFalsy();
    });

    it('classifies a rate limit reported only in the message text', async () => {
        const err = await errorFor(new Error('Quota exceeded for this key'));
        expect(err.statusCode).toBe(429);
        expect(err).toMatchObject({ legacyCode: 'upstream_rate_limited' });
    });

    it('keeps a plain 429 in the rate-limit bucket', async () => {
        const err = await errorFor(
            Object.assign(new Error('Rate limit exceeded'), { status: 429 }),
        );
        expect(err).toMatchObject({
            statusCode: 429,
            legacyCode: 'upstream_rate_limited',
        });
    });

    it('maps an upstream 401 to a 500 upstream_auth_failed — our misconfiguration, not the callerdispute', async () => {
        const err = await errorFor(
            Object.assign(new Error('invalid api key'), { statusCode: 401 }),
        );
        expect(err.statusCode).toBe(500);
        expect(err).toMatchObject({ legacyCode: 'upstream_auth_failed' });
    });

    it('maps an upstream 5xx to a 400 upstream_provider_unavailable', async () => {
        const err = await errorFor(
            Object.assign(new Error('bad gateway'), { status: 502 }),
        );
        expect(err.statusCode).toBe(400);
        expect(err).toMatchObject({
            legacyCode: 'upstream_provider_unavailable',
        });
    });

    it('maps an upstream 529 (overloaded) to 400 upstream_provider_unavailable, carrying upstreamStatus 529', async () => {
        const err = await errorFor(
            Object.assign(new Error('overloaded'), { status: 529 }),
        );
        expect(err.statusCode).toBe(400);
        expect(err).toMatchObject({
            legacyCode: 'upstream_provider_unavailable',
            fields: expect.objectContaining({ upstreamStatus: 529 }),
        });
    });

    it('maps an Anthropic-shaped overloaded_error the same way regardless of the HTTP status carried', async () => {
        const err = await errorFor({
            status: 529,
            message: 'Overloaded',
            error: { error: { type: 'overloaded_error', message: 'Overloaded' } },
        });
        expect(err.statusCode).toBe(400);
        expect(err).toMatchObject({
            legacyCode: 'upstream_provider_unavailable',
            fields: expect.objectContaining({ upstreamStatus: 529 }),
        });
    });

    it('maps an upstream 404 (model not served on this route) to 400 upstream_bad_request, carrying upstreamStatus 404', async () => {
        const err = await errorFor(
            Object.assign(new Error('model not found'), { status: 404 }),
        );
        expect(err.statusCode).toBe(400);
        expect(err).toMatchObject({
            legacyCode: 'upstream_bad_request',
            fields: expect.objectContaining({ upstreamStatus: 404 }),
        });
        expect(err.alarmSeverity).toBeUndefined();
    });

    it('maps an upstream 403 model_not_found to the model-unavailable 400, not an auth failure, and redacts its URL', async () => {
        const err = await errorFor({
            status: 403,
            message:
                'The model `fake` is not available to your account. See https://vendor.test/models (request id: req-secret)',
            error: {
                code: 'model_not_found',
                message: 'The model `fake` is not available to your account.',
            },
        });
        expect(err).toMatchObject({
            statusCode: 400,
            legacyCode: 'upstream_bad_request',
            fields: expect.objectContaining({ upstreamStatus: 404 }),
        });
        expect(err.noAlarm).toBeFalsy();
        expect(err.alarmSeverity).toBe('info');
        expect(err.alarmChannel).toBe('ai_providers');
        expect(err.message).toBe('Model not available: fake');
        expect(JSON.stringify(attemptsFrom(err))).not.toMatch(
            /http|request id/i,
        );
    });

    it.each([
        ['no code', {}],
        ['another code', { error: { code: 'access_denied' } }],
    ])(
        'keeps a 403 with %s as 500 upstream_auth_failed',
        async (_label, extra) => {
            const err = await errorFor({
                status: 403,
                message: 'Forbidden',
                ...extra,
            });
            expect(err).toMatchObject({
                statusCode: 500,
                legacyCode: 'upstream_auth_failed',
            });
        },
    );

    it('keeps a 404 whose message reads like a credential failure an auth failure', async () => {
        const err = await errorFor(
            Object.assign(new Error('Unauthorized'), { status: 404 }),
        );
        expect(err).toMatchObject({
            statusCode: 500,
            legacyCode: 'upstream_auth_failed',
        });
    });

    it('keeps a 401 model_not_found an auth failure', async () => {
        const err = await errorFor({
            status: 401,
            message: 'invalid api key',
            error: { code: 'model_not_found' },
        });
        expect(err).toMatchObject({
            statusCode: 500,
            legacyCode: 'upstream_auth_failed',
        });
    });

    it('classifies a 403 insufficient_user_quota as credit exhaustion', async () => {
        const err = await errorFor({
            status: 403,
            message: 'user quota is not enough',
            error: { code: 'insufficient_user_quota' },
        });
        expect(err).toMatchObject({
            statusCode: 503,
            legacyCode: 'upstream_credits_exhausted',
        });
    });

    it('sniffs a status out of the message when the provider throws a bare Error', async () => {
        const err = await errorFor(new Error('provider blew up with 503'));
        expect(err).toMatchObject({
            legacyCode: 'upstream_provider_unavailable',
        });
    });

    it('maps an upstream 4xx to a 400 upstream_bad_request carrying the provider message', async () => {
        const err = await errorFor(
            Object.assign(new Error('unsupported parameter: top_k'), {
                status: 422,
            }),
        );
        expect(err.statusCode).toBe(400);
        expect(err).toMatchObject({ legacyCode: 'upstream_bad_request' });
        expect(err.message).toBe('unsupported parameter: top_k');
    });

    it('maps a gateway 4xx with no upstream error body to 400 upstream_provider_unavailable', async () => {
        const err = await errorFor({
            status: 400,
            message: '400 bad response status code 400',
            error: {
                type: 'upstream_error',
                message: 'bad response status code 400',
                code: 400,
            },
        });
        expect(err).toMatchObject({
            statusCode: 400,
            legacyCode: 'upstream_provider_unavailable',
        });
        expect(err.message).toBe('AI provider unavailable');
    });

    it('keeps a gateway 4xx that carries the vendor message as the caller’s upstream_bad_request', async () => {
        const err = await errorFor({
            status: 400,
            message:
                '400 bad response status code 400, message: max_tokens too large, body: {}',
            error: {
                type: 'upstream_error',
                message:
                    'bad response status code 400, message: max_tokens too large, body: {}',
            },
        });
        expect(err).toMatchObject({
            statusCode: 400,
            legacyCode: 'upstream_bad_request',
        });
    });

    it('maps a completion with no choices to a 400, not an internal 500', async () => {
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockImplementation(
            () =>
                handle_completion_output({
                    deviations: undefined,
                    stream: false,
                    completion: {},
                }) as never,
        );
        let err: HttpError | undefined;
        try {
            await completeFake({});
        } catch (e) {
            err = e as HttpError;
        }
        expect(err).toMatchObject({
            statusCode: 400,
            legacyCode: 'upstream_bad_request',
        });
    });

    it('rethrows our own HttpError below 500 verbatim — no attempt recorded, no fallback', async () => {
        const ownError = new HttpError(400, 'tools.0: unknown field', {
            legacyCode: 'bad_request',
        });
        const err = await errorFor(ownError);
        expect(err).toBe(ownError);
        expect(err.fields).toBeUndefined();
    });

    it('surfaces the upstream error type as `code` on a request-level 4xx', async () => {
        const err = await errorFor({
            status: 400,
            message: 'wrapper message',
            error: {
                error: {
                    type: 'invalid_request_error',
                    message: 'tools.0.name: too long',
                },
            },
        });
        expect(err.statusCode).toBe(400);
        expect(err.code).toBe('invalid_request_error');
        // The vendor's own message surfaces, not our wrapper's.
        expect(err.message).toBe('tools.0.name: too long');
    });

    it('records the structured provider code in the attempt history', async () => {
        const err = await errorFor({
            status: 400,
            message: 'bad input',
            error: { code: 'invalid_request_error' },
        });
        const attempts = (
            err as unknown as {
                fields: { attempts: Array<Record<string, unknown>> };
            }
        ).fields.attempts;
        expect(attempts).toEqual([
            {
                model: 'fake',
                provider: 'fake-chat',
                status: 400,
                code: 'invalid_request_error',
                error: 'bad input',
            },
        ]);
    });

    it('stringifies a non-Error throwable into the attempt record', async () => {
        const err = await errorFor('a bare string failure');
        const attempts = (
            err as unknown as {
                fields: { attempts: Array<{ error: string }> };
            }
        ).fields.attempts;
        expect(attempts[0]!.error).toBe('a bare string failure');
    });
});

// -- Cross-provider fallback -----------------------------------------

describe('ChatCompletionDriver cross-provider fallback', () => {
    // gpt-4o is served by both the OpenAI and OpenRouter providers, so the
    // fallback loop has somewhere to go. Route-health marks persist across
    // tests (a short-lived but real TTL in a shared store), so each test
    // starts with a clean slate instead of inheriting a mark that would
    // silently swap which provider goes first.
    beforeEach(() => clearUnhealthyRoutes());
    const SHARED_MODEL = 'gpt-4o';

    const completeShared = () =>
        withTestActor(() =>
            fullDriver.complete({
                model: SHARED_MODEL,
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

    // The Anthropic route sets this flag so its own tests exercise the
    // strict behavior without affecting every other caller in this suite.
    const completeSharedStrict = () =>
        withTestActor(() => {
            Context.set('strictUpstreamErrors', true);
            return fullDriver.complete({
                model: SHARED_MODEL,
                messages: [{ role: 'user', content: 'hi' }],
            });
        });

    it('falls through to the second provider, returns its result, and logs that a fallback served', async () => {
        const warn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);
        vi.spyOn(OpenAiChatProvider.prototype, 'complete').mockRejectedValue(
            Object.assign(new Error('openai down'), { status: 503 }),
        );
        vi.spyOn(OpenRouterProvider.prototype, 'complete').mockResolvedValue({
            message: { role: 'assistant', content: 'from the fallback' },
            usage: { prompt_tokens: 1, completion_tokens: 1 },
        } as never);

        const result = (await completeShared()) as {
            message: { content: string };
            via_ai_chat_service: boolean;
        };

        expect(result.message.content).toBe('from the fallback');
        expect(result.via_ai_chat_service).toBe(true);
        const line = warn.mock.calls
            .map((c) => String(c[0]))
            .find((l) => l.startsWith('[ai-chat] fallback served'));
        expect(line).toContain(
            'openai-completion:gpt-4o -> openrouter:openrouter:openai/gpt-4o',
        );
        expect(line).toContain('503');
    });

    it('stops without trying a fallback when the first failure is request-level, under the Anthropic route', async () => {
        vi.spyOn(OpenAiChatProvider.prototype, 'complete').mockRejectedValue(
            Object.assign(new Error('unsupported parameter: frobnicate'), {
                status: 422,
            }),
        );
        const openrouter = vi.spyOn(OpenRouterProvider.prototype, 'complete');

        const err = (await completeSharedStrict().catch((e) => e)) as HttpError;
        expect(err.statusCode).toBe(400);
        expect(err).toMatchObject({ legacyCode: 'upstream_bad_request' });
        expect(err.message).toBe('unsupported parameter: frobnicate');
        expect(openrouter).not.toHaveBeenCalled();
    });

    it('falls back past a request-level 4xx outside the Anthropic route, and the route is not marked unhealthy', async () => {
        const warn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);
        vi.spyOn(OpenAiChatProvider.prototype, 'complete').mockRejectedValue(
            Object.assign(new Error('unsupported parameter: frobnicate'), {
                status: 422,
            }),
        );
        vi.spyOn(OpenRouterProvider.prototype, 'complete').mockResolvedValue({
            message: { role: 'assistant', content: 'from the fallback' },
            usage: { prompt_tokens: 1, completion_tokens: 1 },
        } as never);

        const result = (await completeShared()) as {
            message: { content: string };
        };
        expect(result.message.content).toBe('from the fallback');
        expect(isRouteUnhealthy('openai-completion', SHARED_MODEL)).toBe(false);
        const line = warn.mock.calls
            .map((c) => String(c[0]))
            .find((l) => l.startsWith('[ai-chat] fallback served'));
        expect(line).toContain('first 422');
    });

    it('falls back past a gateway 4xx with no upstream error body and marks the route unhealthy', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.spyOn(OpenAiChatProvider.prototype, 'complete').mockRejectedValue(
            Object.assign(new Error('400 bad response status code 400'), {
                status: 400,
                error: { type: 'upstream_error' },
            }),
        );
        vi.spyOn(OpenRouterProvider.prototype, 'complete').mockResolvedValue({
            message: { role: 'assistant', content: 'from the fallback' },
            usage: { prompt_tokens: 1, completion_tokens: 1 },
        } as never);

        const result = (await completeShared()) as {
            message: { content: string };
        };
        expect(result.message.content).toBe('from the fallback');
        expect(isRouteUnhealthy('openai-completion', SHARED_MODEL)).toBe(true);
    });

    it('surfaces the primary route-level 4xx after a non-strict fallback also fails', async () => {
        vi.spyOn(OpenAiChatProvider.prototype, 'complete').mockRejectedValue(
            Object.assign(new Error('unsupported parameter: frobnicate'), {
                status: 422,
            }),
        );
        vi.spyOn(OpenRouterProvider.prototype, 'complete').mockRejectedValue(
            Object.assign(new Error('fallback unreachable'), { status: 503 }),
        );

        const err = (await completeShared().catch((e) => e)) as HttpError;
        expect(err.statusCode).toBe(400);
        expect(err).toMatchObject({ legacyCode: 'upstream_bad_request' });
        expect(err.message).toBe('unsupported parameter: frobnicate');
    });

    it('reports every attempt when the whole chain fails, and classifies a mixed route-level chain as 400 upstream_failed', async () => {
        vi.spyOn(OpenAiChatProvider.prototype, 'complete').mockRejectedValue(
            Object.assign(new Error('openai is unreachable'), { status: 503 }),
        );
        vi.spyOn(OpenRouterProvider.prototype, 'complete').mockRejectedValue(
            new Error('something we cannot classify'),
        );

        const err = (await completeShared().catch((e) => e)) as HttpError;

        expect(err).toBeInstanceOf(HttpError);
        expect(err.statusCode).toBe(400);
        expect(err).toMatchObject({ legacyCode: 'upstream_failed' });
        const attempts = (
            err as unknown as {
                fields: {
                    attempts: Array<{ provider: string; status: number }>;
                };
            }
        ).fields.attempts;
        expect(attempts.length).toBeGreaterThanOrEqual(2);
        expect(attempts.map((a) => a.provider)).toEqual(
            expect.arrayContaining(['openai-completion', 'openrouter']),
        );
    });

    it('classifies an all-529 chain as 400 upstream_provider_unavailable, carrying upstreamStatus 529', async () => {
        vi.spyOn(OpenAiChatProvider.prototype, 'complete').mockRejectedValue(
            Object.assign(new Error('overloaded'), { status: 529 }),
        );
        vi.spyOn(OpenRouterProvider.prototype, 'complete').mockRejectedValue(
            Object.assign(new Error('overloaded too'), { status: 529 }),
        );

        const err = (await completeShared().catch((e) => e)) as HttpError;
        expect(err.statusCode).toBe(400);
        expect(err).toMatchObject({
            legacyCode: 'upstream_provider_unavailable',
            fields: expect.objectContaining({ upstreamStatus: 529 }),
        });
    });

    it('stops the chain and warns when a fallback 4xx follows a route-level primary failure, under the Anthropic route', async () => {
        const warn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);
        vi.spyOn(OpenAiChatProvider.prototype, 'complete').mockRejectedValue(
            Object.assign(new Error('overloaded'), { status: 529 }),
        );
        vi.spyOn(OpenRouterProvider.prototype, 'complete').mockRejectedValue(
            Object.assign(new Error('rejected by the fallback'), {
                status: 422,
            }),
        );

        const err = (await completeSharedStrict().catch((e) => e)) as HttpError;
        // The fallback's own 4xx is a translation gap, not evidence the
        // request itself was bad — the primary's 529 still decides this.
        expect(err.statusCode).toBe(400);
        expect(err).toMatchObject({
            legacyCode: 'upstream_provider_unavailable',
            fields: expect.objectContaining({ upstreamStatus: 529 }),
        });
        const line = warn.mock.calls
            .map((c) => String(c[0]))
            .find((l) => l.startsWith('[ai-chat] fallback rejected request'));
        expect(line).toContain('openrouter');
        expect(line).toContain('422');
    });

    it('keeps climbing past a fallback 4xx outside the Anthropic route, and classifies the exhausted route-level chain', async () => {
        vi.spyOn(OpenAiChatProvider.prototype, 'complete').mockRejectedValue(
            Object.assign(new Error('overloaded'), { status: 529 }),
        );
        vi.spyOn(OpenRouterProvider.prototype, 'complete').mockRejectedValue(
            Object.assign(new Error('rejected by the fallback'), {
                status: 422,
            }),
        );

        const err = (await completeShared().catch((e) => e)) as HttpError;
        // With nowhere else to fall back to, the chain is exhausted and
        // classified on its route-level attempts (the 422 is filtered out).
        expect(err.statusCode).toBe(400);
        expect(err).toMatchObject({
            legacyCode: 'upstream_provider_unavailable',
            fields: expect.objectContaining({ upstreamStatus: 529 }),
        });
    });

    it('aborts the chain with 402 when credits run out mid-fallback', async () => {
        vi.spyOn(OpenAiChatProvider.prototype, 'complete').mockRejectedValue(
            Object.assign(new Error('openai down'), { status: 503 }),
        );
        const openrouter = vi.spyOn(OpenRouterProvider.prototype, 'complete');
        vi.spyOn(server.services.metering, 'getUsageHeadroom')
            .mockResolvedValueOnce({ balance: 1_000_000, held: 0 }) // pre-flight
            .mockResolvedValue({ balance: 0, held: 0 }); // drained by a parallel request

        await expect(completeShared()).rejects.toMatchObject({
            statusCode: 402,
            legacyCode: 'insufficient_funds',
        });
        // The wallet check runs *before* the second upstream hit.
        expect(openrouter).not.toHaveBeenCalled();
    });
});

// -- Upstream request shape ------------------------------------------
// The OpenAI SDK is stubbed at its resource classes, the network boundary
// every OpenAI-compatible provider shares, so the providers run for real.

const chatCompletion = (content: string) => ({
    choices: [
        { message: { role: 'assistant', content }, finish_reason: 'stop' },
    ],
    usage: { prompt_tokens: 5, completion_tokens: 3 },
});

const moderationScores = (score: number) => ({
    results: [{ category_scores: { violence: score, hate: 0 } }],
});

describe('ChatCompletionDriver moderation on the OpenAI route', () => {
    beforeEach(() => clearUnhealthyRoutes());
    const SHARED_MODEL = 'gpt-4o';

    const completeModerated = (args: Record<string, unknown> = {}) =>
        withTestActor(() =>
            fullDriver.complete({
                model: SHARED_MODEL,
                messages: [{ role: 'user', content: 'hi' }],
                moderation: true,
                ...args,
            }),
        );

    it('serves a clean completion checked by the moderation call', async () => {
        const create = vi
            .spyOn(OpenAI.Chat.Completions.prototype, 'create')
            .mockResolvedValue(chatCompletion('from openai') as never);
        vi.spyOn(OpenAI.Moderations.prototype, 'create').mockResolvedValue(
            moderationScores(0.1) as never,
        );
        const moderation = vi.spyOn(
            OpenAiChatProvider.prototype,
            'checkModeration',
        );

        const result = (await completeModerated()) as {
            message: { content: string };
        };

        expect(result.message.content).toBe('from openai');
        expect(create).toHaveBeenCalledTimes(1);
        expect(moderation).toHaveBeenCalledWith('from openai');
        expect(isRouteUnhealthy('openai-completion', SHARED_MODEL)).toBe(false);
    });

    it('refuses flagged output with moderation_flagged and no fallback attempt', async () => {
        const create = vi
            .spyOn(OpenAI.Chat.Completions.prototype, 'create')
            .mockResolvedValue(chatCompletion('something awful') as never);
        vi.spyOn(OpenAI.Moderations.prototype, 'create').mockResolvedValue(
            moderationScores(0.95) as never,
        );

        await expect(completeModerated()).rejects.toMatchObject({
            statusCode: 400,
            code: 'moderation_flagged',
        });
        expect(create).toHaveBeenCalledTimes(1);
        expect(isRouteUnhealthy('openai-completion', SHARED_MODEL)).toBe(false);
    });

    it('withholds the completion without a fallback when the moderation check fails', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const create = vi
            .spyOn(OpenAI.Chat.Completions.prototype, 'create')
            .mockResolvedValue(chatCompletion('from openai') as never);
        vi.spyOn(OpenAI.Moderations.prototype, 'create').mockRejectedValue(
            Object.assign(new Error('moderation down'), { status: 503 }),
        );

        await expect(completeModerated()).rejects.toMatchObject({
            statusCode: 400,
            code: 'moderation_unavailable',
        });
        expect(create).toHaveBeenCalledTimes(1);
        expect(isRouteUnhealthy('openai-completion', SHARED_MODEL)).toBe(false);
    });

    it('streams with moderation requested, without a fallback', async () => {
        const create = vi
            .spyOn(OpenAI.Chat.Completions.prototype, 'create')
            .mockResolvedValue(
                (async function* () {
                    yield { choices: [{ delta: { content: 'streamed' } }] };
                    yield {
                        choices: [],
                        usage: { prompt_tokens: 5, completion_tokens: 1 },
                    };
                })() as never,
            );

        const result = (await completeModerated({
            stream: true,
        })) as unknown as { stream: Readable };
        let body = '';
        for await (const chunk of result.stream as AsyncIterable<Buffer>) {
            body += chunk.toString('utf8');
        }

        expect(body).toContain('streamed');
        expect(create).toHaveBeenCalledTimes(1);
        expect(isRouteUnhealthy('openai-completion', SHARED_MODEL)).toBe(false);
    });
});

describe('ChatCompletionDriver output cap on xAI', () => {
    it('sends xAI the cap the credit gate set from the balance', async () => {
        // Enough for ~600 output tokens of grok-4.5 at 600 µ¢ per token.
        vi.spyOn(
            server.services.metering,
            'getUsageHeadroom',
        ).mockResolvedValue({ balance: 360_000, held: 0 });
        vi.spyOn(XAIProvider.prototype, 'models').mockResolvedValue(
            XAI_CHAT_MODELS,
        );
        const create = vi
            .spyOn(OpenAI.Chat.Completions.prototype, 'create')
            .mockResolvedValue(chatCompletion('hi') as never);

        await withTestActor(() =>
            fullDriver.complete({
                model: 'grok-4.5',
                provider: 'xai',
                messages: [{ role: 'user', content: 'write a long story' }],
            }),
        );

        expect(create).toHaveBeenCalledTimes(1);
        const sent = create.mock.calls[0]![0] as { max_tokens?: number };
        expect(sent.max_tokens).toBeGreaterThan(0);
        expect(sent.max_tokens).toBeLessThanOrEqual(600);
    });
});

// -- Streaming failure handling --------------------------------------

describe('ChatCompletionDriver streaming failure handling', () => {
    const collect = async (stream: Readable): Promise<unknown[]> => {
        const chunks: Buffer[] = [];
        for await (const chunk of stream as AsyncIterable<Buffer>) {
            chunks.push(chunk);
        }
        return Buffer.concat(chunks)
            .toString('utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line));
    };

    it('writes an error frame and closes the stream when the provider populator throws', async () => {
        const cleanup = vi.fn();
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValue({
            stream: true,
            init_chat_stream: async () => {
                throw new Error(
                    'populator exploded; see https://vendor.test/request/secret',
                );
            },
            finally_fn: cleanup,
        } as never);

        const result = (await completeFake({ stream: true })) as unknown as {
            dataType: string;
            chunked: boolean;
            stream: Readable;
        };
        expect(result.dataType).toBe('stream');
        expect(result.chunked).toBe(true);

        const events = await collect(result.stream);
        // the in-band error chunk carries a status (and `code` when the
        // upstream named its own error type) so the Anthropic/OpenAI route
        // writers can classify it without re-deriving anything.
        expect(events).toEqual([
            { type: 'error', message: 'populator exploded; see', status: 500 },
        ]);
        // The provider's cleanup hook still runs on the failure path.
        expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('carries the upstream error type and a mapped status on a mid-stream failure', async () => {
        const cleanup = vi.fn();
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValue({
            stream: true,
            init_chat_stream: async () => {
                const err = new Error('overloaded') as Error & {
                    status: number;
                    error: { type: string; message: string };
                };
                err.status = 529;
                err.error = { type: 'overloaded_error', message: 'overloaded' };
                throw err;
            },
            finally_fn: cleanup,
        } as never);

        const result = (await completeFake({ stream: true })) as unknown as {
            stream: Readable;
        };
        const events = await collect(result.stream);
        expect(events).toEqual([
            {
                type: 'error',
                message: 'overloaded',
                code: 'overloaded_error',
                status: 529,
            },
        ]);
    });

    it('runs the provider cleanup hook after a successful stream', async () => {
        const cleanup = vi.fn();
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValue({
            stream: true,
            init_chat_stream: async ({
                chatStream,
            }: {
                chatStream: {
                    write: (v: string) => void;
                    end: (usage?: Record<string, number>) => void;
                };
            }) => {
                chatStream.write(
                    `${JSON.stringify({ type: 'text', text: 'hello' })}\n`,
                );
                chatStream.end({ input_tokens: 1, output_tokens: 1 });
            },
            finally_fn: cleanup,
        } as never);

        const result = (await completeFake({ stream: true })) as unknown as {
            stream: Readable;
        };
        const events = await collect(result.stream);

        expect(events).toContainEqual({ type: 'text', text: 'hello' });
        expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('frees the concurrency slot before the provider cleanup hook finishes', async () => {
        let finishCleanup!: () => void;
        const cleanup = vi.fn(
            () =>
                new Promise<void>((resolve) => {
                    finishCleanup = resolve;
                }),
        );
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValue({
            stream: true,
            init_chat_stream: async ({
                chatStream,
            }: {
                chatStream: { end: (usage?: Record<string, number>) => void };
            }) => {
                chatStream.end({ input_tokens: 1, output_tokens: 1 });
            },
            finally_fn: cleanup,
        } as never);

        const kept: Promise<unknown>[] = [];
        const result = (await withTestActor(() => {
            Context.set('keepConcurrencySlot', (work) => kept.push(work));
            return fakeOnlyDriver.complete({
                model: 'fake',
                messages: [{ role: 'user', content: 'hi' }],
                stream: true,
            } as never);
        })) as unknown as { stream: Readable };
        await collect(result.stream);

        expect(kept).toHaveLength(1);
        await kept[0];
        await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1));
        finishCleanup();
    });
});
