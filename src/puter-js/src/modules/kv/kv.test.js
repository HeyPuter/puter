import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KV } from './index.js';

/**
 * Pins the exact `/drivers/call` wire payload every `puter.kv.*` call style
 * produces, by faking the network boundary (XMLHttpRequest). Every documented
 * and legacy argument shape is covered so the module can be restructured
 * without changing what apps observe on the wire.
 */

class FakeXHR {
    // Set per test: (parsedRequestBody) => driver-layer response object.
    static respondWith = null;
    static requests = [];
    // The `/kv/shares` routes read the status and content type; driver calls
    // ignore both.
    static status = 200;
    static contentType = null;

    _listeners = {};
    responseType = '';
    status = 200;

    open (method, url) {
        this.method = method;
        this.url = url;
    }

    setRequestHeader (name, value) {
        (this.requestHeaders ??= {})[name] = value;
    }

    addEventListener (type, fn) {
        (this._listeners[type] ??= []).push(fn);
    }

    getResponseHeader (name) {
        return String(name).toLowerCase() === 'content-type' ? FakeXHR.contentType : null;
    }

    send (body) {
        FakeXHR.requests.push(this);
        this.requestBody = body;
        const respObj = FakeXHR.respondWith
            ? FakeXHR.respondWith(body === null ? null : JSON.parse(body))
            : { success: true, result: true };
        this.status = FakeXHR.status;
        queueMicrotask(() => {
            this.responseText = JSON.stringify(respObj);
            for ( const fn of this._listeners.load ?? [] ) {
                fn.call(this, { target: this });
            }
        });
    }
}

const lastBody = () => JSON.parse(FakeXHR.requests.at(-1).requestBody);

const makeFakePuter = () => ({
    authToken: 'test-token',
    APIOrigin: 'https://api.test',
    appID: 'app-test',
    env: 'nodejs',
});

const origXHR = globalThis.XMLHttpRequest;
const origPuter = globalThis.puter;

let kv;
let fakePuter;
let warnSpy;

beforeEach(() => {
    FakeXHR.requests = [];
    FakeXHR.respondWith = null;
    FakeXHR.status = 200;
    FakeXHR.contentType = null;
    globalThis.XMLHttpRequest = FakeXHR;
    fakePuter = makeFakePuter();
    globalThis.puter = fakePuter;
    kv = new KV(fakePuter);
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
    globalThis.XMLHttpRequest = origXHR;
    globalThis.puter = origPuter;
    warnSpy.mockRestore();
});

