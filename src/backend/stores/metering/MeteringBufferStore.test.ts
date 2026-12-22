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

import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import {
    isSendingUndo,
    REDIS_UNAVAILABLE_MESSAGE,
} from '../../clients/redis/commandTimeout.ts';
import { PuterServer } from '../../server.ts';
import { setupTestServer } from '../../testUtil.ts';
import type { IConfig } from '../../types.ts';
import {
    INCR_EXPRESSION_BUDGET_BYTES,
    incrExpressionBytes,
    type SystemKVStore,
} from '../systemKv/SystemKVStore.ts';
import {
    BASE_TTL_MS,
    bucketTag,
    chunkAmounts,
    IncrNotAppliedError,
    flattenAmounts,
    isBilledCounter,
    pairsToAmounts,
    parsePendingEntry,
    unflattenAmounts,
    type MeteringBufferStore,
} from './MeteringBufferStore.ts';

describe('MeteringBufferStore', () => {
    // -- Pure shape helpers -------------------------------------------

    describe('amount shapes', () => {
        it('reads a hash reply into amounts', () => {
            expect(pairsToAmounts(['total', '5', 'a.units', '2.5'])).toEqual({
                total: 5,
                'a.units': 2.5,
            });
        });

        it('nests flat paths the way stored counters are nested', () => {
            expect(
                unflattenAmounts({
                    total: 7,
                    'openai:gpt-4o.units': 12,
                    'openai:gpt-4o.cost': 3,
                }),
            ).toEqual({
                total: 7,
                'openai:gpt-4o': { units: 12, cost: 3 },
            });
        });

        it('round-trips a stored counter through flatten and back', () => {
            const stored = {
                total: 42,
                'ai:chat': { units: 100, cost: 42, count: 3 },
            };
            expect(unflattenAmounts(flattenAmounts(stored))).toEqual(stored);
        });

        it('keeps fractional amounts intact', () => {
            expect(unflattenAmounts(flattenAmounts({ total: 0.25 }))).toEqual({
                total: 0.25,
            });
        });

        it('ignores non-numeric leaves when flattening', () => {
            expect(
                flattenAmounts({ total: 1, label: 'nope', nested: null }),
            ).toEqual({ total: 1 });
        });

        it('leaves a counter that already fits in one piece', () => {
            const amounts = { total: 5, 'ai:chat.units': 2 };
            expect(chunkAmounts(amounts)).toEqual([amounts]);
        });

        it('splits a counter too wide for one write, losing nothing', () => {
            const amounts: Record<string, number> = {};
            for (let i = 0; i < 200; i++) amounts[`ai${i}.units`] = i;

            const chunks = chunkAmounts(amounts);

            expect(chunks.length).toBeGreaterThan(1);
            expect(Object.assign({}, ...chunks)).toEqual(amounts);
        });

        it('splits on the size of the write, not the number of paths', () => {
            // Long usage types are the case a path count gets wrong: the name
            // is what makes an expression long, and it lands in it twice (an
            // attribute-name placeholder caps how much of it that is).
            const long: Record<string, number> = {};
            const short: Record<string, number> = {};
            for (let i = 0; i < 30; i++) {
                long[
                    `together:meta-llama/Meta-Llama-3_dot_1-405B-Instruct-Turbo:kind${i}.units`
                ] = 1;
                short[`m${i}.units`] = 1;
            }

            expect(chunkAmounts(short)).toHaveLength(1);
            expect(chunkAmounts(long).length).toBeGreaterThan(1);
            expect(Object.assign({}, ...chunkAmounts(long))).toEqual(long);
        });
    });

    describe('counter kinds', () => {
        it("tells an actor's own month from the aggregates", () => {
            const uuid = '0f6a1b2c-3d4e-5f60-7182-93a4b5c6d7e8';
            expect(isBilledCounter(`metering:actor:${uuid}:2026-08`)).toBe(
                true,
            );
            expect(
                isBilledCounter(`metering:actor:${uuid}:app:app-1:2026-08`),
            ).toBe(false);
            expect(isBilledCounter(`metering:actor:${uuid}:apps:2026-08`)).toBe(
                false,
            );
            expect(isBilledCounter('metering:puter:412:2026-08')).toBe(false);
            expect(isBilledCounter('metering:app:app-1:412:2026-08')).toBe(
                false,
            );
        });

        it("tells an actor's own month from the aggregates under the v2 prefix", () => {
            const uuid = '0f6a1b2c-3d4e-5f60-7182-93a4b5c6d7e8';
            expect(
                isBilledCounter(`metering:v2:actor:${uuid}:2026-10`),
            ).toBe(true);
            expect(
                isBilledCounter(
                    `metering:v2:actor:${uuid}:app:app-1:2026-10`,
                ),
            ).toBe(false);
            expect(
                isBilledCounter(
                    `metering:v2:actor:${uuid}:detail:5:2026-10`,
                ),
            ).toBe(false);
            expect(
                isBilledCounter(
                    `metering:v2:actor:${uuid}:appdetail:app-1:5:2026-10`,
                ),
            ).toBe(false);
            expect(isBilledCounter('metering:v2:puter:412:2026-10')).toBe(
                false,
            );
            expect(
                isBilledCounter('metering:v2:app:app-1:412:2026-10'),
            ).toBe(false);
        });
    });

    describe('pending index entries', () => {
        it('round-trips a key that contains separators', () => {
            const key = 'metering:actor:abc-123:app:os-global:2026-08';
            const parsed = parsePendingEntry(`1750000000000:${key}`);
            expect(parsed).toEqual({ claimedAt: 1750000000000, key });
        });

        it('rejects entries it cannot trust', () => {
            expect(parsePendingEntry('garbage')).toBeNull();
            expect(parsePendingEntry('notanumber:key')).toBeNull();
            expect(parsePendingEntry('123:')).toBeNull();
        });
    });

    // -- Behaviour against a booted backend ---------------------------

    let server: PuterServer;
    let target: MeteringBufferStore;
    let kv: SystemKVStore;

    /** What the KV store itself holds, bypassing the buffer entirely. */
    const storedTotal = async (key: string): Promise<number> => {
        const { res } = await kv.get({ key });
        return (res as { total?: number } | null)?.total ?? 0;
    };

    const cacheKeys = async (): Promise<string[]> =>
        (await server.clients.redis.keys('meter:*')).sort();

    /** The real current month, so a key's TTL always lands in the future. */
    const currentMonth = (): string => {
        const now = new Date();
        return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    };

    beforeAll(async () => {
        server = await setupTestServer();
        target = server.stores.meteringBuffer;
        kv = server.stores.kv;
        // Stop the background flush loop so every test below drives flushing
        // explicitly. Otherwise a cycle firing mid-test would settle counters
        // the test is asserting are still buffered. The loop gets its own
        // server further down.
        await target.onServerShutdown();
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    // A fresh counter per test, and a clean cache, so nothing leaks between
    // tests through either layer.
    let key: string;
    beforeEach(async () => {
        key = `metering:actor:buf-${Math.random().toString(36).slice(2)}:${currentMonth()}`;
        const stale = await server.clients.redis.keys('meter:*');
        if (stale.length) await server.clients.redis.del(...stale);
    });

    describe('incr', () => {
        it('returns a running total without writing on every call', async () => {
            const first = await target.incr({
                key,
                pathAndAmountMap: { total: 10, 'ai:chat.count': 1 },
            });
            const second = await target.incr({
                key,
                pathAndAmountMap: { total: 5, 'ai:chat.count': 1 },
            });

            expect(first.res).toEqual({ total: 10, 'ai:chat': { count: 1 } });
            expect(second.res).toEqual({ total: 15, 'ai:chat': { count: 2 } });
            expect(first.exact).toBe(false);
            expect(await storedTotal(key)).toBe(0);
        });

        it('writes the accumulated total onward on flush', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 10 } });
            await target.incr({ key, pathAndAmountMap: { total: 5 } });

            await target.flushCycle();

            expect(await storedTotal(key)).toBe(15);
        });

        it('collapses many increments into a single write', async () => {
            const incrSpy = vi.spyOn(kv, 'incr');
            for (let i = 0; i < 5; i++) {
                await target.incr({
                    key,
                    pathAndAmountMap: { total: 2, 'ai:chat.count': 1 },
                });
            }
            expect(incrSpy).not.toHaveBeenCalled();

            await target.flushCycle();

            expect(incrSpy).toHaveBeenCalledTimes(1);
            const { res } = await kv.get({ key });
            expect(res).toEqual({ total: 10, 'ai:chat': { count: 5 } });
            incrSpy.mockRestore();
        });

        it('splits a counter too wide for one expression across writes', async () => {
            // Buffering is what makes this reachable: a single call meters a
            // handful of paths, but a cycle's worth of calls for a busy counter
            // adds up past what one update expression can hold.
            const paths: Record<string, number> = {};
            for (let i = 0; i < 60; i++) paths[`ai${i}.units`] = 1;
            await target.incr({ key, pathAndAmountMap: paths });

            const incrSpy = vi.spyOn(kv, 'incr');
            await target.flushCycle();

            expect(incrSpy.mock.calls.length).toBeGreaterThan(1);
            for (const [input] of incrSpy.mock.calls) {
                expect(
                    incrExpressionBytes(Object.keys(input.pathAndAmountMap)),
                ).toBeLessThanOrEqual(INCR_EXPRESSION_BUDGET_BYTES);
            }
            incrSpy.mockRestore();

            const stored = flattenAmounts((await kv.get({ key })).res);
            expect(Object.keys(stored)).toHaveLength(60);
        });

        it('settles a counter whose paths are long, losing nothing', async () => {
            // A count-based split accepted these and the store rejected the
            // write, which cost the whole counter: two models' worth of long
            // usage types renders past what one expression can hold.
            const models = [
                'together:meta-llama/Meta-Llama-3_dot_1-405B-Instruct-Turbo',
                'openrouter:anthropic/claude-sonnet-4_dot_5-20250929',
            ];
            const paths: Record<string, number> = { total: 12 };
            for (const model of models) {
                for (const kind of [
                    'input_tokens',
                    'output_tokens',
                    'cache_read_input_tokens',
                    'usd_cents',
                ]) {
                    for (const field of ['units', 'cost', 'count'])
                        paths[`${model}:${kind}.${field}`] = 1;
                }
            }
            await target.incr({ key, pathAndAmountMap: paths });

            const incrSpy = vi.spyOn(kv, 'incr');
            const logged = vi
                .spyOn(console, 'error')
                .mockImplementation(() => {});
            await target.flushCycle();
            expect(logged).not.toHaveBeenCalled();
            logged.mockRestore();

            // The store the real deployment writes to rejects an expression
            // past its limit outright, so what matters is that none of these
            // writes was ever built that big.
            for (const [input] of incrSpy.mock.calls) {
                expect(
                    incrExpressionBytes(Object.keys(input.pathAndAmountMap)),
                ).toBeLessThanOrEqual(INCR_EXPRESSION_BUDGET_BYTES);
            }
            incrSpy.mockRestore();

            const stored = flattenAmounts((await kv.get({ key })).res);
            expect(stored).toEqual(paths);
        });

        it('counts what is already stored when it first sees a counter', async () => {
            await kv.incr({ key, pathAndAmountMap: { total: 80 } });

            const { res } = await target.incr({
                key,
                pathAndAmountMap: { total: 5 },
            });

            expect((res as { total: number }).total).toBe(85);
        });

        it('keeps fractional costs exact through a flush', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 0.25 } });
            const { res } = await target.incr({
                key,
                pathAndAmountMap: { total: 0.5 },
            });

            expect((res as { total: number }).total).toBe(0.75);
            await target.flushCycle();
            expect(await storedTotal(key)).toBe(0.75);
        });

        it('records the increment even when the cache is unreachable', async () => {
            const boom = vi
                .spyOn(
                    server.clients.redis as unknown as {
                        meterIncr: () => Promise<never>;
                    },
                    'meterIncr',
                )
                .mockRejectedValue(new Error('cache down'));

            const { res, exact } = await target.incr({
                key,
                pathAndAmountMap: { total: 9 },
            });

            // Written straight through, so it is authoritative and exact.
            expect(exact).toBe(true);
            expect((res as { total: number }).total).toBe(9);
            expect(await storedTotal(key)).toBe(9);
            boom.mockRestore();
        });

        /** A store error as the AWS SDK shapes one. */
        const storeError = (httpStatusCode?: number, attempts = 1) =>
            Object.assign(new Error('store down'), {
                $metadata: { httpStatusCode, attempts },
            });

        it('reports an increment neither write applied as safe to resend', async () => {
            const redis = server.clients.redis as unknown as {
                meterIncr: () => Promise<never>;
            };
            const unsent = vi
                .spyOn(redis, 'meterIncr')
                .mockRejectedValue(new Error(REDIS_UNAVAILABLE_MESSAGE));
            const down = vi
                .spyOn(kv, 'incr')
                .mockRejectedValue(storeError(400));
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                await expect(
                    target.incr({ key, pathAndAmountMap: { total: 3 } }),
                ).rejects.toBeInstanceOf(IncrNotAppliedError);
            } finally {
                unsent.mockRestore();
                down.mockRestore();
                warn.mockRestore();
            }
        });

        it.each([
            ['timed out', storeError(undefined)],
            ['failed on the server', storeError(500)],
            ['was refused after a retry', storeError(400, 2)],
            ['failed without a status', new Error('socket hang up')],
        ])(
            'does not call an increment unapplied when its direct write %s',
            async (_case, writeError) => {
                const redis = server.clients.redis as unknown as {
                    meterIncr: () => Promise<never>;
                };
                const unsent = vi
                    .spyOn(redis, 'meterIncr')
                    .mockRejectedValue(new Error(REDIS_UNAVAILABLE_MESSAGE));
                const down = vi.spyOn(kv, 'incr').mockRejectedValue(writeError);
                const warn = vi
                    .spyOn(console, 'warn')
                    .mockImplementation(() => {});
                let failure: unknown = null;
                try {
                    await target.incr({ key, pathAndAmountMap: { total: 3 } });
                } catch (e) {
                    failure = e;
                } finally {
                    unsent.mockRestore();
                    down.mockRestore();
                    warn.mockRestore();
                }
                expect(failure).toBeInstanceOf(Error);
                expect(failure).not.toBeInstanceOf(IncrNotAppliedError);
            },
        );

        it('does not call an increment unapplied when its buffering may land', async () => {
            const redis = server.clients.redis as unknown as {
                meterIncr: () => Promise<never>;
            };
            const late = vi
                .spyOn(redis, 'meterIncr')
                .mockRejectedValue(new Error('Command timed out'));
            const down = vi.spyOn(kv, 'incr').mockRejectedValue(storeError(400));
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                let failure: unknown = null;
                try {
                    await target.incr({ key, pathAndAmountMap: { total: 3 } });
                } catch (e) {
                    failure = e;
                }
                expect(failure).toBeInstanceOf(Error);
                expect(failure).not.toBeInstanceOf(IncrNotAppliedError);
            } finally {
                late.mockRestore();
                down.mockRestore();
                warn.mockRestore();
            }
        });

        it('counts an increment once when its buffering times out but lands', async () => {
            const redis = server.clients.redis as unknown as {
                meterIncr: (...args: string[]) => Promise<unknown>;
            };
            const real = redis.meterIncr.bind(redis);
            const late = vi
                .spyOn(redis, 'meterIncr')
                .mockImplementationOnce(async (...args) => {
                    await real(...args);
                    throw new Error('Command timed out');
                });
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

            const { res, exact } = await target.incr({
                key,
                pathAndAmountMap: { total: 6 },
            });
            late.mockRestore();
            warn.mockRestore();

            expect(exact).toBe(true);
            expect((res as { total: number }).total).toBe(6);
            await target.flushCycle();
            expect(await storedTotal(key)).toBe(6);
        });

        it('drops the cached base past fail-fast, without waiting on it', async () => {
            const redis = server.clients.redis as unknown as {
                meterIncr: (...args: string[]) => Promise<unknown>;
                del: (...keys: string[]) => Promise<number>;
            };
            const timedOut = vi
                .spyOn(redis, 'meterIncr')
                .mockRejectedValueOnce(new Error('Command timed out'))
                .mockResolvedValueOnce([[], [], [], '', '']);
            const undoScoped: boolean[] = [];
            const del = vi.spyOn(redis, 'del').mockImplementationOnce(() => {
                undoScoped.push(isSendingUndo());
                return new Promise(() => {});
            });
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

            const { exact } = await target.incr({
                key,
                pathAndAmountMap: { total: 2 },
            });
            timedOut.mockRestore();
            del.mockRestore();
            warn.mockRestore();

            expect(exact).toBe(true);
            expect(undoScoped).toEqual([true]);
        }, 5000);

        it('answers without waiting on the undo of a timed-out buffering', async () => {
            const redis = server.clients.redis as unknown as {
                meterIncr: (...args: string[]) => Promise<unknown>;
            };
            const stuck = vi
                .spyOn(redis, 'meterIncr')
                .mockRejectedValueOnce(new Error('Command timed out'))
                .mockReturnValueOnce(new Promise(() => {}));
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

            const { exact } = await target.incr({
                key,
                pathAndAmountMap: { total: 2 },
            });
            stuck.mockRestore();
            warn.mockRestore();

            expect(exact).toBe(true);
        }, 5000);

        it('counts an increment once when the base read fails after buffering', async () => {
            await kv.incr({ key, pathAndAmountMap: { total: 80 } });
            const boom = vi
                .spyOn(kv, 'get')
                .mockRejectedValueOnce(new Error('store read failed'));
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

            const { res, exact } = await target.incr({
                key,
                pathAndAmountMap: { total: 5 },
            });
            boom.mockRestore();
            warn.mockRestore();

            // Written through for an authoritative total...
            expect(exact).toBe(true);
            expect((res as { total: number }).total).toBe(85);
            expect(await storedTotal(key)).toBe(85);

            // ...and no longer buffered, so the flush adds nothing.
            await target.flushCycle();
            expect(await storedTotal(key)).toBe(85);
            const read = await target.get({ key });
            expect((read.res as { total: number }).total).toBe(85);
        });

        it('keeps the buffered increment when the base read and the write-through both fail', async () => {
            await kv.incr({ key, pathAndAmountMap: { total: 80 } });
            const readBoom = vi
                .spyOn(kv, 'get')
                .mockRejectedValueOnce(new Error('store read failed'));
            const writeBoom = vi
                .spyOn(kv, 'incr')
                .mockRejectedValueOnce(new Error('store write failed'));
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

            await expect(
                target.incr({ key, pathAndAmountMap: { total: 5 } }),
            ).rejects.toThrow('store write failed');
            readBoom.mockRestore();
            writeBoom.mockRestore();
            warn.mockRestore();

            await target.flushCycle();
            expect(await storedTotal(key)).toBe(85);
        });
    });

    describe('incrAux', () => {
        it('defers aggregate writes to the flush loop', async () => {
            await target.incrAux({ key, pathAndAmountMap: { total: 7 } });
            expect(await storedTotal(key)).toBe(0);

            await target.flushCycle();
            expect(await storedTotal(key)).toBe(7);
        });

        it('records the aggregate even when the cache is unreachable', async () => {
            const boom = vi
                .spyOn(
                    server.clients.redis as unknown as {
                        meterIncr: () => Promise<never>;
                    },
                    'meterIncr',
                )
                .mockRejectedValue(new Error('cache down'));

            await target.incrAux({ key, pathAndAmountMap: { total: 4 } });

            expect(await storedTotal(key)).toBe(4);
            boom.mockRestore();
        });
        it('counts an aggregate once when its buffering times out but lands', async () => {
            const redis = server.clients.redis as unknown as {
                meterIncr: (...args: string[]) => Promise<unknown>;
            };
            const real = redis.meterIncr.bind(redis);
            const late = vi
                .spyOn(redis, 'meterIncr')
                .mockImplementationOnce(async (...args) => {
                    await real(...args);
                    throw new Error('Command timed out');
                });
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

            await target.incrAux({ key, pathAndAmountMap: { total: 3 } });
            late.mockRestore();
            warn.mockRestore();

            await target.flushCycle();
            expect(await storedTotal(key)).toBe(3);
        });
    });

    describe('get', () => {
        it('reads back increments that have not been written onward', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 12 } });

            const { res } = await target.get({ key });
            expect((res as { total: number }).total).toBe(12);
            expect(await storedTotal(key)).toBe(0);
        });

        /** Holds `method` on `target` until the returned release is called. */
        const holdCalls = <T extends object>(on: T, method: keyof T) => {
            let release: () => void = () => {};
            const gate = new Promise<void>((r) => (release = r));
            const real = (on[method] as (...a: unknown[]) => unknown).bind(on);
            const spy = vi
                .spyOn(on, method as never)
                .mockImplementation((async (...args: unknown[]) => {
                    await gate;
                    return real(...args);
                }) as never);
            return { spy, release };
        };
        const readTotal = async () =>
            ((await target.get({ key })).res as { total?: number } | null)
                ?.total ?? 0;

        it('counts usage a flush has claimed but not yet written onward', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 10 } });
            const write = holdCalls(kv, 'incr');
            try {
                const flushing = target.flushCycle();
                await vi.waitFor(() => expect(write.spy).toHaveBeenCalled());
                expect(await readTotal()).toBe(10);
                write.release();
                await flushing;
            } finally {
                write.spy.mockRestore();
            }
            expect(await readTotal()).toBe(10);
            expect(await storedTotal(key)).toBe(10);
        });

        it('counts usage written onward until its settle lands', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 10 } });
            await target.flushCycle();
            await target.incr({ key, pathAndAmountMap: { total: 5 } });
            const redis = server.clients.redis as unknown as {
                meterSettle: (...args: string[]) => Promise<number>;
            };
            const settle = holdCalls(redis, 'meterSettle');
            try {
                const flushing = target.flushCycle();
                await vi.waitFor(() => expect(settle.spy).toHaveBeenCalled());
                expect(await storedTotal(key)).toBe(15);
                expect(await readTotal()).toBe(15);
                settle.release();
                await flushing;
            } finally {
                settle.spy.mockRestore();
            }
            expect(await readTotal()).toBe(15);
        });

        it('counts a claim in array reads too', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 4 } });
            const write = holdCalls(kv, 'incr');
            try {
                const flushing = target.flushCycle();
                await vi.waitFor(() => expect(write.spy).toHaveBeenCalled());
                const { res } = await target.get({ key: [key] });
                expect((res as [{ total: number }])[0].total).toBe(4);
                write.release();
                await flushing;
            } finally {
                write.spy.mockRestore();
            }
        });

        it('counts a claim in the running total incr returns', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 10 } });
            const write = holdCalls(kv, 'incr');
            try {
                const flushing = target.flushCycle();
                await vi.waitFor(() => expect(write.spy).toHaveBeenCalled());
                const { res } = await target.incr({
                    key,
                    pathAndAmountMap: { total: 5 },
                });
                expect((res as { total: number }).total).toBe(15);
                write.release();
                await flushing;
            } finally {
                write.spy.mockRestore();
            }
        });

        it('counts another flush’s claim in an exact read', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 10 } });
            const write = holdCalls(kv, 'incr');
            try {
                const flushing = target.flushCycle();
                await vi.waitFor(() => expect(write.spy).toHaveBeenCalled());
                const { res } = await target.readExact({ key });
                expect((res as { total: number }).total).toBe(10);
                write.release();
                await flushing;
            } finally {
                write.spy.mockRestore();
            }
            const { res } = await target.readExact({ key });
            expect((res as { total: number }).total).toBe(10);
        });

        it('misses nothing in an exact read when a flush lands between its reads', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 10 } });
            const write = holdCalls(kv, 'incr');
            const flushing = target.flushCycle();
            await vi.waitFor(() => expect(write.spy).toHaveBeenCalled());

            // The store read sees the counter from before the flush's write;
            // the flush then writes it and leaves its claim before any claim
            // read that follows the store read.
            let storeReadStarted = false;
            let flushed!: Promise<void>;
            const realGet = kv.get.bind(kv);
            const get = vi.spyOn(kv, 'get').mockImplementation(async (args) => {
                if (!args.consistentRead || args.key !== key) {
                    return realGet(args);
                }
                if (storeReadStarted) return realGet(args);
                storeReadStarted = true;
                const before = await realGet(args);
                write.release();
                flushed = flushing.then(() => {});
                await flushed;
                return before;
            });
            const redis = server.clients.redis as unknown as {
                meterRead: (...args: string[]) => Promise<unknown>;
            };
            const realRead = redis.meterRead.bind(redis);
            const read = vi
                .spyOn(redis, 'meterRead')
                .mockImplementation(async (...args: string[]) => {
                    if (storeReadStarted) {
                        await vi.waitFor(() => expect(flushed).toBeDefined());
                        await flushed;
                    }
                    return realRead(...args);
                });
            try {
                const { res } = await target.readExact({ key });
                expect((res as { total: number }).total).toBe(10);
            } finally {
                get.mockRestore();
                read.mockRestore();
                write.spy.mockRestore();
                await flushing;
            }
            expect(await storedTotal(key)).toBe(10);
        });

        it('counts nothing twice in an exact read when a flush lands during its store read', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 10 } });
            const write = holdCalls(kv, 'incr');
            const flushing = target.flushCycle();
            await vi.waitFor(() => expect(write.spy).toHaveBeenCalled());

            // The claim was read with the amount still on it; the store read
            // then sees it written.
            let landed = false;
            const realGet = kv.get.bind(kv);
            const get = vi.spyOn(kv, 'get').mockImplementation(async (args) => {
                if (args.consistentRead && args.key === key && !landed) {
                    landed = true;
                    write.release();
                    await flushing;
                }
                return realGet(args);
            });
            try {
                const { res } = await target.readExact({ key });
                expect((res as { total: number }).total).toBe(10);
            } finally {
                get.mockRestore();
                write.spy.mockRestore();
                await flushing;
            }
        });

        it('counts usage behind another flush’s claim in an exact read', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 10 } });
            const write = holdCalls(kv, 'incr');
            try {
                const flushing = target.flushCycle();
                await vi.waitFor(() => expect(write.spy).toHaveBeenCalled());
                // Arrives while the claim is out, so it can't be flushed yet.
                await target.incr({ key, pathAndAmountMap: { total: 5 } });
                const { res } = await target.readExact({ key });
                expect((res as { total: number }).total).toBe(15);
                write.release();
                await flushing;
            } finally {
                write.spy.mockRestore();
            }
        });

        /**
         * Lets a held flush finish during the first consistent store read of
         * `key`, which then answers with what the store holds afterwards.
         */
        const landDuringStoreRead = (
            release: () => void,
            flushing: Promise<unknown>,
        ) => {
            let landed = false;
            const realGet = kv.get.bind(kv);
            return vi.spyOn(kv, 'get').mockImplementation(async (args) => {
                const ours = Array.isArray(args.key)
                    ? args.key.includes(key)
                    : args.key === key;
                if (args.consistentRead && ours && !landed) {
                    landed = true;
                    release();
                    await flushing;
                }
                return realGet(args);
            });
        };

        for (const shape of ['single', 'array'] as const) {
            it(`counts nothing twice in ${shape === 'single' ? 'a single' : 'an array'} read without a base when a flush lands during it`, async () => {
                await target.incr({ key, pathAndAmountMap: { total: 10 } });
                // No cached base: the counter is new to the store.
                await target.forgetBase(key);
                const write = holdCalls(kv, 'incr');
                const flushing = target.flushCycle();
                await vi.waitFor(() => expect(write.spy).toHaveBeenCalled());
                const get = landDuringStoreRead(write.release, flushing);
                try {
                    const { res } = await target.get({
                        key: shape === 'single' ? key : [key],
                    });
                    const value = (
                        shape === 'single' ? res : (res as unknown[])[0]
                    ) as { total: number };
                    expect(value.total).toBe(10);
                } finally {
                    get.mockRestore();
                    write.spy.mockRestore();
                    await flushing;
                }
            });
        }

        it('counts nothing twice in an increment without a base when a flush lands during it', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 10 } });
            const write = holdCalls(kv, 'incr');
            const flushing = target.flushCycle();
            await vi.waitFor(() => expect(write.spy).toHaveBeenCalled());
            const get = landDuringStoreRead(write.release, flushing);
            try {
                const { res } = await target.incr({
                    key,
                    pathAndAmountMap: { total: 5 },
                });
                expect((res as { total: number }).total).toBe(15);
            } finally {
                get.mockRestore();
                write.spy.mockRestore();
                await flushing;
            }
            expect(await readTotal()).toBe(15);
        });

        for (const shape of ['single', 'array', 'exact', 'incr'] as const) {
            it(`counts a write once in ${shape === 'incr' ? 'an increment' : `a ${shape} read`} while it has landed but is not applied`, async () => {
                await target.incr({ key, pathAndAmountMap: { total: 10 } });
                const redis = server.clients.redis as unknown as {
                    meterApply: (...args: string[]) => Promise<number>;
                };
                // The store has the write; the claim still holds its amounts.
                const apply = holdCalls(redis, 'meterApply');
                const flushing = target.flushCycle();
                const own = shape === 'incr' ? 5 : 0;
                try {
                    await vi.waitFor(() =>
                        expect(apply.spy).toHaveBeenCalled(),
                    );
                    expect(await storedTotal(key)).toBe(10);
                    const { res } =
                        shape === 'incr'
                            ? await target.incr({
                                  key,
                                  pathAndAmountMap: { total: own },
                              })
                            : shape === 'exact'
                              ? await target.readExact({ key })
                              : await target.get({
                                    key: shape === 'single' ? key : [key],
                                });
                    const value = (
                        shape === 'array' ? (res as unknown[])[0] : res
                    ) as { total: number };
                    expect(value.total).toBe(10 + own);
                    // Nothing read mid-write is kept as the base.
                    expect(
                        await server.clients.redis.exists(
                            `meter:base:{${bucketTag(key)}}:${key}`,
                        ),
                    ).toBe(0);
                } finally {
                    apply.release();
                    await flushing;
                    apply.spy.mockRestore();
                }
                expect(await readTotal()).toBe(10 + own);
            });
        }

        it('counts a write once when it is sent and lands between a read’s snapshots', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 10 } });
            const redis = server.clients.redis as unknown as {
                meterIntent: (...args: string[]) => Promise<string | null>;
                meterApply: (...args: string[]) => Promise<number>;
            };
            const intent = holdCalls(redis, 'meterIntent');
            const apply = holdCalls(redis, 'meterApply');
            const flushing = target.flushCycle();
            await vi.waitFor(() => expect(intent.spy).toHaveBeenCalled());

            // The claim is read before its write is sent; the store read that
            // follows sees the write, and the claim still holds its amounts.
            let reads = 0;
            const realGet = kv.get.bind(kv);
            const get = vi.spyOn(kv, 'get').mockImplementation(async (args) => {
                if (args.consistentRead && args.key === key && ++reads === 1) {
                    intent.release();
                    await vi.waitFor(() =>
                        expect(apply.spy).toHaveBeenCalled(),
                    );
                }
                return realGet(args);
            });
            try {
                expect(await readTotal()).toBe(10);
                expect(reads).toBe(2);
            } finally {
                get.mockRestore();
                intent.release();
                apply.release();
                await flushing;
                intent.spy.mockRestore();
                apply.spy.mockRestore();
            }
        });

        it('lays no base from a store read a write has since passed', async () => {
            await kv.incr({ key, pathAndAmountMap: { total: 10 } });
            const redis = server.clients.redis as unknown as {
                meterSeed: (...args: string[]) => Promise<number>;
                meterSettle: (...args: string[]) => Promise<number>;
            };
            const settle = holdCalls(redis, 'meterSettle');
            const realSeed = redis.meterSeed.bind(redis);
            let flushing: Promise<number> | undefined;
            // The increment is written onward and applied after its store
            // read, before the base from that read is laid.
            const seed = vi
                .spyOn(redis, 'meterSeed')
                .mockImplementationOnce(async (...args: string[]) => {
                    flushing = target.flushCycle();
                    await vi.waitFor(() =>
                        expect(settle.spy).toHaveBeenCalled(),
                    );
                    return realSeed(...args);
                });
            try {
                const { res } = await target.incr({
                    key,
                    pathAndAmountMap: { total: 5 },
                });
                expect((res as { total: number }).total).toBe(15);
                expect(seed).toHaveBeenCalledTimes(1);
                expect(await storedTotal(key)).toBe(15);
                // A base of 10 would hide the 5 until the settle replaced it.
                expect(await readTotal()).toBe(15);
            } finally {
                seed.mockRestore();
                settle.release();
                await flushing;
                settle.spy.mockRestore();
            }
            expect(await readTotal()).toBe(15);
        });

        for (const flush of [false, true]) {
            it(`keeps a buffered increment once when seeding fails ${flush ? 'after' : 'before'} a flush`, async () => {
                await kv.incr({ key, pathAndAmountMap: { total: 10 } });
                const redis = server.clients.redis as unknown as {
                    meterSeed: (...args: string[]) => Promise<number>;
                };
                const seed = vi
                    .spyOn(redis, 'meterSeed')
                    .mockImplementationOnce(async () => {
                        if (flush) await target.flushCycle();
                        throw new Error('cache unavailable');
                    });
                try {
                    const { res, exact } = await target.incr({
                        key,
                        pathAndAmountMap: { total: 5 },
                    });
                    expect(seed).toHaveBeenCalledOnce();
                    expect(res).toEqual({ total: 15 });
                    expect(exact).toBe(false);
                    expect(await storedTotal(key)).toBe(flush ? 15 : 10);
                    await target.flushCycle();
                    expect(await storedTotal(key)).toBe(15);
                    expect(await readTotal()).toBe(15);
                } finally {
                    seed.mockRestore();
                }
            });
        }

        it('answers a read from the store when its base cannot be cached', async () => {
            await kv.incr({ key, pathAndAmountMap: { total: 10 } });
            const redis = server.clients.redis as unknown as {
                meterSeed: (...args: string[]) => Promise<number>;
            };
            const seed = vi
                .spyOn(redis, 'meterSeed')
                .mockRejectedValue(new Error('cache unavailable'));
            try {
                expect(await readTotal()).toBe(10);
                const { res } = await target.get({ key: [key] });
                expect(res).toEqual([{ total: 10 }]);
                expect(seed).toHaveBeenCalledTimes(2);
            } finally {
                seed.mockRestore();
            }
        });

        it('reads a written-through increment once the cache is back', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 10 } });
            await target.flushCycle();
            const redis = server.clients.redis as unknown as {
                meterIncr: (...args: string[]) => Promise<unknown>;
            };
            const failing = vi
                .spyOn(redis, 'meterIncr')
                .mockRejectedValueOnce(new Error('cache down'));
            const { res, exact } = await target.incr({
                key,
                pathAndAmountMap: { total: 5 },
            });
            failing.mockRestore();
            expect(exact).toBe(true);
            expect((res as { total: number }).total).toBe(15);
            expect(await readTotal()).toBe(15);
        });

        it('reads the store consistently when no base is cached', async () => {
            await kv.incr({ key, pathAndAmountMap: { total: 3 } });
            const get = vi.spyOn(kv, 'get');
            try {
                expect(await readTotal()).toBe(3);
                expect(get).toHaveBeenCalledWith(
                    expect.objectContaining({ key, consistentRead: true }),
                );
            } finally {
                get.mockRestore();
            }
        });

        it('can bypass a cached base while retaining pending increments', async () => {
            await kv.incr({ key, pathAndAmountMap: { total: 10 } });
            await target.incr({ key, pathAndAmountMap: { total: 2 } });
            await kv.incr({ key, pathAndAmountMap: { total: 5 } });

            expect(await readTotal()).toBe(12);
            const { res } = await target.get({ key, bypassBase: true });
            expect(res).toEqual({ total: 17 });
        });

        it('caches what an array read fetched for each counter', async () => {
            const keys = [`${key}:a`, `${key}:b`];
            await kv.incr({ key: keys[0]!, pathAndAmountMap: { total: 1 } });
            await kv.incr({ key: keys[1]!, pathAndAmountMap: { total: 2 } });
            const get = vi.spyOn(kv, 'get');
            try {
                await target.get({ key: keys });
                const { res } = await target.get({ key: keys });
                expect(res).toEqual([{ total: 1 }, { total: 2 }]);
                expect(get).toHaveBeenCalledTimes(1);
            } finally {
                get.mockRestore();
            }
        });

        it('reads the store again once a base cached by a read expires', async () => {
            await kv.incr({ key, pathAndAmountMap: { total: 3 } });
            expect(await readTotal()).toBe(3);
            // Another deployment's write, which the cached base hides.
            await kv.incr({ key, pathAndAmountMap: { total: 4 } });
            expect(await readTotal()).toBe(3);
            vi.useFakeTimers({ toFake: ['Date'] });
            const get = vi.spyOn(kv, 'get');
            try {
                vi.setSystemTime(Date.now() + BASE_TTL_MS + 1_000);
                expect(await readTotal()).toBe(7);
                expect(await readTotal()).toBe(7);
                expect(get).toHaveBeenCalledTimes(1);
            } finally {
                get.mockRestore();
                vi.useRealTimers();
            }
        });

        for (const shape of ['single', 'array', 'exact'] as const) {
            it(`does not retry a ${shape} store read when only new increments arrive`, async () => {
                await kv.incr({ key, pathAndAmountMap: { total: 100 } });
                await target.incrAux({ key, pathAndAmountMap: { total: 10 } });
                const dynamo = server.clients.dynamo;
                const realGet = dynamo.get.bind(dynamo);
                const realBatchGet = dynamo.batchGet.bind(dynamo);
                let storeReads = 0;
                const increment = async () => {
                    storeReads++;
                    await target.incrAux({
                        key,
                        pathAndAmountMap: { total: 5 },
                    });
                };
                const get = vi
                    .spyOn(dynamo, 'get')
                    .mockImplementation(async (...args) => {
                        const result = await realGet(...args);
                        if (args[1].key === key) await increment();
                        return result;
                    });
                const batchGet = vi
                    .spyOn(dynamo, 'batchGet')
                    .mockImplementation(async (...args) => {
                        const result = await realBatchGet(...args);
                        if (args[0].some(({ items }) => items.key === key))
                            await increment();
                        return result;
                    });
                const redis = server.clients.redis as unknown as {
                    meterRead: (...args: string[]) => Promise<unknown>;
                };
                const read = vi.spyOn(redis, 'meterRead');
                try {
                    const { res } =
                        shape === 'exact'
                            ? await target.readExact({ key })
                            : await target.get({
                                  key: shape === 'single' ? key : [key],
                              });
                    const value = (
                        shape === 'array' ? (res as unknown[])[0] : res
                    ) as { total: number };
                    expect(value.total).toBe(110);
                    expect(storeReads).toBe(1);
                    expect(read).toHaveBeenCalledTimes(2);
                } finally {
                    get.mockRestore();
                    batchGet.mockRestore();
                    read.mockRestore();
                }
                expect(await readTotal()).toBe(115);
            });

            it(`retries a ${shape} read when new increments hide a completed flush`, async () => {
                await kv.incr({ key, pathAndAmountMap: { total: 0 } });
                await target.incrAux({ key, pathAndAmountMap: { total: 10 } });
                const dynamo = server.clients.dynamo;
                const write = holdCalls(dynamo, 'update');
                const flushing = target.flushCycle();
                await vi.waitFor(() => expect(write.spy).toHaveBeenCalled());
                const realGet = dynamo.get.bind(dynamo);
                const realBatchGet = dynamo.batchGet.bind(dynamo);
                let storeReads = 0;
                const land = async () => {
                    if (++storeReads !== 1) return;
                    write.release();
                    await flushing;
                    await target.incrAux({
                        key,
                        pathAndAmountMap: { total: 20 },
                    });
                };
                const get = vi
                    .spyOn(dynamo, 'get')
                    .mockImplementation(async (...args) => {
                        if (args[1].key === key) await land();
                        return realGet(...args);
                    });
                const batchGet = vi
                    .spyOn(dynamo, 'batchGet')
                    .mockImplementation(async (...args) => {
                        if (args[0].some(({ items }) => items.key === key))
                            await land();
                        return realBatchGet(...args);
                    });
                try {
                    const { res } =
                        shape === 'exact'
                            ? await target.readExact({ key })
                            : await target.get({
                                  key: shape === 'single' ? key : [key],
                              });
                    const value = (
                        shape === 'array' ? (res as unknown[])[0] : res
                    ) as { total: number };
                    expect(value.total).toBe(30);
                    expect(storeReads).toBe(2);
                } finally {
                    get.mockRestore();
                    batchGet.mockRestore();
                    write.release();
                    await flushing;
                    write.spy.mockRestore();
                }
            });
        }

        it('keeps changed counters together in a batch retry', async () => {
            const keys = [`${key}:a`, `${key}:b`];
            await Promise.all(
                keys.map((k) =>
                    kv.incr({ key: k, pathAndAmountMap: { total: 0 } }),
                ),
            );
            await Promise.all(
                keys.map((k) =>
                    target.incrAux({ key: k, pathAndAmountMap: { total: 10 } }),
                ),
            );
            const dynamo = server.clients.dynamo;
            const realBatchGet = dynamo.batchGet.bind(dynamo);
            const write = holdCalls(dynamo, 'update');
            const flushing = target.flushCycle();
            await vi.waitFor(() => expect(write.spy).toHaveBeenCalledTimes(2));
            const batches: string[][] = [];
            const batchGet = vi
                .spyOn(dynamo, 'batchGet')
                .mockImplementation(async (...args) => {
                    batches.push(
                        args[0].map(({ items }) => items.key as string),
                    );
                    if (batches.length === 1) {
                        write.release();
                        await flushing;
                    }
                    return realBatchGet(...args);
                });
            const get = vi.spyOn(dynamo, 'get');
            try {
                expect((await target.get({ key: keys })).res).toEqual([
                    { total: 10 },
                    { total: 10 },
                ]);
                expect(batches).toHaveLength(2);
                expect(batches.map((batch) => batch.sort())).toEqual([
                    keys,
                    keys,
                ]);
                expect(get).not.toHaveBeenCalled();
            } finally {
                batchGet.mockRestore();
                get.mockRestore();
                write.release();
                await flushing;
                write.spy.mockRestore();
            }
        });

        it('detects a whole flush between snapshots with no outstanding claim', async () => {
            await kv.incr({ key, pathAndAmountMap: { total: 0 } });
            await target.incrAux({ key, pathAndAmountMap: { total: 10 } });
            const dynamo = server.clients.dynamo;
            const realGet = dynamo.get.bind(dynamo);
            let reads = 0;
            const get = vi
                .spyOn(dynamo, 'get')
                .mockImplementation(async (...args) => {
                    if (args[1].key === key && ++reads === 1) {
                        await target.flushCycle();
                        await target.incrAux({
                            key,
                            pathAndAmountMap: { total: 20 },
                        });
                    }
                    return realGet(...args);
                });
            try {
                expect(await readTotal()).toBe(30);
                expect(reads).toBe(2);
            } finally {
                get.mockRestore();
            }
        });

        it('retries a decreasing buffer even when the flush metadata is unchanged', async () => {
            await kv.incr({ key, pathAndAmountMap: { total: 100 } });
            await target.incrAux({ key, pathAndAmountMap: { total: 10 } });
            const dynamo = server.clients.dynamo;
            const realGet = dynamo.get.bind(dynamo);
            let reads = 0;
            const get = vi
                .spyOn(dynamo, 'get')
                .mockImplementation(async (...args) => {
                    const result = await realGet(...args);
                    if (args[1].key === key && ++reads === 1) {
                        await target.incrAux({
                            key,
                            pathAndAmountMap: { total: -5 },
                        });
                    }
                    return result;
                });
            try {
                expect(await readTotal()).toBe(105);
                expect(reads).toBe(2);
            } finally {
                get.mockRestore();
            }
        });

        it('detects applied paths while the claim id and fence token stay unchanged', async () => {
            await kv.incr({ key, pathAndAmountMap: { total: 0 } });
            await target.incrAux({ key, pathAndAmountMap: { total: 10 } });
            const dynamo = server.clients.dynamo;
            const redis = server.clients.redis as unknown as {
                meterSettle: (...args: string[]) => Promise<number>;
            };
            const write = holdCalls(dynamo, 'update');
            const settle = holdCalls(redis, 'meterSettle');
            const flushing = target.flushCycle();
            await vi.waitFor(() => expect(write.spy).toHaveBeenCalled());
            const realGet = dynamo.get.bind(dynamo);
            let reads = 0;
            const get = vi
                .spyOn(dynamo, 'get')
                .mockImplementation(async (...args) => {
                    if (args[1].key === key && ++reads === 1) {
                        write.release();
                        await vi.waitFor(() =>
                            expect(settle.spy).toHaveBeenCalled(),
                        );
                        await target.incrAux({
                            key,
                            pathAndAmountMap: { total: 20 },
                        });
                    }
                    return realGet(...args);
                });
            try {
                expect(await readTotal()).toBe(30);
                expect(reads).toBe(2);
            } finally {
                get.mockRestore();
                write.release();
                settle.release();
                await flushing;
                write.spy.mockRestore();
                settle.spy.mockRestore();
            }
        });

        it('does not retry unchanged amounts when another counter advances the bucket token', async () => {
            await kv.incr({ key, pathAndAmountMap: { total: 100 } });
            let other = `${key}:other`;
            for (let i = 0; bucketTag(other) !== bucketTag(key); i++)
                other = `${key}:${i}`;
            await kv.incr({ key: other, pathAndAmountMap: { total: 0 } });
            await target.incrAux({
                key: other,
                pathAndAmountMap: { total: 10 },
            });
            const dynamo = server.clients.dynamo;
            const realGet = dynamo.get.bind(dynamo);
            let reads = 0;
            const get = vi
                .spyOn(dynamo, 'get')
                .mockImplementation(async (...args) => {
                    if (args[1].key === key && ++reads === 1)
                        await target.flushCycle();
                    return realGet(...args);
                });
            try {
                expect(await readTotal()).toBe(100);
                expect(reads).toBe(1);
            } finally {
                get.mockRestore();
            }
        });

        it('recovers a failed initial cache snapshot before retrying the batch', async () => {
            await kv.incr({ key, pathAndAmountMap: { total: 100 } });
            await target.incrAux({ key, pathAndAmountMap: { total: 10 } });
            const redis = server.clients.redis as unknown as {
                meterRead: (...args: string[]) => Promise<unknown>;
            };
            const read = vi
                .spyOn(redis, 'meterRead')
                .mockRejectedValueOnce(new Error('cache unavailable'));
            const batchGet = vi.spyOn(server.clients.dynamo, 'batchGet');
            try {
                expect((await target.get({ key: [key] })).res).toEqual([
                    { total: 110 },
                ]);
                expect(batchGet).toHaveBeenCalledTimes(2);
            } finally {
                read.mockRestore();
                batchGet.mockRestore();
            }
        });

        it('bounds concurrent cache reads while preserving array order', async () => {
            const keys = Array.from({ length: 25 }, (_, i) => `${key}:${i}`);
            await Promise.all(
                keys.map((k, i) =>
                    target.incrAux({
                        key: k,
                        pathAndAmountMap: { total: i + 1 },
                    }),
                ),
            );
            const redis = server.clients.redis as unknown as {
                meterRead: (...args: string[]) => Promise<unknown>;
            };
            const realRead = redis.meterRead.bind(redis);
            let active = 0;
            let peak = 0;
            const read = vi
                .spyOn(redis, 'meterRead')
                .mockImplementation(async (...args) => {
                    active++;
                    peak = Math.max(peak, active);
                    try {
                        await new Promise((resolve) => setTimeout(resolve, 1));
                        return await realRead(...args);
                    } finally {
                        active--;
                    }
                });
            try {
                expect((await target.get({ key: keys })).res).toEqual(
                    keys.map((_, i) => ({ total: i + 1 })),
                );
                expect(peak).toBe(20);
                expect(active).toBe(0);
            } finally {
                read.mockRestore();
            }
        });

        it('reads an unknown counter as absent', async () => {
            const { res } = await target.get({ key });
            expect(res).toBeNull();
        });

        it('sees a counter written straight to the store', async () => {
            await kv.incr({ key, pathAndAmountMap: { total: 3 } });
            const { res } = await target.get({ key });
            expect((res as { total: number }).total).toBe(3);
        });

        it('keeps array reads aligned with the keys asked for', async () => {
            const other = `${key}:other`;
            await target.incr({ key, pathAndAmountMap: { total: 1 } });

            const { res } = await target.get({ key: [key, other] });
            expect(Array.isArray(res)).toBe(true);
            expect((res as [{ total: number }, null])[0].total).toBe(1);
            expect((res as [unknown, null])[1]).toBeNull();
        });

        it('does not mark a counter for flushing just by reading it', async () => {
            await target.get({ key });
            expect(await cacheKeys()).toEqual([]);
        });

        it('is consistent with the total incr returned', async () => {
            const { res: fromIncr } = await target.incr({
                key,
                pathAndAmountMap: { total: 6, 'ai:chat.units': 2 },
            });
            const { res: fromGet } = await target.get({ key });
            expect(fromGet).toEqual(fromIncr);
        });

        it('batches keys with no cached base into a single store read', async () => {
            const keys = [`${key}:a`, `${key}:b`, `${key}:c`];
            await kv.incr({ key: keys[0]!, pathAndAmountMap: { total: 1 } });
            await kv.incr({ key: keys[2]!, pathAndAmountMap: { total: 3 } });
            // keys[1] is never written — read back as absent.

            const getSpy = vi.spyOn(kv, 'get');
            const { res } = await target.get({ key: keys });

            expect(getSpy).toHaveBeenCalledTimes(1);
            const [{ key: sentKeys }] = getSpy.mock.calls[0]!;
            expect([...(sentKeys as string[])].sort()).toEqual(
                [...keys].sort(),
            );
            getSpy.mockRestore();

            const results = res as ({ total: number } | null)[];
            expect(results[0]).toMatchObject({ total: 1 });
            expect(results[1]).toBeNull();
            expect(results[2]).toMatchObject({ total: 3 });
        });

        it('rejects an array read when the store read for uncached keys fails', async () => {
            const keys = [`${key}:a`, `${key}:b`];
            const boom = vi
                .spyOn(kv, 'get')
                .mockRejectedValue(new Error('store unavailable'));

            await expect(target.get({ key: keys })).rejects.toThrow(
                'store unavailable',
            );
            boom.mockRestore();
        });
    });

    describe('readExact', () => {
        it('writes buffered increments onward before reading back', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 33 } });
            expect(await storedTotal(key)).toBe(0);

            const { res } = await target.readExact({ key });

            expect((res as { total: number }).total).toBe(33);
            expect(await storedTotal(key)).toBe(33);
        });

        it('surfaces usage another deployment recorded', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 10 } });
            await target.flushCycle();

            // Stand in for another deployment flushing the same counter; the
            // buffered view has no way to know about it.
            await kv.incr({ key, pathAndAmountMap: { total: 40 } });

            const { res: buffered } = await target.get({ key });
            expect((buffered as { total: number }).total).toBe(10);

            const { res: exact } = await target.readExact({ key });
            expect((exact as { total: number }).total).toBe(50);
        });

        it('reads an untouched counter without inventing one', async () => {
            const { res } = await target.readExact({ key });
            expect(res).toBeNull();
        });

        it('answers a throttled read from the buffered view, not a fresh strong read', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 10 } });
            const first = await target.readExact({
                key,
                minIntervalMs: 60_000,
            });
            expect((first.res as { total: number }).total).toBe(10);

            // Written straight to the store between the two reads. A strong
            // read would see it; the throttled buffered view can't.
            await kv.incr({ key, pathAndAmountMap: { total: 100 } });

            const second = await target.readExact({
                key,
                minIntervalMs: 60_000,
            });
            expect((second.res as { total: number }).total).toBe(10);
        });

        it('runs a fresh exact read once the throttle interval has passed', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 10 } });
            await target.readExact({ key, minIntervalMs: 20 });

            await kv.incr({ key, pathAndAmountMap: { total: 100 } });
            await new Promise((resolve) => setTimeout(resolve, 40));

            const { res } = await target.readExact({
                key,
                minIntervalMs: 20,
            });
            expect((res as { total: number }).total).toBe(110);
        });
    });

    describe('retention (ttl)', () => {
        const rawItem = (k: string) =>
            kv.getReservedItem<{ ttl?: number; value?: unknown }>(k);

        it('stamps a ttl when a counter settles through the ordinary buffer path', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 10 } });
            await target.flushCycle();

            const item = await rawItem(key);
            expect(item?.ttl).toBeGreaterThan(Date.now() / 1000);
        });

        it('stamps a ttl when a buffered write falls back to writing straight through', async () => {
            const boom = vi
                .spyOn(
                    server.clients.redis as unknown as {
                        meterIncr: () => Promise<never>;
                    },
                    'meterIncr',
                )
                .mockRejectedValue(new Error('cache down'));

            await target.incr({ key, pathAndAmountMap: { total: 9 } });
            boom.mockRestore();

            const item = await rawItem(key);
            expect(item?.ttl).toBeGreaterThan(Date.now() / 1000);
        });

        it('does not stamp a key with no month suffix', async () => {
            const noMonthKey = `metering:actor:${Math.random().toString(36).slice(2)}:apps`;
            await target.incrAux({
                key: noMonthKey,
                pathAndAmountMap: { total: 1 },
            });
            await target.flushCycle();

            const item = await rawItem(noMonthKey);
            expect(item?.ttl).toBeUndefined();
        });

        it('does not stamp anything when retention is turned off', async () => {
            const configRef = (
                target as unknown as {
                    config: { meteringRetentionMonths?: number };
                }
            ).config;
            const original = configRef.meteringRetentionMonths;
            configRef.meteringRetentionMonths = 0;
            try {
                await target.incr({ key, pathAndAmountMap: { total: 5 } });
                await target.flushCycle();
            } finally {
                configRef.meteringRetentionMonths = original;
            }

            const item = await rawItem(key);
            expect(item?.ttl).toBeUndefined();
        });
    });

    describe('getSummed / forgetSummed', () => {
        it('rebuilds a sum from replicated usage and pending increments even with a cached base', async () => {
            const shard = `${key}:a`;
            await kv.incr({ key: shard, pathAndAmountMap: { total: 10 } });
            await target.get({ key: shard });
            await kv.incr({ key: shard, pathAndAmountMap: { total: 5 } });
            await target.incr({ key: shard, pathAndAmountMap: { total: 2 } });

            const summed = await target.getSummed({
                keys: [shard],
                cacheKey: key,
                maxAgeMs: BASE_TTL_MS,
            });
            expect(summed).toEqual({ total: 17 });
        });

        it('sums several counters into one value', async () => {
            const a = `${key}:a`;
            const b = `${key}:b`;
            await target.incr({ key: a, pathAndAmountMap: { total: 3 } });
            await target.incr({ key: b, pathAndAmountMap: { total: 4 } });

            const summed = await target.getSummed({
                keys: [a, b],
                cacheKey: key,
                maxAgeMs: 0,
            });
            expect(summed).toEqual({ total: 7 });
        });

        it('treats an untouched set of keys as nothing summed', async () => {
            const summed = await target.getSummed({
                keys: [`${key}:a`, `${key}:b`],
                cacheKey: key,
                maxAgeMs: 0,
            });
            expect(summed).toBeNull();
        });

        it('serves a cached sum instead of re-reading the keys', async () => {
            const a = `${key}:a`;
            await target.incr({ key: a, pathAndAmountMap: { total: 1 } });

            const first = await target.getSummed({
                keys: [a],
                cacheKey: key,
                maxAgeMs: 60_000,
            });
            expect(first).toEqual({ total: 1 });

            // Changed after the cache was filled — a cached read must not see it.
            await target.incr({ key: a, pathAndAmountMap: { total: 10 } });

            const second = await target.getSummed({
                keys: [a],
                cacheKey: key,
                maxAgeMs: 60_000,
            });
            expect(second).toEqual({ total: 1 });
        });

        it('reads fresh again once forgetSummed drops the cache', async () => {
            const a = `${key}:a`;
            await target.incr({ key: a, pathAndAmountMap: { total: 1 } });
            await target.getSummed({
                keys: [a],
                cacheKey: key,
                maxAgeMs: 60_000,
            });

            await target.incr({ key: a, pathAndAmountMap: { total: 10 } });
            await target.forgetSummed(key);

            const summed = await target.getSummed({
                keys: [a],
                cacheKey: key,
                maxAgeMs: 60_000,
            });
            expect(summed).toEqual({ total: 11 });
        });

        it('does not cache a stale sum that finishes after forgetSummed ran', async () => {
            const a = `${key}:a`;
            await target.incr({ key: a, pathAndAmountMap: { total: 1 } });

            // Delay the underlying read, so forgetSummed can land — and
            // fully finish bumping the generation and dropping the cache —
            // while this getSummed call is still in flight, before its
            // compute reaches the check that gates caching its answer.
            const realGet = target.get.bind(target);
            const getSpy = vi
                .spyOn(target, 'get')
                .mockImplementation(
                    async (...args: Parameters<typeof realGet>) => {
                        await new Promise((resolve) => setTimeout(resolve, 30));
                        return realGet(...args);
                    },
                );

            const stalePromise = target.getSummed({
                keys: [a],
                cacheKey: key,
                maxAgeMs: 60_000,
            });
            // Let forgetSummed land (and fully finish) while the read above
            // is still pending.
            await new Promise((resolve) => setTimeout(resolve, 10));
            await target.forgetSummed(key);

            const stale = await stalePromise;
            getSpy.mockRestore();
            expect(stale).toEqual({ total: 1 });

            // The in-flight compute must not have re-cached its answer after
            // forgetSummed already dropped the cache — a broken guard would
            // leave total:1 sitting here again right after the drop.
            const cacheSlot = `meter:sum:{${bucketTag(key)}}:${key}`;
            expect(await server.clients.redis.get(cacheSlot)).toBeNull();
        });

        it('never sums fresh once its own age window has passed', async () => {
            const a = `${key}:a`;
            await target.incr({ key: a, pathAndAmountMap: { total: 1 } });
            await target.getSummed({ keys: [a], cacheKey: key, maxAgeMs: 30 });

            await target.incr({ key: a, pathAndAmountMap: { total: 10 } });
            await new Promise((resolve) => setTimeout(resolve, 60));

            const summed = await target.getSummed({
                keys: [a],
                cacheKey: key,
                maxAgeMs: 30,
            });
            expect(summed).toEqual({ total: 11 });
        });

        it('disables caching outright at maxAgeMs 0', async () => {
            const a = `${key}:a`;
            await target.incr({ key: a, pathAndAmountMap: { total: 1 } });
            await target.getSummed({ keys: [a], cacheKey: key, maxAgeMs: 0 });

            await target.incr({ key: a, pathAndAmountMap: { total: 10 } });
            const summed = await target.getSummed({
                keys: [a],
                cacheKey: key,
                maxAgeMs: 0,
            });
            expect(summed).toEqual({ total: 11 });
        });

        it('shares one computation across concurrent callers', async () => {
            const a = `${key}:a`;
            await target.incr({ key: a, pathAndAmountMap: { total: 1 } });

            const getSpy = vi.spyOn(target, 'get');
            const [first, second] = await Promise.all([
                target.getSummed({
                    keys: [a],
                    cacheKey: key,
                    maxAgeMs: 60_000,
                }),
                target.getSummed({
                    keys: [a],
                    cacheKey: key,
                    maxAgeMs: 60_000,
                }),
            ]);

            expect(first).toEqual({ total: 1 });
            expect(second).toEqual({ total: 1 });
            expect(getSpy).toHaveBeenCalledTimes(1);
            getSpy.mockRestore();
        });

        it('degrades to an uncached read when the cache is unreachable', async () => {
            const a = `${key}:a`;
            await target.incr({ key: a, pathAndAmountMap: { total: 1 } });

            const boom = vi
                .spyOn(server.clients.redis, 'get')
                .mockRejectedValue(new Error('cache down'));
            const summed = await target.getSummed({
                keys: [a],
                cacheKey: key,
                maxAgeMs: 60_000,
            });
            boom.mockRestore();

            expect(summed).toEqual({ total: 1 });
        });

        it('never throws forgetting a cache entry it cannot reach', async () => {
            const boom = vi
                .spyOn(server.clients.redis, 'del')
                .mockRejectedValue(new Error('cache down'));
            await expect(target.forgetSummed(key)).resolves.toBeUndefined();
            boom.mockRestore();
        });

        it('lets a genuine read failure propagate, without caching anything', async () => {
            const boom = vi
                .spyOn(target, 'get')
                .mockRejectedValue(new Error('read failed'));

            await expect(
                target.getSummed({
                    keys: [`${key}:a`],
                    cacheKey: key,
                    maxAgeMs: 60_000,
                }),
            ).rejects.toThrow('read failed');
            boom.mockRestore();

            expect(await server.clients.redis.keys('meter:sum:*')).toEqual([]);
        });
    });

    describe('flush claim', () => {
        it('hands a delta to exactly one of two concurrent flushes', async () => {
            await target.incrAux({ key, pathAndAmountMap: { total: 10 } });

            await Promise.all([target.flushCycle(), target.flushCycle()]);

            expect(await storedTotal(key)).toBe(10);
        });

        it('keeps increments that arrive after a flush', async () => {
            await target.incrAux({ key, pathAndAmountMap: { total: 10 } });
            await target.flushCycle();
            await target.incrAux({ key, pathAndAmountMap: { total: 4 } });
            await target.flushCycle();

            expect(await storedTotal(key)).toBe(14);
        });

        it('leaves nothing buffered once a cycle has drained', async () => {
            await target.incrAux({ key, pathAndAmountMap: { total: 1 } });
            await target.flushCycle();

            const tag = bucketTag(key);
            expect(
                await server.clients.redis.exists(`meter:d:{${tag}}:${key}`),
            ).toBe(0);
            expect(
                await server.clients.redis.scard(`meter:dirty:{${tag}}`),
            ).toBe(0);
            expect(
                await server.clients.redis.hgetall(`meter:pending:{${tag}}`),
            ).toEqual({});
            expect(
                await server.clients.redis.zcard(`meter:inflight:{${tag}}`),
            ).toBe(0);
        });

        it('keeps a base only briefly, so writes from another region reach reads here', async () => {
            const tag = bucketTag(key);
            const base = `meter:base:{${tag}}:${key}`;
            const baseSeq = `meter:baseq:{${tag}}:${key}`;

            await kv.incr({ key, pathAndAmountMap: { total: 10 } });
            await target.incr({ key, pathAndAmountMap: { total: 5 } });
            const seeded = await server.clients.redis.pttl(base);
            expect(seeded).toBeGreaterThan(0);
            expect(seeded).toBeLessThanOrEqual(BASE_TTL_MS);

            await target.flushCycle();
            for (const slot of [base, baseSeq]) {
                const ttl = await server.clients.redis.pttl(slot);
                expect(ttl).toBeGreaterThan(0);
                expect(ttl).toBeLessThanOrEqual(BASE_TTL_MS);
            }

            // Another region's settle, replicated into this region's store.
            await kv.incr({ key, pathAndAmountMap: { total: 100 } });
            await server.clients.redis.del(base, baseSeq);
            const { res } = await target.get({ key });
            expect((res as { total: number }).total).toBe(115);
        });

        it('seeds the base on a read, so the next one stays off the store', async () => {
            await kv.incr({ key, pathAndAmountMap: { total: 10 } });
            const read = vi.spyOn(kv, 'get');
            try {
                for (let i = 0; i < 3; i++) {
                    const { res } = await target.get({ key });
                    expect((res as { total: number }).total).toBe(10);
                }
                expect(read).toHaveBeenCalledTimes(1);
            } finally {
                read.mockRestore();
            }
        });

        it('drops the base a node on the earlier key names holds when it settles', async () => {
            const tag = bucketTag(key);
            const legacy = [
                `meter:b:{${tag}}:${key}`,
                `meter:bq:{${tag}}:${key}`,
            ];
            await server.clients.redis.hset(legacy[0]!, 'total', '80');
            await server.clients.redis.set(legacy[1]!, '7');

            await target.incr({ key, pathAndAmountMap: { total: 15 } });
            await target.flushCycle();

            expect(await server.clients.redis.exists(...legacy)).toBe(0);
        });

        it('maintains the base from what the store returned', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 10 } });
            await target.flushCycle();

            const tag = bucketTag(key);
            expect(
                await server.clients.redis.hget(
                    `meter:base:{${tag}}:${key}`,
                    'total',
                ),
            ).toBe('10');
        });

        it('adopts the view of a re-driven claim it wrote onward', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 100 } });
            await target.flushCycle();

            const tag = bucketTag(key);
            const base = `meter:base:{${tag}}:${key}`;
            // A claim another deployment left behind, re-driven here: its
            // amounts reach the store, so the base takes what came back.
            await server.clients.redis.hset(
                `meter:p:{${tag}}:stalenonce`,
                'total',
                '1',
            );
            await server.clients.redis.hset(
                `meter:pending:{${tag}}`,
                'stalenonce',
                `${Date.now() - 60_000}:${key}`,
            );
            await target.flushCycle();

            expect(Number(await server.clients.redis.hget(base, 'total'))).toBe(
                101,
            );
        });

        it('does not let a settle replace a base laid down after it', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 100 } });
            await target.flushCycle();

            const tag = bucketTag(key);
            const base = `meter:base:{${tag}}:${key}`;
            // Stand in for a settle that finished later: this one's view of the
            // store is the older of the two however large its total is.
            await server.clients.redis.set(
                `meter:baseq:{${tag}}:${key}`,
                '1000000000',
            );

            // Another deployment's write, which only a replacing settle would
            // bring into the base.
            await kv.incr({ key, pathAndAmountMap: { total: 1000 } });
            await target.incr({ key, pathAndAmountMap: { total: 5 } });
            await target.flushCycle();

            expect(await storedTotal(key)).toBe(1105);
            // The newer base keeps its view, plus what this flush wrote.
            expect(Number(await server.clients.redis.hget(base, 'total'))).toBe(
                105,
            );
        });

        it('seeds a forgotten base from the store, keeping what is buffered', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 100 } });
            await target.flushCycle();
            await target.incr({ key, pathAndAmountMap: { total: 5 } });

            const tag = bucketTag(key);
            // Stand in for a cached view that no longer matches the record.
            await server.clients.redis.hset(
                `meter:base:{${tag}}:${key}`,
                'total',
                '999',
            );
            await target.forgetBase(key);

            const { res } = await target.get({ key });
            expect((res as { total: number }).total).toBe(105);
        });

        it('lets a correction take the base down', async () => {
            // The counter is authoritative in both directions: an amount can be
            // corrected downwards, and reads have to follow it down rather than
            // answer with the number the correction replaced.
            await target.incr({
                key,
                pathAndAmountMap: { total: 100, allowanceUsed: 100 },
            });
            await target.flushCycle();

            await target.incr({
                key,
                pathAndAmountMap: { total: -100, allowanceUsed: -100 },
            });
            await target.flushCycle();

            expect(await storedTotal(key)).toBe(0);
            const { res } = await target.get({ key });
            expect(res).toEqual({ total: 0, allowanceUsed: 0 });
        });

        it('flushes many counters in one cycle', async () => {
            const keys = Array.from(
                { length: 25 },
                (_, i) => `${key}-many-${i}`,
            );
            for (const k of keys) {
                await target.incrAux({
                    key: k,
                    pathAndAmountMap: { total: 2 },
                });
            }

            await target.flushCycle();

            for (const k of keys) expect(await storedTotal(k)).toBe(2);
        });

        it('groups every key it touches into one hash slot', async () => {
            await target.incrAux({ key, pathAndAmountMap: { total: 1 } });
            const expected = `{${bucketTag(key)}}`;

            const keys = await cacheKeys();
            expect(keys.length).toBeGreaterThan(0);
            for (const cacheKey of keys) {
                expect(cacheKey).toContain(expected);
            }
        });

        it('reports nothing to do on an idle cycle', async () => {
            expect(await target.flushCycle()).toBe(0);
        });
    });

    describe('flush timer', () => {
        // Its own backend, because this is the one test that needs the flush
        // loop the server installs at boot to be left running.
        it('runs at the configured interval', async () => {
            const own = await setupTestServer({
                meteringBufferFlushMs: 24 * 60 * 60 * 1000,
            } as IConfig);
            try {
                const flush = vi.spyOn(own.stores.meteringBuffer, 'flushCycle');
                await new Promise((resolve) => setTimeout(resolve, 6_500));
                expect(flush).not.toHaveBeenCalled();
            } finally {
                await own.shutdown();
            }
        }, 25_000);

        it('writes buffered counters onward on its own', async () => {
            const own = await setupTestServer();
            try {
                const timerKey = `metering:actor:timer-${Math.random()
                    .toString(36)
                    .slice(2)}:${currentMonth()}`;
                await own.stores.meteringBuffer.incrAux({
                    key: timerKey,
                    pathAndAmountMap: { total: 6 },
                });

                // Nothing here calls flushCycle — the loop has to do it.
                await vi.waitFor(
                    async () => {
                        const { res } = await own.stores.kv.get({
                            key: timerKey,
                        });
                        expect((res as { total?: number } | null)?.total).toBe(
                            6,
                        );
                    },
                    { timeout: 15_000, interval: 250 },
                );
            } finally {
                await own.shutdown();
            }
        }, 25_000);
    });

    describe('orphan recovery', () => {
        it('re-drives a claim whose flush never finished', async () => {
            const tag = bucketTag(key);
            const nonce = 'orphanednonce';

            await server.clients.redis.hset(
                `meter:p:{${tag}}:${nonce}`,
                'total',
                '25',
            );
            await server.clients.redis.hset(
                `meter:pending:{${tag}}`,
                nonce,
                `${Date.now() - 60_000}:${key}`,
            );

            await target.flushCycle();

            expect(await storedTotal(key)).toBe(25);
            expect(
                await server.clients.redis.exists(`meter:p:{${tag}}:${nonce}`),
            ).toBe(0);
            expect(
                await server.clients.redis.hgetall(`meter:pending:{${tag}}`),
            ).toEqual({});
        });

        it('re-drives an abandoned claim through exactly one of two concurrent flushes', async () => {
            const tag = bucketTag(key);
            const nonce = 'abandonednonce';

            await server.clients.redis.hset(
                `meter:p:{${tag}}:${nonce}`,
                'total',
                '25',
            );
            await server.clients.redis.hset(
                `meter:pending:{${tag}}`,
                nonce,
                `${Date.now() - 60_000}:${key}`,
            );

            // The pending index is read without removing anything, so both
            // cycles see this claim. Only one of them may write it onward —
            // usage counted twice here would over-bill.
            await Promise.all([target.flushCycle(), target.flushCycle()]);

            expect(await storedTotal(key)).toBe(25);
            expect(
                await server.clients.redis.hgetall(`meter:pending:{${tag}}`),
            ).toEqual({});
        });

        it('leaves a claim that is still fresh alone', async () => {
            const tag = bucketTag(key);
            await server.clients.redis.hset(
                `meter:p:{${tag}}:freshnonce`,
                'total',
                '25',
            );
            await server.clients.redis.hset(
                `meter:pending:{${tag}}`,
                'freshnonce',
                `${Date.now()}:${key}`,
            );

            await target.flushCycle();

            expect(await storedTotal(key)).toBe(0);
        });

        it('raises the alarm for an index entry whose data is gone', async () => {
            // The claim's amounts left the cache and only the entry pointing at
            // them survived. Nothing downstream will ever notice the gap, so
            // dropping the entry quietly is the one thing this must not do.
            const tag = bucketTag(key);
            await server.clients.redis.hset(
                `meter:pending:{${tag}}`,
                'lostnonce',
                `${Date.now() - 60_000}:${key}`,
            );
            const logged = vi
                .spyOn(console, 'error')
                .mockImplementation(() => {});
            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');

            await target.flushCycle();

            expect(
                await server.clients.redis.hgetall(`meter:pending:{${tag}}`),
            ).toEqual({});
            expect(logged).toHaveBeenCalledWith(
                expect.stringContaining('lost its amounts'),
            );
            expect(alarmSpy).toHaveBeenCalledWith(
                `metering_claim_lost:${key}`,
                expect.stringContaining('under-billed'),
                { key },
                'critical',
                { channel: 'billing' },
            );
            logged.mockRestore();
            alarmSpy.mockRestore();
        });

        it('stays quiet when another flush re-keyed the claim first', async () => {
            // Both cycles see the same abandoned claim; the one that loses the
            // rename finds nothing where the claim used to be. That is the
            // ordinary outcome of the race, not usage lost, and calling it loss
            // would make the alarm fire on every deploy.
            const tag = bucketTag(key);
            await server.clients.redis.hset(
                `meter:p:{${tag}}:racednonce`,
                'total',
                '25',
            );
            await server.clients.redis.hset(
                `meter:pending:{${tag}}`,
                'racednonce',
                `${Date.now() - 60_000}:${key}`,
            );
            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');

            await Promise.all([target.flushCycle(), target.flushCycle()]);

            expect(await storedTotal(key)).toBe(25);
            expect(alarmSpy).not.toHaveBeenCalledWith(
                `metering_claim_lost:${key}`,
                expect.anything(),
                expect.anything(),
                expect.anything(),
                expect.anything(),
            );
            alarmSpy.mockRestore();
        });

        it('retires an abandoned claim whose amounts all landed, quietly', async () => {
            // Every path was written onward and taken off the claim, and then
            // the deployment went away before it could retire it. Nothing was
            // lost here, so the sweep has to finish the bookkeeping without
            // reporting loss — and without settling, which would replace a good
            // base with this claim's stale view.
            const tag = bucketTag(key);
            await target.incr({ key, pathAndAmountMap: { total: 40 } });
            await target.flushCycle();

            await server.clients.redis.hset(
                `meter:p:{${tag}}:appliednonce`,
                '__claim',
                String(Date.now() - 60_000),
            );
            await server.clients.redis.hset(
                `meter:pending:{${tag}}`,
                'appliednonce',
                `${Date.now() - 60_000}:${key}`,
            );
            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');

            await target.flushCycle();

            expect(alarmSpy).not.toHaveBeenCalled();
            expect(await storedTotal(key)).toBe(40);
            expect(
                await server.clients.redis.hgetall(`meter:pending:{${tag}}`),
            ).toEqual({});
            expect(
                await server.clients.redis.hget(
                    `meter:base:{${tag}}:${key}`,
                    'total',
                ),
            ).toBe('40');
            alarmSpy.mockRestore();
        });

        it('keeps a claim addressable once its last amount is applied', async () => {
            // Amounts come off a claim as they land, and a hash with nothing
            // left in it stops existing — which would make a finished claim
            // indistinguishable from one whose amounts were lost.
            await target.incr({ key, pathAndAmountMap: { total: 5 } });

            const tag = bucketTag(key);
            const settle = vi
                .spyOn(
                    server.clients.redis as unknown as {
                        meterSettle: () => Promise<unknown>;
                    },
                    'meterSettle',
                )
                .mockImplementation(async () => {
                    // Mid-settle: every amount has been applied and taken off
                    // the claim, but the claim itself has not been retired.
                    const pending = await server.clients.redis.hgetall(
                        `meter:pending:{${tag}}`,
                    );
                    const nonce = Object.keys(pending)[0]!;
                    expect(
                        await server.clients.redis.exists(
                            `meter:p:{${tag}}:${nonce}`,
                        ),
                    ).toBe(1);
                    return 1;
                });

            await target.flushCycle();
            settle.mockRestore();

            expect(await storedTotal(key)).toBe(5);
        });

        it('gives up on a path the store will never accept', async () => {
            // Named so the give-up is remembered against a path no other test
            // settles — the memo that stops it being rediscovered every cycle
            // outlives this test.
            const doomed = 'never_writable_by_this_test.units';
            await target.incr({ key, pathAndAmountMap: { [doomed]: 5 } });
            // A rejection, not an outage: the next attempt would be rejected
            // identically. Re-driving it every cycle for as long as the counter
            // exists is what turned one bad counter into a write loop.
            const rejected = Object.assign(
                new Error(
                    'Invalid UpdateExpression: Expression size has exceeded the maximum allowed size',
                ),
                { name: 'ValidationException' },
            );
            const boom = vi.spyOn(kv, 'incr').mockRejectedValue(rejected);
            const logged = vi
                .spyOn(console, 'error')
                .mockImplementation(() => {});
            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');

            await target.flushCycle();
            boom.mockRestore();

            const tag = bucketTag(key);
            expect(
                await server.clients.redis.hgetall(`meter:pending:{${tag}}`),
            ).toEqual({});
            expect(await server.clients.redis.keys('meter:p:*')).toEqual([]);
            // The amounts are lost, so this must not be quiet.
            expect(logged).toHaveBeenCalledWith(
                expect.stringContaining('unwritable path'),
            );
            logged.mockRestore();

            // Losing an actor's own spending is somebody's money, so it's critical.
            expect(alarmSpy).toHaveBeenCalledWith(
                `metering_usage_dropped:${key}`,
                expect.stringContaining('under-billed'),
                expect.objectContaining({ key, paths: [doomed] }),
                'critical',
                { channel: 'billing' },
            );
            alarmSpy.mockRestore();

            // And a second cycle finds nothing left to re-drive.
            const after = vi.spyOn(kv, 'incr');
            await target.flushCycle();
            expect(after).not.toHaveBeenCalled();
            after.mockRestore();
        });

        it('keeps every path an unwritable one was batched with', async () => {
            const doomed = 'poison_path_kept_test.units';
            await target.incr({
                key,
                pathAndAmountMap: {
                    total: 9,
                    'ai:chat.units': 4,
                    [doomed]: 1,
                    'egress:bytes.units': 7,
                },
            });

            // Only the one path is refused; anything batched with it is fine.
            const passThrough = kv.incr.bind(kv);
            const picky = vi
                .spyOn(kv, 'incr')
                .mockImplementation((...args: Parameters<typeof kv.incr>) => {
                    if (doomed in args[0].pathAndAmountMap) {
                        return Promise.reject(
                            Object.assign(new Error('nope'), {
                                name: 'ValidationException',
                            }),
                        );
                    }
                    return passThrough(...args);
                });
            const logged = vi
                .spyOn(console, 'error')
                .mockImplementation(() => {});

            await target.flushCycle();
            picky.mockRestore();
            logged.mockRestore();

            // The good paths land in full; only the refused one is missing.
            const stored = flattenAmounts((await kv.get({ key })).res);
            expect(stored).toEqual({
                total: 9,
                'ai:chat.units': 4,
                'egress:bytes.units': 7,
            });
        });

        it('records an aggregate drop without paging', async () => {
            const aggregate = `metering:puter:7:${currentMonth()}`;
            const doomed = 'aggregate_poison_test.units';
            await target.incrAux({
                key: aggregate,
                pathAndAmountMap: { [doomed]: 3 },
            });

            const boom = vi.spyOn(kv, 'incr').mockRejectedValue(
                Object.assign(new Error('nope'), {
                    name: 'ValidationException',
                }),
            );
            const logged = vi
                .spyOn(console, 'error')
                .mockImplementation(() => {});
            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');

            await target.flushCycle();
            boom.mockRestore();
            logged.mockRestore();

            expect(alarmSpy).toHaveBeenCalledWith(
                'metering_aggregate_usage_dropped',
                expect.stringContaining('under-count'),
                expect.objectContaining({ key: aggregate }),
                'info',
                expect.objectContaining({ channel: 'billing' }),
            );
            alarmSpy.mockRestore();
        });

        it('does not write an applied chunk twice when a later one fails', async () => {
            const paths: Record<string, number> = {};
            for (let i = 0; i < 30; i++) paths[`ai${i}.units`] = 1;
            await target.incr({ key, pathAndAmountMap: paths });

            // Two chunks: let the first through and fail the second, the way a
            // throttle landing mid-settle would.
            const passThrough = kv.incr.bind(kv);
            let call = 0;
            const flaky = vi
                .spyOn(kv, 'incr')
                .mockImplementation((...args: Parameters<typeof kv.incr>) => {
                    if (++call === 2)
                        return Promise.reject(new Error('throttled'));
                    return passThrough(...args);
                });

            await target.flushCycle();
            flaky.mockRestore();

            // Age the surviving claim so the sweep takes it, then let it finish.
            const tag = bucketTag(key);
            const pending = await server.clients.redis.hgetall(
                `meter:pending:{${tag}}`,
            );
            const nonce = Object.keys(pending)[0]!;
            await server.clients.redis.hset(
                `meter:pending:{${tag}}`,
                nonce,
                `${Date.now() - 60_000}:${key}`,
            );

            await target.flushCycle();

            // Every path lands exactly once: the applied chunk came off the
            // claim as it was written, so the re-drive carried only the rest.
            const stored = flattenAmounts((await kv.get({ key })).res);
            expect(Object.keys(stored)).toHaveLength(30);
            expect([...new Set(Object.values(stored))]).toEqual([1]);
        });

        /** Mark this test's one outstanding claim as abandoned. */
        const ageClaim = async () => {
            const tag = bucketTag(key);
            const pending = await server.clients.redis.hgetall(
                `meter:pending:{${tag}}`,
            );
            const nonce = Object.keys(pending)[0]!;
            await server.clients.redis.hset(
                `meter:pending:{${tag}}`,
                nonce,
                `${Date.now() - 60_000}:${key}`,
            );
        };

        it('applies a re-driven write once when the first copy already landed', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 5 } });

            // The write reaches the store, but its answer never comes back.
            const passThrough = kv.incr.bind(kv);
            const lost = vi
                .spyOn(kv, 'incr')
                .mockImplementationOnce(
                    async (...args: Parameters<typeof kv.incr>) => {
                        await passThrough(...args);
                        throw new Error('request timed out');
                    },
                );
            await target.flushCycle();
            lost.mockRestore();
            expect(await storedTotal(key)).toBe(5);

            await ageClaim();
            await target.flushCycle();

            expect(await storedTotal(key)).toBe(5);
            expect(
                await server.clients.redis.hgetall(
                    `meter:pending:{${bucketTag(key)}}`,
                ),
            ).toEqual({});
        });

        it('reads a re-driven write that already landed, with a warm base', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 100 } });
            await target.flushCycle();
            await target.incr({ key, pathAndAmountMap: { total: 5 } });

            const passThrough = kv.incr.bind(kv);
            const lost = vi
                .spyOn(kv, 'incr')
                .mockImplementationOnce(
                    async (...args: Parameters<typeof kv.incr>) => {
                        await passThrough(...args);
                        throw new Error('request timed out');
                    },
                );
            await target.flushCycle();
            lost.mockRestore();
            await ageClaim();
            await target.flushCycle();

            expect(await storedTotal(key)).toBe(105);
            const { res } = await target.get({ key });
            expect((res as { total: number }).total).toBe(105);
        });

        it('applies a re-driven write whose first copy never landed', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 5 } });
            const boom = vi
                .spyOn(kv, 'incr')
                .mockRejectedValueOnce(new Error('request timed out'));
            await target.flushCycle();
            boom.mockRestore();

            await ageClaim();
            await target.flushCycle();

            expect(await storedTotal(key)).toBe(5);
        });

        it('holds a counter back while an earlier claim on it is outstanding', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 5 } });
            const boom = vi
                .spyOn(kv, 'incr')
                .mockRejectedValueOnce(new Error('store unavailable'));
            await target.flushCycle();
            boom.mockRestore();

            // A later write landing first would get the earlier one refused as
            // already applied, so the new increment waits its turn.
            await target.incr({ key, pathAndAmountMap: { total: 3 } });
            await target.flushCycle();
            expect(await storedTotal(key)).toBe(0);

            await ageClaim();
            await target.flushCycle();
            await target.flushCycle();
            expect(await storedTotal(key)).toBe(8);
        });

        it('leaves the claim in place when the write onward fails', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 5 } });
            const boom = vi
                .spyOn(kv, 'incr')
                .mockRejectedValue(new Error('store unavailable'));

            await target.flushCycle();
            boom.mockRestore();

            // The delta was claimed but never written, so it must still be
            // recoverable rather than silently dropped.
            const tag = bucketTag(key);
            const pending = await server.clients.redis.hgetall(
                `meter:pending:{${tag}}`,
            );
            expect(Object.keys(pending)).toHaveLength(1);
            expect(await storedTotal(key)).toBe(0);
        });

        it('recovers a counter whose claim never happens', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 5 } });
            const tag = bucketTag(key);

            // A cycle that takes the counter and then cannot claim it — the
            // cache dropped the call, or the deployment went away mid-flush.
            // Between those two steps the in-flight record is the only thing
            // that knows this counter has amounts waiting.
            const boom = vi
                .spyOn(
                    server.clients.redis as unknown as {
                        meterClaim: () => Promise<unknown>;
                    },
                    'meterClaim',
                )
                .mockRejectedValue(new Error('cache unreachable'));
            const warned = vi
                .spyOn(console, 'warn')
                .mockImplementation(() => {});

            await target.flushCycle();
            boom.mockRestore();

            expect(await storedTotal(key)).toBe(0);
            expect(
                await server.clients.redis.zscore(
                    `meter:inflight:{${tag}}`,
                    key,
                ),
            ).not.toBeNull();

            // Nothing has been in flight long enough to look abandoned yet, so
            // a cycle right behind it leaves the counter alone.
            await target.flushCycle();
            expect(await storedTotal(key)).toBe(0);

            // Once it has, the counter goes back on the dirty set and settles
            // in full — the amounts were never at risk, only delayed.
            await server.clients.redis.zadd(
                `meter:inflight:{${tag}}`,
                String(Date.now() - 60_000),
                key,
            );
            await target.flushCycle();
            warned.mockRestore();

            expect(await storedTotal(key)).toBe(5);
            expect(
                await server.clients.redis.zcard(`meter:inflight:{${tag}}`),
            ).toBe(0);
        });

        it('takes each counter for one deployment only', async () => {
            // Two drains overlapping in time must divide a bucket rather than
            // both working through it from the front, or the drain rate stops
            // improving when deployments are added.
            const keys = Array.from(
                { length: 6 },
                (_, i) => `${key}-share-${i}`,
            );
            const tag = 'mshare';
            for (const k of keys) {
                await server.clients.redis.sadd(`meter:dirty:{${tag}}`, k);
            }

            const drain = (): Promise<[string[], number]> =>
                (
                    server.clients.redis as unknown as {
                        meterDrain: (
                            ...args: string[]
                        ) => Promise<[string[], number]>;
                    }
                ).meterDrain(
                    `meter:dirty:{${tag}}`,
                    `meter:inflight:{${tag}}`,
                    '3',
                    String(Date.now()),
                    '60000',
                    String(Date.now() - 30_000),
                );

            const [first, remainingAfterFirst] = await drain();
            const [second, remainingAfterSecond] = await drain();

            expect(first).toHaveLength(3);
            expect(second).toHaveLength(3);
            expect([...first, ...second].sort()).toEqual([...keys].sort());
            expect(Number(remainingAfterFirst)).toBe(3);
            expect(Number(remainingAfterSecond)).toBe(0);
        });

        it('does not write a settled counter twice when its base is not replaced', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 5 } });

            // The write onward lands, then the cache call that adopts the new
            // base fails. The amounts are already applied, so a re-drive must
            // not apply them again.
            const boom = vi
                .spyOn(
                    server.clients.redis as unknown as {
                        meterSettle: () => Promise<unknown>;
                    },
                    'meterSettle',
                )
                .mockRejectedValue(new Error('cache unreachable'));
            const warned = vi
                .spyOn(console, 'warn')
                .mockImplementation(() => {});

            await target.flushCycle();
            boom.mockRestore();
            expect(await storedTotal(key)).toBe(5);

            // Age whatever is left of the claim so the sweep takes it.
            const tag = bucketTag(key);
            const pending = await server.clients.redis.hgetall(
                `meter:pending:{${tag}}`,
            );
            for (const nonce of Object.keys(pending)) {
                await server.clients.redis.hset(
                    `meter:pending:{${tag}}`,
                    nonce,
                    `${Date.now() - 60_000}:${key}`,
                );
            }

            await target.flushCycle();
            await target.flushCycle();
            warned.mockRestore();

            expect(await storedTotal(key)).toBe(5);
        });
    });

    describe('unwritable paths', () => {
        it('keeps a path refused for one counter writable for another', async () => {
            const path = 'shared_poison_path_test.units';
            const otherKey = `${key}-other`;
            await target.incr({ key, pathAndAmountMap: { [path]: 5 } });

            const rejected = Object.assign(
                new Error(
                    'Invalid UpdateExpression: Expression size has exceeded the maximum allowed size',
                ),
                { name: 'ValidationException' },
            );
            const boom = vi.spyOn(kv, 'incr').mockRejectedValue(rejected);
            const logged = vi
                .spyOn(console, 'error')
                .mockImplementation(() => {});
            await target.flushCycle();
            boom.mockRestore();
            logged.mockRestore();

            // The path is now remembered as unwritable for `key` — that must
            // not poison a different counter using the same path name.
            await target.incr({
                key: otherKey,
                pathAndAmountMap: { [path]: 3 },
            });
            await target.flushCycle();

            const stored = flattenAmounts(
                (await kv.get({ key: otherKey })).res,
            );
            expect(stored).toEqual({ [path]: 3 });
        });

        it('gives up on a path the store refuses with invalid_path', async () => {
            // No mock here: a real nested path through a stored number is the
            // store's own refusal, not a simulated one.
            await kv.set({ key, value: { ai: 5 } });
            await target.incr({ key, pathAndAmountMap: { 'ai.units': 1 } });

            const logged = vi
                .spyOn(console, 'error')
                .mockImplementation(() => {});
            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');

            await target.flushCycle();

            const tag = bucketTag(key);
            expect(
                await server.clients.redis.hgetall(`meter:pending:{${tag}}`),
            ).toEqual({});
            expect(logged).toHaveBeenCalledWith(
                expect.stringContaining('unwritable path'),
            );
            logged.mockRestore();

            expect(alarmSpy).toHaveBeenCalledWith(
                `metering_usage_dropped:${key}`,
                expect.stringContaining('under-billed'),
                expect.objectContaining({ key, paths: ['ai.units'] }),
                'critical',
                { channel: 'billing' },
            );
            alarmSpy.mockRestore();

            expect((await kv.get({ key })).res).toEqual({ ai: 5 });

            const after = vi.spyOn(kv, 'incr');
            await target.flushCycle();
            expect(after).not.toHaveBeenCalled();
            after.mockRestore();
        });
    });

    describe('large-settle alarm', () => {
        it('raises an alarm when settling a counter costs a large write', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 5 } });

            const incrSpy = vi.spyOn(kv, 'incr').mockResolvedValue({
                res: { total: 5 },
                usage: { read: 0, write: 150, cachedRead: 0 },
            });
            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');

            await target.flushCycle();
            incrSpy.mockRestore();

            expect(alarmSpy).toHaveBeenCalledWith(
                'metering_counter_large',
                expect.stringContaining(key),
                expect.objectContaining({ key, writeUnits: 150 }),
                'info',
                expect.objectContaining({ channel: 'billing' }),
            );
            alarmSpy.mockRestore();
        });

        it('raises the alarm after the claim is dropped, not before', async () => {
            // A throw between the write landing and the claim being dropped
            // would leave the claim in place, and a re-drive would apply the
            // same amounts a second time.
            await target.incr({ key, pathAndAmountMap: { total: 5 } });

            const incrSpy = vi.spyOn(kv, 'incr').mockResolvedValue({
                res: { total: 5 },
                usage: { read: 0, write: 150, cachedRead: 0 },
            });
            const order: string[] = [];
            const realHdel = server.clients.redis.hdel.bind(
                server.clients.redis,
            );
            const hdelSpy = vi
                .spyOn(server.clients.redis, 'hdel')
                .mockImplementation((...args: Parameters<typeof realHdel>) => {
                    order.push('dropFromClaim');
                    return realHdel(...args);
                });
            // A written batch leaves the claim through this script.
            const redis = server.clients.redis as unknown as {
                meterApply: (...args: string[]) => Promise<number>;
            };
            const realApply = redis.meterApply.bind(redis);
            const applySpy = vi
                .spyOn(redis, 'meterApply')
                .mockImplementation((...args: string[]) => {
                    order.push('dropFromClaim');
                    return realApply(...args);
                });
            const alarmSpy = vi
                .spyOn(server.clients.alarm, 'create')
                .mockImplementation(() => {
                    order.push('alarm');
                });

            await target.flushCycle();
            incrSpy.mockRestore();
            hdelSpy.mockRestore();
            applySpy.mockRestore();
            alarmSpy.mockRestore();

            expect(order).toEqual(['dropFromClaim', 'alarm']);
        });

        it('stays quiet for an ordinary write', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 5 } });
            const alarmSpy = vi.spyOn(server.clients.alarm, 'create');

            await target.flushCycle();

            expect(alarmSpy).not.toHaveBeenCalledWith(
                'metering_counter_large',
                expect.anything(),
                expect.anything(),
                expect.anything(),
                expect.anything(),
            );
            alarmSpy.mockRestore();
        });
    });

    describe('reconciliation', () => {
        it('puts back a delta that fell off its dirty set', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 17 } });

            // The delta survives but the working list forgot it — a failover,
            // or a set that went while the counter it pointed at stayed. From
            // here nothing would ever flush this: reads keep answering from it
            // right up until the TTL takes the amounts with it.
            const tag = bucketTag(key);
            await server.clients.redis.del(`meter:dirty:{${tag}}`);
            // Every few cycles a flush reconciles on its own; keep this one
            // from doing so, whatever the earlier tests left the count at.
            const scheduled = vi
                .spyOn(target, 'reconcile')
                .mockResolvedValue(undefined);
            expect(await target.flushCycle()).toBe(0);
            scheduled.mockRestore();
            expect(await storedTotal(key)).toBe(0);

            const logged = vi
                .spyOn(console, 'error')
                .mockImplementation(() => {});
            await target.reconcile();
            expect(logged).toHaveBeenCalledWith(
                expect.stringContaining('recovered 1 buffered counter'),
            );
            logged.mockRestore();

            await target.flushCycle();
            expect(await storedTotal(key)).toBe(17);
        });

        it('leaves a counter that is only between the drain and its claim', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 8 } });
            const tag = bucketTag(key);

            // Taken off the dirty set and not yet claimed. It is not lost — the
            // in-flight record is holding it — and putting it back here would
            // hand the same delta to two flushes at once.
            await server.clients.redis.del(`meter:dirty:{${tag}}`);
            await server.clients.redis.zadd(
                `meter:inflight:{${tag}}`,
                String(Date.now()),
                key,
            );

            await target.reconcile();

            expect(
                await server.clients.redis.scard(`meter:dirty:{${tag}}`),
            ).toBe(0);
        });

        it('retires what it tracks once a counter has settled', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 3 } });
            const tag = bucketTag(key);
            expect(
                await server.clients.redis.smembers(`meter:tracked:{${tag}}`),
            ).toEqual([key]);

            await target.flushCycle();

            // Otherwise every counter the bucket ever saw stays on the list and
            // each sweep costs more than the last.
            expect(
                await server.clients.redis.smembers(`meter:tracked:{${tag}}`),
            ).toEqual([]);
        });

        it('keeps tracking a counter that took on more mid-flush', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 3 } });
            const tag = bucketTag(key);

            // An increment landing between the claim and the settle starts a
            // fresh delta. Retiring the entry on the settle that is finishing
            // would leave that delta with nothing pointing at it.
            const settle = server.clients.redis as unknown as {
                meterSettle: (...args: string[]) => Promise<number>;
            };
            const real = settle.meterSettle.bind(settle);
            const racing = vi
                .spyOn(settle, 'meterSettle')
                .mockImplementation(async (...args: string[]) => {
                    await target.incr({ key, pathAndAmountMap: { total: 4 } });
                    return real(...args);
                });

            await target.flushCycle();
            racing.mockRestore();

            expect(
                await server.clients.redis.smembers(`meter:tracked:{${tag}}`),
            ).toEqual([key]);

            await target.flushCycle();
            expect(await storedTotal(key)).toBe(7);
        });

        it('reports nothing when every bucket is in order', async () => {
            await target.incr({ key, pathAndAmountMap: { total: 1 } });
            const logged = vi
                .spyOn(console, 'error')
                .mockImplementation(() => {});

            await target.reconcile();

            expect(logged).not.toHaveBeenCalled();
            logged.mockRestore();
        });
    });

    describe('month boundaries', () => {
        it('keeps the counter for each month independent', async () => {
            const august = `${key}-2026-08`;
            const september = `${key}-2026-09`;

            await target.incr({ key: august, pathAndAmountMap: { total: 10 } });
            const carried = await target.incr({
                key: september,
                pathAndAmountMap: { total: 3 },
            });

            // A new month is a new counter, so nothing carries over.
            expect((carried.res as { total: number }).total).toBe(3);

            await target.flushCycle();
            expect(await storedTotal(august)).toBe(10);
            expect(await storedTotal(september)).toBe(3);
        });

        it('starts a fresh base when the month rolls over mid-flight', async () => {
            const august = `${key}-2026-08`;
            const september = `${key}-2026-09`;

            await target.incr({ key: august, pathAndAmountMap: { total: 10 } });
            await target.flushCycle();
            await target.incr({
                key: september,
                pathAndAmountMap: { total: 1 },
            });
            await target.flushCycle();

            expect(
                await server.clients.redis.hget(
                    `meter:base:{${bucketTag(august)}}:${august}`,
                    'total',
                ),
            ).toBe('10');
            expect(
                await server.clients.redis.hget(
                    `meter:base:{${bucketTag(september)}}:${september}`,
                    'total',
                ),
            ).toBe('1');
        });
    });
});
