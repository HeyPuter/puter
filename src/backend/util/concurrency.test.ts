/**
 * Copyright (C) 2024-present Puter Technologies Inc.
 *
 * This file is part of Puter.
 *
 * Puter is free software: you can redistribute it and/or modify it under the
 * terms of the GNU Affero General Public License as published by the Free
 * Software Foundation, either version 3 of the License, or (at your option) any
 * later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
 * FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License for more
 * details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see
 * [https://www.gnu.org/licenses/](https://www.gnu.org/licenses/).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    awaitLater,
    chunk,
    limitConcurrency,
    settleWithin,
    runWithConcurrencyLimit,
    runWithConcurrencyLimitSettled,
    withTimeout,
} from './concurrency.ts';

/**
 * Worker that records the peak number of simultaneously-running calls so a test
 * can assert the limit was actually respected (not just that every value was
 * visited).
 */
const makeTracker = () => {
    const state = { active: 0, peak: 0, order: [] as number[] };
    const worker = async <T>(value: T, index: number): Promise<T> => {
        state.active++;
        state.peak = Math.max(state.peak, state.active);
        state.order.push(index);
        await new Promise((r) => setTimeout(r, 5));
        state.active--;
        return value;
    };
    return { state, worker };
};

describe('runWithConcurrencyLimit', () => {
    it('returns results in input order regardless of completion order', async () => {
        // Later items finish first — the result array must still line up
        // with the input positions.
        const out = await runWithConcurrencyLimit(
            [40, 30, 20, 10],
            4,
            async (ms, i) => {
                await new Promise((r) => setTimeout(r, ms));
                return `${i}:${ms}`;
            },
        );
        expect(out).toEqual(['0:40', '1:30', '2:20', '3:10']);
    });

    it('never runs more than `concurrency` workers at once', async () => {
        const { state, worker } = makeTracker();
        const values = Array.from({ length: 12 }, (_, i) => i);
        const out = await runWithConcurrencyLimit(values, 3, worker);
        expect(out).toEqual(values);
        expect(state.peak).toBe(3);
    });

    it('clamps a non-positive concurrency to a single worker', async () => {
        const { state, worker } = makeTracker();
        await runWithConcurrencyLimit([1, 2, 3], 0, worker);
        expect(state.peak).toBe(1);

        const negative = makeTracker();
        await runWithConcurrencyLimit([1, 2, 3], -5, negative.worker);
        expect(negative.state.peak).toBe(1);
    });

    it('spawns at most one worker per value when concurrency exceeds the input size', async () => {
        const { state, worker } = makeTracker();
        await runWithConcurrencyLimit([1, 2], 50, worker);
        expect(state.peak).toBe(2);
    });

    it('short-circuits on an empty input without invoking the worker', async () => {
        let calls = 0;
        const out = await runWithConcurrencyLimit([], 4, async (v) => {
            calls++;
            return v;
        });
        expect(out).toEqual([]);
        expect(calls).toBe(0);
    });

    it('rejects with the worker error and stops handing out further values', async () => {
        const seen: number[] = [];
        await expect(
            runWithConcurrencyLimit([1, 2, 3, 4], 1, async (value) => {
                seen.push(value);
                if (value === 2) throw new Error('boom');
                return value;
            }),
        ).rejects.toThrow('boom');
        // Single worker, so nothing past the failure is attempted.
        expect(seen).toEqual([1, 2]);
    });

    it('rejects on an undefined hole rather than calling the worker with undefined', async () => {
        const seen: unknown[] = [];
        await expect(
            runWithConcurrencyLimit(
                [1, undefined, 3] as unknown as number[],
                1,
                async (value) => {
                    seen.push(value);
                    return value;
                },
            ),
        ).rejects.toThrow('Missing value at index 1');
        expect(seen).toEqual([1]);
    });
});

