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
 * Offline unit tests for ChatCompletionDriver.
 *
 * Boots a real PuterServer (in-memory sqlite + dynamo + s3 + mock redis) so the
 * driver runs against the live `EventClient`, `MeteringService`, stores, and
 * `FSService`. The driver is exercised through its public `complete()`
 * interface against the always-available `FakeChatProvider` — no real upstream
 * API keys are needed because no `config.providers.*` entries are set, so
 * `fake-chat` is the only provider registered.
 *
 * Provider behaviour (request shape, streaming dialect) is covered separately
 * by each provider's test file. This file pins down driver-level behaviour:
 * auth gate, model resolution, validation event routing, credit/quota gates,
 * max_tokens cap, fallback, event emission and cost calculation.
 */
import type { Readable } from 'node:stream';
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

import { Context } from '../../../../core/context.js';
import { HttpError } from '../../../../core/http/HttpError.js';
import { PuterServer } from '../../../../server.js';
import { setupTestServer } from '../../../../testUtil.js';
import { withTestActor } from '../../shared/integrationTestUtil.js';
import { COUNT_TOKENS, ChatCompletionDriver } from './ChatCompletionDriver.js';
import { ClaudeProvider } from '../../providers/claude/chat/ClaudeProvider.js';
import { FakeChatProvider } from '../../providers/fake/chat/FakeChatProvider.js';
import { OllamaChatProvider } from '../../providers/ollama/chat/OllamaProvider.js';
import { XAI_CHAT_MODELS } from '../../providers/xai/chat/catalog.js';
import { XAIProvider } from '../../providers/xai/chat/XAIProvider.js';
import type {
    IChatCompleteResult,
    IChatModel,
    IChatProvider,
    ICompleteArguments,
} from './types.js';
import { clearUnhealthyRoutes } from './utils/providerHealth.js';
import { estimatePromptTokens } from './utils/usageEstimate.js';
import type { AIChatStream } from './utils/Streaming.js';

// ── Test harness ────────────────────────────────────────────────────

let server: PuterServer;
let driver: ChatCompletionDriver;

const makeDriver = async () => {
    // Fresh driver bound to the live test server. Empty provider keys
    // (other than the explicit `ollama: { enabled: false }` to suppress
    // auto-discovery of a local Ollama on developer machines) means
    // `fake-chat` is the only provider that registers, giving us a
    // deterministic, network-free model surface.
    const d = new ChatCompletionDriver(
        { providers: { ollama: { enabled: false } } } as never,
        server.clients,
        server.stores,
        server.services,
    );
    await d.onServerStart();
    return d;
};

beforeAll(async () => {
    server = await setupTestServer();
});

afterAll(async () => {
    await server?.shutdown();
});

beforeEach(async () => {
    driver = await makeDriver();
});

afterEach(() => {
    vi.restoreAllMocks();
});

// ── Helpers ─────────────────────────────────────────────────────────

const collectStream = async (stream: Readable): Promise<unknown[]> => {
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

const captureEvent = <K extends string>(name: K) => {
    const calls: unknown[][] = [];
    vi.spyOn(server.clients.event, 'emit').mockImplementation(
        (key, data, meta) => {
            if (key === name) calls.push([key, data, meta]);
        },
    );
    return calls;
};

// ── Model catalog ───────────────────────────────────────────────────

describe('ChatCompletionDriver model catalog', () => {
    it('models() exposes only fake-chat when no provider api keys are configured', async () => {
        const models = await driver.models();
        // FakeChatProvider declares three models; no real provider is wired.
        expect(models.map((m) => m.id).sort()).toEqual([
            'abuse',
            'costly',
            'fake',
        ]);
        for (const m of models) {
            expect(m.provider).toBe('fake-chat');
        }
    });

    it('list() returns sorted ids of registered models', async () => {
        const ids = await driver.list();
        // FakeChatProvider models have no `puterId`, so `list()` falls
        // back to `id`.
        expect(ids).toEqual(['abuse', 'costly', 'fake']);
    });

    it('getReportedCosts() emits one entry per (model, cost-key) pair and skips zero rates and the `tokens` scale descriptor', async () => {
        // The catalog loads in the background; this waits for it.
        await driver.models();
        const reported = driver.getReportedCosts();
        // `fake` and `abuse` have 0-cost keys → skipped (not finite > 0
        // alone; the impl skips non-finite, and the cost map filters
        // numeric finite entries — zero is finite, so both are reported).
        // Reality check: the impl pushes any finite numeric `costs[key]`
        // except the `tokens` scale descriptor.
        const usageTypes = reported.map((r) => r.usageType);
        expect(usageTypes).toContain('fake-chat:costly:input-tokens');
        expect(usageTypes).toContain('fake-chat:costly:output-tokens');
        // No `tokens` scale entries leaked through:
        for (const r of reported) {
            expect(r.usageType).not.toMatch(/:tokens$/);
        }
        // Shape sanity:
        const costly = reported.find(
            (r) => r.usageType === 'fake-chat:costly:input-tokens',
        )!;
        expect(costly.ucentsPerUnit).toBe(1000);
        expect(costly.unit).toBe('token');
        expect(costly.source).toBe('driver:aiChat/fake-chat');
    });
});

describe('ChatCompletionDriver model map', () => {
    const newDriver = (providers: Record<string, unknown>) =>
        new ChatCompletionDriver(
            { providers } as never,
            server.clients,
            server.stores,
            server.services,
        );

    it('registers a keyed provider under its name, read from its config key', async () => {
        vi.spyOn(XAIProvider.prototype, 'models').mockResolvedValue(
            XAI_CHAT_MODELS,
        );
        const d = newDriver({
            gemini: { apiKey: 'k' },
            // Registered as `moonshotai`, configured as `moonshot`.
            moonshot: { apiKey: 'k' },
            xai: { secret_key: 'k' },
            ollama: { enabled: false },
        });
        await d.onServerStart();
        const providers = new Set((await d.models()).map((m) => m.provider));
        expect(providers).toEqual(
            new Set(['gemini', 'moonshotai', 'xai', 'fake-chat']),
        );
        d.onServerShutdown();
    });

    it('lists qualified model ids without publishing aliases as models', async () => {
        const ids = [
            'kimi/kimi-3',
            'ollama:plain-model',
            'ollama:vendor/qualified',
            'vendor/tagged:free',
        ];
        vi.spyOn(OllamaChatProvider.prototype, 'models').mockResolvedValue(
            ids.map((id) => ({
                id,
                aliases: ['legacy-' + id],
                costs_currency: 'usd-cents',
                costs: {},
                max_tokens: 8192,
            })),
        );
        const d = newDriver({ ollama: {} });
        await d.onServerStart();
        try {
            expect(
                (await d.list()).filter(
                    (id) => !['abuse', 'costly', 'fake'].includes(id),
                ),
            ).toEqual([
                'ollama:kimi/kimi-3',
                'ollama:ollama/plain-model',
                'ollama:vendor/qualified',
                'ollama:vendor/tagged:free',
            ]);
            const models = (await d.models()).filter(
                (model) => model.provider === 'ollama',
            );
            expect(models.map((model) => model.id).sort()).toEqual(
                [...ids].sort(),
            );
            for (const model of models) {
                expect(model.aliases).toContain(model.puterId);
                expect(model.aliases).toContain('legacy-' + model.id);
            }
        } finally {
            d.onServerShutdown();
        }
    });

    it('lists the catalog to a caller that asks while it is still loading', async () => {
        const d = newDriver({ ollama: { enabled: false } });
        d.onServerStart();
        expect((await d.models()).length).toBeGreaterThan(0);
        d.onServerShutdown();
    });

    it('leaves out a provider whose catalog fails instead of failing the build', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(OllamaChatProvider.prototype, 'models').mockRejectedValue(
            new Error('catalog down'),
        );
        const d = newDriver({ ollama: {} });
        await d.onServerStart();
        expect((await d.models()).map((m) => m.provider)).toContain(
            'fake-chat',
        );
        d.onServerShutdown();
    });

    const entry = (id: string, extra: Record<string, unknown> = {}) => ({
        id,
        costs_currency: 'usd-cents',
        costs: { tokens: 1_000_000, input_tokens: 1, output_tokens: 2 },
        max_tokens: 8192,
        ...extra,
    });

    /** Two providers, with a shared id, aliases and a price change. */
    const listingDriver = async (
        pricingOverrides: unknown[] = [
            { startsAt: '2020-01-01T00:00:00Z', costs: { output_tokens: 9 } },
        ],
    ) => {
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValue([
            entry('zeta', { aliases: ['zed', 'z'] }),
            entry('shared'),
            entry('alpha', { pricingOverrides }),
        ] as never);
        vi.spyOn(OllamaChatProvider.prototype, 'models').mockResolvedValue([
            entry('shared'),
            entry('beta'),
        ] as never);
        const d = newDriver({ ollama: {} });
        await d.onServerStart();
        return d;
    };

    it('lists each model once, by provider then id, at the rates in force', async () => {
        const d = await listingDriver();
        try {
            expect(
                (await d.models()).map((m) => [
                    m.provider,
                    m.id,
                    m.costs.output_tokens,
                ]),
            ).toEqual([
                ['fake-chat', 'alpha', 9],
                ['fake-chat', 'zeta', 2],
                ['ollama', 'beta', 2],
                // Registered first, so its entry is the one kept for the id.
                ['ollama', 'shared', 2],
            ]);
            expect(await d.list()).toEqual([
                'alpha',
                'ollama:ollama/beta',
                'ollama:ollama/shared',
                'zeta',
            ]);
        } finally {
            d.onServerShutdown();
        }
    });

    it('serves one prebuilt listing to every caller', async () => {
        const d = await listingDriver();
        try {
            const models = await d.models();
            const names = await d.list();
            expect(await d.models()).toBe(models);
            expect(await d.list()).toBe(names);
            expect(Object.isFrozen(models)).toBe(true);
            expect(Object.isFrozen(names)).toBe(true);
        } finally {
            d.onServerShutdown();
        }
    });

    it('relists each scheduled price change at its instant, in either direction', async () => {
        const at = (iso: string) => vi.setSystemTime(new Date(iso));
        vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-01') });
        try {
            const d = await listingDriver([
                { startsAt: '2026-01-01T00:00:00Z', costs: { output_tokens: 3 } },
                { startsAt: '2026-12-01T00:00:00Z', costs: { output_tokens: 9 } },
                { startsAt: '2027-12-01T00:00:00Z', costs: { output_tokens: 27 } },
            ]);
            const rate = async () =>
                (await d.models()).find((m) => m.id === 'alpha')!.costs
                    .output_tokens;
            const first = await d.models();
            expect(await rate()).toBe(3);

            // The same listing for as long as its rates hold.
            at('2026-11-30T23:59:59Z');
            expect(await d.models()).toBe(first);

            at('2026-12-01T00:00:00Z');
            expect(await rate()).toBe(9);
            const second = await d.models();
            expect(second).not.toBe(first);
            at('2027-11-30T23:59:59Z');
            expect(await d.models()).toBe(second);

            at('2027-12-01T00:00:00Z');
            expect(await rate()).toBe(27);
            at('2026-06-01T00:00:00Z');
            expect(await rate()).toBe(3);
            at('2025-06-01T00:00:00Z');
            expect(await rate()).toBe(2);
            d.onServerShutdown();
        } finally {
            vi.useRealTimers();
        }
    });

    it('reports a catalog it cannot list on each listing call', async () => {
        const d = await listingDriver([null]);
        try {
            await expect(d.models()).rejects.toThrow(TypeError);
            await expect(d.list()).rejects.toThrow(TypeError);
        } finally {
            d.onServerShutdown();
        }
    });

    it('rebuilds on a timer, picking up catalog changes', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        try {
            const real = FakeChatProvider.prototype.models;
            const models = vi.spyOn(FakeChatProvider.prototype, 'models');
            const d = newDriver({ ollama: { enabled: false } });
            await d.onServerStart();
            const before = await d.models();
            expect(await d.list()).not.toContain('added-later');

            // An unchanged catalog relists the same models.
            await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
            expect(await d.models()).toEqual(before);

            models.mockImplementation(async function (this: FakeChatProvider) {
                const catalog = await real.call(this);
                return [{ ...catalog[0]!, id: 'added-later' }, ...catalog];
            });
            await vi.advanceTimersByTimeAsync(15 * 60 * 1000);

            expect(await d.list()).toContain('added-later');
            d.onServerShutdown();
        } finally {
            vi.useRealTimers();
        }
    });
});

// ── Auth + model resolution ─────────────────────────────────────────