describe('kv.set driver payloads', () => {
    it('set(key, value) sends a bare set call', async () => {
        await expect(kv.set('k', 'v')).resolves.toBe(true);
        const body = lastBody();
        expect(body.interface).toBe('puter-kvstore');
        expect(body.method).toBe('set');
        expect(body.args).toEqual({ key: 'k', value: 'v' });
        expect(body.auth_token).toBe('test-token');
        expect(FakeXHR.requests.at(-1).url).toBe('https://api.test/drivers/call');
    });

    it('set(key, value, expireAt) includes expireAt', async () => {
        await kv.set('k', 'v', 1234);
        expect(lastBody().args).toEqual({ key: 'k', value: 'v', expireAt: 1234 });
    });

    it('set(key, value, null) sends a null expireAt', async () => {
        await kv.set('k', 'v', null);
        expect(lastBody().args).toEqual({ key: 'k', value: 'v', expireAt: null });
    });

    it('set(key, value, expireAt, optConfig) includes optConfig', async () => {
        await kv.set('k', 'v', 1234, { appUuid: 'u' });
        expect(lastBody().args).toEqual({ key: 'k', value: 'v', expireAt: 1234, optConfig: { appUuid: 'u' } });
    });

    it('set(key, value, numericString) sends expireAt through', async () => {
        await kv.set('k', 'v', '1700000000');
        expect(lastBody().args).toEqual({ key: 'k', value: 'v', expireAt: '1700000000' });
    });

    it('set(key, value, numericString, optConfig) keeps both', async () => {
        await kv.set('k', 'v', '1700000000', { appUuid: 'u' });
        expect(lastBody().args).toEqual({ key: 'k', value: 'v', expireAt: '1700000000', optConfig: { appUuid: 'u' } });
    });

    it.each([
        ['a non-numeric string', 'soon'],
        ['a boolean', true],
    ])('set(key, value, %s) sends it for the store to validate', async (_label, expireAt) => {
        await kv.set('k', 'v', expireAt);
        expect(lastBody().args).toEqual({ key: 'k', value: 'v', expireAt });
    });

    it('set(key, value, undefined, optConfig) skips the omitted expireAt', async () => {
        await kv.set('k', 'v', undefined, { appUuid: 'u' });
        expect(lastBody().args).toEqual({ key: 'k', value: 'v', optConfig: { appUuid: 'u' } });
    });

    it('set(key, value, optConfig) skips expireAt', async () => {
        await kv.set('k', 'v', { appUuid: 'u' });
        expect(lastBody().args).toEqual({ key: 'k', value: 'v', optConfig: { appUuid: 'u' } });
    });

    it('set({ key, value, expireAt }) object form maps through', async () => {
        await kv.set({ key: 'k', value: 'v', expireAt: 9 });
        const body = lastBody();
        expect(body.method).toBe('set');
        expect(body.args).toEqual({ key: 'k', value: 'v', expireAt: 9 });
    });

    it('set(key, value, callback) consumes trailing callbacks', async () => {
        await kv.set('k', 'v', () => {}, () => {});
        expect(lastBody().args).toEqual({ key: 'k', value: 'v' });
    });

    // kv routes through `makeDriverMethod`, which is promise-only: it honors a
    // legacy `error` callback but never invokes `success`. Wiring `success` up
    // would start double-running handlers in apps that pass one and also await
    // the promise, so the drop is pinned here deliberately.
    it('does not invoke a trailing success callback', async () => {
        const success = vi.fn();
        await expect(kv.set('k', 'v', success)).resolves.toBe(true);
        expect(success).not.toHaveBeenCalled();
    });

    it('does not invoke a success callback passed in the object form', async () => {
        const success = vi.fn();
        await expect(kv.set({ key: 'k', value: 'v', success })).resolves.toBe(true);
        expect(success).not.toHaveBeenCalled();
        expect(lastBody().args).toEqual({ key: 'k', value: 'v' });
    });

    it('still invokes a trailing error callback on a driver error', async () => {
        FakeXHR.respondWith = () => ({ success: false, error: { code: 'key_too_large' } });
        const success = vi.fn();
        const error = vi.fn();

        await expect(kv.set('k', 'v', success, error)).rejects.toEqual({
            success: false, error: { code: 'key_too_large' },
        });
        expect(error).toHaveBeenCalledWith({
            success: false, error: { code: 'key_too_large' },
        });
        expect(success).not.toHaveBeenCalled();
    });

    it('set([items]) becomes a batchPut with normalized items', async () => {
        await kv.set([
            { key: 'a', value: 1 },
            { key: 5, value: 'x', expireAt: 99 },
        ]);
        const body = lastBody();
        expect(body.method).toBe('batchPut');
        expect(body.args).toEqual({
            items: [
                { key: 'a', value: 1 },
                { key: '5', value: 'x', expireAt: 99 },
            ],
        });
    });

    it('set([items], optConfig) includes optConfig', async () => {
        await kv.set([{ key: 'a', value: 1 }], { appUuid: 'u' });
        expect(lastBody().args).toEqual({
            items: [{ key: 'a', value: 1 }],
            optConfig: { appUuid: 'u' },
        });
    });

    it('set({ items }) wrapped batch form becomes a batchPut', async () => {
        await kv.set({ items: [{ key: 'a', value: 1 }] });
        const body = lastBody();
        expect(body.method).toBe('batchPut');
        expect(body.args).toEqual({ items: [{ key: 'a', value: 1 }] });
    });

    it('rejects an undefined key without a request', async () => {
        await expect(kv.set(undefined, 'v')).rejects.toMatchObject({ code: 'key_undefined' });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    it('rejects an oversized key without a request', async () => {
        await expect(kv.set('k'.repeat(1025), 'v')).rejects.toMatchObject({ code: 'key_too_large' });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    it('rejects an oversized value without a request', async () => {
        await expect(kv.set('k', 'v'.repeat(399 * 1024 + 1))).rejects.toMatchObject({ code: 'value_too_large' });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    // The store measures UTF-8 bytes of the value's JSON, so a string's
    // quotes count and `.length` undercounts everything but ASCII strings.
    it.each([
        ['an ASCII string one byte over once quoted', 'v'.repeat(399 * 1024 - 1)],
        ['a multibyte string', '\u20ac'.repeat(140 * 1024)],
        ['an object', { blob: 'x'.repeat(399 * 1024) }],
        ['a long array', Array(300_000).fill(0)],
    ])('rejects %s over the byte limit without a request', async (_label, value) => {
        await expect(kv.set('k', value)).rejects.toEqual({
            message: `Value size cannot be larger than ${399 * 1024}`,
            code: 'value_too_large',
        });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    it('accepts a value whose JSON is exactly at the byte limit', async () => {
        await expect(kv.set('k', 'v'.repeat(399 * 1024 - 2))).resolves.toBe(true);
        expect(FakeXHR.requests).toHaveLength(1);
    });

    it('rejects a batch item over the byte limit without a request', async () => {
        await expect(kv.set([
            { key: 'a', value: 1 },
            { key: 'b', value: { blob: 'x'.repeat(399 * 1024) } },
        ])).rejects.toMatchObject({ code: 'value_too_large' });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    it('rejects a multibyte key over the byte limit without a request', async () => {
        // 513 characters, 1026 bytes.
        await expect(kv.set('\u00e9'.repeat(513), 'v')).rejects.toMatchObject({ code: 'key_too_large' });
        await expect(kv.set([{ key: '\u00e9'.repeat(513), value: 'v' }])).rejects.toMatchObject({ code: 'key_too_large' });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    it('rejects an empty batch', async () => {
        await expect(kv.set([])).rejects.toMatchObject({ code: 'items_required' });
    });

    it('rejects a batch item without a key', async () => {
        await expect(kv.set([{ value: 1 }])).rejects.toMatchObject({ code: 'invalid_item' });
    });
});

describe('kv.get driver payloads', () => {
    it('get(key) sends a bare get call', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: 'stored' });
        await expect(kv.get('k')).resolves.toBe('stored');
        const body = lastBody();
        expect(body.method).toBe('get');
        expect(body.args).toEqual({ key: 'k' });
    });

    it('get(key, optConfig) includes optConfig', async () => {
        await kv.get('k', { appUuid: 'u' });
        expect(lastBody().args).toEqual({ key: 'k', optConfig: { appUuid: 'u' } });
    });

    it('get({ key }) object form maps through', async () => {
        await kv.get({ key: 'k' });
        expect(lastBody().args).toEqual({ key: 'k' });
    });

    it('rejects an oversized key without a request', async () => {
        await expect(kv.get('k'.repeat(1025))).rejects.toMatchObject({ code: 'key_too_large' });
        await expect(kv.get('\u00e9'.repeat(513))).rejects.toMatchObject({ code: 'key_too_large' });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    it('rejects an undefined key without a request', async () => {
        await expect(kv.get(undefined)).rejects.toMatchObject({ code: 'key_undefined' });
        expect(FakeXHR.requests).toHaveLength(0);
    });
});

describe('kv.get GUI boot cache', () => {
    beforeEach(() => {
        fakePuter.env = 'gui';
        kv = new KV(fakePuter);
    });

    it('serves boot keys from one batched request', async () => {
        FakeXHR.respondWith = (body) => ({
            success: true,
            result: body.args.key.map((key) => `${key}-value`),
        });
        await expect(kv.get('sidebar_items')).resolves.toBe('sidebar_items-value');
        await expect(kv.get('window_sidebar_width')).resolves.toBe('window_sidebar_width-value');
        expect(FakeXHR.requests).toHaveLength(1);
        const body = lastBody();
        expect(body.method).toBe('get');
        expect(Array.isArray(body.args.key)).toBe(true);
        expect(body.args.key).toContain('sidebar_items');
    });

    it('leaves keys the GUI no longer reads out of the batch', async () => {
        FakeXHR.respondWith = (body) => ({
            success: true,
            result: body.args.key.map(() => null),
        });
        await kv.get('sidebar_items');
        expect(lastBody().args.key).not.toContain('desktop_icons_hidden');
        expect(lastBody().args.key).not.toContain('menubar_style');
        expect(lastBody().args.key).not.toContain('user_preferences.clock_visible');
        expect(lastBody().args.key).not.toContain('has_set_default_app_user_permissions');
        expect(lastBody().args.key).not.toContain('user_preferences.auto_arrange_desktop');
        expect(lastBody().args.key).not.toContain('desktop_item_positions');
    });

    describe('the keys the booted interface reads', () => {
        afterEach(() => {
            delete globalThis.is_dashboard_mode;
        });

        it('batches the dashboard tabs\' keys on a dashboard boot', async () => {
            globalThis.is_dashboard_mode = true;
            kv = new KV(fakePuter);
            FakeXHR.respondWith = (body) => ({
                success: true,
                result: body.args.key.map((key) => `${key}-value`),
            });
            await expect(kv.get('view_mode')).resolves.toBe('view_mode-value');
            await expect(kv.get('dashboard_apps_order')).resolves.toBe('dashboard_apps_order-value');
            await expect(kv.get('user_preferences.language')).resolves.toBe('user_preferences.language-value');
            expect(FakeXHR.requests).toHaveLength(1);
            const keys = lastBody().args.key;
            expect(keys).toEqual(expect.arrayContaining([
                'view_mode',
                'sort_column',
                'sort_direction',
                'column_widths',
                'dashboard_apps_order',
                'dashboard_removed_apps',
                'dashboard_app_groups',
            ]));
            expect(keys).not.toContain('sidebar_items');
            expect(keys).not.toContain('window_sidebar_width');
        });

        it('leaves the dashboard\'s keys out of a desktop boot and reads them on their own', async () => {
            FakeXHR.respondWith = (body) => ({
                success: true,
                result: Array.isArray(body.args.key)
                    ? body.args.key.map((key) => `${key}-batched`)
                    : `${body.args.key}-single`,
            });
            await kv.get('sidebar_items');
            expect(lastBody().args.key).not.toContain('view_mode');
            await expect(kv.get('view_mode')).resolves.toBe('view_mode-single');
            expect(lastBody().args).toEqual({ key: 'view_mode' });
        });
    });

    describe('after the auth token changes', () => {
        beforeEach(() => {
            FakeXHR.respondWith = (body) => ({
                success: true,
                result: Array.isArray(body.args.key)
                    ? body.args.key.map(() => 'first-account')
                    : 'second-account',
            });
        });

        it('reads the store instead of the earlier account\'s batch', async () => {
            await expect(kv.get('window_sidebar_width')).resolves.toBe('first-account');
            fakePuter.authToken = 'other-token';
            await expect(kv.get('sidebar_items')).resolves.toBe('second-account');
            expect(lastBody().args).toEqual({ key: 'sidebar_items' });
        });

        it('reads the store when it changes while the batch is in flight', async () => {
            const pending = kv.get('sidebar_items');
            fakePuter.authToken = 'other-token';
            await expect(pending).resolves.toBe('second-account');
        });
    });

    it('a failed batch makes get(bootKey) issue a normal call', async () => {
        FakeXHR.respondWith = (body) =>
            Array.isArray(body.args.key)
                ? { success: false }
                : { success: true, result: `${body.args.key}-fallback` };
        await expect(kv.get('sidebar_items')).resolves.toBe('sidebar_items-fallback');
        expect(FakeXHR.requests).toHaveLength(2);
        expect(lastBody().args).toEqual({ key: 'sidebar_items' });
    });

    it('rejects when the fallback call rejects', async () => {
        FakeXHR.respondWith = (body) =>
            Array.isArray(body.args.key)
                ? { success: false }
                : { success: false, error: { code: 'insufficient_funds' } };
        await expect(kv.get('sidebar_items')).rejects.toMatchObject({
            success: false,
            error: { code: 'insufficient_funds' },
        });
    });

    it('bypasses the cache when optConfig is passed', async () => {
        await kv.get('sidebar_items', { appUuid: 'u' });
        expect(lastBody().args).toEqual({ key: 'sidebar_items', optConfig: { appUuid: 'u' } });
    });

    it('bypasses the cache for non-boot keys', async () => {
        await kv.get('ordinary-key');
        expect(lastBody().args).toEqual({ key: 'ordinary-key' });
    });

    describe('after a write', () => {
        // The batch answers 'stale' for every boot key; a single-key read
        // answers 'fresh', and every other call succeeds.
        beforeEach(() => {
            FakeXHR.respondWith = (body) => {
                if ( body.method === 'get' ) {
                    return Array.isArray(body.args.key)
                        ? { success: true, result: body.args.key.map(() => 'stale') }
                        : { success: true, result: 'fresh' };
                }
                return { success: true, result: true };
            };
        });

        it.each([
            ['set(key, value)', () => kv.set('sidebar_items', 'v')],
            ['set({ key, value })', () => kv.set({ key: 'sidebar_items', value: 'v' })],
            ['set([items])', () => kv.set([{ key: 'sidebar_items', value: 'v' }])],
            ['set({ items })', () => kv.set({ items: [{ key: 'sidebar_items', value: 'v' }] })],
            ['del(key)', () => kv.del('sidebar_items')],
            ['del({ key })', () => kv.del({ key: 'sidebar_items' })],
            ['incr(key)', () => kv.incr('sidebar_items')],
            ['decr(key)', () => kv.decr('sidebar_items')],
            ['add(key, value)', () => kv.add('sidebar_items', 'v')],
            ['remove(key, path)', () => kv.remove('sidebar_items', 'a')],
            ['update(key, map)', () => kv.update('sidebar_items', { a: 1 })],
            ['update({ key, pathAndValueMap })', () => kv.update({ key: 'sidebar_items', pathAndValueMap: { a: 1 } })],
            ['expire(key, ttl)', () => kv.expire('sidebar_items', 60)],
            ['expireAt(key, timestamp)', () => kv.expireAt('sidebar_items', 1)],
            ['flush()', () => kv.flush()],
        ])('%s makes the next get(key) read the store', async (_label, write) => {
            await expect(kv.get('window_sidebar_width')).resolves.toBe('stale');
            await write();
            await expect(kv.get('sidebar_items')).resolves.toBe('fresh');
            expect(lastBody()).toMatchObject({ method: 'get', args: { key: 'sidebar_items' } });
        });

        it('keeps serving the boot keys that were not written', async () => {
            await kv.get('window_sidebar_width');
            await kv.set('sidebar_items', 'v');
            const requests = FakeXHR.requests.length;
            await expect(kv.get('window_sidebar_width')).resolves.toBe('stale');
            expect(FakeXHR.requests).toHaveLength(requests);
        });

        it('a write before the batch is fetched still bypasses it for that key', async () => {
            await kv.set('sidebar_items', 'v');
            await expect(kv.get('sidebar_items')).resolves.toBe('fresh');
            await expect(kv.get('window_sidebar_width')).resolves.toBe('stale');
        });

        it('a write issued while the batch is in flight bypasses it', async () => {
            const pending = kv.get('sidebar_items');
            const write = kv.set('sidebar_items', 'v');
            await expect(pending).resolves.toBe('fresh');
            await write;
        });

        it('a rejected write still bypasses the batch', async () => {
            await kv.get('window_sidebar_width');
            FakeXHR.respondWith = (body) => body.method === 'set'
                ? { success: false, error: { code: 'insufficient_funds' } }
                : { success: true, result: 'fresh' };
            await expect(kv.set('sidebar_items', 'v')).rejects.toBeTruthy();
            await expect(kv.get('sidebar_items')).resolves.toBe('fresh');
        });
    });
});

describe('kv.get boot keys outside the GUI', () => {
    it.each(['app', 'web', 'nodejs', 'web-worker', 'service-worker'])(
        'in %s, get(bootKey) reads that key on its own every time',
        async (env) => {
            fakePuter.env = env;
            kv = new KV(fakePuter);
            FakeXHR.respondWith = (body) => ({ success: true, result: `${body.args.key}-value` });
            await expect(kv.get('sidebar_items')).resolves.toBe('sidebar_items-value');
            await expect(kv.get('sidebar_items')).resolves.toBe('sidebar_items-value');
            await expect(kv.get('window_sidebar_width')).resolves.toBe('window_sidebar_width-value');
            expect(FakeXHR.requests.map((xhr) => JSON.parse(xhr.requestBody).args)).toEqual([
                { key: 'sidebar_items' },
                { key: 'sidebar_items' },
                { key: 'window_sidebar_width' },
            ]);
        },
    );
});

describe('kv.incr / kv.decr driver payloads', () => {
    it('incr(key) defaults the amount to 1 at the root path', async () => {
        await kv.incr('n');
        const body = lastBody();
        expect(body.method).toBe('incr');
        expect(body.args).toEqual({ key: 'n', pathAndAmountMap: { '': 1 } });
    });

    it('incr(key, amount) maps the amount to the root path', async () => {
        await kv.incr('n', 5);
        expect(lastBody().args).toEqual({ key: 'n', pathAndAmountMap: { '': 5 } });
    });

    it('incr(key, 0) preserves a zero amount instead of defaulting to 1', async () => {
        await kv.incr('n', 0);
        expect(lastBody().args).toEqual({ key: 'n', pathAndAmountMap: { '': 0 } });
    });

    it('incr(key, pathAndAmountMap) passes the map through', async () => {
        await kv.incr('n', { 'user.score': 2 });
        expect(lastBody().args).toEqual({ key: 'n', pathAndAmountMap: { 'user.score': 2 } });
    });

    it('incr(key, optConfig) treats an appUuid object as optConfig shorthand', async () => {
        await kv.incr('n', { appUuid: 'u' });
        expect(lastBody().args).toEqual({
            key: 'n',
            pathAndAmountMap: { '': 1 },
            optConfig: { appUuid: 'u' },
        });
    });

    it('incr(key, amount, optConfig) sends both', async () => {
        await kv.incr('n', 3, { appUuid: 'u' });
        expect(lastBody().args).toEqual({
            key: 'n',
            pathAndAmountMap: { '': 3 },
            optConfig: { appUuid: 'u' },
        });
    });

    it('incr(options) passes the object through as-is', async () => {
        await kv.incr({ key: 'n', pathAndAmountMap: { x: 3 } });
        expect(lastBody().args).toEqual({ key: 'n', pathAndAmountMap: { x: 3 } });
    });

    it('incr() rejects without arguments', async () => {
        await expect(kv.incr()).rejects.toMatchObject({ code: 'arguments_required' });
    });

    it('rejects an oversized key without a request', async () => {
        await expect(kv.incr('k'.repeat(1025))).rejects.toMatchObject({ code: 'key_too_large' });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    it('decr(key) uses the decr driver method', async () => {
        await kv.decr('n');
        const body = lastBody();
        expect(body.method).toBe('decr');
        expect(body.args).toEqual({ key: 'n', pathAndAmountMap: { '': 1 } });
    });

    it('decr(key, amount) maps the amount to the root path', async () => {
        await kv.decr('n', 4);
        expect(lastBody().args).toEqual({ key: 'n', pathAndAmountMap: { '': 4 } });
    });

    it('decr(key, 0) preserves a zero amount instead of defaulting to 1', async () => {
        await kv.decr('n', 0);
        expect(lastBody().args).toEqual({ key: 'n', pathAndAmountMap: { '': 0 } });
    });

    it('incr(key, amount, ttl) sends the ttl', async () => {
        await kv.incr('n', 1, 60);
        expect(lastBody().args).toEqual({ key: 'n', pathAndAmountMap: { '': 1 }, ttl: 60 });
    });

    it('incr(key, undefined, ttl) defaults the amount and sends the ttl', async () => {
        await kv.incr('n', undefined, 60);
        expect(lastBody().args).toEqual({ key: 'n', pathAndAmountMap: { '': 1 }, ttl: 60 });
    });

    it('incr(key, amount, ttl, optConfig) sends both', async () => {
        await kv.incr('n', 2, 60, { appUuid: 'u' });
        expect(lastBody().args).toEqual({
            key: 'n',
            pathAndAmountMap: { '': 2 },
            ttl: 60,
            optConfig: { appUuid: 'u' },
        });
    });

    it('incr(key, pathAndAmountMap, ttl) sends the map and the ttl', async () => {
        await kv.incr('n', { 'hits.today': 1 }, 60);
        expect(lastBody().args).toEqual({ key: 'n', pathAndAmountMap: { 'hits.today': 1 }, ttl: 60 });
    });

    it('incr(key, amount, undefined, optConfig) sends optConfig and no ttl', async () => {
        await kv.incr('n', 2, undefined, { appUuid: 'u' });
        expect(lastBody().args).toEqual({
            key: 'n',
            pathAndAmountMap: { '': 2 },
            optConfig: { appUuid: 'u' },
        });
    });

    it('incr(key, amount, null) keeps null in the optConfig slot', async () => {
        await kv.incr('n', 2, null);
        expect(lastBody().args).toEqual({ key: 'n', pathAndAmountMap: { '': 2 }, optConfig: null });
    });

    it.each(['incr', 'decr'])('%s(key, amount, null, optConfig) sends optConfig and no ttl', async (op) => {
        await kv[op]('n', 2, null, { appUuid: 'u' });
        expect(lastBody().args).toEqual({ key: 'n', pathAndAmountMap: { '': 2 }, optConfig: { appUuid: 'u' } });
    });

    it.each(['', false])('incr(key, amount, %s) sends no ttl and no optConfig', async (ttl) => {
        await kv.incr('n', 2, ttl);
        expect(lastBody().args).toEqual({ key: 'n', pathAndAmountMap: { '': 2 } });
    });

    it.each(['incr', 'decr'])('%s(key, amount, numeric string) sends the ttl as a number', async (op) => {
        await kv[op]('n', 2, '60');
        expect(lastBody().args).toEqual({ key: 'n', pathAndAmountMap: { '': 2 }, ttl: 60 });
    });

    it('incr(options) sends a numeric-string ttl as a number', async () => {
        await kv.incr({ key: 'n', pathAndAmountMap: { x: 3 }, ttl: '60' });
        expect(lastBody().args).toEqual({ key: 'n', pathAndAmountMap: { x: 3 }, ttl: 60 });
    });

    it.each(['', false])('incr(options) with a ttl of %s sends no ttl', async (ttl) => {
        await kv.incr({ key: 'n', pathAndAmountMap: { x: 3 }, ttl });
        expect(lastBody().args).toEqual({ key: 'n', pathAndAmountMap: { x: 3 } });
    });

    it('incr(options) forwards the ttl', async () => {
        await kv.incr({ key: 'n', pathAndAmountMap: { x: 3 }, ttl: 60 });
        expect(lastBody().args).toEqual({ key: 'n', pathAndAmountMap: { x: 3 }, ttl: 60 });
    });

    it('incr(options) forwards a null ttl', async () => {
        await kv.incr({ key: 'n', pathAndAmountMap: { x: 3 }, ttl: null });
        expect(lastBody().args).toEqual({ key: 'n', pathAndAmountMap: { x: 3 }, ttl: null });
    });

    it('decr(key, amount, ttl, optConfig) sends the ttl to the decr driver method', async () => {
        await kv.decr('n', 2, 60, { appUuid: 'u' });
        const body = lastBody();
        expect(body.method).toBe('decr');
        expect(body.args).toEqual({
            key: 'n',
            pathAndAmountMap: { '': 2 },
            ttl: 60,
            optConfig: { appUuid: 'u' },
        });
    });

    it.each(['incr', 'decr'].flatMap((op) => [0, -1, 0.5, 1.5, NaN, Infinity, 'soon', '0', '1.5', ' ', true, []].map((ttl) => [op, ttl])))('%s(key, amount, %s) rejects with ttl_invalid without a request', async (op, ttl) => {
        await expect(kv[op]('n', 1, ttl)).rejects.toMatchObject({ code: 'ttl_invalid' });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    it.each(['incr', 'decr'].flatMap((op) => ['soon', '0', '1.5', true, 0, 2.5].map((ttl) => [op, ttl])))('%s(options) with a ttl of %s rejects with ttl_invalid without a request', async (op, ttl) => {
        await expect(kv[op]({ key: 'n', pathAndAmountMap: { '': 1 }, ttl })).rejects.toMatchObject({ code: 'ttl_invalid' });
        expect(FakeXHR.requests).toHaveLength(0);
    });
});

describe('kv.add driver payloads', () => {
    it('add(key) defaults the value to 1 at the root path', async () => {
        await kv.add('k');
        const body = lastBody();
        expect(body.method).toBe('add');
        expect(body.args).toEqual({ key: 'k', pathAndValueMap: { '': 1 } });
    });

    it('add(key, scalar) maps the value to the root path', async () => {
        await kv.add('k', 5);
        expect(lastBody().args).toEqual({ key: 'k', pathAndValueMap: { '': 5 } });
    });

    it('add(key, array) maps the array to the root path', async () => {
        await kv.add('k', [1, 2]);
        expect(lastBody().args).toEqual({ key: 'k', pathAndValueMap: { '': [1, 2] } });
    });

    it('add(key, pathAndValueMap) passes the map through', async () => {
        await kv.add('k', { tags: ['beta'] });
        expect(lastBody().args).toEqual({ key: 'k', pathAndValueMap: { tags: ['beta'] } });
    });

    it('add(key, optConfig) treats an appUuid object as optConfig shorthand', async () => {
        await kv.add('k', { appUuid: 'u' });
        expect(lastBody().args).toEqual({
            key: 'k',
            pathAndValueMap: { '': 1 },
            optConfig: { appUuid: 'u' },
        });
    });

    it('add(options) passes the object through as-is', async () => {
        await kv.add({ key: 'k', pathAndValueMap: { x: 1 } });
        expect(lastBody().args).toEqual({ key: 'k', pathAndValueMap: { x: 1 } });
    });

    it('add() rejects without arguments', async () => {
        await expect(kv.add()).rejects.toMatchObject({ code: 'arguments_required' });
    });
});

describe('kv.remove driver payloads', () => {
    it('remove(key, path) sends the paths array', async () => {
        await kv.remove('k', 'profile.bio');
        const body = lastBody();
        expect(body.method).toBe('remove');
        expect(body.args).toEqual({ key: 'k', paths: ['profile.bio'] });
    });

    it('remove(key, ...paths, optConfig) pops the trailing optConfig', async () => {
        await kv.remove('k', 'a', 'b', { appUuid: 'u' });
        expect(lastBody().args).toEqual({ key: 'k', paths: ['a', 'b'], optConfig: { appUuid: 'u' } });
    });

    it('remove(key) rejects without paths', async () => {
        await expect(kv.remove('k')).rejects.toMatchObject({ code: 'arguments_required' });
    });

    it('remove(key, [paths]) rejects an array of paths', async () => {
        await expect(kv.remove('k', ['a', 'b'])).rejects.toMatchObject({ code: 'paths_invalid' });
    });

    it('remove(key, nonString) rejects non-string paths', async () => {
        await expect(kv.remove('k', 42)).rejects.toMatchObject({ code: 'paths_invalid' });
    });

    it('remove(undefined, path) rejects a missing key', async () => {
        await expect(kv.remove(undefined, 'a')).rejects.toMatchObject({ code: 'key_undefined' });
    });
});

describe('kv.update driver payloads', () => {
    it('update(key, pathAndValueMap) sends the map', async () => {
        await kv.update('k', { 'profile.color': 'blue' });
        const body = lastBody();
        expect(body.method).toBe('update');
        expect(body.args).toEqual({ key: 'k', pathAndValueMap: { 'profile.color': 'blue' } });
    });

    it('update(key, pathAndValueMap, ttl) includes ttl', async () => {
        await kv.update('k', { a: 1 }, 3600);
        expect(lastBody().args).toEqual({ key: 'k', pathAndValueMap: { a: 1 }, ttl: 3600 });
    });

    it('update(key, pathAndValueMap, ttl, optConfig) includes both', async () => {
        await kv.update('k', { a: 1 }, 3600, { appUuid: 'u' });
        expect(lastBody().args).toEqual({
            key: 'k',
            pathAndValueMap: { a: 1 },
            ttl: 3600,
            optConfig: { appUuid: 'u' },
        });
    });

    it('update(key, pathAndValueMap, optConfig) skips ttl', async () => {
        await kv.update('k', { a: 1 }, { appUuid: 'u' });
        expect(lastBody().args).toEqual({
            key: 'k',
            pathAndValueMap: { a: 1 },
            optConfig: { appUuid: 'u' },
        });
    });

    it('update(object) coerces a numeric-string ttl', async () => {
        await kv.update({ key: 'k', pathAndValueMap: { a: 1 }, ttl: '60' });
        expect(lastBody().args).toEqual({ key: 'k', pathAndValueMap: { a: 1 }, ttl: 60 });
    });

    it('update(key, pathAndValueMap, null) sends a null ttl', async () => {
        await kv.update('k', { a: 1 }, null);
        expect(lastBody().args).toEqual({ key: 'k', pathAndValueMap: { a: 1 }, ttl: null });
    });

    it('rejects a non-object pathAndValueMap', async () => {
        await expect(kv.update('k', 'nope')).rejects.toMatchObject({ code: 'path_map_invalid' });
    });

    it('rejects an empty pathAndValueMap', async () => {
        await expect(kv.update('k', {})).rejects.toMatchObject({ code: 'path_map_invalid' });
    });

    it('rejects a non-numeric ttl', async () => {
        await expect(kv.update({ key: 'k', pathAndValueMap: { a: 1 }, ttl: 'soon' }))
            .rejects.toMatchObject({ code: 'ttl_invalid' });
    });

    it('update(key, map, numericString) sends the ttl as a number', async () => {
        await kv.update('k', { a: 1 }, '60');
        expect(lastBody().args).toEqual({ key: 'k', pathAndValueMap: { a: 1 }, ttl: 60 });
    });

    it('update(key, map, numericString, optConfig) keeps both', async () => {
        await kv.update('k', { a: 1 }, '60', { appUuid: 'u' });
        expect(lastBody().args).toEqual({
            key: 'k',
            pathAndValueMap: { a: 1 },
            ttl: 60,
            optConfig: { appUuid: 'u' },
        });
    });

    it('update(key, map, \'\', optConfig) keeps optConfig and sends no ttl', async () => {
        await kv.update('k', { a: 1 }, '', { appUuid: 'u' });
        expect(lastBody().args).toEqual({
            key: 'k',
            pathAndValueMap: { a: 1 },
            optConfig: { appUuid: 'u' },
        });
    });

    it.each([
        ['an empty string', ''],
        ['false', false],
    ])('update(object) with %s as ttl sends none', async (_label, ttl) => {
        await kv.update({ key: 'k', pathAndValueMap: { a: 1 }, ttl });
        expect(lastBody().args).toEqual({ key: 'k', pathAndValueMap: { a: 1 } });
    });

    it.each([
        ['true', true],
        ['an array', [5]],
        ['Infinity', Infinity],
    ])('update(object) rejects %s as ttl with ttl_invalid', async (_label, ttl) => {
        await expect(kv.update({ key: 'k', pathAndValueMap: { a: 1 }, ttl }))
            .rejects.toMatchObject({ code: 'ttl_invalid' });
    });
});

describe('kv.expire / kv.expireAt driver payloads', () => {
    it('expire(key, ttl) sends the ttl', async () => {
        await kv.expire('k', 60);
        const body = lastBody();
        expect(body.method).toBe('expire');
        expect(body.args).toEqual({ key: 'k', ttl: 60 });
    });

    it('expire(key, ttl, optConfig) includes optConfig', async () => {
        await kv.expire('k', 60, { appUuid: 'u' });
        expect(lastBody().args).toEqual({ key: 'k', ttl: 60, optConfig: { appUuid: 'u' } });
    });

    it('expireAt(key, timestamp) sends the timestamp', async () => {
        await kv.expireAt('k', 1234567890);
        const body = lastBody();
        expect(body.method).toBe('expireAt');
        expect(body.args).toEqual({ key: 'k', timestamp: 1234567890 });
    });

    it('both reject an oversized key without a request', async () => {
        const bigKey = 'k'.repeat(1025);
        await expect(kv.expire(bigKey, 60)).rejects.toMatchObject({ code: 'key_too_large' });
        await expect(kv.expireAt(bigKey, 1)).rejects.toMatchObject({ code: 'key_too_large' });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    it('both reject an undefined key without a request', async () => {
        await expect(kv.expire(undefined, 60)).rejects.toMatchObject({ code: 'key_undefined' });
        await expect(kv.expireAt(undefined, 1)).rejects.toMatchObject({ code: 'key_undefined' });
        expect(FakeXHR.requests).toHaveLength(0);
    });
});

describe('kv.del driver payloads', () => {
    it('del(key) sends a bare del call', async () => {
        await kv.del('k');
        const body = lastBody();
        expect(body.method).toBe('del');
        expect(body.args).toEqual({ key: 'k' });
    });

    it('del(key, optConfig) includes optConfig', async () => {
        await kv.del('k', { appUuid: 'u' });
        expect(lastBody().args).toEqual({ key: 'k', optConfig: { appUuid: 'u' } });
    });

    it('del({ key }) object form maps through', async () => {
        await kv.del({ key: 'k' });
        expect(lastBody().args).toEqual({ key: 'k' });
    });

    it('rejects an oversized key without a request', async () => {
        await expect(kv.del('k'.repeat(1025))).rejects.toMatchObject({ code: 'key_too_large' });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    it('rejects an undefined key without a request', async () => {
        await expect(kv.del(undefined)).rejects.toMatchObject({ code: 'key_undefined' });
        expect(FakeXHR.requests).toHaveLength(0);
    });
});

describe('kv.list driver payloads', () => {
    // Unbound (non-paginated) forms fetch pages on the caller's behalf, so
    // their wire args carry the SDK's paging params on top of the base args.
    const SDK_PAGING_ARGS = { limit: 1000, fetchUntilFull: true, cursor: null };

    beforeEach(() => {
        FakeXHR.respondWith = () => ({ success: true, result: [] });
    });

    it('list() asks for keys only', async () => {
        await kv.list();
        const body = lastBody();
        expect(body.method).toBe('list');
        expect(body.args).toEqual({ as: 'keys', ...SDK_PAGING_ARGS });
    });

    it('list(true) asks for key-value pairs', async () => {
        await kv.list(true);
        expect(lastBody().args).toEqual({ ...SDK_PAGING_ARGS });
    });

    it('list(pattern) strips a trailing wildcard', async () => {
        await kv.list('abc*');
        expect(lastBody().args).toEqual({ as: 'keys', pattern: 'abc', ...SDK_PAGING_ARGS });
    });

    it('list(pattern) keeps a bare prefix as-is', async () => {
        await kv.list('abc');
        expect(lastBody().args).toEqual({ as: 'keys', pattern: 'abc', ...SDK_PAGING_ARGS });
    });

    it('list("*") matches everything, so no pattern is sent', async () => {
        await kv.list('*');
        expect(lastBody().args).toEqual({ as: 'keys', ...SDK_PAGING_ARGS });
    });

    it('list(pattern) keeps leading and trailing whitespace in the prefix', async () => {
        await kv.list(' lead*');
        expect(lastBody().args).toEqual({ as: 'keys', pattern: ' lead', ...SDK_PAGING_ARGS });
        await kv.list('todo ');
        expect(lastBody().args).toEqual({ as: 'keys', pattern: 'todo ', ...SDK_PAGING_ARGS });
    });

    it('list(pattern) sends no pattern for a blank one', async () => {
        await kv.list('   ');
        expect(lastBody().args).toEqual({ as: 'keys', ...SDK_PAGING_ARGS });
    });

    it('list(pattern) keeps the * after spaces, which the server reads as a prefix of spaces', async () => {
        await kv.list(' *');
        expect(lastBody().args).toEqual({ as: 'keys', pattern: ' *', ...SDK_PAGING_ARGS });
    });

    it('list(pattern) sends a pattern of other whitespace as a prefix', async () => {
        await kv.list('\t');
        expect(lastBody().args).toEqual({ as: 'keys', pattern: '\t', ...SDK_PAGING_ARGS });
        await kv.list('\t*');
        expect(lastBody().args).toEqual({ as: 'keys', pattern: '\t', ...SDK_PAGING_ARGS });
    });

    it('list(pattern) keeps an inner literal * in the prefix', async () => {
        await kv.list('k**');
        expect(lastBody().args).toEqual({ as: 'keys', pattern: 'k*', ...SDK_PAGING_ARGS });
    });

    it('list(pattern, true) asks for pairs matching the pattern', async () => {
        await kv.list('abc*', true);
        expect(lastBody().args).toEqual({ pattern: 'abc', ...SDK_PAGING_ARGS });
    });

    it('list(pattern, false) keeps the pattern', async () => {
        await kv.list('abc*', false);
        expect(lastBody().args).toEqual({ as: 'keys', pattern: 'abc', ...SDK_PAGING_ARGS });
    });

    it('list(true, optConfig) asks for pairs with optConfig', async () => {
        await kv.list(true, { appUuid: 'u' });
        expect(lastBody().args).toEqual({ optConfig: { appUuid: 'u' }, ...SDK_PAGING_ARGS });
    });

    it('list(pattern, optConfig) includes optConfig', async () => {
        await kv.list('abc*', { appUuid: 'u' });
        expect(lastBody().args).toEqual({ as: 'keys', pattern: 'abc', optConfig: { appUuid: 'u' }, ...SDK_PAGING_ARGS });
    });

    it('list(pattern, true, optConfig) sends all three', async () => {
        await kv.list('abc*', true, { appUuid: 'u' });
        expect(lastBody().args).toEqual({ pattern: 'abc', optConfig: { appUuid: 'u' }, ...SDK_PAGING_ARGS });
    });

    it('list() follows cursors and concatenates the full listing', async () => {
        FakeXHR.respondWith = (body) =>
            body.args.cursor === null
                ? { success: true, result: { items: ['a', 'b'], cursor: 'c2' } }
                : { success: true, result: { items: ['c'] } };
        await expect(kv.list()).resolves.toEqual(['a', 'b', 'c']);
        expect(FakeXHR.requests).toHaveLength(2);
        expect(JSON.parse(FakeXHR.requests[0].requestBody).args.cursor).toBe(null);
        expect(JSON.parse(FakeXHR.requests[1].requestBody).args.cursor).toBe('c2');
    });

    it('list() treats a bare-array response as the complete listing', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: ['a', 'b'] });
        await expect(kv.list()).resolves.toEqual(['a', 'b']);
        expect(FakeXHR.requests).toHaveLength(1);
    });

    it('warns once when a full listing spans multiple pages', async () => {
        FakeXHR.respondWith = (body) =>
            body.args.cursor === null
                ? { success: true, result: { items: ['a'], cursor: 'c2' } }
                : { success: true, result: { items: ['b'] } };
        await kv.list();
        await kv.list();
        const scanWarnings = warnSpy.mock.calls
            .filter(([msg]) => String(msg).includes('spanned multiple pages'));
        expect(scanWarnings).toHaveLength(1);
    });

    it('does not warn when the full listing fits in one page', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: { items: ['a'] } });
        await kv.list();
        expect(warnSpy).not.toHaveBeenCalled();
    });

    it('warns once when includeTotal is requested', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: { items: [], total: 0 } });
        await kv.list({ limit: 1, includeTotal: true });
        await kv.list({ limit: 1, includeTotal: true });
        const totalWarnings = warnSpy.mock.calls
            .filter(([msg]) => String(msg).includes('includeTotal'));
        expect(totalWarnings).toHaveLength(1);
    });

    it('list({ stream: true }) yields envelope pages and follows cursors', async () => {
        FakeXHR.respondWith = (body) =>
            body.args.cursor === null
                ? { success: true, result: { items: ['a'], cursor: 'c2', total: 2 } }
                : { success: true, result: { items: ['b'] } };
        const pages = [];
        for await ( const page of kv.list({ stream: true, includeTotal: true }) ) {
            pages.push(page);
        }
        expect(pages).toEqual([
            { items: ['a'], cursor: 'c2', total: 2 },
            { items: ['b'] },
        ]);
        // `includeTotal` rides the first request only.
        expect(JSON.parse(FakeXHR.requests[0].requestBody).args)
            .toEqual({ as: 'keys', limit: 1000, fetchUntilFull: true, cursor: null, includeTotal: true });
        expect(JSON.parse(FakeXHR.requests[1].requestBody).args)
            .toEqual({ as: 'keys', limit: 1000, fetchUntilFull: true, cursor: 'c2' });
    });

    it('list({ stream: true, limit }) keeps the caller\'s page size', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: { items: ['a'] } });
        for await ( const page of kv.list({ stream: true, limit: 2, returnValues: true }) ) {
            expect(page).toEqual({ items: ['a'] });
        }
        expect(lastBody().args).toEqual({ limit: 2, cursor: null });
    });

    it('list({ stream: true, cursor }) resumes from the cursor', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: { items: [] } });
        for await ( const page of kv.list({ stream: true, cursor: 'c9' }) ) {
            expect(page).toEqual({ items: [] });
        }
        expect(lastBody().args).toEqual({ as: 'keys', limit: 1000, fetchUntilFull: true, cursor: 'c9' });
    });

    it('list({ stream: true, offset }) rejects on the first next() without a request', async () => {
        const pages = kv.list({ stream: true, offset: 1 });
        await expect(pages.next()).rejects.toMatchObject({ code: 'invalid_request' });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    it('list({ reverse: nonBoolean }) rejects instead of throwing', async () => {
        const result = kv.list({ reverse: 'yes' });
        expect(result).toBeInstanceOf(Promise);
        await expect(result).rejects.toEqual({ message: 'reverse must be a boolean', code: 'invalid_request' });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    it('list({ stream: true, reverse: nonBoolean }) rejects on the first next()', async () => {
        const pages = kv.list({ stream: true, reverse: 1 });
        await expect(pages.next()).rejects.toMatchObject({ code: 'invalid_request' });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    it('list(options) sends a key range without changing the return shape', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: { items: ['b'] } });
        await expect(kv.list({ pattern: 'p*', startAfter: 'p:a', endAt: 'p:z' })).resolves.toEqual(['b']);
        expect(lastBody().args).toEqual({
            as: 'keys',
            pattern: 'p',
            startAfter: 'p:a',
            endAt: 'p:z',
            limit: 1000,
            fetchUntilFull: true,
            cursor: null,
        });
    });

    it.each([
        [{ startAfter: 5 }, 'startAfter must be a non-empty string'],
        [{ endAt: '' }, 'endAt must be a non-empty string'],
        [{ startAfter: 'a', startAt: 'a' }, '`startAfter` cannot be combined with `startAt`'],
        [{ endBefore: 'a', endAt: 'a' }, '`endBefore` cannot be combined with `endAt`'],
        [{ startAt: 'b', endAt: 'a' }, 'the start of the key range is after its end'],
        // Byte order, where UTF-16 order would allow this range.
        [{ startAt: '\u{1f600}', endAt: '\uff5e' }, 'the start of the key range is after its end'],
    ])('list(%j) rejects without a request', async (range, message) => {
        await expect(kv.list(range)).rejects.toEqual({ message, code: 'invalid_request' });
        await expect(kv.list({ ...range, stream: true }).next()).rejects.toEqual({ message, code: 'invalid_request' });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    it('list(options) copies every pagination option', async () => {
        await kv.list({
            pattern: 'p*',
            returnValues: true,
            limit: 5,
            cursor: 'c1',
            offset: 2,
            includeTotal: true,
            fetchUntilFull: true,
            optConfig: { appUuid: 'u' },
        });
        expect(lastBody().args).toEqual({
            pattern: 'p',
            limit: 5,
            cursor: 'c1',
            offset: 2,
            includeTotal: true,
            fetchUntilFull: true,
            optConfig: { appUuid: 'u' },
        });
    });

    it('list(options) with returnValues false asks for keys', async () => {
        await kv.list({ limit: 5 });
        expect(lastBody().args).toEqual({ as: 'keys', limit: 5 });
    });

    it('list(optConfig) treats an appUuid object as optConfig shorthand', async () => {
        await kv.list({ appUuid: 'u' });
        expect(lastBody().args).toEqual({ as: 'keys', optConfig: { appUuid: 'u' }, ...SDK_PAGING_ARGS });
    });

    it('list({ appUuid, stream }) strips stream from the optConfig shorthand', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: { items: [] } });
        for await ( const page of kv.list({ appUuid: 'u', stream: true }) ) {
            expect(page).toEqual({ items: [] });
        }
        expect(lastBody().args).toEqual({ as: 'keys', optConfig: { appUuid: 'u' }, ...SDK_PAGING_ARGS });
    });
});

describe('kv.flush driver payloads', () => {
    it('flush() sends an empty args object', async () => {
        await kv.flush();
        const body = lastBody();
        expect(body.method).toBe('flush');
        expect(body.args).toEqual({});
    });

    it('flush(optConfig) wraps a bare optConfig', async () => {
        await kv.flush({ appUuid: 'u' });
        expect(lastBody().args).toEqual({ optConfig: { appUuid: 'u' } });
    });

    it('flush({ optConfig }) passes the object through', async () => {
        await kv.flush({ optConfig: { appUuid: 'u' } });
        expect(lastBody().args).toEqual({ optConfig: { appUuid: 'u' } });
    });
});

describe('module surface', () => {
    it('reads auth state live from the Puter instance', async () => {
        fakePuter.authToken = 'rotated-token';
        fakePuter.APIOrigin = 'https://api.rotated';
        await kv.set('k', 'v');
        expect(lastBody().auth_token).toBe('rotated-token');
        expect(FakeXHR.requests.at(-1).url).toBe('https://api.rotated/drivers/call');
    });
});

describe('optConfig.handle and onlyIfAbsent reach the driver', () => {
    const HANDLE = 'kvh-1';

    it('every single-key method forwards the handle in its optConfig', async () => {
        const calls = [
            ['get', () => kv.get('k', { handle: HANDLE }), { key: 'k' }],
            ['set', () => kv.set('k', 'v', { handle: HANDLE }), { key: 'k', value: 'v' }],
            ['del', () => kv.del('k', { handle: HANDLE }), { key: 'k' }],
            ['incr', () => kv.incr('k', 2, { handle: HANDLE }), { key: 'k', pathAndAmountMap: { '': 2 } }],
            ['decr', () => kv.decr('k', 2, { handle: HANDLE }), { key: 'k', pathAndAmountMap: { '': 2 } }],
            ['add', () => kv.add('k', 'x', { handle: HANDLE }), { key: 'k', pathAndValueMap: { '': 'x' } }],
            ['remove', () => kv.remove('k', 'a.b', { handle: HANDLE }), { key: 'k', paths: ['a.b'] }],
            ['update', () => kv.update('k', { a: 1 }, { handle: HANDLE }), { key: 'k', pathAndValueMap: { a: 1 } }],
            ['expire', () => kv.expire('k', 60, { handle: HANDLE }), { key: 'k', ttl: 60 }],
            ['expireAt', () => kv.expireAt('k', 99, { handle: HANDLE }), { key: 'k', timestamp: 99 }],
        ];
        for ( const [method, call, args] of calls ) {
            await call();
            const body = lastBody();
            expect(body.method).toBe(method);
            expect(body.args).toEqual({ ...args, optConfig: { handle: HANDLE } });
        }
    });

    it('the object forms carry it through', async () => {
        await kv.get({ key: 'k', optConfig: { handle: HANDLE } });
        expect(lastBody().args).toEqual({ key: 'k', optConfig: { handle: HANDLE } });
        await kv.set({ key: 'k', value: 'v', optConfig: { handle: HANDLE } });
        expect(lastBody().args).toEqual({ key: 'k', value: 'v', optConfig: { handle: HANDLE } });
        await kv.set([{ key: 'a', value: 1 }], { handle: HANDLE });
        expect(lastBody()).toMatchObject({ method: 'batchPut', args: { optConfig: { handle: HANDLE } } });
    });

    it('a { handle } object in the amount slot stays a path map', async () => {
        await kv.incr('k', { handle: 1 });
        expect(lastBody().args).toEqual({ key: 'k', pathAndAmountMap: { handle: 1 } });
        await kv.add('k', { handle: 'x' });
        expect(lastBody().args).toEqual({ key: 'k', pathAndValueMap: { handle: 'x' } });
    });

    it('set sends onlyIfAbsent and resolves to the driver\'s false', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: false });
        await expect(kv.set('k', 'v', { onlyIfAbsent: true })).resolves.toBe(false);
        expect(lastBody().args).toEqual({ key: 'k', value: 'v', optConfig: { onlyIfAbsent: true } });

        await kv.set({ key: 'k', value: 'v', optConfig: { onlyIfAbsent: true, handle: HANDLE } });
        expect(lastBody().args).toEqual({
            key: 'k',
            value: 'v',
            optConfig: { onlyIfAbsent: true, handle: HANDLE },
        });
    });
});

describe('kv.list with a handle', () => {
    const HANDLE = 'kvh-1';
    const pagedResponses = (body) =>
        body.args.cursor === null || body.args.cursor === undefined
            ? { success: true, result: { items: ['a'], cursor: 'c2' } }
            : { success: true, result: { items: ['b'] } };
    const sentArgs = () => FakeXHR.requests.map((xhr) => JSON.parse(xhr.requestBody).args);

    it('list(pattern, true, { handle }) sends it on every page', async () => {
        FakeXHR.respondWith = pagedResponses;
        await expect(kv.list('msg:*', true, { handle: HANDLE })).resolves.toEqual(['a', 'b']);
        expect(sentArgs()).toEqual([
            { pattern: 'msg:', optConfig: { handle: HANDLE }, limit: 1000, fetchUntilFull: true, cursor: null },
            { pattern: 'msg:', optConfig: { handle: HANDLE }, limit: 1000, fetchUntilFull: true, cursor: 'c2' },
        ]);
    });

    it('list({ optConfig: { handle } }) sends it on a single page', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: { items: [] } });
        await kv.list({ pattern: 'msg:*', reverse: true, limit: 2, cursor: 'c1', optConfig: { handle: HANDLE } });
        expect(lastBody().args).toEqual({
            as: 'keys',
            pattern: 'msg:',
            reverse: true,
            limit: 2,
            cursor: 'c1',
            optConfig: { handle: HANDLE },
        });
    });

    it('list({ stream: true, optConfig: { handle } }) sends it on every page', async () => {
        FakeXHR.respondWith = pagedResponses;
        for await ( const _page of kv.list({ stream: true, limit: 1, optConfig: { handle: HANDLE } }) ) {
            // drain
        }
        expect(sentArgs().map((args) => args.optConfig)).toEqual([{ handle: HANDLE }, { handle: HANDLE }]);
    });

    it('the legacy list({ pattern, handle }) form doubles as optConfig on every page', async () => {
        FakeXHR.respondWith = pagedResponses;
        await kv.list({ pattern: 'msg:*', handle: HANDLE });
        expect(sentArgs().map((args) => args.optConfig)).toEqual([
            { pattern: 'msg:*', handle: HANDLE },
            { pattern: 'msg:*', handle: HANDLE },
        ]);
    });

    it('the legacy list({ pattern, handle }) form leaves a handle that is not a string alone', async () => {
        FakeXHR.respondWith = () => ({ success: true, result: [] });
        for ( const handle of [{ id: 1 }, 7, null, undefined] ) {
            await kv.list({ pattern: 'msg:*', handle });
            expect(lastBody().args).not.toHaveProperty('optConfig');
        }
    });

    it('the legacy list({ handle, stream }) form strips stream from the optConfig', async () => {
        FakeXHR.respondWith = pagedResponses;
        for await ( const _page of kv.list({ handle: HANDLE, stream: true }) ) {
            // drain
        }
        expect(sentArgs().map((args) => args.optConfig)).toEqual([{ handle: HANDLE }, { handle: HANDLE }]);
    });
});

