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

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../../../../../core/actor.js';
import { ALIBABA_MODELS } from '../../../providers/alibaba/chat/models.js';
import { BYTEPLUS_MODELS } from '../../../providers/byteplus/chat/models.js';
import { DEEPSEEK_MODELS } from '../../../providers/deepseek/chat/models.js';
import { GROQ_MODELS } from '../../../providers/groq/chat/models.js';
import { HOONIFY_MODELS } from '../../../providers/hoonify/chat/models.js';
import { MINIMAX_MODELS } from '../../../providers/minimax/chat/models.js';
import { MISTRAL_MODELS } from '../../../providers/mistral/chat/models.js';
import { MOONSHOT_MODELS } from '../../../providers/moonshot/chat/models.js';
import { ZAI_MODELS } from '../../../providers/zai/chat/models.js';
import type { IChatModel } from '../types.js';
import { meterChatUsage, warnUnreadUsageFields } from './meterChatUsage.js';
import { splitCachedPrompt } from '../../../protocols/openaiCompatible/OpenAIUtil.js';
import { costsForRequest, usageCost } from './pricing.js';

type Recorded = [Record<string, number>, string, Record<string, number>];

const recordingMetering = () => {
    const calls: Recorded[] = [];
    return {
        calls,
        metering: {
            utilRecordUsageObject: (
                usage: Record<string, number>,
                _actor: Actor,
                key: string,
                costs?: Record<string, number>,
            ) => {
                calls.push([usage, key, costs ?? {}]);
                return Promise.resolve({ total: 0 } as never);
            },
        },
    };
};

const actor = {} as Actor;
const model = {
    id: 'm',
    costs_currency: 'usd-cents',
    input_cost_key: 'prompt_tokens',
    output_cost_key: 'completion_tokens',
    costs: { tokens: 1_000_000, prompt_tokens: 3, completion_tokens: 15 },
    max_tokens: 1024,
} as IChatModel;

/** Priced like a gateway catalog entry (OpenRouter, Infron). */
const gatewayModel = {
    id: 'gw',
    costs_currency: 'usd-cents',
    input_cost_key: 'prompt',
    output_cost_key: 'completion',
    costs: {
        tokens: 1_000_000,
        prompt: 200,
        completion: 1000,
        input_cache_read: 20,
        request: 0,
    },
    max_tokens: 1024,
} as IChatModel;

describe('meterChatUsage', () => {
    it('records the usage at the model rates and returns what it recorded', () => {
        const { calls, metering } = recordingMetering();
        const usage = { prompt_tokens: 10, completion_tokens: 2 };

        const result = meterChatUsage(metering, actor, 'p:m', model, usage);

        expect(calls).toEqual([
            [usage, 'p:m', { prompt_tokens: 30, completion_tokens: 30 }],
        ]);
        expect(result).toEqual({
            usage,
            costs: { prompt_tokens: 30, completion_tokens: 30 },
        });
    });

    it('lets a cost override win over the model rates', () => {
        const { calls, metering } = recordingMetering();
        meterChatUsage(
            metering,
            actor,
            'p:m',
            model,
            { prompt_tokens: 10, web_search_calls: 2 },
            { costOverrides: { web_search_calls: 1000 } },
        );
        expect(calls[0]![2]).toEqual({
            prompt_tokens: 30,
            web_search_calls: 1000,
        });
    });

    it('bills an authoritative USD cost as one line and zeroes the tokens', () => {
        const { calls, metering } = recordingMetering();
        const result = meterChatUsage(
            metering,
            actor,
            'gw:m',
            model,
            { prompt: 10, completion: 2 },
            { authoritativeUsd: 0.25 },
        );

        expect(calls).toEqual([
            [
                { prompt: 10, completion: 2, billedUsage: 1 },
                'gw:m',
                { prompt: 0, completion: 0, billedUsage: 25_000_000 },
            ],
        ]);
        expect(result.usage).toEqual({
            prompt: 10,
            completion: 2,
            billedUsage: 1,
            usd_cents: 25,
        });
    });

    it('reports an authoritative bill split across input and output at the model rates', () => {
        const { metering } = recordingMetering();
        // 600·200 + 400·20 + 1·0 on the input side, 100·1000 on the output.
        const result = meterChatUsage(
            metering,
            actor,
            'gw:m',
            gatewayModel,
            { prompt: 600, completion: 100, input_cache_read: 400, request: 1 },
            { authoritativeUsd: 0.0123 },
        );

        const cost = usageCost(result.usage, gatewayModel, result.costs);
        expect(cost).toEqual({
            inputMicroCents: 1_230_000 - 539_474,
            outputMicroCents: Math.round((1_230_000 * 100_000) / 228_000),
        });
    });

    it('reports exactly the billed µ¢ however the bill divides', () => {
        const { metering } = recordingMetering();
        for (const usd of [0.000012345, 0.0000001, 0.987654321]) {
            const result = meterChatUsage(
                metering,
                actor,
                'gw:m',
                gatewayModel,
                { prompt: 7, completion: 3, input_cache_read: 1, request: 1 },
                { authoritativeUsd: usd },
            );
            const cost = usageCost(result.usage, gatewayModel, result.costs)!;
            expect(cost.inputMicroCents + cost.outputMicroCents).toBe(
                Math.round(usd * 100_000_000),
            );
            expect(cost.outputMicroCents).toBeGreaterThan(0);
        }
    });

    it('reports a free authoritative bill as free', () => {
        const { metering } = recordingMetering();
        const result = meterChatUsage(
            metering,
            actor,
            'gw:m',
            gatewayModel,
            { prompt: 10, completion: 2 },
            { authoritativeUsd: 0 },
        );
        expect(usageCost(result.usage, gatewayModel, result.costs)).toEqual({
            inputMicroCents: 0,
            outputMicroCents: 0,
        });
    });

    it('keeps an authoritative bill on the input side when the model has no rates', () => {
        const { metering } = recordingMetering();
        const unpriced = { ...gatewayModel, costs: {} } as IChatModel;
        const result = meterChatUsage(
            metering,
            actor,
            'gw:m',
            unpriced,
            { prompt: 10, completion: 2 },
            { authoritativeUsd: 0.25 },
        );
        expect(usageCost(result.usage, unpriced, result.costs)).toEqual({
            inputMicroCents: 25_000_000,
            outputMicroCents: 0,
        });
    });
});