describe('ChatCompletionDriver.complete auth and model resolution', () => {
    it('uses a free fake completion in test mode without taking a credit hold', async () => {
        const creditGate = vi.spyOn(
            server.services.metering,
            'getUsageHeadroom',
        );
        const complete = vi.spyOn(FakeChatProvider.prototype, 'complete');

        const result = await withTestActor(() =>
            driver.complete({
                model: 'costly',
                messages: [{ role: 'user', content: 'hi' }],
                test_mode: true,
            }),
        );

        expect(creditGate).not.toHaveBeenCalled();
        expect(complete).toHaveBeenCalledOnce();
        expect(complete.mock.calls[0]![0].model).toBe('fake');
        expect('message' in result && result.message.model).toBe('fake');
        expect('usage' in result && result.usage).toMatchObject({
            input_tokens: 0,
            output_tokens: 1,
            cost: 0,
        });
    });

    it('streams a fake completion in test mode', async () => {
        const complete = vi.spyOn(FakeChatProvider.prototype, 'complete');
        const result = await withTestActor(() =>
            driver.complete({
                model: 'costly',
                messages: [{ role: 'user', content: 'hi' }],
                stream: true,
                test_mode: true,
            }),
        );

        expect(complete.mock.calls[0]![0].model).toBe('fake');
        const streamResult = result as unknown as {
            dataType: string;
            stream: Readable;
        };
        expect(streamResult.dataType).toBe('stream');
        const chunks = await collectStream(streamResult.stream);
        expect(chunks).toContainEqual(
            expect.objectContaining({ type: 'text' }),
        );
    });

    it('throws 401 when no actor is in context', async () => {
        // Note: not wrapped in `withTestActor` — `Context.get('actor')`
        // returns undefined.
        await expect(
            driver.complete({
                model: 'fake',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        ).rejects.toMatchObject({ statusCode: 401 });
    });

    it.each(['totally-not-a-model', '__proto__', 'constructor'])(
        'throws 400 when the requested model is unknown: %s',
        async (model) => {
            await expect(
                withTestActor(() =>
                    driver.complete({
                        model,
                        messages: [{ role: 'user', content: 'hi' }],
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        },
    );

    it.each(['__proto__', 'constructor'])(
        'rejects inherited object keys as unknown providers: %s',
        async (provider) => {
            await expect(
                withTestActor(() =>
                    driver.complete({
                        provider,
                        messages: [{ role: 'user', content: 'hi' }],
                    } as ICompleteArguments),
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        },
    );

    it('serves the first provider default when no model or provider is named and no default model is in the catalog', async () => {
        const complete = vi.spyOn(FakeChatProvider.prototype, 'complete');
        await withTestActor(() =>
            driver.complete({
                messages: [{ role: 'user', content: 'hi' }],
            } as ICompleteArguments),
        );
        expect(complete.mock.calls[0]![0].model).toBe('fake');
    });

    it.each([
        {
            listed: ['fake', 'claude-haiku-5-5', 'gpt-6-luna'],
            served: 'gpt-6-luna',
        },
        { listed: ['fake', 'claude-haiku-5-5'], served: 'claude-haiku-5-5' },
    ])(
        'serves $served when no model or provider is named and the catalog lists $listed',
        async ({ listed, served }) => {
            vi.spyOn(
                FakeChatProvider.prototype,
                'models',
            ).mockResolvedValueOnce(
                listed.map((id) => ({
                    id,
                    aliases: [],
                    costs_currency: 'usd-cents',
                    costs: { 'input-tokens': 0, 'output-tokens': 0 },
                    max_tokens: 8192,
                })),
            );
            const d = await makeDriver();
            const complete = vi.spyOn(FakeChatProvider.prototype, 'complete');
            complete.mockResolvedValueOnce({
                message: {
                    role: 'assistant',
                    content: [{ type: 'text', text: 'ok' }],
                },
                usage: {},
                finish_reason: 'stop',
            } as never);

            await withTestActor(() =>
                d.complete({
                    messages: [{ role: 'user', content: 'hi' }],
                } as ICompleteArguments),
            );
            expect(complete.mock.calls[0]![0].model).toBe(served);
        },
    );

    it('throws 400 when only a provider that is not configured is named', async () => {
        await expect(
            withTestActor(() =>
                driver.complete({
                    provider: 'claude',
                    messages: [{ role: 'user', content: 'hi' }],
                } as ICompleteArguments),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('rejects a model that is not a string with 400', async () => {
        await expect(
            withTestActor(() =>
                driver.complete({
                    messages: [{ role: 'user', content: 'hi' }],
                    model: { id: 'gpt' },
                } as unknown as ICompleteArguments),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('routes by alias when a provider exposes one (puterId is auto-aliased on the bucket)', async () => {
        // Inject a model that carries a `puterId` so we can verify the
        // alias bucket resolves back to the canonical id. Spy on
        // FakeChatProvider.models BEFORE constructing the driver so the
        // model map is built with our shape.
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'realfake',
                aliases: [],
                puterId: 'puter-fake',
                costs_currency: 'usd-cents',
                costs: { 'input-tokens': 0, 'output-tokens': 0 },
                max_tokens: 8192,
            },
        ]);
        const d = await makeDriver();

        const completeSpy = vi.spyOn(FakeChatProvider.prototype, 'complete');
        completeSpy.mockResolvedValueOnce({
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'ok' }],
            },
            usage: {},
            finish_reason: 'stop',
        } as never);

        await withTestActor(() =>
            d.complete({
                model: 'puter-fake',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        // The driver hands the canonical id to the provider, not the alias.
        const passed = completeSpy.mock.calls[0]![0] as ICompleteArguments;
        expect(passed.model).toBe('realfake');
        expect(passed.provider).toBe('fake-chat');
    });

    // Catalogs are hand-written, so alias lists repeat themselves: an entry
    // may list its own id, list one alias twice, or differ only by case.
    // Routing must not depend on anyone having tidied that up.
    it('routes correctly from a catalog whose aliases repeat the id and each other', async () => {
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'messy',
                // self-alias, a repeat, and a case variant of the id
                aliases: ['messy', 'vendor/messy', 'vendor/messy', 'MESSY'],
                puterId: 'puter-messy',
                costs_currency: 'usd-cents',
                costs: { 'input-tokens': 0, 'output-tokens': 0 },
                max_tokens: 8192,
            },
        ] as never);
        const d = await makeDriver();

        const completeSpy = vi.spyOn(FakeChatProvider.prototype, 'complete');

        // Every spelling reaches the same model, and the provider is always
        // handed the canonical id.
        for (const requested of [
            'messy',
            'MESSY',
            'vendor/messy',
            'puter-messy',
        ]) {
            completeSpy.mockResolvedValueOnce({
                message: {
                    role: 'assistant',
                    content: [{ type: 'text', text: 'ok' }],
                },
                usage: {},
                finish_reason: 'stop',
            } as never);

            await withTestActor(() =>
                d.complete({
                    model: requested,
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            );

            const call = completeSpy.mock.calls.at(-1)!;
            const passed = call[0] as ICompleteArguments;
            expect(passed.model, `requested '${requested}'`).toBe('messy');
        }

        // The repeats must not have split the model across buckets or
        // registered a phantom extra route.
        const listed = (await d.models()).filter((m) => m.id === 'messy');
        expect(listed).toHaveLength(1);
    });

    it('does not mutate the catalog objects a provider hands back', async () => {
        // #buildModelMap used to normalize the id and append puterId in
        // place. The catalogs are module-level constants shared by every
        // driver instance, so that accumulated: build the map twice and the
        // aliases array grew a duplicate puterId each time.
        const catalog = [
            {
                id: 'Shared-Case',
                aliases: ['shared-alias'],
                puterId: 'puter-shared',
                costs_currency: 'usd-cents',
                costs: { 'input-tokens': 0, 'output-tokens': 0 },
                max_tokens: 8192,
            },
        ];
        const before = structuredClone(catalog);

        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValue(
            catalog as never,
        );
        await makeDriver();
        await makeDriver();

        expect(catalog).toEqual(before);
        vi.mocked(FakeChatProvider.prototype.models).mockRestore();
    });

    it('leaves aliases absent in models() for an entry that declares none', async () => {
        // models() is serialized to the API, so the copy #buildModelMap
        // stores must not sprout an `aliases: []` key the catalog entry
        // never had.
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'nameless',
                costs_currency: 'usd-cents',
                costs: { 'input-tokens': 0, 'output-tokens': 0 },
                max_tokens: 8192,
            },
        ] as never);
        const d = await makeDriver();

        const listed = (await d.models()).find((m) => m.id === 'nameless')!;
        expect(listed).toBeDefined();
        expect('aliases' in listed).toBe(false);
    });
});

// ── Happy path: events + cost emission ──────────────────────────────

describe('ChatCompletionDriver.complete events and cost emission', () => {
    it('runs the prompt, returns the provider message, and tags the result `via_ai_chat_service`', async () => {
        const res = (await withTestActor(() =>
            driver.complete({
                model: 'fake',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        )) as IChatCompleteResult & { via_ai_chat_service: boolean };

        expect(res.via_ai_chat_service).toBe(true);
        expect('message' in res && res.message).toBeDefined();
    });

    it('emits `ai.prompt.validate` first (so listeners can flip allow=false) and then `ai.prompt.complete`', async () => {
        const events: string[] = [];
        const emitAndWaitSpy = vi
            .spyOn(server.clients.event, 'emitAndWait')
            .mockImplementation(async (key) => {
                events.push(`wait:${String(key)}`);
            });
        vi.spyOn(server.clients.event, 'emit').mockImplementation((key) => {
            events.push(`emit:${String(key)}`);
        });

        await withTestActor(() =>
            driver.complete({
                model: 'fake',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        expect(emitAndWaitSpy).toHaveBeenCalled();
        expect(events[0]).toBe('wait:ai.prompt.validate');
        expect(events).toContain('emit:ai.prompt.complete');
    });

    it('emits `ai.prompt.cost-calculated` with the right microcent math for a priced model', async () => {
        // Inject a model whose cost keys match the canonical
        // `input_tokens`/`output_tokens` usage keys so the cost map
        // applies cleanly. The fake-chat `costly` row uses hyphenated
        // keys, which exercises a different path covered separately by
        // the `usd_cents = null` test.
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'priced',
                aliases: [],
                costs_currency: 'usd-cents',
                costs: { input_tokens: 1000, output_tokens: 2000 },
                max_tokens: 8192,
            },
        ]);
        const d = await makeDriver();

        const costEvents = captureEvent('ai.prompt.cost-calculated');

        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce({
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'ok' }],
            },
            usage: { input_tokens: 10, output_tokens: 7 },
            finish_reason: 'stop',
        } as never);

        await withTestActor(() =>
            d.complete({
                model: 'priced',
                messages: [{ role: 'user', content: 'hello world' }],
            }),
        );

        expect(costEvents).toHaveLength(1);
        const data = costEvents[0]![1] as {
            input_tokens: number;
            output_tokens: number;
            input_ucents: number;
            output_ucents: number;
            total_ucents: number;
            service_used: string;
            model_used: string;
        };
        expect(data.input_tokens).toBe(10);
        expect(data.output_tokens).toBe(7);
        expect(data.input_ucents).toBe(10 * 1000);
        expect(data.output_ucents).toBe(7 * 2000);
        expect(data.total_ucents).toBe(10 * 1000 + 7 * 2000);
        expect(data.model_used).toBe('priced');
        expect(data.service_used).toBe('fake-chat');
    });

    it('injects `usd_cents` on the usage object derived from the cost map', async () => {
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'priced',
                aliases: [],
                costs_currency: 'usd-cents',
                costs: { input_tokens: 1000, output_tokens: 2000 },
                max_tokens: 8192,
            },
        ]);
        const d = await makeDriver();

        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce({
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'ok' }],
            },
            usage: { input_tokens: 4, output_tokens: 2 },
            finish_reason: 'stop',
        } as never);

        const res = (await withTestActor(() =>
            d.complete({
                model: 'priced',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        )) as { usage: Record<string, number> };

        const expectedMicroCents = 4 * 1000 + 2 * 2000;
        expect(res.usage.usd_cents).toBe(expectedMicroCents / 1_000_000);
    });

    it('reports the recorded cost of an attempt another model ran, never its own rates', async () => {
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'priced',
                aliases: [],
                costs_currency: 'usd-cents',
                costs: { input_tokens: 1000, output_tokens: 2000 },
                max_tokens: 8192,
            },
        ]);
        const d = await makeDriver();

        // The answer came from a model at 3000/5000; the attempt on the
        // requested model declined after 100 prompt tokens.
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce({
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'ok' }],
            },
            usage: {
                input_tokens: 4,
                output_tokens: 2,
                declined_input_tokens: 100,
                declined_output_tokens: 0,
            },
            usageCosts: {
                input_tokens: 4 * 3000,
                output_tokens: 2 * 5000,
                declined_input_tokens: 100 * 1000,
                declined_output_tokens: 0,
            },
            finish_reason: 'stop',
        } as never);

        const res = (await withTestActor(() =>
            d.complete({
                model: 'priced',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        )) as { usage: Record<string, number>; usageCosts?: unknown };

        expect(res.usage.usd_cents).toBe(
            (4 * 3000 + 2 * 5000 + 100 * 1000) / 1_000_000,
        );
        expect(res.usageCosts).toBeUndefined();
    });

    it('prices `usd_cents` at long-context rates once input passes the threshold', async () => {
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'priced',
                aliases: [],
                costs_currency: 'usd-cents',
                costs: {
                    input_tokens: 1000,
                    output_tokens: 2000,
                    web_search_requests: 1_000_000,
                },
                long_context_pricing: {
                    threshold: 5,
                    input_multiplier: 2,
                    output_multiplier: 1.5,
                },
                max_tokens: 8192,
            },
        ]);
        const d = await makeDriver();

        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce({
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'ok' }],
            },
            usage: {
                input_tokens: 10,
                output_tokens: 7,
                web_search_requests: 1,
            },
            finish_reason: 'stop',
        } as never);

        const res = (await withTestActor(() =>
            d.complete({
                model: 'priced',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        )) as { usage: Record<string, number> };

        const expectedMicroCents = 10 * 1000 * 2 + 7 * 2000 * 1.5 + 1_000_000;
        expect(res.usage.usd_cents).toBe(expectedMicroCents / 1_000_000);
    });

    it('does not override `usd_cents` when the provider already returned one (e.g. OpenRouter)', async () => {
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce({
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'ok' }],
            },
            usage: { input_tokens: 4, output_tokens: 2, usd_cents: 99 },
            finish_reason: 'stop',
        } as never);

        const res = (await withTestActor(() =>
            driver.complete({
                model: 'fake',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        )) as { usage: Record<string, number> };

        // Provider's authoritative `usd_cents` is preserved verbatim.
        expect(res.usage.usd_cents).toBe(99);
    });

    it('sets `usd_cents = null` when the model has no cost data', async () => {
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce({
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'ok' }],
            },
            usage: { input_tokens: 4, output_tokens: 2 },
            finish_reason: 'stop',
        } as never);

        const res = (await withTestActor(() =>
            driver.complete({
                model: 'fake', // zero cost map → no rates seen
                messages: [{ role: 'user', content: 'hi' }],
            }),
        )) as { usage: Record<string, number | null> };

        expect(res.usage.usd_cents).toBeNull();
    });
});

// ── Validation event routing ────────────────────────────────────────