describe('runWithConcurrencyLimitSettled', () => {
    it('reports per-value fulfilled/rejected outcomes in input order', async () => {
        const results = await runWithConcurrencyLimitSettled(
            ['a', 'bad', 'c'],
            2,
            async (value) => {
                if (value === 'bad') throw new Error('nope');
                return value.toUpperCase();
            },
        );
        expect(results).toEqual([
            { status: 'fulfilled', value: 'A' },
            { status: 'rejected', reason: expect.any(Error) },
            { status: 'fulfilled', value: 'C' },
        ]);
        expect((results[1] as PromiseRejectedResult).reason.message).toBe(
            'nope',
        );
    });

    it('keeps processing every remaining value after a failure', async () => {
        const seen: number[] = [];
        const results = await runWithConcurrencyLimitSettled(
            [1, 2, 3, 4],
            1,
            async (value) => {
                seen.push(value);
                if (value === 2) throw new Error('boom');
                return value;
            },
        );
        expect(seen).toEqual([1, 2, 3, 4]);
        expect(results.map((r) => r.status)).toEqual([
            'fulfilled',
            'rejected',
            'fulfilled',
            'fulfilled',
        ]);
    });

    it('throws (rather than settling) when the input has an undefined hole', async () => {
        // The hole check is deliberately outside the per-value try/catch —
        // a sparse input is a programming error, not a worker failure.
        await expect(
            runWithConcurrencyLimitSettled(
                [undefined] as unknown as number[],
                1,
                async (value) => value,
            ),
        ).rejects.toThrow('Missing value at index 0');
    });
});

describe('limitConcurrency', () => {
    it('never runs more than `limit` tasks at once and returns each result', async () => {
        const { state, worker } = makeTracker();
        const limit = limitConcurrency(3);
        const values = Array.from({ length: 12 }, (_, i) => i);
        const out = await Promise.all(
            values.map((value, index) => limit(() => worker(value, index))),
        );
        expect(out).toEqual(values);
        expect(state.peak).toBe(3);
    });

    it('starts waiting tasks in the order they were passed', async () => {
        const limit = limitConcurrency(2);
        const started: number[] = [];
        await Promise.all(
            [30, 20, 10, 5, 1].map((ms, index) =>
                limit(async () => {
                    started.push(index);
                    await new Promise((r) => setTimeout(r, ms));
                }),
            ),
        );
        expect(started).toEqual([0, 1, 2, 3, 4]);
    });

    it.each([0, -5, Number.NaN])(
        'runs tasks one at a time for a limit of %s',
        async (badLimit) => {
            const { state, worker } = makeTracker();
            const limit = limitConcurrency(badLimit);
            const out = await Promise.all(
                [1, 2, 3].map((value, index) =>
                    limit(() => worker(value, index)),
                ),
            );
            expect(out).toEqual([1, 2, 3]);
            expect(state.peak).toBe(1);
        },
    );

    it('frees the slot of a task that rejects', async () => {
        const limit = limitConcurrency(1);
        const failed = limit(async () => {
            throw new Error('boom');
        });
        const next = limit(async () => 'ran');
        await expect(failed).rejects.toThrow('boom');
        await expect(next).resolves.toBe('ran');
    });
});

describe('awaitLater', () => {
    it('leaves no unhandled rejection when the promise is never awaited', async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
            awaitLater(Promise.reject(new Error('never awaited')));
            await new Promise((resolve) => setTimeout(resolve, 10));
            expect(unhandled).toEqual([]);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });

    it('still rejects where it is awaited', async () => {
        const failure = new Error('surfaced');
        const started = awaitLater(Promise.reject(failure));
        await new Promise((resolve) => setTimeout(resolve, 5));
        await expect(started).rejects.toBe(failure);
    });

    it('resolves to the same value', async () => {
        expect(await awaitLater(Promise.resolve(42))).toBe(42);
    });
});

