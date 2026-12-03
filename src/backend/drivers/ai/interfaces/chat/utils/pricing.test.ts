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

import { describe, expect, it } from 'vitest';
import type { IChatModel } from '../types.js';
import {
    buildCostsOverride,
    costsForRequest,
    isFreeModel,
    isOutputCostKey,
    listedCosts,
    longContextMultipliers,
    priceTrackedUsage,
    scheduledChangeTimes,
    trackedInputTokens,
    trackedOutputTokens,
    usageCost,
    usageDetailsFromUsage,
    usdPerMToken,
} from './pricing.js';

const model = (costs: Record<string, number>): IChatModel =>
    ({
        id: 'test-model',
        costs_currency: 'usd-cents',
        input_cost_key: 'prompt_tokens',
        output_cost_key: 'completion_tokens',
        costs,
        max_tokens: 1024,
    }) as IChatModel;

describe('usdPerMToken', () => {
    it('always emits a cached_tokens row, defaulting to zero', () => {
        expect(usdPerMToken(1, 2)).toEqual({
            tokens: 1_000_000,
            prompt_tokens: 100,
            completion_tokens: 200,
            cached_tokens: 0,
        });
        expect(usdPerMToken(1, 2, 0.5).cached_tokens).toBe(50);
    });
});

describe('isFreeModel', () => {
    it('treats a table of nothing but zeroes as free', () => {
        expect(
            isFreeModel(
                model({
                    tokens: 1_000_000,
                    prompt_tokens: 0,
                    completion_tokens: 0,
                }),
            ),
        ).toBe(true);
    });

    it('treats a model priced on any axis as paid', () => {
        expect(
            isFreeModel(model({ prompt_tokens: 0, completion_tokens: 200 })),
        ).toBe(false);
        expect(isFreeModel(model({ request: 1 }))).toBe(false);
    });

    it('treats a model with no cost data as unknown, not free', () => {
        expect(isFreeModel(model({}))).toBe(false);
        expect(isFreeModel(model({ tokens: 1_000_000 }))).toBe(false);
    });
});

describe('buildCostsOverride', () => {
    it('multiplies each usage key by its own declared rate', () => {
        const overrides = buildCostsOverride(
            { prompt_tokens: 90, completion_tokens: 50, cached_tokens: 10 },
            model({ prompt_tokens: 110, completion_tokens: 440, cached_tokens: 55 }),
        );

        expect(overrides).toEqual({
            prompt_tokens: 90 * 110,
            completion_tokens: 50 * 440,
            cached_tokens: 10 * 55,
        });
    });

    it('prices an undeclared key at the input rate rather than giving it away', () => {
        // A model whose catalogue entry omits cached_tokens: the cached count
        // has already been subtracted out of prompt_tokens, so pricing it at
        // zero bills it nowhere at all.
        const overrides = buildCostsOverride(
            { prompt_tokens: 173, completion_tokens: 12, cached_tokens: 2816 },
            model({ prompt_tokens: 110, completion_tokens: 440 }),
        );

        expect(overrides.cached_tokens).toBe(2816 * 110);
        expect(overrides.cached_tokens).toBeGreaterThan(0);
    });

    it('prices an undeclared output-denominated key at the output rate', () => {
        const overrides = buildCostsOverride(
            { prompt_tokens: 10, completion_tokens: 20, thinking_tokens: 30 },
            model({ prompt_tokens: 8, completion_tokens: 30 }),
        );

        expect(overrides.thinking_tokens).toBe(30 * 30);
    });

    it('honours an explicitly declared zero rate', () => {
        // An explicit zero is a pricing decision — usually "already billed
        // inside another row" — and must not be overridden by the fallback.
        const overrides = buildCostsOverride(
            { prompt_tokens: 10, cached_tokens: 99 },
            model({ prompt_tokens: 8, completion_tokens: 30, cached_tokens: 0 }),
        );

        expect(overrides.cached_tokens).toBe(0);
    });

    it('leaves missing prices unknown when the model prices nothing at all', () => {
        const overrides = buildCostsOverride(
            { prompt_tokens: 10, cached_tokens: 5 },
            model({}),
        );

        expect(overrides).toEqual({});
    });

    it('skips the tokens scale descriptor', () => {
        const overrides = buildCostsOverride(
            { prompt_tokens: 10, tokens: 1_000_000 },
            model({ prompt_tokens: 8, completion_tokens: 30 }),
        );

        expect(overrides).toEqual({ prompt_tokens: 80 });
    });

    it('never emits a non-finite value for a model with a broken cost table', () => {
        const overrides = buildCostsOverride(
            { prompt_tokens: 10, completion_tokens: 20, cached_tokens: 30 },
            model({
                prompt_tokens: Number.NaN,
                completion_tokens: Number.POSITIVE_INFINITY,
            }),
        );

        for (const value of Object.values(overrides)) {
            expect(Number.isFinite(value)).toBe(true);
        }
    });

    it('resolves rates through the model default keys when none are declared', () => {
        const overrides = buildCostsOverride(
            { input_tokens: 10, output_tokens: 20, cached_tokens: 5 },
            {
                id: 'defaults',
                costs_currency: 'usd-cents',
                costs: { input_tokens: 3, output_tokens: 9 },
                max_tokens: 1024,
            } as IChatModel,
        );

        expect(overrides).toEqual({
            input_tokens: 30,
            output_tokens: 180,
            cached_tokens: 15,
        });
    });
});