// Warnings dedupe per process by provider and field, so each test uses
// providers of its own.
describe('unread usage fields', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    const warnings = () =>
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    const read = new Set([
        'prompt_tokens',
        'completion_tokens',
        'prompt_tokens_details.cached_tokens',
        'iterations',
    ]);

    it('warns once per provider and field path, whatever the model', () => {
        const warn = warnings();
        const usage = {
            prompt_tokens: 10,
            web_search_requests: 3,
            prompt_tokens_details: { cached_tokens: 2, audio_tokens: 40 },
        };

        warnUnreadUsageFields('once:model-a', usage, read);
        warnUnreadUsageFields('once:model-b', usage, read);

        expect(warn.mock.calls.flat()).toEqual([
            '[ai-chat] usage field web_search_requests on once:model-a is not read by metering',
            '[ai-chat] usage field prompt_tokens_details.audio_tokens on once:model-a is not read by metering',
        ]);
    });

    it('warns again for another provider', () => {
        const warn = warnings();
        warnUnreadUsageFields('first:m', { image_tokens: 1 }, read);
        warnUnreadUsageFields('second:m', { image_tokens: 1 }, read);
        expect(warn.mock.calls.flat()).toEqual([
            '[ai-chat] usage field image_tokens on first:m is not read by metering',
            '[ai-chat] usage field image_tokens on second:m is not read by metering',
        ]);
    });

    it('stays quiet for zero, missing and non-count values', () => {
        const warn = warnings();
        warnUnreadUsageFields(
            'quiet:m',
            {
                zero: 0,
                nothing: null,
                tier: 'priority',
                flag: true,
                notANumber: Number.NaN,
                infinite: Number.POSITIVE_INFINITY,
                list: [1, 2],
                nested: { zero: 0, label: 'x' },
            },
            read,
        );
        warnUnreadUsageFields('quiet:m', undefined, read);
        warnUnreadUsageFields('quiet:m', 'usage', read);
        expect(warn).not.toHaveBeenCalled();
    });

    it('stays quiet for read fields and everything under a read path', () => {
        const warn = warnings();
        warnUnreadUsageFields(
            'known:m',
            {
                prompt_tokens: 10,
                completion_tokens: 5,
                prompt_tokens_details: { cached_tokens: 4 },
                iterations: { input_tokens: 7 },
            },
            read,
        );
        expect(warn).not.toHaveBeenCalled();
    });

    it('warns about an unread field inside array elements, once per path', () => {
        const warn = warnings();
        warnUnreadUsageFields(
            'arrays:m',
            {
                passes: [
                    { input_tokens: 5, cache_read_input_tokens: 3 },
                    { input_tokens: 6, cache_read_input_tokens: 4 },
                ],
            },
            new Set(['passes[].input_tokens']),
        );
        expect(warn.mock.calls.flat()).toEqual([
            '[ai-chat] usage field passes[].cache_read_input_tokens on arrays:m is not read by metering',
        ]);
    });

    it('stays quiet for read fields inside array elements and arrays read whole', () => {
        const warn = warnings();
        warnUnreadUsageFields(
            'arrays-read:m',
            {
                passes: [{ input_tokens: 5, details: { cached: 2 } }],
                breakdown: [{ modality: 'AUDIO', tokenCount: 9 }],
            },
            new Set(['passes[].input_tokens', 'passes[].details', 'breakdown']),
        );
        expect(warn).not.toHaveBeenCalled();
    });

    it('walks nested and empty arrays without throwing', () => {
        const warn = warnings();
        expect(() =>
            warnUnreadUsageFields(
                'nested-arrays:m',
                { empty: [], grid: [[], [{ cell_tokens: 1 }], null, 'x'] },
                read,
            ),
        ).not.toThrow();
        expect(warn.mock.calls.flat()).toEqual([
            '[ai-chat] usage field grid[][].cell_tokens on nested-arrays:m is not read by metering',
        ]);
    });

    it('visits only the first elements of a long array', () => {
        const warn = warnings();
        const passes: Record<string, number>[] = Array.from(
            { length: 100_000 },
            () => ({}),
        );
        passes[31] = { last_visited_tokens: 1 };
        passes[32] = { past_cap_tokens: 1 };
        warnUnreadUsageFields('long-array:m', { passes }, read);
        expect(warn.mock.calls.flat()).toEqual([
            '[ai-chat] usage field passes[].last_visited_tokens on long-array:m is not read by metering',
        ]);
    });

    it('survives a cyclic usage object, following it only to the depth limit', () => {
        const warn = warnings();
        const cyclic: Record<string, unknown> = { cycle_tokens: 3 };
        cyclic.self = cyclic;
        expect(() => warnUnreadUsageFields('cyclic:m', cyclic, read)).not.toThrow();
        const lines = warn.mock.calls.flat();
        expect(lines[0]).toBe(
            '[ai-chat] usage field cycle_tokens on cyclic:m is not read by metering',
        );
        expect(lines).toHaveLength(6);
    });

    it('ignores a usage object whose field throws when read', () => {
        const warn = warnings();
        const usage = Object.defineProperty({ prompt_tokens: 10 }, 'broken', {
            enumerable: true,
            get: () => {
                throw new Error('unreadable');
            },
        });
        expect(() =>
            warnUnreadUsageFields('throwing:m', usage, read),
        ).not.toThrow();
        expect(warn).not.toHaveBeenCalled();
    });

    it('stops descending past a fixed depth, however deep the payload nests', () => {
        const warn = warnings();
        const usage = {
            shallow_tokens: 2,
            nested: JSON.parse(
                `${'{"d":'.repeat(5_000)}{"buried_tokens":1}${'}'.repeat(5_000)}`,
            ),
        };
        expect(() => warnUnreadUsageFields('deep:m', usage, read)).not.toThrow();
        expect(warn.mock.calls.flat()).toEqual([
            '[ai-chat] usage field shallow_tokens on deep:m is not read by metering',
        ]);
    });

    it('caps the warnings and the work one payload can cause', () => {
        const warn = warnings();
        const wide = Object.fromEntries(
            Array.from({ length: 100_000 }, (_, i) => [`k${i}`, 1]),
        );
        warnUnreadUsageFields('wide:m', wide, read);
        expect(warn).toHaveBeenCalledTimes(20);
    });

    it('bounds a cycle that branches at every level', () => {
        const warn = warnings();
        const hub: Record<string, unknown> = {};
        for (let i = 0; i < 50; i++) hub[`h${i}`] = hub;
        const started = Date.now();
        warnUnreadUsageFields('hub:m', hub, read);
        expect(Date.now() - started).toBeLessThan(1_000);
        expect(warn).not.toHaveBeenCalled();
    });
});