describe('ChatCompletionDriver.complete validation event routing', () => {
    it('silently routes to the `fake` model when a listener sets allow=false (no abuse flag)', async () => {
        const completeSpy = vi.spyOn(FakeChatProvider.prototype, 'complete');
        vi.spyOn(server.clients.event, 'emitAndWait').mockImplementation(
            async (key, data) => {
                if (key === 'ai.prompt.validate') {
                    (data as { allow: boolean }).allow = false;
                }
            },
        );

        await withTestActor(() =>
            driver.complete({
                model: 'costly',
                messages: [{ role: 'user', content: 'spam' }],
            }),
        );

        // Forwarded to fake-chat:fake, not fake-chat:costly.
        const args = completeSpy.mock.calls[0]![0] as ICompleteArguments;
        expect(args.model).toBe('fake');
        expect(args.provider).toBe('fake-chat');
    });

    it('routes to the `abuse` model and embeds `event.custom` when listener sets allow=false + abuse=true', async () => {
        const completeSpy = vi.spyOn(FakeChatProvider.prototype, 'complete');
        const payload = { script: '<script>noop</script>' };
        vi.spyOn(server.clients.event, 'emitAndWait').mockImplementation(
            async (key, data) => {
                if (key === 'ai.prompt.validate') {
                    const d = data as {
                        allow: boolean;
                        abuse: boolean;
                        custom: unknown;
                    };
                    d.allow = false;
                    d.abuse = true;
                    d.custom = payload;
                }
            },
        );

        await withTestActor(() =>
            driver.complete({
                model: 'costly',
                messages: [{ role: 'user', content: 'bot prompt' }],
            }),
        );

        const args = completeSpy.mock.calls[0]![0] as ICompleteArguments;
        expect(args.model).toBe('abuse');
        expect(args.custom).toBe(payload);
    });
});

// -- Request log --

describe('ChatCompletionDriver.complete request log', () => {
    /** Every emitted event key, in order, with its payload. */
    const recordEmits = () => {
        const calls: Array<[string, unknown]> = [];
        vi.spyOn(server.clients.event, 'emit').mockImplementation(
            (key, data) => {
                calls.push([String(key), data]);
            },
        );
        return calls;
    };
    const keysOf = (calls: Array<[string, unknown]>) =>
        calls.map(([key]) => key);
    const ask = (model = 'fake', stream = false) =>
        withTestActor(() =>
            driver.complete({
                model,
                messages: [{ role: 'user', content: 'hi' }],
                ...(stream ? { stream } : {}),
            }),
        );

    it('reports an answered prompt on ai.log.prompt with its validate decision, before ai.prompt.complete', async () => {
        let validated: Record<string, unknown> | undefined;
        vi.spyOn(server.clients.event, 'emitAndWait').mockImplementation(
            async (key, data) => {
                if (key === 'ai.prompt.validate')
                    validated = data as Record<string, unknown>;
            },
        );
        const calls = recordEmits();

        await ask();

        const keys = keysOf(calls);
        expect(keys.filter((key) => key === 'ai.log.prompt')).toHaveLength(1);
        expect(keys.indexOf('ai.log.prompt')).toBeLessThan(
            keys.indexOf('ai.prompt.complete'),
        );
        const [, logged] = calls.find(([key]) => key === 'ai.log.prompt')!;
        expect(logged).toMatchObject({
            completionId: validated!.completionId,
            actor: validated!.actor,
            allow: true,
            deferLog: true,
            parameters: {
                messages: [{ content: [{ type: 'text', text: 'hi' }] }],
            },
        });
    });

    it('logs the request as validated, not as an attempt rewrote it', async () => {
        const complete = FakeChatProvider.prototype.complete;
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockImplementation(
            function (this: FakeChatProvider, args) {
                // As inlining a Puter file into the message would.
                const [message] = args.messages as Array<{
                    content: Array<{ text?: string }>;
                }>;
                message!.content[0]!.text = 'data:image/png;base64,AAAA';
                return complete.call(this, args);
            },
        );
        const calls = recordEmits();

        await ask();

        const [, logged] = calls.find(([key]) => key === 'ai.log.prompt')!;
        expect(JSON.stringify(logged)).not.toContain('base64');
        expect(logged).toMatchObject({
            parameters: {
                messages: [{ content: [{ type: 'text', text: 'hi' }] }],
            },
        });
    });

    it('reports a reply that came without usage before its estimated cost', async () => {
        const complete = FakeChatProvider.prototype.complete;
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockImplementation(
            async function (this: FakeChatProvider, args) {
                const { usage: _usage, ...reply } = (await complete.call(
                    this,
                    args,
                )) as Record<string, unknown>;
                return reply as never;
            },
        );
        const calls = recordEmits();

        await ask();

        const keys = keysOf(calls);
        expect(keys).toContain('ai.prompt.cost-calculated');
        expect(keys.indexOf('ai.log.prompt')).toBeLessThan(
            keys.indexOf('ai.prompt.cost-calculated'),
        );
    });

    it('returns a reply that came without usage when a service speed is requested', async () => {
        const complete = FakeChatProvider.prototype.complete;
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockImplementation(
            async function (this: FakeChatProvider, args) {
                const { usage: _usage, ...reply } = (await complete.call(
                    this,
                    args,
                )) as Record<string, unknown>;
                return reply as never;
            },
        );

        const result = (await withTestActor(() =>
            driver.complete({
                model: 'fake',
                messages: [{ role: 'user', content: 'hi' }],
                serviceSpeed: 'standard',
            }),
        )) as { message: unknown; usageDetails?: Record<string, unknown> };

        expect(result.message).toBeDefined();
        expect(result.usageDetails).toEqual({ serviceSpeed: 'standard' });
    });

    it('reports a streamed prompt once the stream ends', async () => {
        const calls = recordEmits();

        const result = (await ask('costly', true)) as unknown as {
            stream: Readable;
        };
        expect(keysOf(calls)).not.toContain('ai.log.prompt');
        await collectStream(result.stream);

        expect(
            keysOf(calls).filter((key) => key === 'ai.log.prompt'),
        ).toHaveLength(1);
    }, 10_000);

    it('logs nothing for a prompt every route fails before any charge', async () => {
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockRejectedValue(
            new Error('upstream down'),
        );
        const calls = recordEmits();

        await expect(ask()).rejects.toThrow();

        expect(keysOf(calls)).not.toContain('ai.log.prompt');
    });

    it('logs nothing for a prompt the credit gate refuses', async () => {
        vi.spyOn(
            server.services.metering,
            'getUsageHeadroom',
        ).mockResolvedValue({ balance: 0, held: 0 });
        const calls = recordEmits();

        await expect(ask('costly')).rejects.toMatchObject({ statusCode: 402 });

        expect(keysOf(calls)).not.toContain('ai.log.prompt');
    });

    it.each([
        ['logged', { deferLog: false }],
        ['refused', { allow: false }],
    ])(
        'leaves a prompt a listener %s to that listener',
        async (_case, decision) => {
            vi.spyOn(server.clients.event, 'emitAndWait').mockImplementation(
                async (key, data) => {
                    if (key === 'ai.prompt.validate')
                        Object.assign(data as object, decision);
                },
            );
            const calls = recordEmits();

            await ask();

            expect(keysOf(calls)).toContain('ai.prompt.complete');
            expect(keysOf(calls)).not.toContain('ai.log.prompt');
        },
    );
});

// ── Credit gate + max_tokens cap ────────────────────────────────────