describe('settleWithin', () => {
    afterEach(() => vi.useRealTimers());

    it('returns true and clears the timer when work settles in time', async () => {
        vi.useFakeTimers();
        const work = Promise.withResolvers<void>();
        const waiting = settleWithin(work.promise, 5000);
        expect(vi.getTimerCount()).toBe(1);
        work.resolve();
        await expect(waiting).resolves.toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('returns false and clears the timer when time runs out', async () => {
        vi.useFakeTimers();
        const cleared = vi.spyOn(globalThis, 'clearTimeout');
        try {
            const waiting = settleWithin(new Promise(() => {}), 5000);
            await vi.advanceTimersByTimeAsync(5000);
            await expect(waiting).resolves.toBe(false);
            expect(cleared).toHaveBeenCalledTimes(1);
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            cleared.mockRestore();
        }
    });

    it.each([false, true])(
        'handles a rejection after timeout %s',
        async (afterTimeout) => {
            const unhandled: unknown[] = [];
            const onUnhandled = (reason: unknown) => unhandled.push(reason);
            process.on('unhandledRejection', onUnhandled);
            try {
                const work = Promise.withResolvers<void>();
                const waiting = settleWithin(
                    work.promise,
                    afterTimeout ? 0 : 5000,
                );
                if (afterTimeout) await expect(waiting).resolves.toBe(false);
                work.reject(new Error('work failed'));
                await expect(waiting).resolves.toBe(!afterTimeout);
                await new Promise((resolve) => setTimeout(resolve, 10));
                expect(unhandled).toEqual([]);
            } finally {
                process.off('unhandledRejection', onUnhandled);
            }
        },
    );
});

describe('withTimeout', () => {
    afterEach(() => vi.useRealTimers());

    it('resolves with the value and clears the timer when work wins', async () => {
        vi.useFakeTimers();
        const work = Promise.withResolvers<string>();
        const waiting = withTimeout(work.promise, 5000);
        expect(vi.getTimerCount()).toBe(1);
        work.resolve('done');
        await expect(waiting).resolves.toBe('done');
        expect(vi.getTimerCount()).toBe(0);
    });

    it('passes the work rejection through', async () => {
        await expect(
            withTimeout(Promise.reject(new Error('boom')), 5000),
        ).rejects.toThrow('boom');
    });

    it('rejects with a TimeoutError when time runs out', async () => {
        vi.useFakeTimers();
        const waiting = withTimeout(new Promise(() => {}), 5000);
        const settled = expect(waiting).rejects.toMatchObject({
            name: 'TimeoutError',
        });
        await vi.advanceTimersByTimeAsync(5000);
        await settled;
        expect(vi.getTimerCount()).toBe(0);
    });

    it('rejects with the caller error when one is given', async () => {
        vi.useFakeTimers();
        const waiting = withTimeout(
            new Promise(() => {}),
            100,
            () => new Error('push provider timed out'),
        );
        const settled = expect(waiting).rejects.toThrow(
            'push provider timed out',
        );
        await vi.advanceTimersByTimeAsync(100);
        await settled;
    });

    it('sets no deadline for a non-finite ms', async () => {
        vi.useFakeTimers();
        const work = Promise.withResolvers<number>();
        const waiting = withTimeout(work.promise, Infinity);
        expect(vi.getTimerCount()).toBe(0);
        work.resolve(1);
        await expect(waiting).resolves.toBe(1);
    });
});

describe('chunk', () => {
    it('splits into consecutive slices of at most size', () => {
        expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
        expect(chunk([1, 2], 5)).toEqual([[1, 2]]);
    });

    it('returns no slices for an empty input', () => {
        expect(chunk([], 3)).toEqual([]);
    });

    it('treats a size below one, or not a number, as one', () => {
        expect(chunk(['a', 'b'], 0)).toEqual([['a'], ['b']]);
        expect(chunk(['a', 'b'], Number.NaN)).toEqual([['a'], ['b']]);
    });
});
