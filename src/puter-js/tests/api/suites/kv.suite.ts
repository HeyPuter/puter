import { suite } from '../harness/types.ts';

const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

export default suite('kv', {
    'set then get round-trips a string': async (t) => {
        t.assert.equal(await t.puter.kv.set('kv-suite-str', 'value'), true);
        t.assert.equal(await t.puter.kv.get('kv-suite-str'), 'value');
    },

    'set then get round-trips an object': async (t) => {
        await t.puter.kv.set('kv-suite-obj', { nested: { n: 1 } });
        t.assert.deepEqual(await t.puter.kv.get('kv-suite-obj'), {
            nested: { n: 1 },
        });
    },

    'set overwrites an existing value': async (t) => {
        await t.puter.kv.set('kv-suite-overwrite', 'first');
        await t.puter.kv.set('kv-suite-overwrite', 'second');
        t.assert.equal(await t.puter.kv.get('kv-suite-overwrite'), 'second');
    },

    'get of a missing key returns null': async (t) => {
        t.assert.equal(await t.puter.kv.get('kv-suite-missing'), null);
    },

    'batch set stores every item': async (t) => {
        await t.puter.kv.set([
            { key: 'kv-suite-batch-1', value: 'one' },
            { key: 'kv-suite-batch-2', value: 'two' },
            { key: 'kv-suite-batch-3', value: { three: 3 } },
        ]);
        t.assert.equal(await t.puter.kv.get('kv-suite-batch-1'), 'one');
        t.assert.equal(await t.puter.kv.get('kv-suite-batch-2'), 'two');
        t.assert.deepEqual(await t.puter.kv.get('kv-suite-batch-3'), {
            three: 3,
        });
    },

    'del removes a key': async (t) => {
        await t.puter.kv.set('kv-suite-del', 'x');
        t.assert.equal(await t.puter.kv.del('kv-suite-del'), true);
        t.assert.equal(await t.puter.kv.get('kv-suite-del'), null);
    },

    'del of a missing key still resolves': async (t) => {
        const res = await t.puter.kv.del('kv-suite-del-missing');
        t.assert.ok(res, 'del of a missing key should resolve truthy');
    },

    'incr counts up': async (t) => {
        t.assert.equal(await t.puter.kv.incr('kv-suite-counter'), 1);
        t.assert.equal(await t.puter.kv.incr('kv-suite-counter'), 2);
    },

    'incr by an amount adds that amount': async (t) => {
        await t.puter.kv.incr('kv-suite-incr-amount', 5);
        t.assert.equal(await t.puter.kv.incr('kv-suite-incr-amount', 10), 15);
    },

    'decr counts down': async (t) => {
        await t.puter.kv.incr('kv-suite-decr', 10);
        t.assert.equal(await t.puter.kv.decr('kv-suite-decr'), 9);
    },

    'incr on an expired key starts from zero': async (t) => {
        await t.puter.kv.set(
            'kv-suite-incr-expired',
            5,
            Math.floor(Date.now() / 1000) - 60,
        );
        t.assert.equal(await t.puter.kv.incr('kv-suite-incr-expired'), 1);
    },

    'incr on a text value rejects with value_not_a_number': async (t) => {
        await t.puter.kv.set('kv-suite-incr-text', 'hello');
        const err = await t.assert.rejects(
            () => t.puter.kv.incr('kv-suite-incr-text'),
            'incr on text should be rejected',
        );
        t.assert.equal((err as { code?: string })?.code, 'value_not_a_number');
    },

    'incr and decr with a ttl expire a key that had no expiry and keep an existing one': async (t) => {
        t.assert.equal(await t.puter.kv.incr('kv-suite-ttl-new', 1, 1), 1);
        t.assert.equal(await t.puter.kv.incr('kv-suite-ttl-new', 1, 1), 2);
        t.assert.equal(await t.puter.kv.decr('kv-suite-ttl-decr', 1, 1), -1);
        t.assert.equal(await t.puter.kv.incr('kv-suite-ttl-string', 1, '1'), 1);
        t.assert.equal(
            await t.puter.kv.incr({
                key: 'kv-suite-ttl-object',
                pathAndAmountMap: { '': 1 },
                ttl: 1,
            }),
            1,
        );
        t.assert.deepEqual(
            await t.puter.kv.incr('kv-suite-ttl-map', { 'hits.today': 2 }, 1),
            { hits: { today: 2 } },
        );
        await t.puter.kv.set('kv-suite-ttl-plain', 5);
        t.assert.equal(await t.puter.kv.incr('kv-suite-ttl-plain', 1, 1), 6);
        await t.puter.kv.incr('kv-suite-ttl-window', 1, 3600);
        t.assert.equal(await t.puter.kv.incr('kv-suite-ttl-window', 1, 1), 2);
        await sleep(2100);
        for (const key of [
            'kv-suite-ttl-new',
            'kv-suite-ttl-decr',
            'kv-suite-ttl-string',
            'kv-suite-ttl-object',
            'kv-suite-ttl-map',
            'kv-suite-ttl-plain',
        ]) {
            t.assert.equal(await t.puter.kv.get(key), null, key);
        }
        t.assert.equal(await t.puter.kv.get('kv-suite-ttl-window'), 2);
    },

    'update patches paths inside an object value': async (t) => {
        await t.puter.kv.set('kv-suite-update', {
            profile: { color: 'red', size: 'm' },
        });
        await t.puter.kv.update('kv-suite-update', { 'profile.color': 'blue' });
        const value = await t.puter.kv.get('kv-suite-update');
        t.assert.equal(value.profile.color, 'blue');
        t.assert.equal(value.profile.size, 'm');
    },

    'update with a null ttl keeps the value readable': async (t) => {
        await t.puter.kv.set(
            'kv-suite-update-null-ttl',
            { a: 1 },
            Math.floor(Date.now() / 1000) + 3600,
        );
        await t.puter.kv.update('kv-suite-update-null-ttl', { a: 2 }, null);
        t.assert.deepEqual(await t.puter.kv.get('kv-suite-update-null-ttl'), {
            a: 2,
        });
    },

    'remove deletes paths inside an object value': async (t) => {
        await t.puter.kv.set('kv-suite-remove', { keep: 1, drop: 2 });
        await t.puter.kv.remove('kv-suite-remove', 'drop');
        const value = await t.puter.kv.get('kv-suite-remove');
        t.assert.equal(value.keep, 1);
        t.assert.equal(value.drop, undefined);
    },

    'expireAt in the past makes the key unreadable': async (t) => {
        await t.puter.kv.set('kv-suite-expired', 'stale');
        await t.puter.kv.expireAt(
            'kv-suite-expired',
            Math.floor(Date.now() / 1000) - 60,
        );
        t.assert.equal(await t.puter.kv.get('kv-suite-expired'), null);
    },

    'expire with a future ttl keeps the key readable': async (t) => {
        await t.puter.kv.set('kv-suite-expire-future', 'fresh');
        await t.puter.kv.expire('kv-suite-expire-future', 3600);
        t.assert.equal(await t.puter.kv.get('kv-suite-expire-future'), 'fresh');
    },

    'expire and expireAt resolve true': async (t) => {
        await t.puter.kv.set('kv-suite-resolve-true', 'v');
        t.assert.equal(await t.puter.kv.expire('kv-suite-resolve-true', 60), true);
        t.assert.equal(
            await t.puter.kv.expireAt(
                'kv-suite-resolve-true',
                Math.floor(Date.now() / 1000) + 60,
            ),
            true,
        );
    },

    'expireAt 0 makes the key unreadable': async (t) => {
        await t.puter.kv.set('kv-suite-expireat-zero', 'v');
        await t.puter.kv.expireAt('kv-suite-expireat-zero', 0);
        t.assert.equal(await t.puter.kv.get('kv-suite-expireat-zero'), null);
    },

    'list with includeTotal reports the total for the pattern': async (t) => {
        for (const k of [
            'kv-suite-tot-a',
            'kv-suite-tot-b',
            'kv-suite-tot-c',
        ]) {
            await t.puter.kv.set(k, 1);
        }
        const page = (await t.puter.kv.list({
            pattern: 'kv-suite-tot-*',
            limit: 1,
            includeTotal: true,
        })) as { items: string[]; total?: number };
        t.assert.equal(page.items.length, 1);
        t.assert.equal(page.total, 3);
    },

    'list with offset skips ahead': async (t) => {
        for (const k of [
            'kv-suite-off-a',
            'kv-suite-off-b',
            'kv-suite-off-c',
        ]) {
            await t.puter.kv.set(k, 1);
        }
        const page = (await t.puter.kv.list({
            pattern: 'kv-suite-off-*',
            limit: 10,
            offset: 1,
        })) as { items: string[] };
        t.assert.deepEqual(page.items, ['kv-suite-off-b', 'kv-suite-off-c']);
    },

    'list with fetchUntilFull fills the page': async (t) => {
        for (const k of [
            'kv-suite-fill-a',
            'kv-suite-fill-b',
            'kv-suite-fill-c',
        ]) {
            await t.puter.kv.set(k, 1);
        }
        const page = (await t.puter.kv.list({
            pattern: 'kv-suite-fill-*',
            limit: 3,
            fetchUntilFull: true,
        })) as { items: string[] };
        t.assert.equal(page.items.length, 3);
    },

    'list returns keys matching a prefix pattern': async (t) => {
        await t.puter.kv.set('kv-suite-list-a', 1);
        await t.puter.kv.set('kv-suite-list-b', 2);
        await t.puter.kv.set('kv-suite-unrelated', 3);
        const keys = await t.puter.kv.list('kv-suite-list-*');
        t.assert.deepEqual([...keys].sort(), [
            'kv-suite-list-a',
            'kv-suite-list-b',
        ]);
    },

    'list keeps leading and trailing spaces in the pattern': async (t) => {
        for (const key of ['kv-suite-space item', 'kv-suite-spaces', ' kv-suite-space'])
            await t.puter.kv.set(key, 1);
        t.assert.deepEqual(await t.puter.kv.list('kv-suite-space '), [
            'kv-suite-space item',
        ]);
        t.assert.deepEqual(await t.puter.kv.list(' kv-suite-space*'), [
            ' kv-suite-space',
        ]);
    },

    'list reads spaces before * as a prefix, and other whitespace as given': async (t) => {
        for (const key of [' kv-suite-lead', 'kv-suite-lead', '\tkv-suite-tab'])
            await t.puter.kv.set(key, 1);
        const spaced = await t.puter.kv.list(' *');
        t.assert.ok(spaced.includes(' kv-suite-lead'));
        t.assert.ok(spaced.every((key) => key.startsWith(' ')));
        t.assert.deepEqual(await t.puter.kv.list('\t'), ['\tkv-suite-tab']);
    },

    'list with returnValues returns key-value pairs': async (t) => {
        await t.puter.kv.set('kv-suite-pairs-x', 'val-x');
        const pairs = await t.puter.kv.list('kv-suite-pairs-*', true);
        t.assert.equal(pairs.length, 1);
        t.assert.equal(pairs[0].key, 'kv-suite-pairs-x');
        t.assert.equal(pairs[0].value, 'val-x');
    },

    'set rejects an oversized key client-side': async (t) => {
        const bigKey = 'k'.repeat(1025);
        await t.assert.rejects(
            () => t.puter.kv.set(bigKey, 'x'),
            'a >1KB key should be rejected',
        );
    },

    'set rejects an undefined key client-side': async (t) => {
        await t.assert.rejects(
            () =>
                (
                    t.puter.kv.set as (
                        k: unknown,
                        v: unknown,
                    ) => Promise<unknown>
                )(undefined, 'x'),
            'an undefined key should be rejected',
        );
    },

    'MAX_KEY_SIZE and MAX_VALUE_SIZE expose the documented limits': async (
        t,
    ) => {
        t.assert.equal(t.puter.kv.MAX_KEY_SIZE, 1024);
        t.assert.equal(t.puter.kv.MAX_VALUE_SIZE, 399 * 1024);
    },

    'incr rejects a path that walks the prototype chain': async (t) => {
        await t.assert.rejects(
            () =>
                t.puter.kv.incr('kv-suite-proto', {
                    'constructor.prototype.polluted': 1,
                }),
            'a prototype-walking path should be rejected',
        );
        await t.assert.rejects(
            () =>
                t.puter.kv.incr('kv-suite-proto', {
                    '__proto__.polluted.deep': 1,
                }),
            'a __proto__ path should be rejected',
        );
        t.assert.equal(
            ({} as Record<string, unknown>).polluted,
            undefined,
            'nothing should have landed on Object.prototype',
        );
    },

    'set rejects a value carrying a reserved object key': async (t) => {
        // A JSON body can carry `__proto__` as a real own property; an object
        // literal in source cannot.
        const value = JSON.parse('{"__proto__":{"polluted":true}}');
        await t.assert.rejects(
            () => t.puter.kv.set('kv-suite-proto-value', value),
            'a value with a __proto__ key should be rejected',
        );
    },

    'decr can drive a value negative': async (t) => {
        t.assert.equal(await t.puter.kv.decr('kv-suite-decr-neg', 5), -5);
    },

    'add appends values into an array at a path': async (t) => {
        await t.puter.kv.set('kv-suite-add', { tags: ['alpha'] });
        const updated = await t.puter.kv.add('kv-suite-add', {
            tags: ['beta', 'gamma'],
        });
        t.assert.deepEqual(updated.tags, ['alpha', 'beta', 'gamma']);
    },

    'update with a ttl keeps the value readable before it expires': async (
        t,
    ) => {
        await t.puter.kv.set('kv-suite-update-ttl', { n: 1 });
        await t.puter.kv.update('kv-suite-update-ttl', { n: 2 }, 3600);
        const value = await t.puter.kv.get('kv-suite-update-ttl');
        t.assert.equal(value.n, 2);
    },

    'list without a pattern returns every key for the app': async (t) => {
        await t.puter.kv.set('kv-suite-all-1', 1);
        await t.puter.kv.set('kv-suite-all-2', 2);
        const keys = (await t.puter.kv.list()) as string[];
        t.assert.ok(keys.includes('kv-suite-all-1'));
        t.assert.ok(keys.includes('kv-suite-all-2'));
    },

    'list reverse supports arrays, pages, cursor resume, and streams': async (t) => {
        await t.assert.rejects(async () => t.puter.kv.list({ reverse: 'true' } as never));
        const pattern = 'kv-suite-reverse-*';
        const keys = ['kv-suite-reverse-a', 'kv-suite-reverse-b', 'kv-suite-reverse-c'];
        for (let i = 0; i < keys.length; i++) await t.puter.kv.set(keys[i], i);
        const descending = [...keys].reverse();
        t.assert.deepEqual(await t.puter.kv.list({ pattern, reverse: true }), descending);
        t.assert.deepEqual(await t.puter.kv.list({ pattern, reverse: false }), keys);
        const first = await t.puter.kv.list({ pattern, reverse: true, returnValues: true, limit: 1 });
        t.assert.deepEqual(first.items, [{ key: keys[2], value: 2 }]);
        const rest = await t.puter.kv.list({ pattern, cursor: first.cursor, limit: 3 });
        t.assert.deepEqual(rest.items, [keys[1], keys[0]]);
        await t.assert.rejects(() => t.puter.kv.list({ pattern, cursor: first.cursor, reverse: false, limit: 1 }));
        const streamed: string[] = [];
        for await (const page of t.puter.kv.list({ pattern, reverse: true, stream: true, limit: 1 })) {
            streamed.push(...page.items);
        }
        t.assert.deepEqual(streamed, descending);
    },

    'list reads after a key and between two keys': async (t) => {
        const pattern = 'kv-suite-range-*';
        const keys = ['a', 'b', 'c', 'd', 'e'].map((k) => `kv-suite-range-${k}`);
        for (let i = 0; i < keys.length; i++) await t.puter.kv.set(keys[i], i);
        const [a, b, c, d, e] = keys;

        t.assert.deepEqual(await t.puter.kv.list({ pattern, startAfter: c }), [d, e]);
        t.assert.deepEqual(await t.puter.kv.list({ pattern, startAt: c }), [c, d, e]);
        t.assert.deepEqual(await t.puter.kv.list({ pattern, endBefore: c }), [a, b]);
        t.assert.deepEqual(await t.puter.kv.list({ pattern, endAt: c }), [a, b, c]);
        t.assert.deepEqual(await t.puter.kv.list({ startAt: b, endBefore: d }), [b, c]);
        t.assert.deepEqual(
            await t.puter.kv.list({ startAfter: a, endAt: d, reverse: true, returnValues: true }),
            [{ key: d, value: 3 }, { key: c, value: 2 }, { key: b, value: 1 }],
        );
        t.assert.deepEqual(await t.puter.kv.list({ startAfter: c, endAt: c }), []);

        const first = await t.puter.kv.list({ startAfter: a, endBefore: e, limit: 2, includeTotal: true });
        t.assert.deepEqual(first.items, [b, c]);
        t.assert.equal(first.total, 3);
        const rest = await t.puter.kv.list({ startAfter: a, endBefore: e, limit: 2, cursor: first.cursor });
        t.assert.deepEqual(rest.items, [d]);
        t.assert.equal(rest.cursor, undefined);
        await t.assert.rejects(() => t.puter.kv.list({ startAfter: c, limit: 2, cursor: first.cursor }));
        const skipped = await t.puter.kv.list({ startAt: b, endAt: d, offset: 1, limit: 5 });
        t.assert.deepEqual(skipped.items, [c, d]);

        const streamed: string[] = [];
        for await (const page of t.puter.kv.list({ startAfter: b, endAt: e, stream: true, limit: 2 })) {
            streamed.push(...page.items);
        }
        t.assert.deepEqual(streamed, [c, d, e]);
    },

    'list with an invalid key range returns a rejected promise': async (t) => {
        for (const range of [
            { startAfter: 5 },
            { startAfter: 'a', startAt: 'a' },
            { endBefore: 'a', endAt: 'a' },
            { startAt: 'b', endAt: 'a' },
        ]) {
            const err = await t.assert.rejects(() => t.puter.kv.list(range as never));
            t.assert.equal((err as { code?: string })?.code, 'invalid_request');
        }
    },

    'list returns keys in lexicographic order': async (t) => {
        await t.puter.kv.set('kv-suite-sorted-c', 1);
        await t.puter.kv.set('kv-suite-sorted-a', 1);
        await t.puter.kv.set('kv-suite-sorted-b', 1);
        const keys = (await t.puter.kv.list('kv-suite-sorted-*')) as string[];
        t.assert.deepEqual(keys, [
            'kv-suite-sorted-a',
            'kv-suite-sorted-b',
            'kv-suite-sorted-c',
        ]);
    },

    'list with a limit and cursor paginates through matches': async (t) => {
        for (let i = 1; i <= 3; i++) {
            await t.puter.kv.set(`kv-suite-page-${i}`, `v${i}`);
        }
        const seen: string[] = [];
        let cursor: string | undefined;
        let guard = 0;
        do {
            const page = (await t.puter.kv.list({
                pattern: 'kv-suite-page-*',
                returnValues: true,
                limit: 2,
                cursor,
            })) as { items: Array<{ key: string }>; cursor?: string };
            for (const item of page.items) seen.push(item.key);
            cursor = page.cursor;
        } while (cursor && ++guard < 10);
        t.assert.deepEqual(seen.sort(), [
            'kv-suite-page-1',
            'kv-suite-page-2',
            'kv-suite-page-3',
        ]);
    },

    // 1,200 entries of about 1 KB each: more than one SDK page, and more than
    // the store returns in one response.
    'list without a limit returns every match of a large listing': async (
        t,
    ) => {
        const total = 1200;
        const pad = 'x'.repeat(1000);
        const keys = Array.from(
            { length: total },
            (_, i) => `kv-suite-full-${String(i).padStart(4, '0')}`,
        );
        for (let i = 0; i < total; i += 600) {
            await t.puter.kv.set(
                keys.slice(i, i + 600).map((key) => ({ key, value: pad })),
            );
        }

        const listedKeys = (await t.puter.kv.list(
            'kv-suite-full-*',
        )) as string[];
        t.assert.deepEqual(listedKeys, keys);

        const entries = (await t.puter.kv.list(
            'kv-suite-full-*',
            true,
        )) as Array<{ key: string; value: string }>;
        t.assert.deepEqual(
            entries.map((entry) => entry.key),
            keys,
        );
        t.assert.ok(
            entries.every((entry) => entry.value === pad),
            'every entry carries its value',
        );
    },

    'list with stream iterates pages via for await': async (t) => {
        for (let i = 1; i <= 3; i++) {
            await t.puter.kv.set(`kv-suite-stream-${i}`, `v${i}`);
        }
        const seen: string[] = [];
        let pages = 0;
        for await (const page of t.puter.kv.list({
            pattern: 'kv-suite-stream-*',
            limit: 2,
            stream: true,
        }) as AsyncIterable<{ items: string[]; cursor?: string }>) {
            pages++;
            t.assert.ok(page.items.length <= 2, 'stream pages respect limit');
            seen.push(...page.items);
        }
        t.assert.ok(pages >= 2, 'stream should yield multiple pages');
        t.assert.deepEqual(seen.sort(), [
            'kv-suite-stream-1',
            'kv-suite-stream-2',
            'kv-suite-stream-3',
        ]);
    },

    'list with stream and no limit still pages the whole store': async (t) => {
        await t.puter.kv.set('kv-suite-stream-nolimit', 'present');
        const seen: string[] = [];
        for await (const page of t.puter.kv.list({
            pattern: 'kv-suite-stream-nolimit',
            stream: true,
        }) as AsyncIterable<{ items: string[] }>) {
            seen.push(...page.items);
        }
        t.assert.deepEqual(seen, ['kv-suite-stream-nolimit']);
    },

    'list with stream rejects offset on the first page': async (t) => {
        const pages = t.puter.kv.list({
            stream: true,
            offset: 1,
        } as never) as AsyncIterableIterator<unknown>;
        const err = await t.assert.rejects(
            () => pages.next(),
            'offset with stream should be rejected',
        );
        t.assert.equal((err as { code?: string })?.code, 'invalid_request');
    },

    'list with a non-boolean reverse returns a rejected promise': async (t) => {
        const result = t.puter.kv.list({
            reverse: 'yes',
        } as never) as Promise<unknown>;
        t.assert.equal(
            typeof result.then,
            'function',
            'list should return a promise',
        );
        const err = await t.assert.rejects(
            () => result,
            'a non-boolean reverse should be rejected',
        );
        t.assert.equal((err as { code?: string })?.code, 'invalid_request');
    },

    // -- argument shapes --

    'set accepts the single-item object form': async (t) => {
        t.assert.equal(
            await t.puter.kv.set({ key: 'kv-suite-obj-form', value: 'from object' }),
            true,
        );
        t.assert.equal(await t.puter.kv.get('kv-suite-obj-form'), 'from object');
    },

    'set accepts the batch object form': async (t) => {
        await t.puter.kv.set({
            items: [
                { key: 'kv-suite-batch-obj-1', value: 'one' },
                { key: 'kv-suite-batch-obj-2', value: 'two' },
            ],
        });
        t.assert.equal(await t.puter.kv.get('kv-suite-batch-obj-1'), 'one');
        t.assert.equal(await t.puter.kv.get('kv-suite-batch-obj-2'), 'two');
    },

    'set with an expireAt in the past leaves the key unreadable': async (t) => {
        await t.puter.kv.set(
            'kv-suite-set-expired',
            'stale',
            Math.floor(Date.now() / 1000) - 60,
        );
        t.assert.equal(await t.puter.kv.get('kv-suite-set-expired'), null);
    },

    'set with a null expireAt is listed': async (t) => {
        await t.puter.kv.set('kv-suite-set-null-ttl', 'v', null);
        t.assert.equal(await t.puter.kv.get('kv-suite-set-null-ttl'), 'v');
        const keys = await t.puter.kv.list('kv-suite-set-null-ttl');
        t.assert.deepEqual([...keys], ['kv-suite-set-null-ttl']);
    },

    'set with a numeric-string expireAt in the past leaves the key unreadable': async (t) => {
        await t.puter.kv.set(
            'kv-suite-set-expired-string',
            'stale',
            String(Math.floor(Date.now() / 1000) - 60),
        );
        t.assert.equal(
            await t.puter.kv.get('kv-suite-set-expired-string'),
            null,
        );
    },

    'set with a non-numeric expireAt rejects with bad_request': async (t) => {
        const err = await t.assert.rejects(
            () => t.puter.kv.set('kv-suite-set-bad-expireat', 'v', 'soon'),
            'a non-numeric expireAt should be rejected',
        );
        t.assert.equal((err as { code?: string })?.code, 'bad_request');
    },

    'set tolerates the legacy trailing callback slots': async (t) => {
        // The callbacks sit after the (skipped) expireAt slot; they must not
        // be mistaken for the value or the expiry.
        const stored = await (
            t.puter.kv.set as (
                k: string,
                v: unknown,
                e: undefined,
                s: () => void,
                err: () => void,
            ) => Promise<boolean>
        )('kv-suite-set-cb', 'callback value', undefined, () => {}, () => {});
        t.assert.equal(stored, true);
        t.assert.equal(await t.puter.kv.get('kv-suite-set-cb'), 'callback value');
    },

    'set of an empty batch rejects with items_required': async (t) => {
        const err = await t.assert.rejects(
            () => t.puter.kv.set([]),
            'an empty batch should be rejected',
        );
        t.assert.equal((err as { code?: string })?.code, 'items_required');
        t.assert.equal((err as { message?: string })?.message, 'Items are required');
    },

    'set of a batch item without a key rejects with invalid_item': async (t) => {
        const err = await t.assert.rejects(
            () => t.puter.kv.set([{ value: 'orphan' } as never]),
            'a batch item without a key should be rejected',
        );
        t.assert.equal((err as { code?: string })?.code, 'invalid_item');
    },

    'set of a batch item with an empty key rejects with key_undefined': async (t) => {
        const err = await t.assert.rejects(
            () => t.puter.kv.set([{ key: '', value: 'nameless' }]),
            'an empty batch key should be rejected',
        );
        t.assert.equal((err as { code?: string })?.code, 'key_undefined');
    },

    'set rejects an oversized value client-side': async (t) => {
        const err = await t.assert.rejects(
            () =>
                t.puter.kv.set(
                    'kv-suite-oversized-value',
                    'v'.repeat(t.puter.kv.MAX_VALUE_SIZE + 1),
                ),
            'a value over the cap should be rejected',
        );
        t.assert.equal((err as { code?: string })?.code, 'value_too_large');
        t.assert.equal(
            (err as { message?: string })?.message,
            `Value size cannot be larger than ${t.puter.kv.MAX_VALUE_SIZE}`,
        );
    },

    'set rejects a value under the cap that is too large once stored': async (t) => {
        // 280 KB of JSON; every element takes more room stored.
        const err = await t.assert.rejects(
            () => t.puter.kv.set('kv-suite-many-small', Array(140_000).fill(1)),
            'a value over the stored cap should be rejected',
        );
        t.assert.equal((err as { code?: string })?.code, 'value_too_large');
    },

    'set measures value size in bytes of the JSON value': async (t) => {
        const max = t.puter.kv.MAX_VALUE_SIZE;
        for (const value of [
            '\u20ac'.repeat(Math.ceil(max / 3)),
            { blob: 'x'.repeat(max) },
            Array(max).fill(0),
        ]) {
            const err = await t.assert.rejects(
                () => t.puter.kv.set('kv-suite-oversized-json', value),
                'a value over the byte cap should be rejected',
            );
            t.assert.equal((err as { code?: string })?.code, 'value_too_large');
        }
        // Quotes included, this string is exactly at the cap.
        const atCap = 'v'.repeat(max - 2);
        t.assert.equal(
            await t.puter.kv.set('kv-suite-value-at-cap', atCap),
            true,
        );
        t.assert.equal(await t.puter.kv.get('kv-suite-value-at-cap'), atCap);
    },

    'set rejects a multibyte key over the byte cap': async (t) => {
        const err = await t.assert.rejects(
            () =>
                t.puter.kv.set(
                    '\u00e9'.repeat(t.puter.kv.MAX_KEY_SIZE / 2 + 1),
                    'x',
                ),
            'a key over the byte cap should be rejected',
        );
        t.assert.equal((err as { code?: string })?.code, 'key_too_large');
    },

    'set rejects an oversized key with key_too_large': async (t) => {
        const err = await t.assert.rejects(
            () => t.puter.kv.set('k'.repeat(t.puter.kv.MAX_KEY_SIZE + 1), 'x'),
            'an oversized key should be rejected',
        );
        t.assert.equal((err as { code?: string })?.code, 'key_too_large');
    },

    'set stores a long array': async (t) => {
        const bigArray = Array(130_000).fill(0);
        await t.puter.kv.set('kv-suite-long-array', bigArray);
        const value = (await t.puter.kv.get(
            'kv-suite-long-array',
        )) as unknown[];
        t.assert.equal(value.length, 130_000);
    },

    'get and del accept the object form': async (t) => {
        await t.puter.kv.set('kv-suite-obj-access', 'accessible');
        t.assert.equal(
            await t.puter.kv.get({ key: 'kv-suite-obj-access' }),
            'accessible',
        );
        t.assert.equal(await t.puter.kv.del({ key: 'kv-suite-obj-access' }), true);
        t.assert.equal(await t.puter.kv.get('kv-suite-obj-access'), null);
    },

    'del rejects an oversized key client-side': async (t) => {
        const err = await t.assert.rejects(
            () => t.puter.kv.del('d'.repeat(t.puter.kv.MAX_KEY_SIZE + 1)),
            'an oversized key should be rejected',
        );
        t.assert.equal((err as { code?: string })?.code, 'key_too_large');
    },

    'incr accepts the options-object form': async (t) => {
        const value = await t.puter.kv.incr({
            key: 'kv-suite-incr-object',
            pathAndAmountMap: { '': 7 },
        } as never);
        t.assert.equal(value, 7);
    },

    'incr and decr with no arguments reject with arguments_required': async (t) => {
        const incrError = await t.assert.rejects(
            () => (t.puter.kv.incr as () => Promise<number>)(),
            'incr with no arguments should be rejected',
        );
        t.assert.equal((incrError as { code?: string })?.code, 'arguments_required');
        const decrError = await t.assert.rejects(
            () => (t.puter.kv.decr as () => Promise<number>)(),
            'decr with no arguments should be rejected',
        );
        t.assert.equal((decrError as { code?: string })?.code, 'arguments_required');
    },

    'add without a value appends one at the root': async (t) => {
        await t.puter.kv.set('kv-suite-add-default', ['first']);
        t.assert.deepEqual(
            await (t.puter.kv.add as (k: string) => Promise<unknown>)(
                'kv-suite-add-default',
            ),
            ['first', 1],
        );
    },

    'add with a scalar adds it at the root': async (t) => {
        await t.puter.kv.set('kv-suite-add-scalar', ['first']);
        t.assert.deepEqual(await t.puter.kv.add('kv-suite-add-scalar', 'second'), [
            'first',
            'second',
        ]);
    },

    'add accepts the options-object form': async (t) => {
        await t.puter.kv.set('kv-suite-add-object', { tags: ['a'] });
        const updated = await t.puter.kv.add({
            key: 'kv-suite-add-object',
            pathAndValueMap: { tags: ['b'] },
        } as never);
        t.assert.deepEqual((updated as { tags: string[] }).tags, ['a', 'b']);
    },

    'add with no arguments rejects with arguments_required': async (t) => {
        const err = await t.assert.rejects(
            () => (t.puter.kv.add as () => Promise<unknown>)(),
            'add with no arguments should be rejected',
        );
        t.assert.equal((err as { code?: string })?.code, 'arguments_required');
    },

    'add of a bare object onto a list rejects with invalid_path': async (t) => {
        await t.puter.kv.set('kv-suite-add-invalid-path', [
            { at: 1, event: 'opened' },
        ]);
        const err = await t.assert.rejects(
            () =>
                t.puter.kv.add('kv-suite-add-invalid-path', {
                    at: 2,
                    event: 'closed',
                } as never),
            'a bare object added onto a list should be rejected',
        );
        t.assert.equal((err as { code?: string })?.code, 'invalid_path');
        t.assert.deepEqual(await t.puter.kv.get('kv-suite-add-invalid-path'), [
            { at: 1, event: 'opened' },
        ]);
    },

    'remove validates its paths client-side': async (t) => {
        await t.puter.kv.set('kv-suite-remove-guard', { a: 1, b: 2, c: 3 });

        const noPaths = await t.assert.rejects(
            () => (t.puter.kv.remove as (k: string) => Promise<unknown>)(
                'kv-suite-remove-guard',
            ),
            'remove with no paths should be rejected',
        );
        t.assert.equal((noPaths as { code?: string })?.code, 'arguments_required');
        t.assert.equal(
            (noPaths as { message?: string })?.message,
            'At least one path is required',
        );

        const arrayPaths = await t.assert.rejects(
            () => t.puter.kv.remove('kv-suite-remove-guard', ['a'] as never),
            'an array of paths should be rejected',
        );
        t.assert.equal((arrayPaths as { code?: string })?.code, 'paths_invalid');
        t.assert.equal(
            (arrayPaths as { message?: string })?.message,
            'Paths must be provided as separate arguments',
        );

        const nonStringPath = await t.assert.rejects(
            () => t.puter.kv.remove('kv-suite-remove-guard', 7 as never),
            'a non-string path should be rejected',
        );
        t.assert.equal((nonStringPath as { code?: string })?.code, 'paths_invalid');

        const missingKey = await t.assert.rejects(
            () =>
                (t.puter.kv.remove as (k: unknown, p: string) => Promise<unknown>)(
                    undefined,
                    'a',
                ),
            'remove without a key should be rejected',
        );
        t.assert.equal((missingKey as { code?: string })?.code, 'key_undefined');
    },

    'remove deletes several paths in one call': async (t) => {
        await t.puter.kv.set('kv-suite-remove-many', { a: 1, b: 2, c: 3 });
        const updated = await t.puter.kv.remove('kv-suite-remove-many', 'a', 'c');
        t.assert.deepEqual(updated, { b: 2 });
    },

    'remove of the root path deletes the key': async (t) => {
        await t.puter.kv.set('kv-suite-remove-root', { a: 1 });
        const result = await t.puter.kv.remove('kv-suite-remove-root', '');
        t.assert.equal(result, null);
        const listed = await t.puter.kv.list('kv-suite-remove-root');
        t.assert.deepEqual(listed, []);
    },

    'update validates the path map and ttl client-side': async (t) => {
        await t.puter.kv.set('kv-suite-update-guard', { n: 1 });

        const missingMap = await t.assert.rejects(
            () =>
                (t.puter.kv.update as (k: string) => Promise<unknown>)(
                    'kv-suite-update-guard',
                ),
            'update without a path map should be rejected',
        );
        t.assert.equal((missingMap as { code?: string })?.code, 'path_map_invalid');

        const arrayMap = await t.assert.rejects(
            () => t.puter.kv.update('kv-suite-update-guard', ['n'] as never),
            'an array path map should be rejected',
        );
        t.assert.equal((arrayMap as { code?: string })?.code, 'path_map_invalid');

        const emptyMap = await t.assert.rejects(
            () => t.puter.kv.update('kv-suite-update-guard', {}),
            'an empty path map should be rejected',
        );
        t.assert.equal((emptyMap as { code?: string })?.code, 'path_map_invalid');
        t.assert.equal(
            (emptyMap as { message?: string })?.message,
            'pathAndValueMap cannot be empty',
        );

        const badTtl = await t.assert.rejects(
            () =>
                t.puter.kv.update({
                    key: 'kv-suite-update-guard',
                    pathAndValueMap: { n: 2 },
                    ttl: 'soon',
                } as never),
            'a non-numeric ttl should be rejected',
        );
        t.assert.equal((badTtl as { code?: string })?.code, 'ttl_invalid');
        t.assert.equal(
            (badTtl as { message?: string })?.message,
            'ttl must be a number',
        );
    },

    'update accepts the options-object form': async (t) => {
        await t.puter.kv.set('kv-suite-update-object', { colour: 'red' });
        const updated = await t.puter.kv.update({
            key: 'kv-suite-update-object',
            pathAndValueMap: { colour: 'green' },
        });
        t.assert.equal((updated as { colour: string }).colour, 'green');
    },

    'update with a positional numeric-string ttl applies it': async (t) => {
        await t.puter.kv.set('kv-suite-update-ttl-string', { n: 1 });
        await t.puter.kv.update(
            'kv-suite-update-ttl-string',
            { n: 2 },
            '-10',
        );
        t.assert.equal(
            await t.puter.kv.get('kv-suite-update-ttl-string'),
            null,
        );
    },

    'update with an empty quoted field name rejects with bad_request': async (
        t,
    ) => {
        const err = await t.assert.rejects(
            () =>
                t.puter.kv.update('kv-suite-update-empty-quoted', {
                    '[""]': 1,
                }),
            'an empty quoted field name should be rejected',
        );
        t.assert.equal((err as { code?: string })?.code, 'bad_request');
    },

    'update of a missing key rejects with key_undefined when no key is given': async (
        t,
    ) => {
        const err = await t.assert.rejects(
            () =>
                (
                    t.puter.kv.update as (
                        k: unknown,
                        m: Record<string, unknown>,
                    ) => Promise<unknown>
                )(undefined, { n: 1 }),
            'update without a key should be rejected',
        );
        t.assert.equal((err as { code?: string })?.code, 'key_undefined');
    },

    'list treats a bare wildcard as no pattern at all': async (t) => {
        await t.puter.kv.set('kv-suite-wildcard-a', 1);
        const all = (await t.puter.kv.list('*')) as string[];
        t.assert.ok(
            all.includes('kv-suite-wildcard-a'),
            'a bare wildcard should list every key',
        );
    },

    'list(true) returns pairs for every key': async (t) => {
        await t.puter.kv.set('kv-suite-pairs-all', 'paired');
        const pairs = (await t.puter.kv.list(true)) as Array<{
            key: string;
            value: unknown;
        }>;
        const found = pairs.find((p) => p.key === 'kv-suite-pairs-all');
        t.assert.equal(found?.value, 'paired');
    },

    'destructured methods keep their binding': async (t) => {
        const { set, get, del } = t.puter.kv;
        await set('kv-suite-destructured', 'still bound');
        t.assert.equal(await get('kv-suite-destructured'), 'still bound');
        t.assert.equal(await del('kv-suite-destructured'), true);
    },

    'clear and flush are the same bound function': async (t) => {
        t.assert.equal(t.puter.kv.clear === t.puter.kv.flush, true);
    },

    'flush accepts the object form and a positional callback': async (t) => {
        await t.puter.kv.set('kv-suite-flush-obj', 1);
        t.assert.equal(
            await t.puter.kv.flush({ success: () => {}, error: () => {} } as never),
            true,
        );
        t.assert.equal(await t.puter.kv.get('kv-suite-flush-obj'), null);

        await t.puter.kv.set('kv-suite-flush-cb', 1);
        t.assert.equal(
            await (t.puter.kv.flush as (s: () => void) => Promise<boolean>)(() => {}),
            true,
        );
        t.assert.equal(await t.puter.kv.get('kv-suite-flush-cb'), null);
    },

    // The GUI batch-reads a fixed set of keys while it boots. No runner is
    // the GUI, so here those names are ordinary keys.
    'get of a GUI boot key returns the stored value': async (t) => {
        await t.puter.kv.set('user_preferences.show_hidden_files', 'true');
        t.assert.equal(await t.puter.kv.get('user_preferences.show_hidden_files'), 'true');
        t.assert.equal(await t.puter.kv.get('user_preferences.show_hidden_files'), 'true');
        t.assert.equal(
            await t.puter.kv.get('window_sidebar_width'),
            null,
            'an unset boot key comes back empty',
        );
    },

    'writes to a GUI boot key are visible to the next get': async (t) => {
        await t.puter.kv.set('sidebar_items', '[]');
        t.assert.equal(await t.puter.kv.get('window_sidebar_width'), null);
        await t.puter.kv.set('window_sidebar_width', '240');
        t.assert.equal(await t.puter.kv.get('window_sidebar_width'), '240');
        await t.puter.kv.del('sidebar_items');
        t.assert.equal(await t.puter.kv.get('sidebar_items'), null);
    },

    'a GUI boot key written by another client reads fresh': async (t) => {
        const key = 'user_preferences.language';
        t.assert.equal(await t.puter.kv.get(key), null);
        const { authToken } = t.puter as unknown as { authToken: string };
        const res = await fetch(`${t.env.apiOrigin}/drivers/call`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${authToken}`,
                Origin: t.env.apiOrigin,
            },
            body: JSON.stringify({
                interface: 'puter-kvstore',
                method: 'set',
                args: { key, value: 'fr' },
            }),
        });
        t.assert.equal(
            res.status,
            200,
            `set should succeed, got ${res.status}`,
        );
        t.assert.equal(await t.puter.kv.get(key), 'fr');
    },

    'clear is an alias of flush and empties the store': async (t) => {
        await t.puter.kv.set('kv-suite-clear-a', 1);
        await t.puter.kv.clear();
        t.assert.equal(await t.puter.kv.get('kv-suite-clear-a'), null);
    },

    'flush removes every key for the app': async (t) => {
        await t.puter.kv.set('kv-suite-flush-a', 1);
        await t.puter.kv.set('kv-suite-flush-b', 2);
        await t.puter.kv.flush();
        t.assert.equal(await t.puter.kv.get('kv-suite-flush-a'), null);
        t.assert.equal(await t.puter.kv.get('kv-suite-flush-b'), null);
        const keys = (await t.puter.kv.list()) as string[];
        t.assert.equal(
            keys.some((k) => k.startsWith('kv-suite-')),
            false,
            'flush should clear every key the suite created',
        );
    },
});