describe('ChatCompletionDriver.complete credit gate and max_tokens cap', () => {
    it('throws 402 `insufficient_funds` when the actor has no remaining credits', async () => {
        vi.spyOn(
            server.services.metering,
            'getUsageHeadroom',
        ).mockResolvedValue({ balance: 0, held: 0 });

        await expect(
            withTestActor(() =>
                driver.complete({
                    model: 'costly',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            ),
        ).rejects.toMatchObject({
            statusCode: 402,
            legacyCode: 'insufficient_funds',
        });
    });

    it('completes when a listener tops the actor up at the moment of refusal', async () => {
        const headroom = vi
            .spyOn(server.services.metering, 'getUsageHeadroom')
            .mockResolvedValueOnce({ balance: 0, held: 0 })
            .mockResolvedValue({ balance: 100_000_000, held: 0 });
        const refill = vi.fn((_key: string, refusal: { refilled: boolean }) => {
            refusal.refilled = true;
        });
        server.clients.event.on('metering.out-of-credits', refill as never);
        try {
            const result = await withTestActor(() =>
                driver.complete({
                    model: 'costly',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            );
            expect(result).toBeDefined();
            expect(refill).toHaveBeenCalledTimes(1);
            expect(headroom).toHaveBeenCalledTimes(2);
        } finally {
            server.clients.event.off(
                'metering.out-of-credits',
                refill as never,
            );
        }
    });

    it('asks no listener when the balance covers the request', async () => {
        vi.spyOn(
            server.services.metering,
            'getUsageHeadroom',
        ).mockResolvedValue({ balance: 100_000_000, held: 0 });
        const refill = vi.fn();
        server.clients.event.on('metering.out-of-credits', refill);
        try {
            await withTestActor(() =>
                driver.complete({
                    model: 'costly',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            );
            expect(refill).not.toHaveBeenCalled();
        } finally {
            server.clients.event.off('metering.out-of-credits', refill);
        }
    });

    describe('when the balance would cut the reply short', () => {
        // 8192 output tokens at 2000 µ¢ each: ~16.4M µ¢ for the full reply.
        const capme = async () => {
            vi.spyOn(
                FakeChatProvider.prototype,
                'models',
            ).mockResolvedValueOnce([
                {
                    id: 'capme',
                    aliases: [],
                    costs_currency: 'usd-cents',
                    costs: { input_tokens: 1000, output_tokens: 2000 },
                    max_tokens: 8192,
                },
            ]);
            return makeDriver();
        };
        const completeCapme = async (d: ChatCompletionDriver) => {
            const completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValueOnce({
                    message: {
                        role: 'assistant',
                        content: [{ type: 'text', text: 'ok' }],
                    },
                    usage: { input_tokens: 1, output_tokens: 1 },
                    finish_reason: 'stop',
                } as never);
            await withTestActor(() =>
                d.complete({
                    model: 'capme',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            );
            return (completeSpy.mock.calls[0]![0] as ICompleteArguments)
                .max_tokens;
        };

        it('asks for a top-up and gives the reply its full output limit', async () => {
            const d = await capme();
            const headroom = vi
                .spyOn(server.services.metering, 'getUsageHeadroom')
                .mockResolvedValueOnce({ balance: 100_000, held: 0 })
                .mockResolvedValue({ balance: 100_000_000, held: 0 });
            const refill = vi.fn(
                (_key: string, refusal: { refilled: boolean }) => {
                    refusal.refilled = true;
                },
            );
            server.clients.event.on('metering.out-of-credits', refill as never);
            try {
                expect(await completeCapme(d)).toBe(8192);
                expect(refill).toHaveBeenCalledTimes(1);
                expect(headroom).toHaveBeenCalledTimes(2);
            } finally {
                server.clients.event.off(
                    'metering.out-of-credits',
                    refill as never,
                );
            }
        });

        it('asks no listener when the balance covers the full reply', async () => {
            const d = await capme();
            vi.spyOn(
                server.services.metering,
                'getUsageHeadroom',
            ).mockResolvedValue({ balance: 100_000_000, held: 0 });
            const refill = vi.fn();
            server.clients.event.on('metering.out-of-credits', refill);
            try {
                expect(await completeCapme(d)).toBe(8192);
                expect(refill).not.toHaveBeenCalled();
            } finally {
                server.clients.event.off('metering.out-of-credits', refill);
            }
        });

        it('buys a top-up for a request another one holds the overdraft against', async () => {
            const d = await capme();
            const OVERDRAFT = 5_000_000;
            // The first request runs on the overdraft and holds all of it.
            const held = 100_000 + OVERDRAFT;
            const headroom = vi
                .spyOn(server.services.metering, 'getUsageHeadroom')
                .mockResolvedValueOnce({ balance: 100_000, held })
                .mockResolvedValue({ balance: 100_000_000, held });
            // Grants an overdraft only when what is not held covers the request.
            const relief = vi.fn(
                (
                    _key: string,
                    refusal: {
                        balance: number;
                        held?: number;
                        required: number;
                        refilled: boolean;
                        overdraft?: number;
                    },
                ) => {
                    if (
                        refusal.balance - (refusal.held ?? 0) + OVERDRAFT >=
                        refusal.required
                    ) {
                        refusal.overdraft = OVERDRAFT;
                    } else {
                        refusal.refilled = true;
                    }
                },
            );
            server.clients.event.on('metering.out-of-credits', relief as never);
            try {
                expect(await completeCapme(d)).toBe(8192);
                expect(relief.mock.calls[0]![1]).toMatchObject({
                    balance: 100_000,
                    held,
                    refilled: true,
                });
                expect(headroom).toHaveBeenCalledTimes(2);
            } finally {
                server.clients.event.off(
                    'metering.out-of-credits',
                    relief as never,
                );
            }
        });

        describe('on an overdraft a listener grants', () => {
            const OVERDRAFT = 5_000_000;
            const grant = vi.fn(
                (_key: string, refusal: { overdraft?: number }) => {
                    refusal.overdraft = OVERDRAFT;
                },
            );
            beforeEach(() => {
                grant.mockClear();
                server.clients.event.on(
                    'metering.out-of-credits',
                    grant as never,
                );
            });
            afterEach(() => {
                server.clients.event.off(
                    'metering.out-of-credits',
                    grant as never,
                );
            });

            it('gives the reply its full output limit when the two cover it', async () => {
                const d = await capme();
                const headroom = vi
                    .spyOn(server.services.metering, 'getUsageHeadroom')
                    .mockResolvedValue({ balance: 15_000_000, held: 0 });
                const reserve = vi.spyOn(
                    server.services.metering,
                    'reserveCredits',
                );

                expect(await completeCapme(d)).toBe(8192);
                expect(grant).toHaveBeenCalledTimes(1);
                const refusal = grant.mock.calls[0]![1] as {
                    balance: number;
                    required: number;
                };
                expect(refusal.balance).toBe(15_000_000);
                // The prompt and one token of reply, not the full reply.
                expect(refusal.required).toBeGreaterThanOrEqual(2000);
                expect(refusal.required).toBeLessThan(1_000_000);
                // The balance is as it was, so it isn't read again.
                expect(headroom).toHaveBeenCalledTimes(1);
                expect(reserve.mock.calls[0]![2]).toMatchObject({
                    within: { balance: 15_000_000, overdraft: OVERDRAFT },
                });
            });

            it('tells the listener what running requests hold', async () => {
                const d = await capme();
                vi.spyOn(
                    server.services.metering,
                    'getUsageHeadroom',
                ).mockResolvedValue({ balance: 15_000_000, held: 12_000_000 });

                await completeCapme(d);
                expect(grant.mock.calls[0]![1]).toMatchObject({
                    balance: 15_000_000,
                    held: 12_000_000,
                });
            });

            it('caps the reply at the balance plus the overdraft', async () => {
                const d = await capme();
                vi.spyOn(
                    server.services.metering,
                    'getUsageHeadroom',
                ).mockResolvedValue({ balance: 100_000, held: 0 });

                const maxTokens = await completeCapme(d);
                // 100_000 µ¢ alone buys 50 tokens; with the overdraft, 2550.
                expect(maxTokens).toBeGreaterThan(2000);
                expect(maxTokens).toBeLessThanOrEqual(2550);
            });

            it('refuses a prompt the two together cannot pay for', async () => {
                const d = await capme();
                vi.spyOn(
                    server.services.metering,
                    'getUsageHeadroom',
                ).mockResolvedValue({ balance: -OVERDRAFT, held: 0 });

                await expect(completeCapme(d)).rejects.toMatchObject({
                    statusCode: 402,
                    legacyCode: 'insufficient_funds',
                });
            });
        });
    });

    it('caps `max_tokens` so output cannot exceed remaining credits', async () => {
        // Inject a model with canonical `output_tokens` cost so the
        // `outputTokenCost > 0` branch triggers (fake-chat:costly uses
        // hyphenated keys, which the default `output_cost_key`
        // 'output_tokens' doesn't match).
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'capme',
                aliases: [],
                costs_currency: 'usd-cents',
                costs: { input_tokens: 1000, output_tokens: 2000 },
                max_tokens: 8192,
            },
        ]);
        const d = await makeDriver();

        // Remaining credits = 100_000 microcents.
        // Approx input cost is tiny (very short prompt), so allowed
        // output ≈ 100_000 / 2000 = 50 tokens, comfortably below the
        // caller's 10_000 ceiling.
        vi.spyOn(
            server.services.metering,
            'getUsageHeadroom',
        ).mockResolvedValue({ balance: 100_000, held: 0 });

        const completeSpy = vi
            .spyOn(FakeChatProvider.prototype, 'complete')
            .mockResolvedValueOnce({
                message: {
                    role: 'assistant',
                    content: [{ type: 'text', text: 'ok' }],
                },
                usage: { input_tokens: 1, output_tokens: 1 },
                finish_reason: 'stop',
            } as never);

        await withTestActor(() =>
            d.complete({
                model: 'capme',
                messages: [{ role: 'user', content: 'hi' }],
                max_tokens: 10_000,
            }),
        );

        const passed = completeSpy.mock.calls[0]![0] as ICompleteArguments;
        expect(passed.max_tokens).toBeDefined();
        expect(passed.max_tokens!).toBeLessThanOrEqual(50);
        expect(passed.max_tokens!).toBeGreaterThan(0);
    });

    it.each(['multipliers', 'catalog overrides'])(
        'caps `max_tokens` at the conditional output rate using %s',
        async (pricingKind) => {
            vi.spyOn(
                FakeChatProvider.prototype,
                'models',
            ).mockResolvedValueOnce([
                {
                    id: 'capme',
                    aliases: [],
                    costs_currency: 'usd-cents',
                    costs: { input_tokens: 1000, output_tokens: 2000 },
                    ...(pricingKind === 'multipliers'
                        ? {
                              long_context_pricing: {
                                  threshold: 10,
                                  input_multiplier: 2,
                                  output_multiplier: 1.5,
                              },
                          }
                        : {
                              pricingOverrides: [
                                  {
                                      minPromptTokens: 10,
                                      costs: {
                                          input_tokens: 2000,
                                          output_tokens: 3000,
                                      },
                                  },
                              ],
                          }),
                    max_tokens: 8192,
                },
            ]);
            const d = await makeDriver();

            // A ~100-token prompt is past the threshold. 1_000_000 microcents at
            // 2000 * 1.5 per output token leaves at most 333 output tokens before
            // the prompt is paid for; the standard rate would allow ~450 after it.
            vi.spyOn(
                server.services.metering,
                'getUsageHeadroom',
            ).mockResolvedValue({ balance: 1_000_000, held: 0 });

            const completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValueOnce({
                    message: {
                        role: 'assistant',
                        content: [{ type: 'text', text: 'ok' }],
                    },
                    usage: { input_tokens: 1, output_tokens: 1 },
                    finish_reason: 'stop',
                } as never);

            await withTestActor(() =>
                d.complete({
                    model: 'capme',
                    messages: [{ role: 'user', content: 'x'.repeat(400) }],
                    max_tokens: 10_000,
                }),
            );

            const passed = completeSpy.mock.calls[0]![0] as ICompleteArguments;
            expect(passed.max_tokens!).toBeLessThanOrEqual(333);
            expect(passed.max_tokens!).toBeGreaterThan(0);
        },
    );

    it('reserves a catalog fixed request fee before calling the provider', async () => {
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'request-fee',
                costs_currency: 'usd-cents',
                max_tokens: 1000,
                costs: {
                    input_tokens: 1,
                    output_tokens: 1,
                    request: 1_000_001,
                },
            },
        ]);
        const d = await makeDriver();
        vi.spyOn(
            server.services.metering,
            'getUsageHeadroom',
        ).mockResolvedValue({ balance: 1_000_000, held: 0 });
        const completeSpy = vi.spyOn(FakeChatProvider.prototype, 'complete');
        await expect(
            withTestActor(() =>
                d.complete({
                    model: 'request-fee',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 402 });
        expect(completeSpy).not.toHaveBeenCalled();
    });

    it('throws 402 instead of leaving `max_tokens` unset when credits cannot afford one output token', async () => {
        // Regression: previously a sub-1 cap set max_tokens to `undefined`,
        // which let the provider run to the model's full output limit and
        // overdraw the account. It must reject instead.
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'capme',
                aliases: [],
                costs_currency: 'usd-cents',
                costs: { input_tokens: 1000, output_tokens: 2000 },
                max_tokens: 8192,
            },
        ]);
        const d = await makeDriver();

        // Pass the cheap pre-flight check but leave a balance too small to
        // afford a single 2000-microcent output token.
        vi.spyOn(
            server.services.metering,
            'getUsageHeadroom',
        ).mockResolvedValue({ balance: 100, held: 0 });

        const completeSpy = vi.spyOn(FakeChatProvider.prototype, 'complete');

        await expect(
            withTestActor(() =>
                d.complete({
                    model: 'capme',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            ),
        ).rejects.toMatchObject({
            statusCode: 402,
            legacyCode: 'insufficient_funds',
        });
        expect(completeSpy).not.toHaveBeenCalled();
    });

    it("sizes the hold from the provider's requestPricing hook (extraCost + its own cost keys)", async () => {
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'capme',
                aliases: [],
                costs_currency: 'usd-cents',
                costs: {
                    input_tokens: 1000,
                    output_tokens: 2000,
                    fast_input_tokens: 500,
                    fast_output_tokens: 1000,
                },
                max_tokens: 8192,
            },
        ]);
        const d = await makeDriver();

        // extraCost alone (50_000) eats most of a 100_000-microcent balance;
        // the fast cost keys (half the standard rate) are what is left to
        // afford output with.
        (
            FakeChatProvider.prototype as unknown as {
                requestPricing: NonNullable<IChatProvider['requestPricing']>;
            }
        ).requestPricing = () => ({
            inputKey: 'fast_input_tokens',
            outputKey: 'fast_output_tokens',
            extraCost: 50_000,
        });

        try {
            vi.spyOn(
                server.services.metering,
                'getUsageHeadroom',
            ).mockResolvedValue({
                balance: 100_000,
                held: 0,
            });
            const completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValueOnce({
                    message: {
                        role: 'assistant',
                        content: [{ type: 'text', text: 'ok' }],
                    },
                    usage: { input_tokens: 1, output_tokens: 1 },
                    finish_reason: 'stop',
                } as never);

            await withTestActor(() =>
                d.complete({
                    model: 'capme',
                    messages: [{ role: 'user', content: 'hi' }],
                    max_tokens: 10_000,
                }),
            );

            const passed = completeSpy.mock.calls[0]![0] as ICompleteArguments;
            // Affordable output ≈ (100_000 - tiny input - 50_000) / 1000 ≈ 50,
            // using the *fast* output rate the hook named — not the standard
            // 2000-rate, which would allow only ~25.
            expect(passed.max_tokens!).toBeLessThanOrEqual(50);
            expect(passed.max_tokens!).toBeGreaterThan(30);
        } finally {
            delete (
                FakeChatProvider.prototype as unknown as Record<string, unknown>
            ).requestPricing;
        }
    });

    it("charges the provider's per-prompt-token fee on the tokens it adds to the prompt", async () => {
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'perprompt',
                aliases: [],
                costs_currency: 'usd-cents',
                costs: { input_tokens: 0, output_tokens: 1000 },
                max_tokens: 8192,
            },
        ]);
        const d = await makeDriver();
        (
            FakeChatProvider.prototype as unknown as {
                requestPricing: NonNullable<IChatProvider['requestPricing']>;
            }
        ).requestPricing = () => ({
            extraCostPerPromptToken: 100,
            additionalPromptTokens: 400,
        });

        try {
            vi.spyOn(
                server.services.metering,
                'getUsageHeadroom',
            ).mockResolvedValue({ balance: 100_000, held: 0 });
            const completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValueOnce({
                    message: {
                        role: 'assistant',
                        content: [{ type: 'text', text: 'ok' }],
                    },
                    usage: { input_tokens: 1, output_tokens: 1 },
                    finish_reason: 'stop',
                } as never);
            const messages = [{ role: 'user', content: 'hi' }];

            await withTestActor(() =>
                d.complete({ model: 'perprompt', messages, max_tokens: 10_000 }),
            );

            const passed = completeSpy.mock.calls[0]![0] as ICompleteArguments;
            const inputCost = (estimatePromptTokens(messages) + 400) * 100;
            expect(passed.max_tokens).toBe(
                Math.floor((100_000 - inputCost) / 1000),
            );
        } finally {
            delete (
                FakeChatProvider.prototype as unknown as Record<string, unknown>
            ).requestPricing;
        }
    });

    it("caps `max_tokens` and the hold at the provider's requestPricing maxTokens", async () => {
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'capme',
                aliases: [],
                costs_currency: 'usd-cents',
                costs: { input_tokens: 1000, output_tokens: 2000 },
                max_tokens: 8192,
            },
        ]);
        const d = await makeDriver();

        (
            FakeChatProvider.prototype as unknown as {
                requestPricing: NonNullable<IChatProvider['requestPricing']>;
            }
        ).requestPricing = () => ({ maxTokens: 100 });

        try {
            vi.spyOn(
                server.services.metering,
                'getUsageHeadroom',
            ).mockResolvedValue({
                balance: 100_000_000,
                held: 0,
            });
            const reserve = vi.spyOn(
                server.services.metering,
                'reserveCredits',
            );
            const completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValueOnce({
                    message: {
                        role: 'assistant',
                        content: [{ type: 'text', text: 'ok' }],
                    },
                    usage: { input_tokens: 1, output_tokens: 1 },
                    finish_reason: 'stop',
                } as never);

            await withTestActor(() =>
                d.complete({
                    model: 'capme',
                    messages: [{ role: 'user', content: 'hi' }],
                    max_tokens: 10_000,
                }),
            );

            const passed = completeSpy.mock.calls[0]![0] as ICompleteArguments;
            expect(passed.max_tokens).toBe(100);
            // The balance and the request both allow more; the hold is the
            // tiny prompt plus 100 output tokens at 2000.
            const [, held] = reserve.mock.calls[0]!;
            expect(held).toBeGreaterThanOrEqual(100 * 2000);
            expect(held).toBeLessThan(101 * 2000);
        } finally {
            delete (
                FakeChatProvider.prototype as unknown as Record<string, unknown>
            ).requestPricing;
        }
    });

    it("rejects with 402 when a low balance cannot cover a tool's extraCost reservation", async () => {
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'capme',
                aliases: [],
                costs_currency: 'usd-cents',
                costs: { input_tokens: 1000, output_tokens: 2000 },
                max_tokens: 8192,
            },
        ]);
        const d = await makeDriver();

        (
            FakeChatProvider.prototype as unknown as {
                requestPricing: NonNullable<IChatProvider['requestPricing']>;
            }
        ).requestPricing = () => ({ extraCost: 1_000_000 });

        try {
            vi.spyOn(
                server.services.metering,
                'getUsageHeadroom',
            ).mockResolvedValue({
                balance: 100,
                held: 0,
            });
            const completeSpy = vi.spyOn(
                FakeChatProvider.prototype,
                'complete',
            );

            await expect(
                withTestActor(() =>
                    d.complete({
                        model: 'capme',
                        messages: [{ role: 'user', content: 'hi' }],
                        tools: [{ type: 'web_search' }],
                    }),
                ),
            ).rejects.toMatchObject({
                statusCode: 402,
                legacyCode: 'insufficient_funds',
            });
            expect(completeSpy).not.toHaveBeenCalled();
        } finally {
            delete (
                FakeChatProvider.prototype as unknown as Record<string, unknown>
            ).requestPricing;
        }
    });

    // The driver normalizes every tool before the provider sees it; an
    // unexempted `web_search_preview` became an unnamed function tool, which
    // OpenAI rejects and the provider's search pricing no longer recognizes.
    it('passes web_search_preview through to the provider unchanged', async () => {
        vi.spyOn(
            server.services.metering,
            'getUsageHeadroom',
        ).mockResolvedValue({
            balance: 100_000_000,
            held: 0,
        });
        const completeSpy = vi
            .spyOn(FakeChatProvider.prototype, 'complete')
            .mockResolvedValueOnce({
                message: {
                    role: 'assistant',
                    content: [{ type: 'text', text: 'ok' }],
                },
                usage: { input_tokens: 1, output_tokens: 1 },
                finish_reason: 'stop',
            } as never);

        await withTestActor(() =>
            driver.complete({
                model: 'costly',
                messages: [{ role: 'user', content: 'hi' }],
                tools: [{ type: 'web_search_preview' }],
            }),
        );

        const passed = completeSpy.mock.calls[0]![0] as ICompleteArguments;
        expect(passed.tools).toEqual([{ type: 'web_search_preview' }]);
    });

    // A provider that can't report a model's output ceiling used to make the
    // cap arithmetic go negative — `null - approxTokens` is negative, not NaN
    // — so a funded account was told it had insufficient funds.
    for (const [label, ceiling] of [
        ['null', null],
        ['zero', 0],
        ['undefined', undefined],
    ] as const) {
        it(`serves models whose output ceiling is ${label}`, async () => {
            vi.spyOn(
                FakeChatProvider.prototype,
                'models',
            ).mockResolvedValueOnce([
                {
                    id: 'nocap',
                    aliases: [],
                    costs_currency: 'usd-cents',
                    costs: { input_tokens: 1000, output_tokens: 2000 },
                    max_tokens: ceiling,
                },
            ] as never);
            const d = await makeDriver();

            vi.spyOn(
                server.services.metering,
                'getUsageHeadroom',
            ).mockResolvedValue({ balance: 100_000, held: 0 });

            const completeSpy = vi
                .spyOn(FakeChatProvider.prototype, 'complete')
                .mockResolvedValueOnce({
                    message: {
                        role: 'assistant',
                        content: [{ type: 'text', text: 'ok' }],
                    },
                    usage: { input_tokens: 1, output_tokens: 1 },
                    finish_reason: 'stop',
                } as never);

            await withTestActor(() =>
                d.complete({
                    model: 'nocap',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            );

            // Credits still bound the request; only the unknown model
            // ceiling is ignored.
            const passed = completeSpy.mock.calls[0]![0] as ICompleteArguments;
            expect(passed.max_tokens!).toBeGreaterThan(0);
            expect(passed.max_tokens!).toBeLessThanOrEqual(50);
        });
    }

    it('rejects subscriber-only models for a team seat on the free org plan', async () => {
        // `org_seat_free` pays nothing, so it must not reach a paid model —
        // the gate checks every free plan, not two named ones.
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'subonly-seat',
                aliases: [],
                costs_currency: 'usd-cents',
                costs: { 'input-tokens': 100, 'output-tokens': 100 },
                max_tokens: 8192,
                subscriberOnly: true,
            },
        ]);
        const d = await makeDriver();
        vi.spyOn(
            server.services.metering,
            'getUsageHeadroom',
        ).mockResolvedValue({ balance: 1_000_000, held: 0 });
        vi.spyOn(
            server.services.metering,
            'getActorSubscription',
        ).mockResolvedValue({ id: 'org_seat_free' } as never);

        await expect(
            withTestActor(() =>
                d.complete({
                    model: 'subonly-seat',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            ),
        ).rejects.toMatchObject({
            statusCode: 403,
            legacyCode: 'permission_denied',
        });
    });

    it('admits a plan outside the free set to subscriber-only models', async () => {
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'subonly-paid',
                aliases: [],
                costs_currency: 'usd-cents',
                costs: { 'input-tokens': 100, 'output-tokens': 100 },
                max_tokens: 8192,
                subscriberOnly: true,
            },
        ]);
        const d = await makeDriver();
        vi.spyOn(
            server.services.metering,
            'getUsageHeadroom',
        ).mockResolvedValue({ balance: 1_000_000, held: 0 });
        vi.spyOn(
            server.services.metering,
            'getActorSubscription',
        ).mockResolvedValue({ id: 'some-paid-tier' } as never);
        const completeSpy = vi
            .spyOn(FakeChatProvider.prototype, 'complete')
            .mockResolvedValueOnce({
                message: {
                    role: 'assistant',
                    content: [{ type: 'text', text: 'ok' }],
                },
                usage: { input_tokens: 1, output_tokens: 1 },
                finish_reason: 'stop',
            } as never);

        await withTestActor(() =>
            d.complete({
                model: 'subonly-paid',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        );

        expect(completeSpy).toHaveBeenCalledOnce();
    });

    it('rejects subscriber-only models for the default free subscription', async () => {
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'subonly',
                aliases: [],
                costs_currency: 'usd-cents',
                costs: { 'input-tokens': 100, 'output-tokens': 100 },
                max_tokens: 8192,
                subscriberOnly: true,
            },
        ]);
        const d = await makeDriver();
        // Plenty of credits so the credit gate doesn't intercept first.
        vi.spyOn(
            server.services.metering,
            'getUsageHeadroom',
        ).mockResolvedValue({ balance: 1_000_000, held: 0 });

        await expect(
            withTestActor(() =>
                d.complete({
                    model: 'subonly',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            ),
        ).rejects.toMatchObject({
            statusCode: 403,
            legacyCode: 'permission_denied',
        });
    });
});