describe('priceTrackedUsage unpriced keys', () => {
    const rates = model({ prompt_tokens: 110, completion_tokens: 440 });
    const unpricedUsageKeys = (
        usage: Record<string, number>,
        priced: IChatModel,
    ) => priceTrackedUsage(usage, priced).unpriced;

    it('reports a key billed at the input rate because the model has no rate for it', () => {
        expect(
            unpricedUsageKeys(
                { prompt_tokens: 173, completion_tokens: 12, cached_tokens: 2816 },
                rates,
            ),
        ).toEqual([{ key: 'cached_tokens', fallsBackTo: 'input' }]);
    });

    it('reports an output-denominated key billed at the output rate', () => {
        expect(
            unpricedUsageKeys({ fast_output_tokens: 30 }, rates),
        ).toEqual([{ key: 'fast_output_tokens', fallsBackTo: 'output' }]);
    });

    it('reports a per-call count billed at a per-token rate', () => {
        expect(
            unpricedUsageKeys({ prompt_tokens: 10, web_fetch_requests: 1 }, rates),
        ).toEqual([{ key: 'web_fetch_requests', fallsBackTo: 'input' }]);
    });

    it('does not report keys the model prices, including at an explicit zero', () => {
        expect(
            unpricedUsageKeys(
                { prompt_tokens: 10, completion_tokens: 5, cached_tokens: 99 },
                model({ prompt_tokens: 8, completion_tokens: 30, cached_tokens: 0 }),
            ),
        ).toEqual([]);
    });

    it('does not report the standard input and output names under another key', () => {
        // A model priced under `input`/`output` that is sent `prompt_tokens`:
        // the base rate is that key's own rate by definition.
        const gateway = {
            ...model({ input: 20, output: 80 }),
            input_cost_key: 'input',
            output_cost_key: 'output',
        } as IChatModel;
        expect(
            unpricedUsageKeys(
                {
                    prompt_tokens: 10,
                    input_tokens: 1,
                    completion_tokens: 5,
                    output_tokens: 1,
                    thinking_tokens: 3,
                },
                gateway,
            ),
        ).toEqual([]);
    });

    it('does not report a zero count, an unpriced request fee, or a model with no rates', () => {
        expect(
            unpricedUsageKeys({ prompt_tokens: 10, cached_tokens: 0, request: 1 }, rates),
        ).toEqual([]);
        expect(unpricedUsageKeys({ cached_tokens: 5 }, model({}))).toEqual([]);
    });

    it('leaves the prices it reports on byte for byte', () => {
        const usage = {
            prompt_tokens: 1234,
            completion_tokens: 567,
            cached_tokens: 89,
            grounding_requests: 1,
        };
        const withCache = model({
            prompt_tokens: 3,
            completion_tokens: 15,
            cached_tokens: 0.3,
        });
        expect(unpricedUsageKeys(usage, withCache)).toEqual([
            { key: 'grounding_requests', fallsBackTo: 'input' },
        ]);
        expect(priceTrackedUsage(usage, withCache).costs).toEqual(
            buildCostsOverride(usage, withCache),
        );
        expect(buildCostsOverride(usage, withCache)).toEqual({
            prompt_tokens: 3702,
            completion_tokens: 8505,
            cached_tokens: 89 * 0.3,
            grounding_requests: 3,
        });
        expect(usageCost(usage, withCache)).toEqual({
            inputMicroCents: 3732,
            outputMicroCents: 8505,
        });
    });
});