// Warnings dedupe per process, so each test uses metering keys of its own.
describe('unpriced usage keys', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    const warnings = () =>
        vi.spyOn(console, 'warn').mockImplementation(() => {});

    it('warns once per metering key and usage key billed at a base rate', () => {
        const warn = warnings();
        const { calls, metering } = recordingMetering();
        const usage = { prompt_tokens: 10, completion_tokens: 2, cached_tokens: 4 };

        meterChatUsage(metering, actor, 'p:once', model, usage);
        meterChatUsage(metering, actor, 'p:once', model, usage);

        expect(warn.mock.calls).toEqual([
            [
                "[ai-chat] no rate for usage key cached_tokens on p:once; billed at the model's input rate",
            ],
        ]);
        expect(calls.map(([, , costs]) => costs)).toEqual([
            { prompt_tokens: 30, completion_tokens: 30, cached_tokens: 12 },
            { prompt_tokens: 30, completion_tokens: 30, cached_tokens: 12 },
        ]);
    });

    it('warns again for a new usage key or another metering key', () => {
        const warn = warnings();
        const { metering } = recordingMetering();

        meterChatUsage(metering, actor, 'p:again', model, { cached_tokens: 4 });
        meterChatUsage(metering, actor, 'p:again', model, {
            cached_tokens: 4,
            audio_output_tokens: 1,
        });
        meterChatUsage(metering, actor, 'q:again', model, { cached_tokens: 4 });

        expect(warn.mock.calls.flat()).toEqual([
            "[ai-chat] no rate for usage key cached_tokens on p:again; billed at the model's input rate",
            "[ai-chat] no rate for usage key audio_output_tokens on p:again; billed at the model's output rate",
            "[ai-chat] no rate for usage key cached_tokens on q:again; billed at the model's input rate",
        ]);
    });

    it('stays quiet for keys a cost override prices', () => {
        const warn = warnings();
        const { metering } = recordingMetering();
        meterChatUsage(
            metering,
            actor,
            'p:override',
            model,
            { prompt_tokens: 10, web_search_calls: 2 },
            { costOverrides: { web_search_calls: 1000 } },
        );
        expect(warn).not.toHaveBeenCalled();
    });

    it('records and returns the charge when the warning itself throws', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {
            throw new Error('log sink closed');
        });
        const { calls, metering } = recordingMetering();
        const usage = { prompt_tokens: 10, cached_tokens: 4 };

        const metered = meterChatUsage(metering, actor, 'p:throws', model, usage);

        const costs = { prompt_tokens: 30, cached_tokens: 12 };
        expect(metered).toEqual({ usage, costs });
        expect(calls).toEqual([[usage, 'p:throws', costs]]);
    });

    it('stays quiet when the upstream bill is authoritative', () => {
        const warn = warnings();
        const { metering } = recordingMetering();
        meterChatUsage(
            metering,
            actor,
            'gw:authoritative',
            gatewayModel,
            { prompt: 10, completion: 2, cache_write_tokens: 5 },
            { authoritativeUsd: 0.25 },
        );
        expect(warn).not.toHaveBeenCalled();
    });
});