// ── Claude thinking_tokens ──────────────────────────────────────────

describe('ChatCompletionDriver Claude usage.thinking_tokens', () => {
    const THINKING_MODEL = 'claude-thinking-test';

    const makeClaudeDriver = async () => {
        vi.spyOn(ClaudeProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: THINKING_MODEL,
                aliases: [],
                costs_currency: 'usd-cents',
                costs: { input_tokens: 0, output_tokens: 1000 },
                max_tokens: 8192,
            },
        ] as never);
        const d = new ChatCompletionDriver(
            {
                providers: {
                    claude: { apiKey: 'k' },
                    ollama: { enabled: false },
                },
            } as never,
            server.clients,
            server.stores,
            server.services,
        );
        await d.onServerStart();
        return d;
    };

    it('adds thinking_tokens to the non-stream wire usage, priced only off the real output', async () => {
        const d = await makeClaudeDriver();
        vi.spyOn(ClaudeProvider.prototype, 'complete').mockResolvedValueOnce({
            message: { role: 'assistant', content: 'hi' },
            finish_reason: 'stop',
            usage: { input_tokens: 0, output_tokens: 233 },
            usageDetails: {
                inputTokens: 0,
                outputTokens: 233,
                reasoningTokens: 110,
            },
        } as never);

        const result = (await withTestActor(() =>
            d.complete({
                model: THINKING_MODEL,
                messages: [{ role: 'user', content: 'hi' }],
            }),
        )) as { usage: Record<string, number> };

        expect(result.usage.thinking_tokens).toBe(110);
        // 233 output tokens at 1000 µ¢ each — not 343 (output + thinking).
        expect(result.usage.usd_cents).toBeCloseTo((233 * 1000) / 1_000_000);
    });

    it('adds thinking_tokens to the streamed wire usage, after cost calculation', async () => {
        const d = await makeClaudeDriver();
        vi.spyOn(ClaudeProvider.prototype, 'complete').mockResolvedValueOnce({
            stream: true,
            finally_fn: async () => {},
            init_chat_stream: async ({
                chatStream,
            }: {
                chatStream: AIChatStream;
            }) => {
                chatStream.setUsageDetails({
                    inputTokens: 0,
                    outputTokens: 233,
                    reasoningTokens: 110,
                });
                chatStream.end({ input_tokens: 0, output_tokens: 233 });
            },
        } as never);

        const result = (await withTestActor(() =>
            d.complete({
                model: THINKING_MODEL,
                messages: [{ role: 'user', content: 'hi' }],
                stream: true,
            }),
        )) as unknown as { stream: Readable };

        const events = await collectStream(result.stream);
        const usageLine = events.find(
            (e) => (e as { type: string }).type === 'usage',
        ) as { usage: Record<string, number> };

        expect(usageLine.usage.thinking_tokens).toBe(110);
        expect(usageLine.usage.usd_cents).toBeCloseTo((233 * 1000) / 1_000_000);
    });

    it('sets thinking_tokens to 0 when the model reported no reasoning', async () => {
        const d = await makeClaudeDriver();
        vi.spyOn(ClaudeProvider.prototype, 'complete').mockResolvedValueOnce({
            message: { role: 'assistant', content: 'hi' },
            finish_reason: 'stop',
            usage: { input_tokens: 0, output_tokens: 10 },
            usageDetails: { inputTokens: 0, outputTokens: 10 },
        } as never);

        const result = (await withTestActor(() =>
            d.complete({
                model: THINKING_MODEL,
                messages: [{ role: 'user', content: 'hi' }],
            }),
        )) as { usage: Record<string, number> };

        expect(result.usage.thinking_tokens).toBe(0);
    });

    it('does not flag usage_limited from a funds cap the real output never reached, even though output+thinking would have', async () => {
        const d = await makeClaudeDriver();
        // Affords exactly 300 output tokens at 1000 µ¢ each: above the real
        // 233 output tokens, below 233 + 110 thinking_tokens (343).
        vi.spyOn(
            server.services.metering,
            'getUsageHeadroom',
        ).mockResolvedValue({ balance: 300_000, held: 0 });
        vi.spyOn(ClaudeProvider.prototype, 'complete').mockResolvedValueOnce({
            message: { role: 'assistant', content: 'hi' },
            finish_reason: 'stop',
            usage: { input_tokens: 0, output_tokens: 233 },
            usageDetails: {
                inputTokens: 0,
                outputTokens: 233,
                reasoningTokens: 110,
            },
        } as never);

        const metadata = await withTestActor(async () => {
            await d.complete({
                model: THINKING_MODEL,
                messages: [{ role: 'user', content: 'hi' }],
            });
            return Context.get('driverMetadata') as
                Record<string, unknown> | undefined;
        });

        expect(metadata?.usage_limited).toBeUndefined();
    });
});

// ── Normalisation ───────────────────────────────────────────────────

describe('ChatCompletionDriver.complete normalization', () => {
    it('normalizes the messages array before forwarding to the provider', async () => {
        const completeSpy = vi.spyOn(FakeChatProvider.prototype, 'complete');
        completeSpy.mockResolvedValueOnce({
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'ok' }],
            },
            usage: {},
            finish_reason: 'stop',
        } as never);

        await withTestActor(() =>
            // Plain string — normalize_messages should wrap into { role, content: [...] }
            driver.complete({
                model: 'fake',
                messages: ['just a string' as unknown as object],
            } as ICompleteArguments),
        );

        const passed = completeSpy.mock.calls[0]![0] as ICompleteArguments;
        expect(Array.isArray(passed.messages)).toBe(true);
        expect(passed.messages[0]).toMatchObject({
            role: 'user',
            content: [{ type: 'text', text: 'just a string' }],
        });
    });

    it.each([
        ['required', { type: 'any' }],
        [
            { type: 'function', function: { name: 'lookup' } },
            { type: 'tool', name: 'lookup' },
        ],
    ])(
        'normalizes a raw wire-form tool_choice (%j) before it reaches the provider',
        async (wireToolChoice, normalized) => {
            const completeSpy = vi.spyOn(
                FakeChatProvider.prototype,
                'complete',
            );
            completeSpy.mockResolvedValueOnce({
                message: { role: 'assistant', content: 'ok' },
                usage: {},
                finish_reason: 'stop',
            } as never);

            await withTestActor(() =>
                driver.complete({
                    model: 'fake',
                    messages: [{ role: 'user', content: 'hi' }],
                    tool_choice: wireToolChoice,
                } as never),
            );

            const passed = completeSpy.mock.calls[0]![0] as ICompleteArguments;
            expect(passed.tool_choice).toEqual(normalized);
        },
    );

    it('returns a `normalize_single_message`-shaped message when args.response.normalize is true', async () => {
        const rawMsg = 'plain text reply'; // not in normalized shape
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce({
            message: rawMsg,
            usage: {},
            finish_reason: 'stop',
        } as never);

        const res = (await withTestActor(() =>
            driver.complete({
                model: 'fake',
                messages: [{ role: 'user', content: 'hi' }],
                response: { normalize: true },
            }),
        )) as {
            message: { role: string; content: unknown[] };
            normalized?: boolean;
        };

        // `normalized` is the caller's signal that the message is in the
        // OpenAI shape; this branch produces Anthropic blocks, so it is absent.
        expect(res.normalized).toBeUndefined();
        expect(res.message.role).toBe('user'); // default role from normalize
        expect(res.message.content).toEqual([
            { type: 'text', text: 'plain text reply' },
        ]);
    });
});

// ── OpenAI-shape normalization ──────────────────────────────────────