describe('isOutputCostKey', () => {
    it('treats any key ending in _output_tokens as output-side, prefixed or not', () => {
        expect(isOutputCostKey('fast_output_tokens', 'output_tokens')).toBe(true);
        expect(isOutputCostKey('advisor_output_tokens', 'output_tokens')).toBe(true);
    });

    it('does not mistake the plain output key itself for a prefixed one', () => {
        // Sanity: the suffix rule and the exact-match rule agree, they don't
        // double-count or disagree on the base case.
        expect(isOutputCostKey('output_tokens', 'output_tokens')).toBe(true);
    });

    it('leaves a prefixed input key on the input side', () => {
        expect(isOutputCostKey('fast_input_tokens', 'output_tokens')).toBe(false);
        expect(isOutputCostKey('advisor_input_tokens', 'output_tokens')).toBe(false);
    });
});

describe('trackedInputTokens / trackedOutputTokens skip per-call and advisor keys', () => {
    const m = model({ input_tokens: 1, output_tokens: 1 });

    it('excludes a _requests count from both totals', () => {
        const usage = {
            input_tokens: 10,
            output_tokens: 5,
            web_search_requests: 2,
        };
        expect(trackedInputTokens(usage, m)).toBe(10);
        expect(trackedOutputTokens(usage, m)).toBe(5);
    });

    it('excludes a _calls count from both totals', () => {
        const usage = {
            input_tokens: 10,
            output_tokens: 5,
            web_search_calls: 3,
        };
        expect(trackedInputTokens(usage, m)).toBe(10);
        expect(trackedOutputTokens(usage, m)).toBe(5);
    });

    it('excludes advisor-prefixed tokens from the executor totals', () => {
        const usage = {
            input_tokens: 10,
            output_tokens: 5,
            advisor_input_tokens: 100,
            advisor_output_tokens: 50,
        };
        expect(trackedInputTokens(usage, m)).toBe(10);
        expect(trackedOutputTokens(usage, m)).toBe(5);
    });

    it('excludes the tokens of an attempt that declined before a fallback', () => {
        const usage = {
            input_tokens: 10,
            output_tokens: 5,
            declined_input_tokens: 100,
            declined_cache_read_input_tokens: 40,
            declined_output_tokens: 50,
        };
        expect(trackedInputTokens(usage, m)).toBe(10);
        expect(trackedOutputTokens(usage, m)).toBe(5);
    });
});

describe('usageDetailsFromUsage', () => {
    it('sums every non-output key into inputTokens and every output-denominated key into outputTokens', () => {
        const details = usageDetailsFromUsage(
            {
                prompt_tokens: 10,
                cached_tokens: 5,
                completion_tokens: 20,
                thinking_tokens: 7,
            },
            model({ prompt_tokens: 1, completion_tokens: 1, cached_tokens: 1 }),
        );

        expect(details).toEqual({
            inputTokens: 15,
            outputTokens: 27,
        });
    });

    it('ignores the tokens scale descriptor and usd_cents', () => {
        const details = usageDetailsFromUsage(
            {
                prompt_tokens: 10,
                completion_tokens: 5,
                tokens: 1_000_000,
                usd_cents: 3,
            },
            model({ prompt_tokens: 1, completion_tokens: 1 }),
        );

        expect(details).toEqual({ inputTokens: 10, outputTokens: 5 });
    });
});

