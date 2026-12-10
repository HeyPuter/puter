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
import { warnUnreadUsageFields } from './aiUnreadUsage.js';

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