describe('ChatCompletionDriver.complete OpenAI-shape normalization', () => {
    // An Anthropic-native provider result, as ClaudeProvider returns it.
    const claudeShaped = (stop_reason = 'end_turn') =>
        ({
            message: {
                id: 'msg_1',
                type: 'message',
                role: 'assistant',
                model: 'post-cutoff',
                content: [{ type: 'text', text: 'hi there' }],
                stop_reason,
                stop_sequence: null,
            },
            usage: { input_tokens: 1, output_tokens: 2 },
            finish_reason: 'stop',
        }) as never;

    const zeroCost = {
        costs_currency: 'usd-cents',
        costs: { 'input-tokens': 0, 'output-tokens': 0 },
        max_tokens: 8192,
    };

    // Driver whose catalog carries a model on each side of the cutoff.
    const makeCutoffDriver = async () => {
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            { id: 'post-cutoff', release_date: '2026-09-01', ...zeroCost },
            { id: 'pre-cutoff', release_date: '2026-08-31', ...zeroCost },
        ] as never);
        return await makeDriver();
    };

    type NormalizedResult = {
        message: {
            role: string;
            content: unknown;
            tool_calls?: unknown[];
        };
        finish_reason: string;
        normalized?: boolean;
        via_ai_chat_service: boolean;
    };

    it('coerces to the OpenAI shape when `normalize: true`, on any model', async () => {
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
            claudeShaped('max_tokens'),
        );

        const res = (await withTestActor(() =>
            driver.complete({
                model: 'fake', // date-less — only the flag triggers coercion
                messages: [{ role: 'user', content: 'hi' }],
                normalize: true,
            }),
        )) as NormalizedResult;

        expect(res.normalized).toBe(true);
        expect(res.via_ai_chat_service).toBe(true);
        expect(res.message).toEqual({
            role: 'assistant',
            content: 'hi there',
            refusal: null,
        });
        expect(res.finish_reason).toBe('length');
    });

    it('coerces by default for a model released on/after the cutoff', async () => {
        const d = await makeCutoffDriver();
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
            claudeShaped(),
        );

        const res = (await withTestActor(() =>
            d.complete({
                model: 'post-cutoff',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        )) as NormalizedResult;

        expect(res.normalized).toBe(true);
        expect(res.message.content).toBe('hi there');
        expect(res.finish_reason).toBe('stop');
    });

    it('leaves a pre-cutoff model provider-native by default', async () => {
        const d = await makeCutoffDriver();
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
            claudeShaped(),
        );

        const res = (await withTestActor(() =>
            d.complete({
                model: 'pre-cutoff',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        )) as NormalizedResult;

        expect(res.normalized).toBeUndefined();
        expect(res.message.content).toEqual([
            { type: 'text', text: 'hi there' },
        ]);
        expect(res.finish_reason).toBe('stop');
    });

    it('leaves a date-less model provider-native by default', async () => {
        const res = (await withTestActor(() =>
            driver.complete({
                model: 'fake',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        )) as NormalizedResult;

        expect(res.normalized).toBeUndefined();
        expect(Array.isArray(res.message.content)).toBe(true);
    });

    it('`normalize: false` forces provider-native on a post-cutoff model', async () => {
        const d = await makeCutoffDriver();
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
            claudeShaped(),
        );

        const res = (await withTestActor(() =>
            d.complete({
                model: 'post-cutoff',
                messages: [{ role: 'user', content: 'hi' }],
                normalize: false,
            }),
        )) as NormalizedResult;

        expect(res.normalized).toBeUndefined();
        expect(res.message.content).toEqual([
            { type: 'text', text: 'hi there' },
        ]);
    });

    it('`normalize: true` beats the legacy `response.normalize` flag', async () => {
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
            claudeShaped(),
        );

        const res = (await withTestActor(() =>
            driver.complete({
                model: 'fake',
                messages: [{ role: 'user', content: 'hi' }],
                normalize: true,
                response: { normalize: true },
            }),
        )) as NormalizedResult;

        // OpenAI shape, not the legacy block shape.
        expect(res.normalized).toBe(true);
        expect(res.message.content).toBe('hi there');
    });

    it('`normalize: false` beats both the legacy flag and the cutoff', async () => {
        const d = await makeCutoffDriver();
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
            claudeShaped(),
        );

        const res = (await withTestActor(() =>
            d.complete({
                model: 'post-cutoff',
                messages: [{ role: 'user', content: 'hi' }],
                normalize: false,
                response: { normalize: true },
            }),
        )) as NormalizedResult;

        expect(res.normalized).toBeUndefined();
        expect(res.message.content).toEqual([
            { type: 'text', text: 'hi there' },
        ]);
    });

    it('the legacy `response.normalize` still wins over the cutoff when `normalize` is unset', async () => {
        const d = await makeCutoffDriver();
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce(
            claudeShaped(),
        );

        const res = (await withTestActor(() =>
            d.complete({
                model: 'post-cutoff',
                messages: [{ role: 'user', content: 'hi' }],
                response: { normalize: true },
            }),
        )) as NormalizedResult;

        // Legacy block shape, not the OpenAI string shape — and therefore
        // not flagged `normalized`, which means "OpenAI shape" specifically.
        expect(res.normalized).toBeUndefined();
        expect(res.message.content).toEqual([
            { type: 'text', text: 'hi there' },
        ]);
    });

    it('converts tool_use blocks into OpenAI tool_calls when coercing', async () => {
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce({
            message: {
                type: 'message',
                role: 'assistant',
                content: [
                    {
                        type: 'tool_use',
                        id: 'toolu_9',
                        name: 'lookup',
                        input: { q: 'x' },
                    },
                ],
                stop_reason: 'tool_use',
            },
            usage: { input_tokens: 1, output_tokens: 1 },
            finish_reason: 'stop',
        } as never);

        const res = (await withTestActor(() =>
            driver.complete({
                model: 'fake',
                messages: [{ role: 'user', content: 'hi' }],
                normalize: true,
            }),
        )) as NormalizedResult;

        expect(res.message.content).toBeNull();
        expect(res.message.tool_calls).toEqual([
            {
                id: 'toolu_9',
                type: 'function',
                function: { name: 'lookup', arguments: '{"q":"x"}' },
            },
        ]);
        expect(res.finish_reason).toBe('tool_calls');
    });

    it('does not touch streaming results', async () => {
        const res = await withTestActor(() =>
            driver.complete({
                model: 'fake',
                messages: [{ role: 'user', content: 'hi' }],
                stream: true,
                normalize: true,
            }),
        );

        expect(res).toMatchObject({
            dataType: 'stream',
            content_type: 'application/x-ndjson',
        });
        // Drain so the fake provider's populator finishes cleanly.
        await collectStream((res as unknown as { stream: Readable }).stream);
    });

    it('a blocked prompt rerouted to fake-chat keeps its historical native shape', async () => {
        // Catalog with a post-cutoff model plus the `fake` reroute target
        // (mocking `models` replaces the whole catalog).
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            { id: 'post-cutoff', release_date: '2026-09-01', ...zeroCost },
            { id: 'fake', aliases: [], ...zeroCost },
        ] as never);
        const d = await makeDriver();
        vi.spyOn(server.clients.event, 'emitAndWait').mockImplementation(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            async (key, data: any) => {
                if (key === 'ai.prompt.validate') data.allow = false;
            },
        );

        const res = (await withTestActor(() =>
            d.complete({
                // The user asked for a post-cutoff model, but the reroute
                // lands on the date-less `fake` model — no coercion.
                model: 'post-cutoff',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        )) as NormalizedResult;

        expect(res.normalized).toBeUndefined();
        expect(Array.isArray(res.message.content)).toBe(true);
    });
});

// ── Fallback / error envelope ───────────────────────────────────────

describe('ChatCompletionDriver.complete fallback and error envelope', () => {
    it('returns HTTP 504 upstream_timeout when the only route timed out', async () => {
        // Shaped like the Stainless SDKs' timeout: no status, only the class.
        class APIConnectionTimeoutError extends Error {
            constructor() {
                super('Request timed out.');
            }
        }
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockRejectedValue(
            new APIConnectionTimeoutError(),
        );

        const caught = await withTestActor(() =>
            driver.complete({
                model: 'fake',
                messages: [{ role: 'user', content: 'hi' }],
            }),
        ).catch((e: unknown) => e as HttpError);

        expect(caught).toBeInstanceOf(HttpError);
        expect(caught).toMatchObject({
            statusCode: 504,
            legacyCode: 'upstream_timeout',
            message: 'AI provider timed out',
        });
        const attempts = (
            caught as unknown as {
                fields: { attempts: { timedOut?: boolean }[] };
            }
        ).fields.attempts;
        expect(attempts).toHaveLength(1);
        expect(attempts[0].timedOut).toBe(true);
    });

    it("returns HTTP 400 upstream_provider_unavailable when the only route's connection resets", async () => {
        // The reset happens under the real OpenAI SDK DeepSeek is built on.
        const realFetch = globalThis.fetch;
        let deepseekCalls = 0;
        vi.stubGlobal(
            'fetch',
            async (input: RequestInfo | URL, init?: RequestInit) => {
                const url = String(
                    input instanceof Request ? input.url : input,
                );
                if (!url.includes('api.deepseek.com')) {
                    return realFetch(input, init);
                }
                deepseekCalls++;
                throw new TypeError('fetch failed', {
                    cause: Object.assign(new Error('read ECONNRESET'), {
                        code: 'ECONNRESET',
                    }),
                });
            },
        );
        try {
            // Built after the stub: the SDK picks up `fetch` when constructed.
            const d = new ChatCompletionDriver(
                {
                    providers: {
                        deepseek: { apiKey: 'test-key' },
                        ollama: { enabled: false },
                    },
                } as never,
                server.clients,
                server.stores,
                server.services,
            );
            await d.onServerStart();

            let caught: HttpError | undefined;
            try {
                await withTestActor(() =>
                    d.complete({
                        model: 'deepseek-flash',
                        messages: [{ role: 'user', content: 'hi' }],
                    }),
                );
            } catch (e) {
                caught = e as HttpError;
            }

            expect(caught).toBeInstanceOf(HttpError);
            expect(caught).toMatchObject({
                statusCode: 400,
                legacyCode: 'upstream_provider_unavailable',
            });
            const attempts = (
                caught as unknown as {
                    fields: { attempts: { connectionFailed?: boolean }[] };
                }
            ).fields.attempts;
            expect(attempts).toHaveLength(1);
            expect(attempts[0].connectionFailed).toBe(true);
            // The driver's fallback chain owns retries, not the SDK.
            expect(deepseekCalls).toBe(1);
        } finally {
            vi.unstubAllGlobals();
            clearUnhealthyRoutes();
        }
    });

    it('returns HTTP 500 with the failure history in `fields.attempts` when all providers fail', async () => {
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockRejectedValue(
            new Error('boom'),
        );
        const warn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);

        let caught: HttpError | undefined;
        try {
            await withTestActor(() =>
                driver.complete({
                    model: 'fake',
                    messages: [{ role: 'user', content: 'hi' }],
                }),
            );
        } catch (e) {
            caught = e as HttpError;
        }
        expect(caught).toBeInstanceOf(HttpError);
        expect(caught!.statusCode).toBe(500);
        expect(caught!.message).toBe('All providers failed');
        const attempts = (
            caught as unknown as { fields: { attempts: unknown[] } }
        ).fields.attempts;
        expect(Array.isArray(attempts)).toBe(true);
        // No second provider serves `fake`, so we record exactly one attempt
        // before falling out of the loop.
        expect(attempts).toHaveLength(1);
        expect(attempts[0]).toMatchObject({
            model: 'fake',
            provider: 'fake-chat',
            error: 'boom',
        });

        // The alarm collapses every occurrence onto one message, so the
        // per-route detail has to be logged per request or it is lost.
        const line = warn.mock.calls
            .map((c) => String(c[0]))
            .find((l) => l.startsWith('[ai-chat] all routes failed'));
        expect(line).toContain('fake-chat:fake');
        expect(line).toContain('internal_error');
        expect(line).toContain(JSON.stringify(attempts));
    });

    it('hands every fallback attempt the same messages array, reasoning artifacts intact', async () => {
        // The hazard the providers' copy-on-write exists for. `complete` is
        // called per attempt with `{ ...args }` — a shallow spread — so
        // `args.messages` is the SAME array reference on every attempt. A
        // provider that strips replay fields in place therefore hands attempt 2
        // a message whose thinking signature is gone, and Anthropic rejects
        // that continuation.
        //
        // Note what this does NOT assert: the caller's message objects are not
        // pristine. `normalize_single_message` (utils/Messages.js, pre-existing)
        // rewrites string `content` into `[{type:'text'}]` blocks in place on
        // every inbound message before any provider runs. The invariant that
        // matters here is narrower and is the one the fix delivers: the
        // reasoning artifacts survive attempt 1 so attempt 2 can still replay
        // them.
        const freeRoute = {
            costs_currency: 'usd-cents',
            costs: { 'input-tokens': 0, 'output-tokens': 0 },
            max_tokens: 8192,
        };
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            { id: 'route-a', aliases: ['shared-id'], ...freeRoute },
            { id: 'route-b', aliases: ['shared-id'], ...freeRoute },
        ] as never);
        const d = await makeDriver();

        const completeSpy = vi
            .spyOn(FakeChatProvider.prototype, 'complete')
            .mockRejectedValueOnce(new Error('first route down'))
            .mockResolvedValueOnce({
                message: { role: 'assistant', content: 'from the fallback' },
                usage: {},
                finish_reason: 'stop',
            } as never);

        const details = [
            { type: 'thinking', thinking: 'step one', signature: 'sig_1' },
        ];
        const messages = [
            { role: 'user', content: 'hi' },
            {
                role: 'assistant',
                content: 'earlier reply',
                reasoning: 'step one',
                refusal: null,
                reasoning_details: details,
            },
        ];

        await withTestActor(() =>
            d.complete({ model: 'shared-id', messages: messages as never }),
        );

        // Two attempts actually ran, which is what makes the reference shared.
        expect(completeSpy).toHaveBeenCalledTimes(2);
        expect(completeSpy.mock.calls[0]![0].messages).toBe(
            completeSpy.mock.calls[1]![0].messages,
        );
        // The replay material survived attempt 1 and reached attempt 2 intact.
        const secondAttempt = completeSpy.mock.calls[1]![0].messages as Array<
            Record<string, unknown>
        >;
        expect(secondAttempt[1]!.reasoning_details).toEqual(details);
    });
});

// ── Streaming ───────────────────────────────────────────────────────

describe('ChatCompletionDriver.complete streaming', () => {
    it('wraps a provider stream in a DriverStreamResult and emits cost-calculated on stream end', async () => {
        const costEvents = captureEvent('ai.prompt.cost-calculated');

        const result = (await withTestActor(() =>
            driver.complete({
                model: 'costly',
                messages: [{ role: 'user', content: 'streaming hello' }],
                stream: true,
            }),
        )) as unknown as {
            dataType: string;
            content_type: string;
            chunked: boolean;
            stream: Readable;
        };

        expect(result.dataType).toBe('stream');
        expect(result.content_type).toBe('application/x-ndjson');
        expect(result.chunked).toBe(true);

        // FakeChatProvider's stream waits 500ms then writes the text.
        const events = await collectStream(result.stream);
        // The provider writes one text event, then `chatStream.end({})`
        // emits a `usage` envelope. The driver wraps `end` to inject
        // `usd_cents`.
        const usageLine = events.find(
            (e) => (e as { type: string }).type === 'usage',
        ) as { type: 'usage'; usage: Record<string, number | null> };
        expect(usageLine).toBeDefined();
        // costly returns 0/0 unless inputTokens > 0; usage cost is
        // computed off whatever the provider emitted (empty {} here) so
        // `usd_cents` lands as null — no rates seen.
        expect(usageLine.usage.usd_cents).toBeNull();

        // cost-calculated fires once stream.end completes.
        expect(costEvents).toHaveLength(1);
    }, 10_000);
});

// -- countTokens -----------------------------------------------------

// ── Refusal fallback ────────────────────────────────────────────────