describe('long-context pricing', () => {
    const longContext = (costs: Record<string, number>): IChatModel => ({
        ...model(costs),
        long_context_pricing: {
            threshold: 272_000,
            input_multiplier: 2,
            output_multiplier: 1.5,
        },
    });
    const rates = {
        prompt_tokens: 200,
        cached_tokens: 20,
        cache_write_tokens: 250,
        completion_tokens: 1000,
    };

    it('bills a request at or under the threshold at standard rates', () => {
        const overrides = buildCostsOverride(
            {
                prompt_tokens: 222_000,
                cached_tokens: 50_000,
                completion_tokens: 10,
            },
            longContext(rates),
        );

        expect(overrides).toEqual({
            prompt_tokens: 222_000 * 200,
            cached_tokens: 50_000 * 20,
            completion_tokens: 10 * 1000,
        });
    });

    it('raises every rate for the whole request once input passes the threshold', () => {
        // 230K uncached + 50K cached + 20K cache writes = 300K input. No
        // single key crosses 272K; their sum does.
        const overrides = buildCostsOverride(
            {
                prompt_tokens: 230_000,
                cached_tokens: 50_000,
                cache_write_tokens: 20_000,
                completion_tokens: 10_000,
            },
            longContext(rates),
        );

        expect(overrides).toEqual({
            prompt_tokens: 230_000 * 200 * 2,
            cached_tokens: 50_000 * 20 * 2,
            cache_write_tokens: 20_000 * 250 * 2,
            completion_tokens: 10_000 * 1000 * 1.5,
        });
    });

    it('raises the fallback rate of an unpriced key too', () => {
        const overrides = buildCostsOverride(
            { prompt_tokens: 300_000, thinking_tokens: 10 },
            longContext({ prompt_tokens: 200, completion_tokens: 1000 }),
        );

        expect(overrides.thinking_tokens).toBe(10 * 1000 * 1.5);
    });

    it('keeps per-call tool fees flat on a long prompt', () => {
        const overrides = buildCostsOverride(
            {
                prompt_tokens: 300_000,
                web_search_requests: 2,
                web_search_calls: 3,
            },
            longContext({
                ...rates,
                web_search_requests: 1_000_000,
                web_search_calls: 1_000_000,
            }),
        );
        expect(overrides.prompt_tokens).toBe(300_000 * 200 * 2);
        expect(overrides.web_search_requests).toBe(2_000_000);
        expect(overrides.web_search_calls).toBe(3_000_000);
    });

    it('leaves a model without long-context pricing at standard rates', () => {
        const overrides = buildCostsOverride(
            { prompt_tokens: 900_000, completion_tokens: 10 },
            model(rates),
        );

        expect(overrides).toEqual({
            prompt_tokens: 900_000 * 200,
            completion_tokens: 10 * 1000,
        });
    });

    it('applies the multipliers strictly above the threshold', () => {
        const m = longContext(rates);
        expect(longContextMultipliers(m, 272_000)).toEqual({
            input: 1,
            output: 1,
        });
        expect(longContextMultipliers(m, 272_001)).toEqual({
            input: 2,
            output: 1.5,
        });
    });
});