describe('kv sharing routes', () => {
    const lastRequest = () => FakeXHR.requests.at(-1);
    const SHARE = {
        handle: 'kvh-1',
        prefix: 'list:1:',
        access: 'read',
        appUid: null,
        holder: 'alice',
        label: null,
        createdAt: 1700000000,
    };

    beforeEach(() => {
        FakeXHR.contentType = 'application/json';
    });

    it('share(prefix, recipient) posts the share and resolves to it', async () => {
        FakeXHR.respondWith = () => SHARE;
        await expect(kv.share('list:1:', 'alice')).resolves.toEqual(SHARE);
        const xhr = lastRequest();
        expect(xhr.method).toBe('POST');
        expect(xhr.url).toBe('https://api.test/kv/shares');
        expect(xhr.requestHeaders.Authorization).toBe('Bearer test-token');
        expect(lastBody()).toEqual({ prefix: 'list:1:', recipient: 'alice' });
    });

    it('share(prefix, recipient, access) sends the level', async () => {
        FakeXHR.respondWith = () => SHARE;
        await kv.share('list:1:', { username: 'alice' }, 'write');
        expect(lastBody()).toEqual({ prefix: 'list:1:', recipient: { username: 'alice' }, access: 'write' });
    });

    it('share(options) sends appUuid as appUid, and a null label to clear it', async () => {
        FakeXHR.respondWith = () => SHARE;
        await kv.share({
            prefix: 'list:1:',
            recipient: { uid: 'user-uuid' },
            access: 'watch',
            label: null,
            appUuid: 'app-1',
        });
        expect(lastBody()).toEqual({
            prefix: 'list:1:',
            recipient: { uid: 'user-uuid' },
            access: 'watch',
            label: null,
            appUid: 'app-1',
        });
    });

    it('share refuses an email address without a request', async () => {
        await expect(kv.share('list:1:', 'alice@example.com')).rejects.toMatchObject({ code: 'invalid_recipient' });
        await expect(kv.share({ prefix: 'list:1:', recipient: { username: 'a@b.c' } }))
            .rejects.toMatchObject({ code: 'invalid_recipient' });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    it('share(prefix, recipients) posts every recipient and resolves to the items', async () => {
        const items = [
            { recipient: 'alice', ...SHARE },
            { recipient: 'nobody', error: { message: 'user_does_not_exist', code: 'subject_does_not_exist' } },
        ];
        FakeXHR.respondWith = () => ({ items });
        await expect(kv.share('list:1:', ['alice', 'nobody'], 'write')).resolves.toEqual(items);
        expect(lastBody()).toEqual({ prefix: 'list:1:', recipients: ['alice', 'nobody'], access: 'write' });
    });

    it('share({ recipients }) leaves each recipient for the server to check', async () => {
        FakeXHR.respondWith = () => ({ items: [] });
        await kv.share({ prefix: 'list:1:', recipients: ['a@b.c', { uid: 'u-1' }], label: 'Team' });
        expect(lastBody()).toEqual({
            prefix: 'list:1:',
            recipients: ['a@b.c', { uid: 'u-1' }],
            label: 'Team',
        });
    });

    it('share passes the server\'s { message, code } through', async () => {
        FakeXHR.status = 403;
        FakeXHR.respondWith = () => ({ message: 'Not accepting shares', code: 'recipient_not_accepting_shares' });
        await expect(kv.share('list:1:', 'alice')).rejects.toMatchObject({
            message: 'Not accepting shares',
            code: 'recipient_not_accepting_shares',
        });
    });

    it('unshare(handle) deletes the share by its handle', async () => {
        FakeXHR.respondWith = () => ({ handle: 'kvh-1', revokedAt: 1700000001 });
        await expect(kv.unshare('kvh-1')).resolves.toEqual({ handle: 'kvh-1', revokedAt: 1700000001 });
        expect(lastRequest().method).toBe('DELETE');
        expect(lastRequest().url).toBe('https://api.test/kv/shares/kvh-1');
    });

    it('unshare without a handle rejects without a request', async () => {
        await expect(kv.unshare('')).rejects.toMatchObject({ code: 'invalid_request' });
        await expect(kv.unshare(undefined)).rejects.toMatchObject({ code: 'invalid_request' });
        expect(FakeXHR.requests).toHaveLength(0);
    });

    it('listShared() reads the holder listing', async () => {
        const page = { items: [{ handle: 'kvh-1', access: 'read', appUid: null, label: null, createdAt: 1 }] };
        FakeXHR.respondWith = () => page;
        await expect(kv.listShared()).resolves.toEqual(page);
        expect(lastRequest().method).toBe('GET');
        expect(lastRequest().url).toBe('https://api.test/kv/shares/with-me');
    });

    it('listSharedByMe(options) sends the page options', async () => {
        FakeXHR.respondWith = () => ({ items: [], total: 0 });
        await kv.listSharedByMe({ limit: 5, cursor: 'c1', includeTotal: true });
        expect(lastRequest().url).toBe('https://api.test/kv/shares?limit=5&cursor=c1&includeTotal=true');
        await kv.listSharedByMe({ includeTotal: false });
        expect(lastRequest().url).toBe('https://api.test/kv/shares');
    });

    it('the share listings send appUid and state, with null as the app-less store', async () => {
        FakeXHR.respondWith = () => ({ items: [] });
        await kv.listSharedByMe({ appUid: 'app-1', state: 'live' });
        expect(lastRequest().url).toBe('https://api.test/kv/shares?appUid=app-1&state=live');
        await kv.listShared({ appUid: null });
        expect(lastRequest().url).toBe('https://api.test/kv/shares/with-me?appUid=null');
    });

    it('the sharing methods keep working when destructured', async () => {
        FakeXHR.respondWith = () => ({ items: [] });
        const { listShared } = kv;
        await listShared();
        expect(lastRequest().url).toBe('https://api.test/kv/shares/with-me');
    });
});