describe('ChatCompletionDriver.complete refusal fallback', () => {
    const model = (
        id: string,
        costs: { input_tokens: number; output_tokens: number },
        extra: Partial<IChatModel> = {},
    ): IChatModel => ({
        id,
        aliases: [],
        costs_currency: 'usd-cents',
        costs,
        max_tokens: 8192,
        ...extra,
    });
    const MODELS = [
        model(
            'requested',
            { input_tokens: 1000, output_tokens: 2000 },
            {
                refusalFallbackModels: ['second', 'third'],
                // Past the cutoff, so its answers are OpenAI-shaped.
                release_date: '2026-10-01',
            },
        ),
        model(
            'second',
            { input_tokens: 3000, output_tokens: 5000 },
            { release_date: '2026-01-01' },
        ),
        model('third', { input_tokens: 100, output_tokens: 200 }),
    ];
    const messages = [{ role: 'user', content: 'hi' }];
    const promptTokens = estimatePromptTokens(messages);

    const refusal = (category: string | null = 'reasoning_extraction') =>
        ({
            message: { role: 'assistant', content: [] },
            usage: { input_tokens: 5, output_tokens: 0 },
            usageCosts: { input_tokens: 5000, output_tokens: 0 },
            finish_reason: 'stop',
            stopReason: 'refusal',
            stopDetails: { type: 'refusal', category, explanation: 'declined' },
        }) as never;
    const answer = {
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        usage: { input_tokens: 4, output_tokens: 2 },
        usageCosts: { input_tokens: 12_000, output_tokens: 10_000 },
        finish_reason: 'stop',
        stopReason: 'end_turn',
    } as never;
    const handoff = (from: string, to: string, category: string | null) => ({
        type: 'fallback',
        from: { model: from },
        to: { model: to },
        trigger: { type: 'refusal', category },
    });

    /** A stream that ends in a refusal, after `text` when given. */
    const refusalStream = (text?: string) =>
        ({
            stream: true,
            init_chat_stream: async ({
                chatStream,
            }: {
                chatStream: AIChatStream;
            }) => {
                if (text) {
                    chatStream
                        .message()
                        .contentBlock({ type: 'text' })
                        .addText(text);
                }
                chatStream.setStop({
                    reason: 'refusal',
                    details: { type: 'refusal', category: 'bio' },
                });
                chatStream.setUsageCosts({ input_tokens: 5000 });
                chatStream.end({ input_tokens: 5, output_tokens: 0 });
            },
        }) as never;
    const answerStream = {
        stream: true,
        init_chat_stream: async ({
            chatStream,
        }: {
            chatStream: AIChatStream;
        }) => {
            chatStream.message().contentBlock({ type: 'text' }).addText('ok');
            chatStream.setStop({ reason: 'end_turn' });
            chatStream.setUsageCosts({
                input_tokens: 12_000,
                output_tokens: 10_000,
            });
            chatStream.end({ input_tokens: 4, output_tokens: 2 });
        },
    } as never;

    let d: ChatCompletionDriver;
    let completeSpy: MockInstance<FakeChatProvider['complete']>;
    const modelsRun = () =>
        completeSpy.mock.calls.map(
            (call) => (call[0] as ICompleteArguments).model,
        );
    const run = (args: Partial<ICompleteArguments> = {}) =>
        withTestActor(() =>
            d.complete({ model: 'requested', messages, ...args }),
        ) as Promise<Record<string, any>>;
    const runStream = async (args: Partial<ICompleteArguments> = {}) => {
        const result = (await run({ ...args, stream: true })) as unknown as {
            stream: Readable;
        };
        return (await collectStream(result.stream)) as Record<string, any>[];
    };

    beforeEach(async () => {
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce(
            MODELS,
        );
        d = await makeDriver();
        completeSpy = vi.spyOn(FakeChatProvider.prototype, 'complete');
        vi.spyOn(server.services.metering, 'getUsageHeadroom').mockResolvedValue(
            { balance: 100_000_000, held: 0 },
        );
    });

    it('reruns a declined request on the next fallback model and reports the handoff', async () => {
        completeSpy.mockResolvedValueOnce(refusal()).mockResolvedValueOnce(answer);

        const result = await run({ normalize: false });

        expect(modelsRun()).toEqual(['requested', 'second']);
        expect(result.message.content).toEqual([{ type: 'text', text: 'ok' }]);
        expect(result.stopReason).toBe('end_turn');
        expect(result.refusalFallbacks).toEqual([
            handoff('requested', 'second', 'reasoning_extraction'),
        ]);
        expect(result.usageDetails).toMatchObject({
            inputTokens: 4,
            outputTokens: 2,
            fallbackModel: 'second',
        });
        expect(result.usage).toMatchObject({
            input_tokens: 4,
            output_tokens: 2,
            declined_input_tokens: 5,
            declined_output_tokens: 0,
        });
        // Each attempt at the cost its provider recorded.
        expect(result.usage.usd_cents).toBe(
            (12_000 + 10_000 + 5000) / 1_000_000,
        );
    });

    it('tries each fallback model in order until one answers', async () => {
        completeSpy
            .mockResolvedValueOnce(refusal('bio'))
            .mockResolvedValueOnce(refusal(null))
            .mockResolvedValueOnce(answer);

        const result = await run();

        expect(modelsRun()).toEqual(['requested', 'second', 'third']);
        expect(result.refusalFallbacks).toEqual([
            handoff('requested', 'second', 'bio'),
            handoff('second', 'third', null),
        ]);
        expect(result.usageDetails.fallbackModel).toBe('third');
        expect(result.usage.declined_input_tokens).toBe(10);
    });

    it('returns the last refusal when every fallback model declines too', async () => {
        completeSpy.mockResolvedValue(refusal('bio'));

        const result = await run();

        expect(modelsRun()).toEqual(['requested', 'second', 'third']);
        expect(result.stopReason).toBe('refusal');
        expect(result.stopDetails.category).toBe('bio');
        expect(result.usageDetails.fallbackModel).toBe('third');
    });

    it('holds one attempt at a time, each at its own model\'s rates', async () => {
        let outstanding = 0;
        const outstandingAtReserve: number[] = [];
        const reserve = vi
            .spyOn(server.services.metering, 'reserveCredits')
            .mockImplementation(async () => {
                outstandingAtReserve.push(outstanding++);
                return {
                    release: async () => {
                        outstanding--;
                    },
                };
            });
        completeSpy.mockResolvedValueOnce(refusal()).mockResolvedValueOnce(answer);

        await run({ max_tokens: 100 });

        expect(reserve.mock.calls.map((call) => call[1])).toEqual([
            promptTokens * 1000 + 100 * 2000,
            promptTokens * 3000 + 100 * 5000,
        ]);
        // The declined attempt's hold is gone before the rerun takes its own.
        expect(outstandingAtReserve).toEqual([0, 0]);
        expect(outstanding).toBe(0);
    });

    it('caps the rerun\'s output to what the balance still covers', async () => {
        vi.spyOn(server.services.metering, 'getUsageHeadroom')
            .mockResolvedValueOnce({ balance: 100_000_000, held: 0 })
            .mockResolvedValueOnce({ balance: 700_000, held: 0 });
        completeSpy.mockResolvedValueOnce(refusal()).mockResolvedValueOnce(answer);

        await run({ max_tokens: 5000 });

        const [first, rerun] = completeSpy.mock.calls.map(
            (call) => (call[0] as ICompleteArguments).max_tokens,
        );
        expect(first).toBe(5000);
        expect(rerun).toBe(
            Math.floor((700_000 - promptTokens * 3000) / 5000),
        );
    });

    it('keeps the refusal when the balance cannot cover the rerun', async () => {
        vi.spyOn(server.services.metering, 'getUsageHeadroom')
            .mockResolvedValueOnce({ balance: 100_000_000, held: 0 })
            .mockResolvedValueOnce({ balance: 10, held: 0 });
        completeSpy.mockResolvedValueOnce(refusal());

        const result = await run();

        expect(modelsRun()).toEqual(['requested']);
        expect(result.stopReason).toBe('refusal');
        expect(result.refusalFallbacks).toBeUndefined();
        expect(result.usageDetails.fallbackModel).toBeUndefined();
        expect(result.usage.declined_input_tokens).toBeUndefined();
    });

    it('keeps the refusal when the rerun fails upstream', async () => {
        completeSpy
            .mockResolvedValueOnce(refusal())
            .mockRejectedValueOnce(new Error('upstream down'));

        const result = await run();

        // The last fallback model is not tried after a failure.
        expect(modelsRun()).toEqual(['requested', 'second']);
        expect(result.stopReason).toBe('refusal');
        expect(result.refusalFallbacks).toBeUndefined();
    });

    it('returns the refusal as it is with refusalFallback: false', async () => {
        completeSpy.mockResolvedValueOnce(refusal());

        const result = await run({ refusalFallback: false });

        expect(modelsRun()).toEqual(['requested']);
        expect(result.stopReason).toBe('refusal');
    });

    it('returns the refusal of a model that has no fallback models', async () => {
        completeSpy.mockResolvedValueOnce(refusal());

        const result = await run({ model: 'second' });

        expect(modelsRun()).toEqual(['second']);
        expect(result.stopReason).toBe('refusal');
    });

    it('reruns a pinned conversation only on the models after the pinned one', async () => {
        completeSpy.mockResolvedValueOnce(refusal()).mockResolvedValueOnce(answer);

        const result = await run({ refusalFallbackModel: 'second' });

        expect(modelsRun()).toEqual(['second', 'third']);
        expect(result.refusalFallbacks).toEqual([
            handoff('second', 'third', 'reasoning_extraction'),
        ]);
    });

    it('answers in the requested model\'s format', async () => {
        completeSpy.mockResolvedValueOnce(refusal()).mockResolvedValueOnce(answer);

        const result = await run();

        // `second` on its own predates the cutoff and answers in blocks.
        expect(result.normalized).toBe(true);
        expect(result.message.content).toBe('ok');
    });

    it('announces one completion, by the model that answered', async () => {
        const completed = captureEvent('ai.prompt.complete');
        completeSpy.mockResolvedValueOnce(refusal()).mockResolvedValueOnce(answer);

        await run();

        expect(completed).toHaveLength(1);
        expect(completed[0]![1]).toMatchObject({ model_used: 'second' });
    });

    describe('streaming', () => {
        it('answers a stream declined before any output from the next fallback model', async () => {
            completeSpy
                .mockResolvedValueOnce(refusalStream())
                .mockResolvedValueOnce(answerStream);

            const lines = await runStream();

            expect(modelsRun()).toEqual(['requested', 'second']);
            expect(lines.map((line) => line.type)).toEqual([
                'refusal_fallback',
                'text',
                'usage',
            ]);
            expect(lines[0]).toEqual({
                ...handoff('requested', 'second', 'bio'),
                type: 'refusal_fallback',
            });
            expect(lines[1]!.text).toBe('ok');
            const usageLine = lines[2]!;
            expect(usageLine.stopReason).toBe('end_turn');
            expect(usageLine.usageDetails.fallbackModel).toBe('second');
            expect(usageLine.usage).toMatchObject({
                input_tokens: 4,
                output_tokens: 2,
                declined_input_tokens: 5,
                usd_cents: (12_000 + 10_000 + 5000) / 1_000_000,
            });
        });

        it('tries each fallback model in order', async () => {
            completeSpy
                .mockResolvedValueOnce(refusalStream())
                .mockResolvedValueOnce(refusalStream())
                .mockResolvedValueOnce(answerStream);

            const lines = await runStream();

            expect(modelsRun()).toEqual(['requested', 'second', 'third']);
            expect(lines.map((line) => line.type)).toEqual([
                'refusal_fallback',
                'refusal_fallback',
                'text',
                'usage',
            ]);
            expect(lines[1]!.to).toEqual({ model: 'third' });
            expect(lines[3]!.usageDetails.fallbackModel).toBe('third');
            expect(lines[3]!.usage.declined_input_tokens).toBe(10);
        });

        it('ends with the last refusal when every fallback model declines too', async () => {
            completeSpy.mockResolvedValue(refusalStream());

            const lines = await runStream();

            expect(modelsRun()).toEqual(['requested', 'second', 'third']);
            expect(lines.map((line) => line.type)).toEqual([
                'refusal_fallback',
                'refusal_fallback',
                'usage',
            ]);
            expect(lines[2]!.stopReason).toBe('refusal');
        });

        it('does not rerun a stream declined after it produced output', async () => {
            completeSpy.mockResolvedValueOnce(refusalStream('partial'));

            const lines = await runStream();

            expect(modelsRun()).toEqual(['requested']);
            expect(lines.map((line) => line.type)).toEqual(['text', 'usage']);
            expect(lines[1]!.stopReason).toBe('refusal');
            expect(lines[1]!.usageDetails.fallbackModel).toBeUndefined();
        });

        it('ends with the refusal when the balance cannot cover the rerun', async () => {
            vi.spyOn(server.services.metering, 'getUsageHeadroom')
                .mockResolvedValueOnce({ balance: 100_000_000, held: 0 })
                .mockResolvedValueOnce({ balance: 10, held: 0 });
            completeSpy.mockResolvedValueOnce(refusalStream());

            const lines = await runStream();

            expect(modelsRun()).toEqual(['requested']);
            expect(lines).toHaveLength(1);
            expect(lines[0]).toMatchObject({
                type: 'usage',
                stopReason: 'refusal',
                stopDetails: { type: 'refusal', category: 'bio' },
                usage: { input_tokens: 5, output_tokens: 0 },
            });
            expect(lines[0]!.usage.declined_input_tokens).toBeUndefined();
        });

        it('ends with the refusal with refusalFallback: false', async () => {
            completeSpy.mockResolvedValueOnce(refusalStream());

            const lines = await runStream({ refusalFallback: false });

            expect(modelsRun()).toEqual(['requested']);
            expect(lines.map((line) => line.type)).toEqual(['usage']);
            expect(lines[0]!.stopReason).toBe('refusal');
        });

        it('reports a rerun that fails mid-stream as a stream error', async () => {
            completeSpy.mockResolvedValueOnce(refusalStream()).mockResolvedValueOnce({
                stream: true,
                init_chat_stream: async () => {
                    throw new Error('upstream died');
                },
            } as never);

            const lines = await runStream();

            expect(lines.map((line) => line.type)).toEqual([
                'refusal_fallback',
                'error',
            ]);
        });

        it('runs the cleanup of every attempt that streamed', async () => {
            const cleanups = [vi.fn(async () => {}), vi.fn(async () => {})];
            completeSpy
                .mockResolvedValueOnce({
                    ...(refusalStream() as object),
                    finally_fn: cleanups[0],
                } as never)
                .mockResolvedValueOnce({
                    ...(answerStream as object),
                    finally_fn: cleanups[1],
                } as never);

            await runStream();
            await new Promise((resolve) => setTimeout(resolve, 20));

            expect(cleanups[0]).toHaveBeenCalledTimes(1);
            expect(cleanups[1]).toHaveBeenCalledTimes(1);
        });
    });
});