describe('usageCost', () => {
    const rates = model({
        prompt_tokens: 3,
        completion_tokens: 15,
        cached_tokens: 0.3,
    });

    it('splits the priced usage into input and output sides', () => {
        expect(
            usageCost(
                {
                    prompt_tokens: 100,
                    completion_tokens: 10,
                    cached_tokens: 50,
                },
                rates,
            ),
        ).toEqual({ inputMicroCents: 315, outputMicroCents: 150 });
    });

    it('agrees with what buildCostsOverride records', () => {
        const usage = {
            prompt_tokens: 1234,
            completion_tokens: 567,
            cached_tokens: 89,
            grounding_requests: 1,
        };
        const recorded = Object.values(buildCostsOverride(usage, rates)).reduce(
            (a, b) => a + b,
            0,
        );
        const cost = usageCost(usage, rates)!;
        expect(cost.inputMicroCents + cost.outputMicroCents).toBe(
            Math.round(recorded),
        );
    });

    it('takes the costs a provider recorded over the model rates', () => {
        expect(
            usageCost(
                { prompt_tokens: 100, billedUsage: 1, usd_cents: 0.5 },
                rates,
                { prompt_tokens: 0, billedUsage: 500_000 },
            ),
        ).toEqual({ inputMicroCents: 500_000, outputMicroCents: 0 });
    });

    it('prices advisor usage only through a recorded cost', () => {
        expect(
            usageCost(
                { prompt_tokens: 10, advisor_output_tokens: 1000 },
                rates,
            ),
        ).toEqual({ inputMicroCents: 30, outputMicroCents: 0 });
        expect(
            usageCost(
                { prompt_tokens: 10, advisor_output_tokens: 1000 },
                rates,
                { advisor_output_tokens: 7 },
            ),
        ).toEqual({ inputMicroCents: 30, outputMicroCents: 7 });
    });

    it('prices a declined attempt only through a recorded cost', () => {
        const usage = {
            prompt_tokens: 10,
            declined_input_tokens: 1000,
            declined_output_tokens: 100,
        };
        expect(usageCost(usage, rates)).toEqual({
            inputMicroCents: 30,
            outputMicroCents: 0,
        });
        expect(
            usageCost(usage, rates, {
                declined_input_tokens: 400,
                declined_output_tokens: 7,
            }),
        ).toEqual({ inputMicroCents: 430, outputMicroCents: 7 });
    });

    it('is null when nothing in the usage can be priced', () => {
        expect(
            usageCost({ prompt_tokens: 10, completion_tokens: 5 }, model({})),
        ).toBeNull();
    });

    it('skips usd_cents and non-numeric annotations', () => {
        expect(
            usageCost(
                {
                    prompt_tokens: 10,
                    usd_cents: 99,
                    accounting_method: 'energy',
                },
                rates,
            ),
        ).toEqual({ inputMicroCents: 30, outputMicroCents: 0 });
    });
});

it('does not reinterpret an absent per-request fee as a token price', () => {
    expect(
        buildCostsOverride(
            { prompt_tokens: 1, request: 1 },
            model({ prompt_tokens: 100 }),
        ),
    ).toEqual({ prompt_tokens: 100 });
});

it('does not advertise a partially priced or conditionally paid model as free', () => {
    expect(isFreeModel(model({ prompt_tokens: 0 }))).toBe(false);
    expect(
        isFreeModel({
            ...model({ prompt_tokens: 0, completion_tokens: 0 }),
            pricingOverrides: [
                { minPromptTokens: 10, costs: { prompt_tokens: 1 } },
            ],
        }),
    ).toBe(false);
});

it('preserves free classification for legacy hyphenated token keys', () => {
    expect(isFreeModel(model({ 'input-tokens': 0, 'output-tokens': 0 }))).toBe(true);
});

describe('costsForRequest prompt-size overrides', () => {
    const model = (minPromptTokensInclusive?: boolean): IChatModel => ({
        id: 'tiered',
        costs_currency: 'usd-cents',
        max_tokens: 1000,
        costs: { tokens: 1_000_000, input_tokens: 1, output_tokens: 2 },
        pricingOverrides: [
            {
                minPromptTokens: 200_000,
                ...(minPromptTokensInclusive === undefined
                    ? {}
                    : { minPromptTokensInclusive }),
                costs: { input_tokens: 3 },
            },
        ],
    });

    it.each([
        [undefined, 199_999, 1],
        [undefined, 200_000, 1],
        [undefined, 200_001, 3],
        [false, 200_000, 1],
        [true, 199_999, 1],
        [true, 200_000, 3],
        [true, 200_001, 3],
    ])(
        'inclusive=%s at %i input tokens charges %i',
        (inclusive, inputTokens, rate) => {
            const costs = costsForRequest(model(inclusive), inputTokens);
            expect(costs.input_tokens).toBe(rate);
            expect(costs.output_tokens).toBe(2);
        },
    );
});

