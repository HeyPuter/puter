import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import { Actor, makeActor as buildActor } from '../../core/actor.ts';
import type { Request } from 'express';
import { runWithContext } from '../../core/context.ts';
import { PuterServer } from '../../server.ts';
import {
    DEFAULT_FREE_SUBSCRIPTION,
    DEFAULT_STORAGE_RESERVE_SHARE,
} from '../../services/metering/consts.ts';
import {
    APP_DATA_KV_METHOD_OPS,
    appDataPermission,
} from '../../services/permission/appDataScopes.ts';
import { kvNamespace } from '../../stores/systemKv/SystemKVStore.ts';
import {
    actorMonthRecord,
    createTestUser,
    flushUsage,
    setupTestServer,
    spendAllowance,
} from '../../testUtil.ts';
import type { IConfig } from '../../types.ts';
import { sealCursor, unsealCursor } from '../../util/pagination.ts';
import { KV_COSTS } from './costs.ts';
import type { KVStoreDriver } from './KVStoreDriver.ts';
import {
    KV_MAX_BATCH_PUT_ITEMS,
    KV_MAX_GET_KEYS,
    KV_MAX_LIST_LIMIT,
} from './limits.ts';

describe('KVStoreDriver', () => {
    let server: PuterServer;
    let target: KVStoreDriver;

    beforeAll(async () => {
        server = await setupTestServer();
        target = server.drivers.kvStore;
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    // Each test runs against a unique actor namespace so state from one test
    // never leaks into another. Mirrors the pattern used by SystemKVStore.test.
    let actor: Actor;
    const makeActor = (overrides: Partial<Actor> = {}): Actor =>
        buildActor({
            user: {
                uuid: `test-user-${Math.random().toString(36).slice(2)}`,
                id: 1,
                username: 'test-user',
                email: 'test@test.com',
                email_confirmed: true,
            },
            app: { uid: 'test-app', id: 1 },
            ...overrides,
        });
    beforeEach(() => {
        actor = makeActor();
    });
    const inCtx = <T>(fn: () => T | Promise<T>, withActor: Actor = actor) =>
        runWithContext({ actor: withActor }, fn);

    it('mutates root array paths through the public driver', async () => {
        await inCtx(async () => {
            const key = 'rootArray';
            await target.set({ key, value: [{ score: 2, tags: [] }, 'keep'] });
            await target.update({
                key,
                pathAndValueMap: { '[0].name': 'Puter' },
            });
            await target.incr({ key, pathAndAmountMap: { '[0].score': 3 } });
            await target.decr({ key, pathAndAmountMap: { '[0].score': 1 } });
            await target.add({ key, pathAndValueMap: { '[0].tags': ['new'] } });
            expect(await target.get({ key })).toEqual([
                { name: 'Puter', score: 4, tags: ['new'] },
                'keep',
            ]);
            expect(await target.remove({ key, paths: ['[0]'] })).toEqual(['keep']);
            expect(await target.get({ key })).toEqual(['keep']);
        });
    });

    describe('get', () => {
        it('returns the value previously stored under the same key', async () => {
            const res = await inCtx(async () => {
                await target.set({ key: 'k', value: 'v' });
                return target.get({ key: 'k' });
            });
            expect(res).toBe('v');
        });

        it('returns null for a missing key', async () => {
            const res = await inCtx(() => target.get({ key: 'absent' }));
            expect(res).toBeNull();
        });

        it('returns an array of values when called with an array of keys', async () => {
            const res = await inCtx(async () => {
                await target.set({ key: 'a', value: 1 });
                await target.set({ key: 'b', value: 2 });
                return target.get({ key: ['a', 'b', 'missing'] });
            });
            expect(res).toEqual([1, 2, null]);
        });

        it('returns [] for an empty array of keys without hitting the store', async () => {
            const res = await inCtx(() => target.get({ key: [] }));
            expect(res).toEqual([]);
        });

        it('coerces a non-string key to a string before lookup', async () => {
            const res = await inCtx(async () => {
                await target.set({
                    key: 123 as unknown as string,
                    value: 'numeric',
                });
                return target.get({ key: '123' });
            });
            expect(res).toBe('numeric');
        });

        it('rejects when key is undefined', async () => {
            await expect(
                inCtx(() => target.get({ key: undefined })),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('rejects when key is null', async () => {
            await expect(
                inCtx(() => target.get({ key: null })),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('rejects when any key in an array is empty', async () => {
            await expect(
                inCtx(() => target.get({ key: ['ok', ''] })),
            ).rejects.toMatchObject({ statusCode: 400 });
        });
    });

    describe('set', () => {
        it('returns true on success', async () => {
            const res = await inCtx(() => target.set({ key: 'k', value: 'v' }));
            expect(res).toBe(true);
        });

        it('overwrites a previously-set value', async () => {
            const res = await inCtx(async () => {
                await target.set({ key: 'k', value: 'first' });
                await target.set({ key: 'k', value: 'second' });
                return target.get({ key: 'k' });
            });
            expect(res).toBe('second');
        });

        it('stores complex object values', async () => {
            const value = { nested: { count: 1 }, items: [1, 2, 3] };
            const res = await inCtx(async () => {
                await target.set({ key: 'obj', value });
                return target.get({ key: 'obj' });
            });
            expect(res).toEqual(value);
        });

        it('stores null as a real value (distinct from missing)', async () => {
            const res = await inCtx(async () => {
                await target.set({ key: 'nullable', value: null });
                return target.get({ key: 'nullable' });
            });
            expect(res).toBeNull();
        });

        it('honours expireAt — past timestamps make the value invisible', async () => {
            const past = Math.floor(Date.now() / 1000) - 10;
            const res = await inCtx(async () => {
                await target.set({
                    key: 'gone',
                    value: 'soon',
                    expireAt: past,
                });
                return target.get({ key: 'gone' });
            });
            expect(res).toBeNull();
        });

        it('set treats a null expireAt as no expiry', async () => {
            const { value, listed } = await inCtx(async () => {
                await target.set({
                    key: 'noExpiry',
                    value: 'v',
                    expireAt: null,
                });
                return {
                    value: await target.get({ key: 'noExpiry' }),
                    listed: (await target.list({
                        as: 'keys',
                        pattern: 'noExpiry',
                    })) as string[],
                };
            });
            expect(value).toBe('v');
            expect(listed).toContain('noExpiry');
        });

        it('rejects an empty key', async () => {
            await expect(
                inCtx(() => target.set({ key: '', value: 'v' })),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('rejects a missing key', async () => {
            await expect(
                inCtx(() => target.set({ key: undefined, value: 'v' })),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('rejects when value is undefined', async () => {
            await expect(
                inCtx(() => target.set({ key: 'k', value: undefined })),
            ).rejects.toMatchObject({ statusCode: 400 });
        });
    });

    describe('batchPut', () => {
        it('writes multiple items and they read back', async () => {
            const res = await inCtx(async () => {
                await target.batchPut({
                    items: [
                        { key: 'bp1', value: 'v1' },
                        { key: 'bp2', value: 'v2' },
                        { key: 'bp3', value: { nested: true } },
                    ],
                });
                return target.get({ key: ['bp1', 'bp2', 'bp3'] });
            });
            expect(res).toEqual(['v1', 'v2', { nested: true }]);
        });

        it('coerces non-string keys', async () => {
            const res = await inCtx(async () => {
                await target.batchPut({
                    items: [
                        { key: 1 as unknown as string, value: 'one' },
                        { key: 2 as unknown as string, value: 'two' },
                    ],
                });
                return target.get({ key: ['1', '2'] });
            });
            expect(res).toEqual(['one', 'two']);
        });

        it('rejects a missing items array', async () => {
            await expect(
                inCtx(() =>
                    target.batchPut({
                        items: undefined as unknown as [],
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('rejects an empty items array', async () => {
            await expect(
                inCtx(() => target.batchPut({ items: [] })),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it.each([null, undefined, 'x', 5, []])(
            'rejects a batch holding %j, and writes none of it',
            async (item) => {
                await expect(
                    inCtx(() =>
                        target.batchPut({
                            items: [
                                { key: 'bp-beside-bad', value: 1 },
                                item as unknown as { key: string; value: 1 },
                            ],
                        }),
                    ),
                ).rejects.toMatchObject({ statusCode: 400 });
                expect(
                    await inCtx(() => target.get({ key: 'bp-beside-bad' })),
                ).toBeNull();
            },
        );

        it('rejects when any item has an empty key', async () => {
            await expect(
                inCtx(() =>
                    target.batchPut({
                        items: [
                            { key: 'ok', value: 1 },
                            { key: '', value: 2 },
                        ],
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        });
    });

    describe('del', () => {
        it('removes a previously-set key', async () => {
            const res = await inCtx(async () => {
                await target.set({ key: 'gone', value: 'bye' });
                await target.del({ key: 'gone' });
                return target.get({ key: 'gone' });
            });
            expect(res).toBeNull();
        });

        it('returns true even when the key never existed', async () => {
            const res = await inCtx(() => target.del({ key: 'never-existed' }));
            expect(res).toBe(true);
        });

        it('rejects a missing key', async () => {
            await expect(
                inCtx(() => target.del({ key: undefined })),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('rejects an empty key', async () => {
            await expect(
                inCtx(() => target.del({ key: '' })),
            ).rejects.toMatchObject({ statusCode: 400 });
        });
    });

    describe('list', () => {
        const seed = () =>
            target.batchPut({
                items: [
                    { key: 'fruit:apple', value: 'red' },
                    { key: 'fruit:banana', value: 'yellow' },
                    { key: 'veg:carrot', value: 'orange' },
                ],
            });

        it('returns key/value entries by default', async () => {
            const res = (await inCtx(async () => {
                await seed();
                return target.list({});
            })) as { key: string; value: unknown }[];
            expect(res).toEqual(
                expect.arrayContaining([
                    { key: 'fruit:apple', value: 'red' },
                    { key: 'fruit:banana', value: 'yellow' },
                    { key: 'veg:carrot', value: 'orange' },
                ]),
            );
        });

        it('returns just keys when as=keys', async () => {
            const res = (await inCtx(async () => {
                await seed();
                return target.list({ as: 'keys' });
            })) as string[];
            expect(res).toEqual(
                expect.arrayContaining([
                    'fruit:apple',
                    'fruit:banana',
                    'veg:carrot',
                ]),
            );
        });

        it('returns just values when as=values', async () => {
            const res = (await inCtx(async () => {
                await seed();
                return target.list({ as: 'values' });
            })) as unknown[];
            expect(res).toEqual(
                expect.arrayContaining(['red', 'yellow', 'orange']),
            );
        });

        it('filters by wildcard prefix pattern', async () => {
            const res = (await inCtx(async () => {
                await seed();
                return target.list({ as: 'keys', pattern: 'fruit:*' });
            })) as string[];
            expect(res).toEqual(
                expect.arrayContaining(['fruit:apple', 'fruit:banana']),
            );
            expect(res).not.toContain('veg:carrot');
        });

        it('returns a paginated envelope with cursor when limit is supplied', async () => {
            const res = (await inCtx(async () => {
                await seed();
                return target.list({ limit: 1 });
            })) as { items: unknown[]; cursor?: string };
            expect(res.items.length).toBe(1);
            expect(typeof res.cursor).toBe('string');
        });

        it('paginates across pages using the returned cursor', async () => {
            const collected = await inCtx(async () => {
                await seed();
                const page1 = (await target.list({ limit: 2 })) as {
                    items: { key: string }[];
                    cursor?: string;
                };
                const page2 = (await target.list({
                    limit: 2,
                    cursor: page1.cursor,
                })) as { items: { key: string }[]; cursor?: string };
                return [...page1.items, ...page2.items].map((e) => e.key);
            });
            expect(collected.sort()).toEqual([
                'fruit:apple',
                'fruit:banana',
                'veg:carrot',
            ]);
        });

        it('lists after a key, and between two keys', async () => {
            await inCtx(async () => {
                await seed();
                expect(
                    await target.list({
                        as: 'keys',
                        startAfter: 'fruit:apple',
                    }),
                ).toEqual(['fruit:banana', 'veg:carrot']);
                expect(
                    await target.list({ as: 'keys', startAt: 'fruit:apple' }),
                ).toEqual(['fruit:apple', 'fruit:banana', 'veg:carrot']);
                expect(
                    await target.list({ as: 'keys', endBefore: 'veg:carrot' }),
                ).toEqual(['fruit:apple', 'fruit:banana']);
                expect(
                    await target.list({ as: 'keys', endAt: 'fruit:banana' }),
                ).toEqual(['fruit:apple', 'fruit:banana']);
                expect(
                    await target.list({
                        startAt: 'fruit:b',
                        endBefore: 'veg:carrot',
                    }),
                ).toEqual([{ key: 'fruit:banana', value: 'yellow' }]);
                expect(
                    await target.list({
                        as: 'keys',
                        startAfter: 'fruit:apple',
                        endAt: 'veg:carrot',
                        reverse: true,
                    }),
                ).toEqual(['veg:carrot', 'fruit:banana']);
                expect(
                    await target.list({
                        as: 'keys',
                        pattern: 'fruit:*',
                        startAfter: 'fruit:apple',
                    }),
                ).toEqual(['fruit:banana']);
                expect(
                    await target.list({
                        as: 'keys',
                        startAfter: 'fruit:banana',
                        endAt: 'fruit:banana',
                    }),
                ).toEqual([]);
            });
        });

        it('pages a key range by cursor, and refuses the cursor under another range', async () => {
            await inCtx(async () => {
                await seed();
                const first = (await target.list({
                    as: 'keys',
                    startAfter: 'fruit:apple',
                    limit: 1,
                    includeTotal: true,
                })) as { items: string[]; cursor: string; total: number };
                expect(first.items).toEqual(['fruit:banana']);
                expect(first.total).toBe(2);
                const second = (await target.list({
                    as: 'keys',
                    startAfter: 'fruit:apple',
                    limit: 1,
                    cursor: first.cursor,
                })) as { items: string[] };
                expect(second.items).toEqual(['veg:carrot']);
                await expect(
                    target.list({
                        startAfter: 'fruit:banana',
                        limit: 1,
                        cursor: first.cursor,
                    }),
                ).rejects.toMatchObject({
                    statusCode: 400,
                    legacyCode: 'bad_request',
                });
            });
        });

        it.each([
            { startAfter: 5 },
            { endAt: {} },
            { startAt: '' },
            { endBefore: 'k'.repeat(1025) },
            { startAfter: 'a', startAt: 'a' },
            { endBefore: 'b', endAt: 'b' },
            { startAt: 'b', endAt: 'a' },
            { startAfter: 'b', endBefore: 'a' },
        ])('rejects the key range %j', async (range) => {
            await expect(
                inCtx(() => target.list(range as { startAt?: string })),
            ).rejects.toMatchObject({
                statusCode: 400,
                legacyCode: 'bad_request',
            });
        });

        it('rejects an unsupported as value', async () => {
            await expect(
                inCtx(() =>
                    target.list({
                        as: 'bogus' as 'keys',
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        });
    });

    describe('flush', () => {
        it('removes every key in the actor namespace', async () => {
            const res = (await inCtx(async () => {
                await target.batchPut({
                    items: [
                        { key: 'f1', value: 1 },
                        { key: 'f2', value: 2 },
                    ],
                });
                await target.flush({});
                return target.list({ as: 'keys' });
            })) as string[];
            expect(res).toEqual([]);
        });

        it('only flushes the calling actor namespace', async () => {
            const otherActor = makeActor();
            await inCtx(() => target.set({ key: 'mine', value: 1 }));
            await inCtx(
                () => target.set({ key: 'theirs', value: 2 }),
                otherActor,
            );
            await inCtx(() => target.flush({}));

            const mine = await inCtx(() => target.get({ key: 'mine' }));
            const theirs = await inCtx(
                () => target.get({ key: 'theirs' }),
                otherActor,
            );
            expect(mine).toBeNull();
            expect(theirs).toBe(2);
        });
    });

    describe('per-call caps', () => {
        const keysUpTo = (count: number) =>
            Array.from({ length: count }, (_, i) => `k${i}`);

        it('reads an array of keys up to the cap and rejects one past it', async () => {
            const atCap = await inCtx(() =>
                target.get({ key: keysUpTo(KV_MAX_GET_KEYS) }),
            );
            expect(atCap).toHaveLength(KV_MAX_GET_KEYS);
            await expect(
                inCtx(() => target.get({ key: keysUpTo(KV_MAX_GET_KEYS + 1) })),
            ).rejects.toMatchObject({
                statusCode: 400,
                legacyCode: 'bad_request',
            });
        });

        it('rejects a batchPut past the cap without writing any of it', async () => {
            const items = keysUpTo(KV_MAX_BATCH_PUT_ITEMS + 1).map((key) => ({
                key,
                value: 1,
            }));
            await expect(
                inCtx(() => target.batchPut({ items })),
            ).rejects.toMatchObject({
                statusCode: 400,
                legacyCode: 'bad_request',
            });
            expect(await inCtx(() => target.list({ as: 'keys' }))).toEqual([]);
        });

        it('lowers a list limit past the cap to the cap', async () => {
            const keys = keysUpTo(KV_MAX_BATCH_PUT_ITEMS + 1);
            const first = (await inCtx(async () => {
                await target.batchPut({
                    items: keys
                        .slice(0, KV_MAX_BATCH_PUT_ITEMS)
                        .map((key) => ({ key, value: 1 })),
                });
                await target.set({ key: keys.at(-1)!, value: 1 });
                return target.list({
                    as: 'keys',
                    limit: KV_MAX_LIST_LIMIT + 500,
                });
            })) as { items: string[]; cursor?: string };
            expect(first.items).toHaveLength(KV_MAX_LIST_LIMIT);
            expect(typeof first.cursor).toBe('string');

            const rest = (await inCtx(() =>
                target.list({
                    as: 'keys',
                    limit: KV_MAX_LIST_LIMIT,
                    cursor: first.cursor,
                }),
            )) as { items: string[]; cursor?: string };
            expect([...first.items, ...rest.items].sort()).toEqual(
                [...keys].sort(),
            );
        });
    });

    describe('incr / decr', () => {
        it('increments a top-level numeric counter from zero', async () => {
            const res = await inCtx(() =>
                target.incr({ key: 'c', pathAndAmountMap: { hits: 1 } }),
            );
            expect(res).toMatchObject({ hits: 1 });
        });

        it('accumulates across calls', async () => {
            const res = await inCtx(async () => {
                await target.incr({ key: 'c', pathAndAmountMap: { hits: 2 } });
                return target.incr({ key: 'c', pathAndAmountMap: { hits: 3 } });
            });
            expect(res).toMatchObject({ hits: 5 });
        });

        it('decr subtracts via the same machinery', async () => {
            const res = await inCtx(async () => {
                await target.incr({ key: 'c', pathAndAmountMap: { hits: 10 } });
                return target.decr({ key: 'c', pathAndAmountMap: { hits: 3 } });
            });
            expect(res).toMatchObject({ hits: 7 });
        });

        it('coerces non-string keys', async () => {
            const res = await inCtx(() =>
                target.incr({
                    key: 7 as unknown as string,
                    pathAndAmountMap: { n: 1 },
                }),
            );
            expect(res).toMatchObject({ n: 1 });
        });

        it.each([['incr' as const], ['decr' as const]])(
            '%s rejects a missing key',
            async (op) => {
                await expect(
                    inCtx(() =>
                        target[op]({
                            key: undefined,
                            pathAndAmountMap: { n: 1 },
                        }),
                    ),
                ).rejects.toMatchObject({ statusCode: 400 });
            },
        );

        it.each([['incr' as const], ['decr' as const]])(
            '%s rejects a missing pathAndAmountMap',
            async (op) => {
                await expect(
                    inCtx(() =>
                        target[op]({
                            key: 'k',
                            pathAndAmountMap: undefined as unknown as Record<
                                string,
                                number
                            >,
                        }),
                    ),
                ).rejects.toMatchObject({ statusCode: 400 });
            },
        );

        it.each([['incr' as const], ['decr' as const]])(
            '%s rejects a non-object pathAndAmountMap',
            async (op) => {
                await expect(
                    inCtx(() =>
                        target[op]({
                            key: 'k',
                            pathAndAmountMap: 'nope' as unknown as Record<
                                string,
                                number
                            >,
                        }),
                    ),
                ).rejects.toMatchObject({ statusCode: 400 });
            },
        );

        // A path walking the prototype chain is a client error, not an
        // opaque 500 out of the document client.
        it.each([['incr' as const], ['decr' as const]])(
            '%s rejects a prototype-walking path as a 400',
            async (op) => {
                await expect(
                    inCtx(() =>
                        target[op]({
                            key: 'proto-test',
                            pathAndAmountMap: { 'constructor.prototype.x': 1 },
                        }),
                    ),
                ).rejects.toMatchObject({ statusCode: 400 });
                expect(({} as Record<string, unknown>).x).toBeUndefined();
            },
        );

        it('incr rejects a non-number value with value_not_a_number', async () => {
            await expect(
                inCtx(async () => {
                    await target.set({ key: 'textCounter', value: 'hello' });
                    return target.incr({
                        key: 'textCounter',
                        pathAndAmountMap: { '': 1 },
                    });
                }),
            ).rejects.toMatchObject({
                statusCode: 400,
                code: 'value_not_a_number',
            });
        });

        describe('with a ttl', () => {
            const onClock = async (
                fn: (at: (seconds: number) => void) => Promise<void>,
            ) => {
                vi.useFakeTimers({ toFake: ['Date'] });
                const start = Date.now();
                try {
                    await fn((seconds) =>
                        vi.setSystemTime(start + seconds * 1000),
                    );
                } finally {
                    vi.useRealTimers();
                }
            };

            it.each([
                ['incr' as const, 1],
                ['decr' as const, -1],
            ])(
                '%s gives a new key the expiry',
                async (op, expected) => {
                    await onClock((at) =>
                        inCtx(async () => {
                            expect(
                                await target[op]({
                                    key: 'fresh',
                                    pathAndAmountMap: { '': 1 },
                                    ttl: 60,
                                }),
                            ).toBe(expected);
                            at(59);
                            expect(await target.get({ key: 'fresh' })).toBe(
                                expected,
                            );
                            at(61);
                            expect(await target.get({ key: 'fresh' })).toBeNull();
                        }),
                    );
                },
            );

            it('starts a key that had expired again from 0 with the new expiry', async () => {
                await onClock((at) =>
                    inCtx(async () => {
                        await target.set({
                            key: 'lapsed',
                            value: 5,
                            expireAt: Math.floor(Date.now() / 1000) - 5,
                        });
                        expect(
                            await target.incr({
                                key: 'lapsed',
                                pathAndAmountMap: { '': 1 },
                                ttl: 60,
                            }),
                        ).toBe(1);
                        at(59);
                        expect(await target.get({ key: 'lapsed' })).toBe(1);
                        at(61);
                        expect(await target.get({ key: 'lapsed' })).toBeNull();
                    }),
                );
            });

            it('gives a live key without an expiry the expiry', async () => {
                await onClock((at) =>
                    inCtx(async () => {
                        await target.set({ key: 'plain', value: 5 });
                        expect(
                            await target.incr({
                                key: 'plain',
                                pathAndAmountMap: { '': 1 },
                                ttl: 60,
                            }),
                        ).toBe(6);
                        at(59);
                        expect(await target.get({ key: 'plain' })).toBe(6);
                        at(61);
                        expect(await target.get({ key: 'plain' })).toBeNull();
                    }),
                );
            });

            it('keeps the expiry a live key already has', async () => {
                await onClock((at) =>
                    inCtx(async () => {
                        const bump = (ttl: number) =>
                            target.incr({
                                key: 'window',
                                pathAndAmountMap: { '': 1 },
                                ttl,
                            });
                        expect(await bump(60)).toBe(1);
                        at(30);
                        expect(await bump(120)).toBe(2);
                        at(31);
                        expect(await bump(1)).toBe(3);
                        at(59);
                        expect(await target.get({ key: 'window' })).toBe(3);
                        at(61);
                        expect(await target.get({ key: 'window' })).toBeNull();
                    }),
                );
            });

            it('applies the expiry to a path map', async () => {
                await onClock((at) =>
                    inCtx(async () => {
                        expect(
                            await target.incr({
                                key: 'nested',
                                pathAndAmountMap: { 'hits.today': 2 },
                                ttl: 60,
                            }),
                        ).toEqual({ hits: { today: 2 } });
                        at(61);
                        expect(await target.get({ key: 'nested' })).toBeNull();
                    }),
                );
            });

            it('reads a numeric-string ttl as seconds', async () => {
                await onClock((at) =>
                    inCtx(async () => {
                        expect(
                            await target.incr({
                                key: 'stringTtl',
                                pathAndAmountMap: { '': 1 },
                                ttl: '60' as never,
                            }),
                        ).toBe(1);
                        at(59);
                        expect(await target.get({ key: 'stringTtl' })).toBe(1);
                        at(61);
                        expect(await target.get({ key: 'stringTtl' })).toBeNull();
                    }),
                );
            });

            it.each([
                ['omitted', undefined],
                ['null', null],
                ['an empty string', ''],
                ['false', false],
            ])('leaves the key without an expiry when ttl is %s', async (_label, ttl) => {
                await onClock((at) =>
                    inCtx(async () => {
                        await target.incr({
                            key: 'forever',
                            pathAndAmountMap: { '': 1 },
                            ttl: ttl as never,
                        });
                        at(10 * 365 * 24 * 60 * 60);
                        expect(await target.get({ key: 'forever' })).toBe(1);
                    }),
                );
            });

            it.each(
                (['incr', 'decr'] as const).flatMap((op) =>
                    [0, -1, 0.5, 1.5, NaN, Infinity, 'soon', '0', '1.5', ' ', true].map(
                        (ttl) => [op, ttl] as const,
                    ),
                ),
            )('%s refuses a ttl of %s with ttl_invalid and writes nothing', async (op, ttl) => {
                await expect(
                    inCtx(() =>
                        target[op]({
                            key: 'refused',
                            pathAndAmountMap: { '': 1 },
                            ttl: ttl as never,
                        }),
                    ),
                ).rejects.toMatchObject({ statusCode: 400, code: 'ttl_invalid' });
                expect(await inCtx(() => target.get({ key: 'refused' }))).toBeNull();
            });
        });
    });

    describe('expireAt / expire', () => {
        it('expireAt makes a key invisible once the timestamp has passed', async () => {
            const past = Math.floor(Date.now() / 1000) - 5;
            const res = await inCtx(async () => {
                await target.set({ key: 'fade', value: 'soon' });
                await target.expireAt({ key: 'fade', timestamp: past });
                return target.get({ key: 'fade' });
            });
            expect(res).toBeNull();
        });

        it('expire computes the TTL relative to now (negative TTL = expired)', async () => {
            const res = await inCtx(async () => {
                await target.set({ key: 'fade2', value: 'soon' });
                await target.expire({ key: 'fade2', ttl: -10 });
                return target.get({ key: 'fade2' });
            });
            expect(res).toBeNull();
        });

        it('expireAt resolves true', async () => {
            const res = await inCtx(async () => {
                await target.set({ key: 'resolveAt', value: 'v' });
                return target.expireAt({
                    key: 'resolveAt',
                    timestamp: Math.floor(Date.now() / 1000) + 60,
                });
            });
            expect(res).toBe(true);
        });

        it('expire resolves true', async () => {
            const res = await inCtx(async () => {
                await target.set({ key: 'resolve', value: 'v' });
                return target.expire({ key: 'resolve', ttl: 60 });
            });
            expect(res).toBe(true);
        });

        it('expireAt rejects a non-number timestamp', async () => {
            await expect(
                inCtx(() =>
                    target.expireAt({
                        key: 'k',
                        timestamp: 'soon' as unknown as number,
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('expire rejects a non-number ttl', async () => {
            await expect(
                inCtx(() =>
                    target.expire({
                        key: 'k',
                        ttl: 'soon' as unknown as number,
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it.each([
            ['expireAt' as const, { timestamp: 0 }],
            ['expire' as const, { ttl: 0 }],
        ])('%s rejects an empty key', async (op, args) => {
            await expect(
                inCtx(() =>
                    (target[op] as (a: unknown) => Promise<unknown>)({
                        key: '',
                        ...args,
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        });
    });

    describe('update', () => {
        it('sets a top-level path on a fresh key', async () => {
            const res = await inCtx(() =>
                target.update({
                    key: 'doc',
                    pathAndValueMap: { name: 'puter' },
                }),
            );
            expect(res).toMatchObject({ name: 'puter' });
        });

        it('writes nested paths and creates intermediate maps', async () => {
            const res = await inCtx(() =>
                target.update({
                    key: 'doc',
                    pathAndValueMap: { 'profile.email': 'a@b.com' },
                }),
            );
            expect(res).toMatchObject({ profile: { email: 'a@b.com' } });
        });

        it('preserves untouched fields when updating a single path', async () => {
            const res = await inCtx(async () => {
                await target.update({
                    key: 'doc',
                    pathAndValueMap: { name: 'first', age: 1 },
                });
                return target.update({
                    key: 'doc',
                    pathAndValueMap: { age: 2 },
                });
            });
            expect(res).toMatchObject({ name: 'first', age: 2 });
        });

        it('applies a TTL when ttl is supplied', async () => {
            const res = await inCtx(async () => {
                await target.update({
                    key: 'doc',
                    pathAndValueMap: { name: 'temp' },
                    ttl: -10,
                });
                return target.get({ key: 'doc' });
            });
            expect(res).toBeNull();
        });

        it('update clears the TTL when ttl is null', async () => {
            const res = await inCtx(async () => {
                await target.set({
                    key: 'clearTtl',
                    value: { a: 1 },
                    expireAt: Math.floor(Date.now() / 1000) + 3600,
                });
                await target.update({
                    key: 'clearTtl',
                    pathAndValueMap: { a: 2 },
                    ttl: null,
                });
                return target.get({ key: 'clearTtl' });
            });
            expect(res).toEqual({ a: 2 });
        });

        it('rejects a missing key', async () => {
            await expect(
                inCtx(() =>
                    target.update({
                        key: undefined,
                        pathAndValueMap: { x: 1 },
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('rejects a missing pathAndValueMap', async () => {
            await expect(
                inCtx(() =>
                    target.update({
                        key: 'k',
                        pathAndValueMap: undefined as unknown as Record<
                            string,
                            unknown
                        >,
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('rejects a non-object pathAndValueMap', async () => {
            await expect(
                inCtx(() =>
                    target.update({
                        key: 'k',
                        pathAndValueMap: 'bogus' as unknown as Record<
                            string,
                            unknown
                        >,
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('rejects a ttl that isn’t a number with ttl_invalid', async () => {
            await expect(
                inCtx(() =>
                    target.update({
                        key: 'k',
                        pathAndValueMap: { a: 1 },
                        ttl: true as never,
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 400, code: 'ttl_invalid' });
        });
    });

    describe('add', () => {
        it('appends a single element to an empty path, creating a new list', async () => {
            const res = await inCtx(() =>
                target.add({
                    key: 'list',
                    pathAndValueMap: { items: 'a' },
                }),
            );
            expect(res).toMatchObject({ items: ['a'] });
        });

        it('appends an array to an existing list', async () => {
            const res = await inCtx(async () => {
                await target.add({
                    key: 'list',
                    pathAndValueMap: { items: ['a'] },
                });
                return target.add({
                    key: 'list',
                    pathAndValueMap: { items: ['b', 'c'] },
                });
            });
            expect(res).toMatchObject({ items: ['a', 'b', 'c'] });
        });

        it('rejects a missing pathAndValueMap', async () => {
            await expect(
                inCtx(() =>
                    target.add({
                        key: 'k',
                        pathAndValueMap: undefined as unknown as Record<
                            string,
                            unknown
                        >,
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('rejects an empty key', async () => {
            await expect(
                inCtx(() => target.add({ key: '', pathAndValueMap: { x: 1 } })),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('rejects a bare object on a list with invalid_path', async () => {
            await expect(
                inCtx(async () => {
                    await target.set({
                        key: 'list-of-objects',
                        value: [{ at: 1, event: 'opened' }],
                    });
                    return target.add({
                        key: 'list-of-objects',
                        pathAndValueMap: { at: 2, event: 'closed' },
                    });
                }),
            ).rejects.toMatchObject({ statusCode: 400, code: 'invalid_path' });
        });
    });

    describe('remove', () => {
        it('removes a path that exists', async () => {
            const res = await inCtx(async () => {
                await target.update({
                    key: 'doc',
                    pathAndValueMap: { keep: 1, drop: 2 },
                });
                return target.remove({ key: 'doc', paths: ['drop'] });
            });
            expect(res).toMatchObject({ keep: 1 });
            expect(res).not.toHaveProperty('drop');
        });

        it('rejects a missing paths array', async () => {
            await expect(
                inCtx(() =>
                    target.remove({
                        key: 'k',
                        paths: undefined as unknown as string[],
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('rejects an empty paths array', async () => {
            await expect(
                inCtx(() => target.remove({ key: 'k', paths: [] })),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('rejects a missing key', async () => {
            await expect(
                inCtx(() => target.remove({ key: undefined, paths: ['x'] })),
            ).rejects.toMatchObject({ statusCode: 400 });
        });
    });

    describe('actor scoping', () => {
        it('isolates values between actors with different user uuids', async () => {
            const otherActor = makeActor();
            await inCtx(() => target.set({ key: 'shared', value: 'mine' }));
            const otherSees = await inCtx(
                () => target.get({ key: 'shared' }),
                otherActor,
            );
            expect(otherSees).toBeNull();
        });

        it('isolates values between two app actors with the same user but different apps', async () => {
            const baseUser = `user-${Math.random().toString(36).slice(2)}`;
            const appA = buildActor({
                user: { uuid: baseUser },
                app: { uid: 'app-A', id: 100 },
            });
            const appB = buildActor({
                user: { uuid: baseUser },
                app: { uid: 'app-B', id: 200 },
            });

            await inCtx(() => target.set({ key: 'k', value: 'A' }), appA);
            const fromB = await inCtx(() => target.get({ key: 'k' }), appB);
            expect(fromB).toBeNull();

            const fromA = await inCtx(() => target.get({ key: 'k' }), appA);
            expect(fromA).toBe('A');
        });

        it('refuses a foreign optConfig.appUuid rather than silently scrubbing it', async () => {
            // The override used to be dropped for an app actor, which returned
            // the app's *own* value — a success answering a different question
            // than the caller asked. Cross-app access is now a real capability,
            // so an override the caller cannot justify fails closed instead: an
            // unknown target app is a 404, and a real target with no grant is a
            // 403 (covered under cross-app access).
            const baseUser = `user-${Math.random().toString(36).slice(2)}`;
            const appActor = buildActor({
                user: { uuid: baseUser },
                app: { uid: 'real-app', id: 1 },
            });
            await inCtx(
                () => target.set({ key: 'k', value: 'real' }),
                appActor,
            );

            await expect(
                inCtx(
                    () =>
                        target.get({
                            key: 'k',
                            optConfig: { appUuid: 'spoof-app' },
                        }),
                    appActor,
                ),
            ).rejects.toMatchObject({ statusCode: 404 });

            // The app's own entry is untouched and still reachable with no
            // override — the refusal is about the override, not the namespace.
            expect(await inCtx(() => target.get({ key: 'k' }), appActor)).toBe(
                'real',
            );
        });

        it('uses optConfig.appUuid for a user-only (root) actor', async () => {
            // User-only actor is allowed to scope reads/writes to a target
            // app namespace via optConfig.appUuid. Verify by reading the same
            // entry via a real app-actor for that app.
            const baseUser = `user-${Math.random().toString(36).slice(2)}`;
            const userOnly = buildActor({ user: { uuid: baseUser } });
            const asApp = buildActor({
                user: { uuid: baseUser },
                app: { uid: 'target-app', id: 1 },
            });

            await inCtx(
                () =>
                    target.set({
                        key: 'k',
                        value: 'set-by-root',
                        optConfig: { appUuid: 'target-app' },
                    }),
                userOnly,
            );
            const res = await inCtx(() => target.get({ key: 'k' }), asApp);
            expect(res).toBe('set-by-root');
        });
    });

    describe('getReportedCosts', () => {
        it('reports a row per KV usage type with the configured rate', () => {
            const rows = target.getReportedCosts();
            expect(rows).toEqual(
                expect.arrayContaining([
                    {
                        usageType: 'kv:read',
                        ucentsPerUnit: KV_COSTS['kv:read'],
                        unit: 'capacity-unit',
                        source: 'driver:kvStore',
                    },
                    {
                        usageType: 'kv:write',
                        ucentsPerUnit: KV_COSTS['kv:write'],
                        unit: 'capacity-unit',
                        source: 'driver:kvStore',
                    },
                ]),
            );
            expect(rows.length).toBe(Object.keys(KV_COSTS).length);
        });
    });

    // -- Cross-app access (app-data:<uid>:kv:<op>) ---------------------
    //
    // An app may reach another app's KV namespace under the same user once the
    // user has granted it. These tests use real user and app rows, because the
    // grant lands in `user_to_app_permissions` and the driver resolves the
    // target app row for its existence and sharing checks.
    describe('metering', () => {
        /** The `kv:write` units billed for `call`, which has to fail. */
        const writesBilledForFailure = async (
            call: () => Promise<unknown>,
            error: Record<string, unknown>,
        ) => {
            const billed = vi.spyOn(
                server.services.metering,
                'bufferIncrementUsages',
            );
            try {
                await expect(inCtx(call)).rejects.toMatchObject(error);
                return billed.mock.calls
                    .filter(([payer]) => payer === actor)
                    .flatMap(([, usages]) => usages)
                    .filter(({ usageType }) => usageType === 'kv:write')
                    .reduce((sum, { usageAmount }) => sum + usageAmount, 0);
            } finally {
                billed.mockRestore();
            }
        };
        // Within the value cap as JSON, over it as stored.
        const oversized = () => Array(190_000).fill(1);

        it('bills a batch write for the items stored before one is refused', async () => {
            const items = Array.from({ length: 25 }, (_, i) => ({
                key: `landed-${i}`,
                value: 'x'.repeat(2_000) as unknown,
            }));
            expect(
                await writesBilledForFailure(
                    () =>
                        target.batchPut({
                            items: [...items, { key: 'big', value: oversized() }],
                        }),
                    { code: 'value_too_large' },
                ),
            ).toBeGreaterThanOrEqual(50);
            expect(await inCtx(() => target.get({ key: 'landed-24' }))).toBe(
                items[24].value,
            );
            expect(await inCtx(() => target.get({ key: 'big' }))).toBeNull();
        });

        it('bills a path write for the containers it created before it was refused', async () => {
            expect(
                await writesBilledForFailure(
                    () =>
                        target.update({
                            key: 'doc',
                            pathAndValueMap: { 'a.b': oversized() },
                        }),
                    { code: 'value_too_large' },
                ),
            ).toBeGreaterThan(0);
            expect(await inCtx(() => target.get({ key: 'doc' }))).toEqual({
                a: {},
            });
        });

        it('bills a flush for the pages deleted before one fails', async () => {
            await inCtx(() => target.set({ key: 'flushed', value: 1 }));
            const { dynamo } = server.clients;
            const query = dynamo.query.bind(dynamo);
            const page = vi
                .spyOn(dynamo, 'query')
                .mockImplementationOnce(async (...args) => ({
                    ...(await query(...args)),
                    LastEvaluatedKey: { namespace: 'n', key: 'flushed' },
                }))
                .mockRejectedValueOnce(new Error('unreachable'));
            try {
                expect(
                    await writesBilledForFailure(() => target.flush({}), {
                        message: 'unreachable',
                    }),
                ).toBeGreaterThan(0);
            } finally {
                page.mockRestore();
            }
        });

        it('buffers a call’s usage and writes it on the next flush, one count per call', async () => {
            const metering = server.services.metering;
            await flushUsage(server);
            const writes = async () =>
                (await metering.getActorCurrentMonthUsageDetails(actor)).usage[
                    'kv:write'
                ]?.count ?? 0;
            const before = await writes();
            const direct = vi.spyOn(metering, 'batchIncrementUsages');
            try {
                await inCtx(() => target.set({ key: 'metered-1', value: 1 }));
                await inCtx(() => target.set({ key: 'metered-2', value: 2 }));
                expect(direct).not.toHaveBeenCalled();
            } finally {
                direct.mockRestore();
            }
            await flushUsage(server);
            expect(await writes()).toBe(before + 2);
        });
    });

    describe('cross-app access', () => {
        const permissions = () => server.services.permission;

        const makeOwner = async (): Promise<Actor> => {
            const username = `kvx${Math.random().toString(36).slice(2, 10)}`;
            const created = await createTestUser(server, {
                username,
                password: 'kv-cross-app-password',
            });
            const row = await server.stores.user.getByUsername(
                created.username,
            );
            return buildActor({
                user: {
                    id: row!.id,
                    uuid: row!.uuid,
                    username: row!.username,
                    email: row!.email ?? null,
                },
            });
        };

        const makeRealApp = async (
            ownerUserId: number,
            fields: Record<string, unknown> = {},
        ): Promise<{ id: number; uid: string }> => {
            const name = `kvx-${Math.random().toString(36).slice(2)}`;
            return (await server.stores.app.create(
                {
                    name,
                    title: 'KV cross-app test',
                    index_url: `https://${name}.test/`,
                    ...fields,
                },
                { ownerUserId },
            )) as { id: number; uid: string };
        };

        const asApp = (owner: Actor, app: { id: number; uid: string }): Actor =>
            buildActor({
                user: owner.user,
                app: { uid: app.uid, id: app.id },
            });

        /** An access token that `app` minted, as AuthService builds one. */
        const asTokenOf = (owner: Actor, actorForApp: Actor): Actor =>
            buildActor({
                user: owner.user,
                accessToken: {
                    uid: `tok-${Math.random().toString(36).slice(2)}`,
                    issuer: actorForApp,
                    authorized: null,
                },
            });

        const grant = (
            owner: Actor,
            granteeAppUid: string,
            permission: string,
        ) =>
            runWithContext({ actor: owner }, () =>
                permissions().grantUserAppPermission(
                    owner,
                    granteeAppUid,
                    permission,
                ),
            );

        /**
         * The common fixture: an owner, a calendar app asking for access, a
         * contacts app holding the data, and one seeded entry in contacts'
         * namespace written by contacts itself.
         */
        const setup = async (targetFields: Record<string, unknown> = {}) => {
            const owner = await makeOwner();
            const calendar = await makeRealApp(owner.user.id!);
            const contacts = await makeRealApp(owner.user.id!, targetFields);
            const calendarActor = asApp(owner, calendar);
            const contactsActor = asApp(owner, contacts);
            await inCtx(
                () => target.set({ key: 'entry', value: 'contacts-value' }),
                contactsActor,
            );
            return { owner, calendar, contacts, calendarActor, contactsActor };
        };

        const crossApp = <T>(
            actorForCall: Actor,
            targetAppUid: string,
            fn: (optConfig: { appUuid: string }) => T | Promise<T>,
        ) => inCtx(() => fn({ appUuid: targetAppUid }), actorForCall);

        it("reads another app's entry with a matching grant", async () => {
            const { owner, calendar, contacts, calendarActor } = await setup();
            await grant(
                owner,
                calendar.uid,
                appDataPermission(contacts.uid, 'kv', 'get'),
            );

            // Also the positive control for the `not.toHaveBeenCalled()`
            // assertions below: it proves the spy is attached to the same
            // service instance the driver consults, so those negatives mean
            // "no check happened" rather than "the spy saw nothing".
            const spy = vi.spyOn(permissions(), 'check');
            try {
                const res = await crossApp(
                    calendarActor,
                    contacts.uid,
                    (optConfig) => target.get({ key: 'entry', optConfig }),
                );
                expect(res).toBe('contacts-value');
                expect(spy).toHaveBeenCalledWith(
                    expect.anything(),
                    appDataPermission(contacts.uid, 'kv', 'get'),
                );
            } finally {
                spy.mockRestore();
            }
        });

        it('refuses without a grant', async () => {
            const { contacts, calendarActor } = await setup();
            await expect(
                crossApp(calendarActor, contacts.uid, (optConfig) =>
                    target.get({ key: 'entry', optConfig }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it('404s when the target uid names no app', async () => {
            const { calendarActor } = await setup();
            await expect(
                crossApp(calendarActor, 'app-does-not-exist', (optConfig) =>
                    target.get({ key: 'entry', optConfig }),
                ),
            ).rejects.toMatchObject({ statusCode: 404 });
        });

        it('refuses when the target app has opted out of sharing', async () => {
            const { owner, calendar, contacts, calendarActor } = await setup({
                metadata: JSON.stringify({ share_app_data: false }),
            });
            await grant(
                owner,
                calendar.uid,
                appDataPermission(contacts.uid, 'kv', 'get'),
            );
            await expect(
                crossApp(calendarActor, contacts.uid, (optConfig) =>
                    target.get({ key: 'entry', optConfig }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it('keeps read and write distinct', async () => {
            const { owner, calendar, contacts, calendarActor } = await setup();
            await grant(
                owner,
                calendar.uid,
                appDataPermission(contacts.uid, 'kv', 'read'),
            );
            expect(
                await crossApp(calendarActor, contacts.uid, (optConfig) =>
                    target.get({ key: 'entry', optConfig }),
                ),
            ).toBe('contacts-value');
            await expect(
                crossApp(calendarActor, contacts.uid, (optConfig) =>
                    target.set({
                        key: 'entry',
                        value: 'overwritten',
                        optConfig,
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it("writes into the target's namespace, where the target app sees it", async () => {
            const { owner, calendar, contacts, calendarActor, contactsActor } =
                await setup();
            await grant(
                owner,
                calendar.uid,
                appDataPermission(contacts.uid, 'kv', 'write'),
            );
            await crossApp(calendarActor, contacts.uid, (optConfig) =>
                target.set({
                    key: 'invite',
                    value: 'from-calendar',
                    optConfig,
                }),
            );
            // Read back as contacts itself — proves the write landed in the
            // target namespace rather than the caller's own.
            expect(
                await inCtx(() => target.get({ key: 'invite' }), contactsActor),
            ).toBe('from-calendar');
        });

        it('lets delete imply write, but not write imply delete', async () => {
            const write = await setup();
            await grant(
                write.owner,
                write.calendar.uid,
                appDataPermission(write.contacts.uid, 'kv', 'write'),
            );
            await expect(
                crossApp(write.calendarActor, write.contacts.uid, (optConfig) =>
                    target.del({ key: 'entry', optConfig }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });

            const del = await setup();
            await grant(
                del.owner,
                del.calendar.uid,
                appDataPermission(del.contacts.uid, 'kv', 'delete'),
            );
            await crossApp(del.calendarActor, del.contacts.uid, (optConfig) =>
                target.set({ key: 'entry', value: 'changed', optConfig }),
            );
            expect(
                await crossApp(
                    del.calendarActor,
                    del.contacts.uid,
                    (optConfig) => target.get({ key: 'entry', optConfig }),
                ),
            ).toBe('changed');
        });

        it('permits every delete op with the delete class', async () => {
            const { owner, calendar, contacts, calendarActor } = await setup();
            await grant(
                owner,
                calendar.uid,
                appDataPermission(contacts.uid, 'kv', 'delete'),
            );
            const uid = contacts.uid;
            await crossApp(calendarActor, uid, (optConfig) =>
                target.expire({ key: 'entry', ttl: 60, optConfig }),
            );
            await crossApp(calendarActor, uid, (optConfig) =>
                target.expireAt({
                    key: 'entry',
                    timestamp: 4_000_000_000,
                    optConfig,
                }),
            );
            await crossApp(calendarActor, uid, (optConfig) =>
                target.del({ key: 'entry', optConfig }),
            );
            // `remove` needs an object value to strip a path from.
            await crossApp(calendarActor, uid, (optConfig) =>
                target.remove({ key: 'entry', paths: ['x'], optConfig }),
            );
        });

        it('refuses flush at any scope, without consulting permissions', async () => {
            const { owner, calendar, contacts, calendarActor } = await setup();
            // App-wide grant: the widest scope that exists.
            await grant(owner, calendar.uid, appDataPermission(contacts.uid));
            const spy = vi.spyOn(permissions(), 'check');
            try {
                await expect(
                    crossApp(calendarActor, contacts.uid, (optConfig) =>
                        target.flush({ optConfig }),
                    ),
                ).rejects.toMatchObject({ statusCode: 403 });
                expect(spy).not.toHaveBeenCalled();
            } finally {
                spy.mockRestore();
            }
        });

        it('requires the delete class for an expiry on a write', async () => {
            const { owner, calendar, contacts, calendarActor } = await setup();
            await grant(
                owner,
                calendar.uid,
                appDataPermission(contacts.uid, 'kv', 'write'),
            );
            const uid = contacts.uid;

            // An expiry deletes the entry once it lapses, so `write` alone is
            // not enough — on set, on update's ttl, or per item in batchPut.
            await expect(
                crossApp(calendarActor, uid, (optConfig) =>
                    target.set({
                        key: 'entry',
                        value: 'v',
                        expireAt: 4_000_000_000,
                        optConfig,
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
            await expect(
                crossApp(calendarActor, uid, (optConfig) =>
                    target.update({
                        key: 'doc',
                        pathAndValueMap: { a: 1 },
                        ttl: 60,
                        optConfig,
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
            await expect(
                crossApp(calendarActor, uid, (optConfig) =>
                    target.incr({
                        key: 'counter',
                        pathAndAmountMap: { '': 1 },
                        ttl: 60,
                        optConfig,
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
            await expect(
                crossApp(calendarActor, uid, (optConfig) =>
                    target.batchPut({
                        items: [
                            { key: 'a', value: 1 },
                            { key: 'b', value: 2, expireAt: 4_000_000_000 },
                        ],
                        optConfig,
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });

            // The same write with no expiry is fine.
            await crossApp(calendarActor, uid, (optConfig) =>
                target.set({ key: 'entry', value: 'v', optConfig }),
            );
        });

        it('allows an expiry once the delete class is granted too', async () => {
            const { owner, calendar, contacts, calendarActor } = await setup();
            await grant(
                owner,
                calendar.uid,
                appDataPermission(contacts.uid, 'kv', 'write'),
            );
            await grant(
                owner,
                calendar.uid,
                appDataPermission(contacts.uid, 'kv', 'delete'),
            );
            await crossApp(calendarActor, contacts.uid, (optConfig) =>
                target.set({
                    key: 'entry',
                    value: 'v',
                    expireAt: 4_000_000_000,
                    optConfig,
                }),
            );
        });

        it('lets the expire op set an expiry without the delete class', async () => {
            const { owner, calendar, contacts, calendarActor } = await setup();
            await grant(
                owner,
                calendar.uid,
                appDataPermission(contacts.uid, 'kv', 'expire'),
            );
            expect(
                await crossApp(calendarActor, contacts.uid, (optConfig) =>
                    target.expire({ key: 'entry', ttl: 60, optConfig }),
                ),
            ).toBe(true);
        });

        it('returns no value from remove without read access', async () => {
            const { owner, calendar, contacts, calendarActor, contactsActor } =
                await setup();
            await inCtx(
                () =>
                    target.set({
                        key: 'doc',
                        value: { token: 'secret', x: 1 },
                    }),
                contactsActor,
            );
            await grant(
                owner,
                calendar.uid,
                appDataPermission(contacts.uid, 'kv', 'remove'),
            );
            const remove = (paths: string[]) =>
                crossApp(calendarActor, contacts.uid, (optConfig) =>
                    target.remove({ key: 'doc', paths, optConfig }),
                );

            // A missing top-level path and a missing nested one both remove
            // nothing; neither may hand back the stored value.
            expect(await remove(['nope'])).toBeNull();
            expect(await remove(['also.missing'])).toBeNull();
            expect(await remove(['x'])).toBeNull();
            expect(
                await inCtx(() => target.get({ key: 'doc' }), contactsActor),
            ).toEqual({ token: 'secret' });
        });

        it('returns the updated value from remove with read access too', async () => {
            const { owner, calendar, contacts, calendarActor, contactsActor } =
                await setup();
            await inCtx(
                () => target.set({ key: 'doc', value: { a: 1, b: 2 } }),
                contactsActor,
            );
            await grant(
                owner,
                calendar.uid,
                appDataPermission(contacts.uid, 'kv', 'remove'),
            );
            await grant(
                owner,
                calendar.uid,
                appDataPermission(contacts.uid, 'kv', 'get'),
            );
            expect(
                await crossApp(calendarActor, contacts.uid, (optConfig) =>
                    target.remove({ key: 'doc', paths: ['a'], optConfig }),
                ),
            ).toEqual({ b: 2 });
        });

        // -- Compatibility -------------------------------------------------

        it('does not consult permissions for an own-namespace call', async () => {
            const { contactsActor } = await setup();
            const spy = vi.spyOn(permissions(), 'check');
            try {
                expect(
                    await inCtx(
                        () => target.get({ key: 'entry' }),
                        contactsActor,
                    ),
                ).toBe('contacts-value');
                expect(spy).not.toHaveBeenCalled();
            } finally {
                spy.mockRestore();
            }
        });

        it('does not consult permissions when an app names itself', async () => {
            const { contacts, contactsActor } = await setup();
            const spy = vi.spyOn(permissions(), 'check');
            try {
                expect(
                    await crossApp(contactsActor, contacts.uid, (optConfig) =>
                        target.get({ key: 'entry', optConfig }),
                    ),
                ).toBe('contacts-value');
                expect(spy).not.toHaveBeenCalled();
            } finally {
                spy.mockRestore();
            }
        });

        it('still honours appUuid for a user-only actor with no grant', async () => {
            const { owner, contacts } = await setup();
            // The user owns the data in every one of their app namespaces, so
            // this path is deliberately ungated — tightening it would break
            // existing dashboard and API-token callers.
            const spy = vi.spyOn(permissions(), 'check');
            try {
                expect(
                    await crossApp(owner, contacts.uid, (optConfig) =>
                        target.get({ key: 'entry', optConfig }),
                    ),
                ).toBe('contacts-value');
                expect(spy).not.toHaveBeenCalled();
            } finally {
                spy.mockRestore();
            }
        });

        // -- Per-key privacy ----------------------------------------------

        it('hides an entry the owning app marked private', async () => {
            const { owner, calendar, contacts, calendarActor, contactsActor } =
                await setup();
            await inCtx(
                () =>
                    target.set({
                        key: 'token',
                        value: 'oauth-secret',
                        optConfig: { disableSharing: true },
                    }),
                contactsActor,
            );
            // The widest possible grant still does not reach it.
            await grant(owner, calendar.uid, appDataPermission(contacts.uid));

            // Absent, not refused: the flag must not confirm what is stored.
            expect(
                await crossApp(calendarActor, contacts.uid, (optConfig) =>
                    target.get({ key: 'token', optConfig }),
                ),
            ).toBeNull();
            // Its unflagged neighbour is still visible.
            expect(
                await crossApp(calendarActor, contacts.uid, (optConfig) =>
                    target.get({ key: 'entry', optConfig }),
                ),
            ).toBe('contacts-value');
            // And the owning app sees its own entry normally.
            expect(
                await inCtx(() => target.get({ key: 'token' }), contactsActor),
            ).toBe('oauth-secret');
        });

        it('omits private entries from a cross-app list but not the owner’s', async () => {
            const { owner, calendar, contacts, calendarActor, contactsActor } =
                await setup();
            await inCtx(
                () =>
                    target.set({
                        key: 'token',
                        value: 'oauth-secret',
                        optConfig: { disableSharing: true },
                    }),
                contactsActor,
            );
            await grant(owner, calendar.uid, appDataPermission(contacts.uid));

            const seen = (await crossApp(
                calendarActor,
                contacts.uid,
                (optConfig) => target.list({ as: 'keys', optConfig }),
            )) as string[];
            expect(seen).toContain('entry');
            expect(seen).not.toContain('token');

            const own = (await inCtx(
                () => target.list({ as: 'keys' }),
                contactsActor,
            )) as string[];
            expect(own).toContain('token');
        });

        // -- Cross-app cursors ----------------------------------------------

        const secret = () =>
            (target as unknown as { config: IConfig }).config.jwt_secret_v2;

        /** A cursor as the server reads it, its key decoded, or null. */
        const opened = (cursor: string) => {
            const payload = unsealCursor(cursor, secret());
            return payload
                ? {
                      ...payload,
                      k: Buffer.from(String(payload.k), 'base64url').toString(
                          'utf8',
                      ),
                  }
                : null;
        };

        /** Everything a cursor shows to the server and to a base64 decoder. */
        const revealed = (cursor: string) =>
            [
                JSON.stringify(opened(cursor)),
                Buffer.from(cursor, 'base64').toString('utf8'),
                Buffer.from(cursor, 'base64url').toString('utf8'),
            ].join('\n');

        const encode = (payload: unknown) =>
            Buffer.from(JSON.stringify(payload)).toString('base64');

        type Page = { items: string[]; cursor?: string; total?: number };

        const writeAs = (
            actorForCall: Actor,
            key: string,
            disableSharing = false,
        ) =>
            inCtx(
                () =>
                    target.set({
                        key,
                        value: key,
                        ...(disableSharing
                            ? { optConfig: { disableSharing: true } }
                            : {}),
                    }),
                actorForCall,
            );

        it('resumes a cross-app page after a private entry it skipped, padding every cursor to one length', async () => {
            const { owner, calendar, contacts, calendarActor, contactsActor } =
                await setup();
            await writeAs(contactsActor, 'a-hidden-oauth-token-name', true);
            await writeAs(contactsActor, 'b');
            await writeAs(contactsActor, 'c-a-much-longer-public-key-name');
            await grant(owner, calendar.uid, appDataPermission(contacts.uid));
            const page = (cursor?: string) =>
                crossApp(calendarActor, contacts.uid, (optConfig) =>
                    target.list({
                        as: 'keys',
                        limit: 1,
                        ...(cursor ? { cursor } : {}),
                        optConfig,
                    }),
                ) as Promise<Page>;

            // The scan's first row is the private one.
            const first = await page();
            expect(first.items).toEqual(['b']);
            expect(revealed(first.cursor!)).not.toContain('hidden-oauth');
            expect(opened(first.cursor!)?.k).toBe('b');

            const second = await page(first.cursor);
            expect(second.items).toEqual(['c-a-much-longer-public-key-name']);
            expect(second.cursor!.length).toBe(first.cursor!.length);
        });

        // Over a thousand writes and reads: slow when the whole suite runs.
        it('pads a cursor left on a long run of private entries to the same length', async () => {
            const { owner, calendar, contacts, calendarActor, contactsActor } =
                await setup();
            // More than one call reads past, so the page ends on a hidden row.
            const hidden = Array.from(
                { length: 1100 },
                (_, i) => `h-hidden-${String(i).padStart(4, '0')}`,
            );
            for (let at = 0; at < hidden.length; at += 1000)
                await inCtx(
                    () =>
                        target.batchPut({
                            items: hidden
                                .slice(at, at + 1000)
                                .map((key) => ({ key, value: 1 })),
                            optConfig: { disableSharing: true },
                        }),
                    contactsActor,
                );
            await writeAs(contactsActor, 'z');
            await grant(owner, calendar.uid, appDataPermission(contacts.uid));

            const keys: string[] = [];
            const cursors: string[] = [];
            let emptyPages = 0;
            let cursor: string | undefined;
            for (let pages = 0; pages < 10; pages++) {
                const page = (await crossApp(
                    calendarActor,
                    contacts.uid,
                    (optConfig) =>
                        target.list({
                            as: 'keys',
                            limit: 1,
                            ...(cursor ? { cursor } : {}),
                            optConfig,
                        }),
                )) as Page;
                keys.push(...page.items);
                if (page.items.length === 0) emptyPages++;
                cursor = page.cursor;
                if (!cursor) break;
                cursors.push(cursor);
                expect(
                    Buffer.from(cursor, 'base64').toString('utf8'),
                ).not.toContain('h-hidden');
            }
            expect(keys).toEqual(['entry', 'z']);
            expect(emptyPages).toBeGreaterThan(0);
            expect(new Set(cursors.map((c) => c.length)).size).toBe(1);
        }, 30_000);

        describe('paging a namespace with private entries in it', () => {
            // Lengths differ, so an unpadded cursor would show which it is.
            const PUBLIC = [
                'entry',
                'k1',
                'k3-longer',
                'k4',
                'k6-longest-of-all',
            ];
            const PRIVATE = ['k2', 'k5', 'k7', 'k8'];

            const seeded = async () => {
                const fixture = await setup();
                for (const key of PUBLIC.slice(1))
                    await writeAs(fixture.contactsActor, key);
                for (const key of PRIVATE)
                    await writeAs(fixture.contactsActor, key, true);
                await grant(
                    fixture.owner,
                    fixture.calendar.uid,
                    appDataPermission(fixture.contacts.uid),
                );
                return fixture;
            };

            it.each(
                [false, true].flatMap((reverse) =>
                    [false, true].map((includeTotal) => ({
                        reverse,
                        includeTotal,
                    })),
                ),
            )(
                'returns every public entry once, reverse $reverse, includeTotal $includeTotal',
                async ({ reverse, includeTotal }) => {
                    const { contacts, calendarActor } = await seeded();
                    const keys: string[] = [];
                    const lengths = new Set<number>();
                    let cursor: string | undefined;
                    let pages = 0;
                    do {
                        const page = (await crossApp(
                            calendarActor,
                            contacts.uid,
                            (optConfig) =>
                                target.list({
                                    as: 'keys',
                                    limit: 2,
                                    ...(reverse ? { reverse } : {}),
                                    ...(includeTotal ? { includeTotal } : {}),
                                    ...(cursor ? { cursor } : {}),
                                    optConfig,
                                }),
                        )) as Page;
                        keys.push(...page.items);
                        if (includeTotal)
                            expect(page.total).toBe(PUBLIC.length);
                        cursor = page.cursor;
                        if (cursor) {
                            lengths.add(cursor.length);
                            const position = opened(cursor);
                            expect(position).not.toBeNull();
                            expect(PRIVATE).not.toContain(position!.k);
                        }
                        pages++;
                    } while (cursor && pages < 10);

                    expect(keys).toEqual(
                        reverse ? [...PUBLIC].reverse() : PUBLIC,
                    );
                    expect(lengths.size).toBe(1);
                },
            );

            it('still reads a plain cursor from before they were sealed, and seals the next one', async () => {
                const { owner, contacts, calendarActor } = await seeded();
                const namespace = kvNamespace(owner.user.uuid!, contacts.uid);
                const list = (cursor: unknown, limit = 10) =>
                    crossApp(calendarActor, contacts.uid, (optConfig) =>
                        target.list({ as: 'keys', limit, cursor, optConfig }),
                    ) as Promise<Page>;

                expect(
                    (await list(encode({ namespace, key: 'k1' }))).items,
                ).toEqual(PUBLIC.slice(2));
                expect(
                    (
                        await list(
                            encode({
                                reverse: true,
                                key: { namespace, key: 'k4' },
                            }),
                        )
                    ).items,
                ).toEqual(PUBLIC.slice(0, 3).reverse());

                const next = await list(encode({ namespace, key: 'k1' }), 1);
                expect(next.items).toEqual(['k3-longer']);
                expect(opened(next.cursor!)).toMatchObject({ k: 'k3-longer' });
            });

            it('refuses a plain or sealed cursor for another namespace', async () => {
                const { owner, calendar, contacts, calendarActor } =
                    await seeded();
                const other = await makeRealApp(owner.user.id!);
                await writeAs(asApp(owner, other), 'k1');
                await writeAs(asApp(owner, other), 'k2');
                await grant(owner, calendar.uid, appDataPermission(other.uid));
                const fromOther = (
                    (await crossApp(calendarActor, other.uid, (optConfig) =>
                        target.list({ as: 'keys', limit: 1, optConfig }),
                    )) as Page
                ).cursor!;
                await writeAs(calendarActor, 'own-1');
                await writeAs(calendarActor, 'own-2');
                const ownCursor = (
                    (await inCtx(
                        () => target.list({ as: 'keys', limit: 1 }),
                        calendarActor,
                    )) as Page
                ).cursor!;
                const elsewhere = kvNamespace(owner.user.uuid!, other.uid);
                const stranger = kvNamespace('someone-else', contacts.uid);

                const forged: unknown[] = [
                    fromOther,
                    encode({ namespace: elsewhere, key: 'k1' }),
                    encode({ namespace: stranger, key: 'k1' }),
                    { namespace: elsewhere, key: 'k1' },
                    encode({
                        reverse: true,
                        key: { namespace: elsewhere, key: 'k1' },
                    }),
                    encode({
                        namespace: kvNamespace(owner.user.uuid!, contacts.uid),
                        key: 'k1',
                        extra: true,
                    }),
                    sealCursor({ id: 1 }, secret()),
                    sealCursor(
                        {
                            s: elsewhere,
                            k: Buffer.from('k1').toString('base64url'),
                        },
                        secret(),
                    ),
                    ownCursor,
                ];
                for (const cursor of forged)
                    await expect(
                        crossApp(calendarActor, contacts.uid, (optConfig) =>
                            target.list({
                                as: 'keys',
                                limit: 1,
                                cursor,
                                optConfig,
                            }),
                        ),
                        JSON.stringify(cursor),
                    ).rejects.toMatchObject({
                        statusCode: 400,
                        message: 'invalid kv: cursor',
                    });
            });
        });

        it('refuses cross-app writes and deletes against a private entry', async () => {
            const { owner, calendar, contacts, calendarActor, contactsActor } =
                await setup();
            await inCtx(
                () =>
                    target.set({
                        key: 'token',
                        value: 'oauth-secret',
                        optConfig: { disableSharing: true },
                    }),
                contactsActor,
            );
            await grant(owner, calendar.uid, appDataPermission(contacts.uid));

            // A write must refuse rather than behave as absent — treating it as
            // missing would overwrite the value the flag exists to protect.
            await expect(
                crossApp(calendarActor, contacts.uid, (optConfig) =>
                    target.set({ key: 'token', value: 'clobbered', optConfig }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
            await expect(
                crossApp(calendarActor, contacts.uid, (optConfig) =>
                    target.del({ key: 'token', optConfig }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });

            // Still intact for its owner.
            expect(
                await inCtx(() => target.get({ key: 'token' }), contactsActor),
            ).toBe('oauth-secret');
        });

        it('gates a token an app minted, not just the app itself', async () => {
            const { owner, contacts, calendarActor } = await setup();
            // An access-token actor carries no `app` of its own — the app is on
            // `accessToken.issuer`. Reading `actor.app` here would take the
            // ungated user-token branch and hand the token the whole namespace.
            const token = asTokenOf(owner, calendarActor);
            await expect(
                crossApp(token, contacts.uid, (optConfig) =>
                    target.get({ key: 'entry', optConfig }),
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it('resolves a token to its minting app, not to a bare user', async () => {
            const { owner, contacts, calendarActor } = await setup();
            const token = asTokenOf(owner, calendarActor);
            const spy = vi.spyOn(permissions(), 'check');
            try {
                await expect(
                    crossApp(token, contacts.uid, (optConfig) =>
                        target.get({ key: 'entry', optConfig }),
                    ),
                ).rejects.toMatchObject({ statusCode: 403 });
                // The ungated user-token branch never consults permissions at
                // all, so the call itself is the evidence the token was read as
                // app-scoped.
                expect(spy).toHaveBeenCalledWith(
                    expect.anything(),
                    appDataPermission(contacts.uid, 'kv', 'get'),
                );
            } finally {
                spy.mockRestore();
            }
        });

        it('reads through a token that carries the scope itself', async () => {
            const { owner, calendar, contacts, calendarActor } = await setup();
            const permission = appDataPermission(contacts.uid, 'kv', 'read');
            await grant(owner, calendar.uid, permission);

            // A scoped token does not inherit its issuer's grants — it needs
            // the row too. Both halves have to line up for the read to land.
            const token = asTokenOf(owner, calendarActor);
            await server.clients.db.write(
                'INSERT INTO `access_token_permissions` (`token_uid`, `permission`) VALUES (?, ?)',
                [token.accessToken!.uid, permission],
            );

            expect(
                await crossApp(token, contacts.uid, (optConfig) =>
                    target.get({ key: 'entry', optConfig }),
                ),
            ).toBe('contacts-value');
        });

        it("files a token's own writes under the minting app's namespace", async () => {
            const owner = await makeOwner();
            const calendar = await makeRealApp(owner.user.id!);
            const calendarActor = asApp(owner, calendar);
            const token = asTokenOf(owner, calendarActor);

            await inCtx(() => target.set({ key: 'own', value: 'v' }), token);
            // Not the shared global namespace: the gate reads the token as
            // app-scoped, so the store has to file it the same way.
            expect(
                await inCtx(() => target.get({ key: 'own' }), calendarActor),
            ).toBe('v');
        });

        it('honours disableSharing on a batch write', async () => {
            const { owner, calendar, contacts, calendarActor, contactsActor } =
                await setup();
            await inCtx(
                () =>
                    target.batchPut({
                        items: [
                            { key: 'b1', value: 'v1' },
                            { key: 'b2', value: 'v2' },
                        ],
                        optConfig: { disableSharing: true },
                    }),
                contactsActor,
            );
            await grant(owner, calendar.uid, appDataPermission(contacts.uid));

            // Silently dropping the flag here would hand a granted app entries
            // the owner asked to keep to itself.
            expect(
                await crossApp(calendarActor, contacts.uid, (optConfig) =>
                    target.get({ key: ['b1', 'b2'], optConfig }),
                ),
            ).toEqual([null, null]);
            expect(
                await inCtx(
                    () => target.get({ key: ['b1', 'b2'] }),
                    contactsActor,
                ),
            ).toEqual(['v1', 'v2']);
        });

        it('refuses disableSharing on a cross-app write', async () => {
            const { owner, calendar, contacts, calendarActor } = await setup();
            await grant(owner, calendar.uid, appDataPermission(contacts.uid));
            // Otherwise one app could hide data inside another app's namespace.
            await expect(
                crossApp(calendarActor, contacts.uid, (optConfig) =>
                    target.set({
                        key: 'sneaky',
                        value: 'v',
                        optConfig: { ...optConfig, disableSharing: true },
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('lets the owning app clear the flag by rewriting the entry', async () => {
            const { owner, calendar, contacts, calendarActor, contactsActor } =
                await setup();
            await inCtx(
                () =>
                    target.set({
                        key: 'token',
                        value: 'secret',
                        optConfig: { disableSharing: true },
                    }),
                contactsActor,
            );
            await grant(owner, calendar.uid, appDataPermission(contacts.uid));
            expect(
                await crossApp(calendarActor, contacts.uid, (optConfig) =>
                    target.get({ key: 'token', optConfig }),
                ),
            ).toBeNull();

            // `put` replaces the item, so a write without the flag re-shares it.
            await inCtx(
                () => target.set({ key: 'token', value: 'now-public' }),
                contactsActor,
            );
            expect(
                await crossApp(calendarActor, contacts.uid, (optConfig) =>
                    target.get({ key: 'token', optConfig }),
                ),
            ).toBe('now-public');
        });

        it('maps every public driver method to an op', () => {
            // A method added without a mapping resolves to `undefined` and fails
            // closed at the call site — correct, but silently unreachable across
            // apps. This fails instead, so the omission is a decision.
            const methods = Object.getOwnPropertyNames(
                Object.getPrototypeOf(target) as object,
            ).filter(
                (name) =>
                    name !== 'constructor' &&
                    name !== 'getReportedCosts' &&
                    typeof (target as unknown as Record<string, unknown>)[
                        name
                    ] === 'function',
            );
            expect(methods.length).toBeGreaterThan(0);
            for (const name of methods) {
                expect(APP_DATA_KV_METHOD_OPS).toHaveProperty(name);
            }
        });
    });

    // ── Budget enforcement ───────────────────────────────────────────

    describe('budget enforcement', () => {
        const reserveSize = () =>
            Math.floor(
                server.services.metering.getRegisteredPolicy(
                    DEFAULT_FREE_SUBSCRIPTION,
                )!.monthUsageAllowance * DEFAULT_STORAGE_RESERVE_SHARE,
            );

        // Buffered usage settles on a one-second timer, `waitFor`'s own limit.
        const SETTLED = { timeout: 4000 };

        // Spend the actor's whole monthly allowance and, unless told not to,
        // the storage reserve after it, so the next call is the first one it
        // can't afford.
        const exhaust = async (
            spender: Actor,
            { reserve = true }: { reserve?: boolean } = {},
        ) => {
            await spendAllowance(server, spender);
            if (!reserve) return;
            // Only usage of a call admitted on the reserve may draw on it.
            await server.services.metering.batchIncrementUsages(spender, [
                {
                    usageType: 'kv:read',
                    usageAmount: 1,
                    costOverride: reserveSize(),
                    storageReserveCost: reserveSize(),
                },
            ]);
        };

        /** A response the driver can stamp, reached as `req.res`. */
        const fakeResponse = () => {
            const headers = new Map<string, string>();
            const res = {
                headersSent: false,
                setHeader: (name: string, value: string) => {
                    headers.set(name.toLowerCase(), value);
                },
            };
            return { res, headers };
        };
        const inRequest = <T>(
            fn: () => T | Promise<T>,
            res: unknown,
            withActor: Actor = actor,
        ) =>
            runWithContext(
                { actor: withActor, req: { res } as unknown as Request },
                fn,
            );

        it('serves reads and writes on the storage reserve once the allowance is spent, and says so', async () => {
            await inCtx(() => target.set({ key: 'k', value: 'v' }));
            await exhaust(actor, { reserve: false });

            const read = fakeResponse();
            await expect(
                inRequest(() => target.get({ key: 'k' }), read.res),
            ).resolves.toBe('v');
            expect(read.headers.get('x-puter-usage')).toBe('exhausted');
            expect(read.headers.get('access-control-expose-headers')).toBe(
                'X-Puter-Usage',
            );

            const write = fakeResponse();
            await expect(
                inRequest(
                    () => target.set({ key: 'k2', value: 'v' }),
                    write.res,
                ),
            ).resolves.toBe(true);
            expect(write.headers.get('x-puter-usage')).toBe('exhausted');

            const listing = fakeResponse();
            await inRequest(() => target.list({}), listing.res);
            expect(listing.headers.get('x-puter-usage')).toBe('exhausted');
        });

        it('charges what a call admitted on the reserve writes to the reserve', async () => {
            await exhaust(actor, { reserve: false });
            await inRequest(
                () => target.set({ key: 'k', value: 'v' }),
                fakeResponse().res,
            );
            await vi.waitFor(
                async () =>
                    expect(
                        (await actorMonthRecord(server, actor))
                            ?.storageReserveUsed,
                    ).toBeGreaterThan(0),
                SETTLED,
            );
        });

        it('leaves a worker session off the reserve', async () => {
            const worker = makeActor({
                session: { uid: 'worker-session', kind: 'worker' },
            });
            await exhaust(worker, { reserve: false });
            await inRequest(
                () => target.set({ key: 'k', value: 'v' }),
                fakeResponse().res,
                worker,
            );
            // The worker's write has settled, past its spent allowance.
            const { monthUsageAllowance } =
                await server.services.metering.getActorSubscription(worker);
            await vi.waitFor(
                async () =>
                    expect(
                        (await actorMonthRecord(server, worker))?.total,
                    ).toBeGreaterThan(monthUsageAllowance),
                SETTLED,
            );
            expect(
                (await actorMonthRecord(server, worker))?.storageReserveUsed,
            ).toBeUndefined();
        });

        it('leaves a response unstamped while the allowance lasts', async () => {
            const res = fakeResponse();
            await inRequest(
                () => target.set({ key: 'k', value: 'v' }),
                res.res,
            );
            expect(res.headers.size).toBe(0);
        });

        it('refuses reads and writes once the reserve is spent too', async () => {
            await inCtx(() => target.set({ key: 'k', value: 'v' }));
            await exhaust(actor);

            await expect(
                inCtx(() => target.get({ key: 'k' })),
            ).rejects.toMatchObject({
                statusCode: 402,
                legacyCode: 'insufficient_funds',
            });
            await expect(
                inCtx(() => target.set({ key: 'k2', value: 'v' })),
            ).rejects.toMatchObject({ statusCode: 402 });
            // `list` hands back the values unless asked otherwise, which is a
            // read like any other.
            await expect(inCtx(() => target.list({}))).rejects.toMatchObject({
                statusCode: 402,
            });
            await expect(
                inCtx(() => target.list({ as: 'values' })),
            ).rejects.toMatchObject({ statusCode: 402 });
        });

        it('still lets the account see which keys it has, so it can pick what to clear', async () => {
            await inCtx(async () => {
                await target.set({ key: 'keep', value: 'v' });
                await target.set({ key: 'drop', value: 'v' });
            });
            await exhaust(actor);

            const keys = await inCtx(() => target.list({ as: 'keys' }));
            expect(keys).toEqual(expect.arrayContaining(['keep', 'drop']));
            // A total is a metered count over the whole namespace, not part
            // of naming the keys.
            await expect(
                inCtx(() => target.list({ as: 'keys', includeTotal: true })),
            ).rejects.toMatchObject({ statusCode: 402 });

            await expect(
                inCtx(() => target.del({ key: 'drop' })),
            ).resolves.toBe(true);
            expect(await inCtx(() => target.list({ as: 'keys' }))).toEqual([
                'keep',
            ]);
        });

        it('still lets the account get rid of what it stored', async () => {
            await inCtx(async () => {
                await target.set({ key: 'k', value: 'v' });
                await target.set({ key: 'obj', value: { a: 1, b: 2 } });
            });
            await exhaust(actor);

            await expect(inCtx(() => target.del({ key: 'k' }))).resolves.toBe(
                true,
            );
            await expect(
                inCtx(() => target.remove({ key: 'obj', paths: ['a'] })),
            ).resolves.not.toThrow();
            await expect(inCtx(() => target.flush({}))).resolves.toBe(true);
        });

        it('removes paths without handing the value back', async () => {
            await inCtx(() =>
                target.set({ key: 'obj', value: { a: 1, b: 2 } }),
            );
            expect(
                await inCtx(() => target.remove({ key: 'obj', paths: ['a'] })),
            ).toEqual({ b: 2 });
            await exhaust(actor);

            // A path the value doesn't have would otherwise read it all back.
            expect(
                await inCtx(() => target.remove({ key: 'obj', paths: ['x'] })),
            ).toBeNull();
            expect(
                await inCtx(() => target.remove({ key: 'obj', paths: ['b'] })),
            ).toBeNull();
            const stored = await server.stores.kv.get(
                { key: 'obj' },
                { actor },
            );
            expect(stored.res).toEqual({});
        });

        it('hands the value back from remove while the reserve lasts', async () => {
            await inCtx(() =>
                target.set({ key: 'obj', value: { a: 1, b: 2 } }),
            );
            await exhaust(actor, { reserve: false });

            const res = fakeResponse();
            expect(
                await inRequest(
                    () => target.remove({ key: 'obj', paths: ['a'] }),
                    res.res,
                ),
            ).toEqual({ b: 2 });
            expect(res.headers.get('x-puter-usage')).toBe('exhausted');
        });

        it('exempts a worker session', async () => {
            const worker = makeActor({
                session: { uid: 'worker-session', kind: 'worker' },
            });
            await exhaust(worker);

            await expect(
                inCtx(() => target.set({ key: 'k', value: 'v' }), worker),
            ).resolves.toBe(true);
            await expect(
                inCtx(() => target.get({ key: 'k' }), worker),
            ).resolves.toBe('v');
        });
    });
});