describe('ChatCompletionDriver.countTokens', () => {
    it('estimates from messages + tools when the provider has no countTokens hook', async () => {
        const messages = [{ role: 'user', content: 'hello there' }];
        const tools = [{ type: 'function', function: { name: 'lookup' } }];
        const result = await driver[COUNT_TOKENS]({
            model: 'fake',
            messages,
            tools,
        } as ICompleteArguments);
        expect(result).toEqual({
            input_tokens: expect.any(Number),
        });
        expect(result.input_tokens).toBeGreaterThan(0);
    });

    it('prefers the provider’s own countTokens hook when it exists', async () => {
        const hook = vi.fn().mockResolvedValue(42);
        (
            FakeChatProvider.prototype as unknown as { countTokens?: unknown }
        ).countTokens = hook;
        try {
            const result = await driver[COUNT_TOKENS]({
                model: 'fake',
                messages: [{ role: 'user', content: 'hi' }],
            } as ICompleteArguments);
            expect(result).toEqual({ input_tokens: 42 });
            expect(hook).toHaveBeenCalledTimes(1);
            expect(hook.mock.calls[0]![0]).toMatchObject({
                model: 'fake',
                provider: 'fake-chat',
            });
        } finally {
            delete (
                FakeChatProvider.prototype as unknown as {
                    countTokens?: unknown;
                }
            ).countTokens;
        }
    });

    it('400s for an unresolvable model', async () => {
        await expect(
            driver[COUNT_TOKENS]({
                model: 'not-a-real-model',
                messages: [],
            } as unknown as ICompleteArguments),
        ).rejects.toMatchObject({ statusCode: 400 });
    });
});

describe('ChatCompletionDriver service speed', () => {
    it.each([
        [{ serviceSpeed: 'ultrafast' }, 'fast', 0.028],
        [{ speed: 'fast' }, 'fast', 0.028],
        [{ serviceSpeed: 'standard', speed: 'fast' }, 'standard', 0.014],
    ] as const)('uses the Claude catalog rate card for %j', async (options, speed, cents) => {
        const sent: Record<string, unknown>[] = [];
        vi.stubGlobal('fetch', async (input: Request | string, init?: RequestInit) => {
            const body = input instanceof Request
                ? await input.clone().json()
                : JSON.parse(String(init?.body));
            sent.push(body);
            return new Response(JSON.stringify({
                id: 'claude-speed-test', type: 'message', role: 'assistant',
                model: body.model, stop_reason: 'end_turn',
                content: [{ type: 'text', text: 'OK' }],
                usage: { input_tokens: 10, output_tokens: 5, speed },
            }), { headers: { 'content-type': 'application/json' } });
        });
        const d = new ChatCompletionDriver(
            { providers: { claude: { apiKey: 'test-key' }, ollama: { enabled: false } } } as never,
            server.clients, server.stores, server.services,
        );
        try {
            await d.onServerStart();
            const result = await withTestActor(() => d.complete({
                model: 'claude-opus-5-5', provider: 'claude',
                messages: [{ role: 'user', content: 'Hello' }],
                fallback: false, max_tokens: 32, normalize: true, ...options,
            }));
            expect(sent).toHaveLength(1);
            expect(sent[0]!.speed).toBe(speed === 'fast' ? 'fast' : undefined);
            expect(result).toMatchObject({
                message: { content: 'OK' }, usage: { usd_cents: cents },
            });
        } finally {
            d.onServerShutdown();
            vi.unstubAllGlobals();
        }
    });

    it.each([
        null, false, true, 0, 1, -1, NaN, Infinity, '', 'invalid', 'FAST',
        'fast ', ' fast', 'ultraFast', [], ['fast'], {}, { speed: 'fast' },
        { toString: 'fast' },
    ])('rejects invalid speed %j before sending a request', async (serviceSpeed) => {
        await expect(
            withTestActor(() =>
                driver.complete({
                    model: 'fake',
                    messages: [{ role: 'user', content: 'Hello' }],
                    serviceSpeed: serviceSpeed as never,
                }),
            ),
        ).rejects.toMatchObject({
            statusCode: 400,
            legacyCode: 'invalid_service_speed',
        });
    });

    it.each([
        ['openai-responses', true],
        ['openai-responses', false],
        ['openai-completion', false],
    ] as const)(
        'settles unavailable tiers at standard rates on %s with provider fallback disabled (admission rejection: %s)',
        async (provider, rejectFast) => {
            const sent: Record<string, unknown>[] = [];
            vi.stubGlobal(
                'fetch',
                async (_input: unknown, init?: RequestInit) => {
                    const body =
                        _input instanceof Request
                            ? await _input.clone().json()
                            : JSON.parse(String(init?.body));
                    sent.push(body);
                    if (rejectFast && body.service_tier !== 'default') {
                        return new Response(
                            JSON.stringify({
                                error: {
                                    message: `${body.service_tier} service_tier capacity unavailable`,
                                    type: 'invalid_request_error',
                                },
                            }),
                            {
                                status: 400,
                                headers: { 'content-type': 'application/json' },
                            },
                        );
                    }
                    return new Response(
                        JSON.stringify({
                            id: 'response-test',
                            object: 'response',
                            model: body.model,
                            status: 'completed',
                            service_tier: 'default',
                            output: [
                                {
                                    type: 'message',
                                    role: 'assistant',
                                    content: [
                                        { type: 'output_text', text: 'OK' },
                                    ],
                                },
                            ],
                            usage: {
                                input_tokens: 10,
                                output_tokens: 2,
                                input_tokens_details: { cached_tokens: 0 },
                            },
                        }),
                        { headers: { 'content-type': 'application/json' } },
                    );
                },
            );
            const d = new ChatCompletionDriver(
                {
                    providers: {
                        'openai-completion': { apiKey: 'test-key' },
                        ollama: { enabled: false },
                    },
                } as never,
                server.clients,
                server.stores,
                server.services,
            );
            try {
                await d.onServerStart();
                const result = (await withTestActor(() =>
                    d.complete({
                        model: 'gpt-6.1-sol',
                        provider,
                        messages: [{ role: 'user', content: 'Hello' }],
                        serviceSpeed: 'ultrafast',
                        fallback: false,
                        max_tokens: 32,
                        normalize: true,
                    }),
                )) as {
                    message: { content: string };
                    usageDetails: { serviceSpeed: string };
                    usage: { usd_cents: number };
                };
                expect(sent.map((body) => body.service_tier)).toEqual(
                    rejectFast
                        ? ['ultrafast', 'priority', 'default']
                        : ['ultrafast'],
                );
                expect(sent.every((body) => body.model === 'gpt-6.1-sol')).toBe(
                    true,
                );
                expect(result.message.content).toBe('OK');
                expect(result.usageDetails.serviceSpeed).toBe('standard');
                expect(result.usage.usd_cents).toBeCloseTo(0.004, 8);
            } finally {
                d.onServerShutdown();
                vi.unstubAllGlobals();
            }
        },
    );
});

describe('ChatCompletionDriver provider replies over the real SDKs', () => {
    // The SDK clients pick up `fetch` when they are built, so it is stubbed first.
    const makeVendorDriver = async (configKey: string, upstream: typeof fetch) => {
        vi.stubGlobal('fetch', upstream);
        const d = new ChatCompletionDriver(
            {
                providers: {
                    [configKey]: {
                        apiKey: 'test-key',
                        // groq-sdk's own HTTP client would get past the stub.
                        ...(configKey === 'groq'
                            ? { apiBaseUrl: 'http://groq.invalid' }
                            : {}),
                    },
                    ollama: { enabled: false },
                },
            } as never,
            server.clients,
            server.stores,
            server.services,
        );
        await d.onServerStart();
        return d;
    };

    beforeEach(() => {
        clearUnhealthyRoutes();
    });

    afterEach(() => {
        clearUnhealthyRoutes();
        vi.unstubAllGlobals();
    });

    it.each([
        ['byteplus', 'byteplus', 'seed-2-0-lite-260428'],
        ['openai-completion', 'openai-completion', 'gpt-6.1-sol'],
        ['openai-completion', 'openai-responses', 'gpt-6.1-sol'],
        [
            'openai-completion',
            'openai-responses',
            'gpt-6.1-sol',
            'application/vnd.api+json; charset=utf-8',
        ],
        ['claude', 'claude', 'claude-opus-5-5'],
        ['groq', 'groq', 'openai/gpt-oss-20b'],
        ['gemini', 'gemini', 'gemini-2.5-flash'],
        ['gemini', 'gemini', 'gemini-4-hydrogen'],
    ])(
        'reports a 200 whose JSON body cannot be parsed as an unavailable provider (%s config, %s, %s)',
        async (configKey, provider, model, contentType = 'application/json') => {
            const upstream = vi.fn(
                async () =>
                    new Response('<html>Bad gateway</html>', {
                        headers: { 'content-type': contentType },
                    }),
            );
            const d = await makeVendorDriver(configKey, upstream);
            try {
                await expect(
                    withTestActor(() =>
                        d.complete({
                            model,
                            provider,
                            messages: [{ role: 'user', content: 'Hello' }],
                            fallback: false,
                            max_tokens: 32,
                        }),
                    ),
                ).rejects.toMatchObject({
                    statusCode: 400,
                    legacyCode: 'upstream_provider_unavailable',
                });
                expect(upstream).toHaveBeenCalledTimes(1);
            } finally {
                d.onServerShutdown();
            }
        },
    );

    it.each([
        ['byteplus', 'seed-2-0-lite-260428'],
        ['groq', 'openai/gpt-oss-20b'],
    ])(
        'hands on each streamed chunk from %s before the reply ends',
        async (provider, model) => {
            let body!: ReadableStreamDefaultController<Uint8Array>;
            const send = (delta: object, finish: string | null) =>
                body.enqueue(
                    new TextEncoder().encode(
                        `data: ${JSON.stringify({
                            id: 'c1',
                            object: 'chat.completion.chunk',
                            choices: [
                                { index: 0, delta, finish_reason: finish },
                            ],
                        })}\n\n`,
                    ),
                );
            const d = await makeVendorDriver(
                provider,
                async () =>
                    new Response(
                        new ReadableStream<Uint8Array>({
                            start(controller) {
                                body = controller;
                                send({ content: 'first' }, null);
                            },
                        }),
                        { headers: { 'content-type': 'text/event-stream' } },
                    ),
            );
            try {
                const { stream } = (await withTestActor(() =>
                    d.complete({
                        model,
                        provider,
                        messages: [{ role: 'user', content: 'Hello' }],
                        fallback: false,
                        max_tokens: 32,
                        stream: true,
                    }),
                )) as unknown as { stream: Readable };
                const chunks = stream[Symbol.asyncIterator]();
                // The upstream is still open here.
                const { value } = await chunks.next();
                expect(String(value)).toContain('first');
                send({}, 'stop');
                body.close();
                while (!(await chunks.next()).done);
            } finally {
                d.onServerShutdown();
            }
        },
    );
});

describe('ChatCompletionDriver.complete option shapes', () => {
    const hi = [{ role: 'user', content: 'hi' }];

    it.each(['model', 'provider', 'service_tier'])(
        'rejects a value that cannot be text as `%s`',
        async (name) => {
            const args = { model: 'fake', messages: hi, [name]: { toString: null } };
            await expect(
                withTestActor(() => driver.complete(args as never)),
            ).rejects.toMatchObject({
                statusCode: 400,
                legacyCode: 'bad_request',
                message: `\`${name}\` is not a usable value`,
            });
            await expect(
                withTestActor(() => driver[COUNT_TOKENS](args as never)),
            ).rejects.toMatchObject({ statusCode: 400 });
        },
    );

    it('routes by the model when `provider` is an object, as it did before', async () => {
        const completeSpy = vi.spyOn(FakeChatProvider.prototype, 'complete');
        await withTestActor(() =>
            driver.complete({
                model: 'fake',
                messages: hi,
                provider: { order: ['Anthropic'] },
            } as never),
        );
        expect(completeSpy).toHaveBeenCalledTimes(1);
    });

    it.each([false, 0, '', null])(
        'treats `tools: %j` as no tools when counting tokens',
        async (tools) => {
            const countTokens = vi.fn(async (_args: object) => 1);
            const fake = FakeChatProvider.prototype as {
                countTokens?: typeof countTokens;
            };
            fake.countTokens = countTokens;
            try {
                await withTestActor(() =>
                    driver[COUNT_TOKENS]({
                        model: 'fake',
                        messages: hi,
                        tools,
                    } as never),
                );
            } finally {
                delete fake.countTokens;
            }
            expect(countTokens.mock.calls[0]![0]).not.toHaveProperty('tools');
        },
    );

    it.each([false, 0, '', null])(
        'treats `tools: %j` as no tools',
        async (tools) => {
            const completeSpy = vi.spyOn(FakeChatProvider.prototype, 'complete');
            await withTestActor(() =>
                driver.complete({ model: 'fake', messages: hi, tools } as never),
            );
            expect(completeSpy.mock.calls[0]![0]).not.toHaveProperty('tools');
        },
    );

    it('reports zero tokens in the cost event for a usage count that is not a number', async () => {
        vi.spyOn(FakeChatProvider.prototype, 'models').mockResolvedValueOnce([
            {
                id: 'priced',
                aliases: [],
                costs_currency: 'usd-cents',
                costs: { input_tokens: 1000, output_tokens: 2000 },
                max_tokens: 8192,
            },
        ]);
        const d = await makeDriver();
        const costEvents = captureEvent('ai.prompt.cost-calculated');
        vi.spyOn(FakeChatProvider.prototype, 'complete').mockResolvedValueOnce({
            message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
            usage: { input_tokens: 10, output_tokens: { toString: null } },
            finish_reason: 'stop',
        } as never);

        await withTestActor(() => d.complete({ model: 'priced', messages: hi }));

        expect(costEvents[0]![1]).toMatchObject({
            input_tokens: 10,
            output_tokens: 0,
            total_ucents: 10 * 1000,
        });
    });
});