describe('costsForRequest start-instant overrides', () => {
    const repriced: IChatModel = {
        ...model({ prompt_tokens: 200, completion_tokens: 1000 }),
        pricingOverrides: [
            {
                startsAt: '2026-12-01T00:00:00Z',
                costs: { prompt_tokens: 400, completion_tokens: 2000 },
            },
        ],
    };

    it.each([
        ['2026-11-30T23:59:59.999Z', 200, 1000],
        ['2026-12-01T00:00:00.000Z', 400, 2000],
        ['2027-03-01T12:00:00.000Z', 400, 2000],
    ])('at %s charges input %i and output %i', (iso, input, output) => {
        const costs = costsForRequest(repriced, 10, new Date(iso));
        expect(costs.prompt_tokens).toBe(input);
        expect(costs.completion_tokens).toBe(output);
    });

    it('prices usage at the instant it is given, not the current time', () => {
        const usage = { prompt_tokens: 10, completion_tokens: 1 };
        const before = new Date('2026-11-30T23:59:59Z');
        const after = new Date('2026-12-01T00:00:01Z');
        expect(buildCostsOverride(usage, repriced, before)).toEqual({
            prompt_tokens: 2000,
            completion_tokens: 1000,
        });
        expect(usageCost(usage, repriced, undefined, before)).toEqual({
            inputMicroCents: 2000,
            outputMicroCents: 1000,
        });
        expect(usageCost(usage, repriced, undefined, after)).toEqual({
            inputMicroCents: 4000,
            outputMicroCents: 2000,
        });
    });
});

describe('listedCosts', () => {
    const before = new Date('2026-11-30T23:59:59Z');
    const after = new Date('2026-12-01T00:00:00Z');

    it('lists the rates a scheduled change puts in force', () => {
        const repriced: IChatModel = {
            ...model({ prompt_tokens: 200, completion_tokens: 1000 }),
            pricingOverrides: [
                {
                    startsAt: '2026-12-01T00:00:00Z',
                    costs: { prompt_tokens: 400, completion_tokens: 2000 },
                },
            ],
        };
        expect(listedCosts(repriced, before)).toEqual({
            prompt_tokens: 200,
            completion_tokens: 1000,
        });
        expect(listedCosts(repriced, after)).toEqual({
            prompt_tokens: 400,
            completion_tokens: 2000,
        });
    });

    it('leaves out rates that depend on the request', () => {
        const conditional: IChatModel = {
            ...model({ prompt_tokens: 100 }),
            pricingOverrides: [
                { minPromptTokens: 0, costs: { prompt_tokens: 300 } },
                {
                    utcStart: 0,
                    utcEnd: 2400,
                    costs: { prompt_tokens: 50 },
                },
                {
                    startsAt: '2026-12-01T00:00:00Z',
                    utcDays: [0, 1, 2, 3, 4, 5, 6],
                    costs: { prompt_tokens: 900 },
                },
            ],
        };
        // The same object, so unaffected listings are unchanged.
        expect(listedCosts(conditional, after)).toBe(conditional.costs);
    });
});

describe('scheduledChangeTimes', () => {
    const withOverrides = (
        pricingOverrides: IChatModel['pricingOverrides'],
    ): IChatModel => ({ ...model({ prompt_tokens: 100 }), pricingOverrides });

    it('is empty for a model with no scheduled change', () => {
        expect(scheduledChangeTimes(model({ prompt_tokens: 100 }))).toEqual([]);
    });

    it('gives the instant of each change listedCosts applies', () => {
        expect(
            scheduledChangeTimes(
                withOverrides([
                    {
                        startsAt: '2026-12-01T00:00:00Z',
                        costs: { prompt_tokens: 400 },
                    },
                    // Depends on the request, so it never changes a listing.
                    {
                        startsAt: '2027-01-01T00:00:00Z',
                        utcDays: [0],
                        costs: { prompt_tokens: 900 },
                    },
                    { startsAt: 'not a date', costs: { prompt_tokens: 1 } },
                ]),
            ),
        ).toEqual([Date.parse('2026-12-01T00:00:00Z')]);
    });
});