// Every catalog the hand-rolled `amount * costs[key]` pricing used to bill.
// A cached read is priced once, at the model's cache rate, or at its input
// rate when it publishes none; it is never free on a paid model.
describe('cached reads on OpenAI-compatible catalogs', () => {
    const catalogs: [string, readonly IChatModel[]][] = [
        ['alibaba', ALIBABA_MODELS],
        ['byteplus', BYTEPLUS_MODELS],
        ['deepseek', DEEPSEEK_MODELS],
        ['groq', GROQ_MODELS],
        ['hoonify', HOONIFY_MODELS],
        ['minimax', MINIMAX_MODELS],
        ['mistral', MISTRAL_MODELS],
        ['moonshotai', MOONSHOT_MODELS],
        ['zai', ZAI_MODELS],
    ];
    const cases = catalogs.flatMap(([provider, models]) =>
        models.map((m) => [`${provider}:${m.id}`, m] as const),
    );

    it.each(cases)('%s', (_name, m) => {
        const { calls, metering } = recordingMetering();
        meterChatUsage(
            metering,
            actor,
            'k',
            m,
            splitCachedPrompt({
                prompt_tokens: 100_000,
                completion_tokens: 10_000,
                prompt_tokens_details: { cached_tokens: 20_000 },
                total_tokens: 110_000,
            }),
        );
        // The rates of a 100,000-token prompt, for a model priced by length.
        const costs = costsForRequest(m, 100_000) as Record<string, number>;
        const cachedRate = costs.cached_tokens ?? costs.prompt_tokens;
        expect(calls[0]![2]).toEqual({
            prompt_tokens: 80_000 * costs.prompt_tokens,
            completion_tokens: 10_000 * costs.completion_tokens,
            cached_tokens: 20_000 * cachedRate,
        });
        if (costs.prompt_tokens > 0) expect(cachedRate).toBeGreaterThan(0);
    });
});


it('uses the request instant for scheduled prices even when usage is recorded later', () => {
    const { metering, calls } = recordingMetering();
    const scheduled = { ...gatewayModel, pricingOverrides: [{ utcStart: 1630, utcEnd: 30, costs: { prompt: 400, completion: 1500 } }] };
    meterChatUsage(metering, actor, 'scheduled', scheduled, { prompt: 100, completion: 10 },
        { pricingTime: new Date('2026-10-12T16:30:00Z') });
    expect(calls[0][2]).toEqual({ prompt: 40000, completion: 15000 });
});
