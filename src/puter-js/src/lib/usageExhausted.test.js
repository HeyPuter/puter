import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What the prompt shows is upgradePrompt's business; here only whether and
// when it is asked for.
vi.mock('./upgradePrompt.js', () => ({ promptUsageExhausted: vi.fn() }));

const KEY = 'puter.usageExhausted.promptedAt';
const MINUTE = 60_000;
const API = 'https://api.example';
const NOW = Date.UTC(2030, 0, 1);

/** A completed request whose response carries `headers`. */
const response = (headers = 'content-type: application/json\r\nx-puter-usage: exhausted\r\n', status = 200) => ({
    status,
    getAllResponseHeaders: () => headers,
});

/** Session storage backed by a map, as a browser tab has. */
const memoryStorage = () => {
    const items = new Map();
    return {
        items,
        getItem: (key) => (items.has(key) ? items.get(key) : null),
        setItem: (key, value) => {
            items.set(key, String(value));
        },
    };
};

// The throttle lives in module state, so each test gets a fresh module.
let usage;
let promptUsageExhausted;
beforeEach(async () => {
    vi.resetModules();
    usage = await import('./usageExhausted.js');
    ({ promptUsageExhausted } = await import('./upgradePrompt.js'));
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
});

describe('carriesUsageExhausted', () => {
    it.each([
        ['the stamp among other headers', 'content-type: text/plain\r\nx-puter-usage: exhausted\r\n'],
        ['a differently cased name and value', 'X-Puter-Usage:  Exhausted'],
        ['the stamp folded with another value', 'x-puter-usage: something, exhausted'],
        ['bare newlines', 'a: b\nx-puter-usage: exhausted\nc: d'],
    ])('finds %s', (_label, headers) => {
        expect(usage.carriesUsageExhausted(response(headers))).toBe(true);
    });

    it.each([
        ['no stamp', 'content-type: application/json\r\n'],
        ['another value', 'x-puter-usage: ok'],
        ['the value under another header', 'x-other: exhausted'],
        ['a header whose name only starts the same', 'x-puter-usage-extra: exhausted'],
        ['no headers at all', ''],
    ])('finds nothing in %s', (_label, headers) => {
        expect(usage.carriesUsageExhausted(response(headers))).toBe(false);
    });

    it('reads nothing from a request that has no header list', () => {
        expect(usage.carriesUsageExhausted({})).toBe(false);
        expect(usage.carriesUsageExhausted({ getAllResponseHeaders: () => null })).toBe(false);
        expect(usage.carriesUsageExhausted(undefined)).toBe(false);
    });
});

describe('claimUsagePrompt', () => {
    it('allows one prompt per 5 minutes', () => {
        expect(usage.claimUsagePrompt(NOW)).toBe(true);
        expect(usage.claimUsagePrompt(NOW)).toBe(false);
        expect(usage.claimUsagePrompt(NOW + 5 * MINUTE - 1)).toBe(false);
        expect(usage.claimUsagePrompt(NOW + 5 * MINUTE)).toBe(true);
    });

    it('remembers the prompt for the tab, across page loads', async () => {
        const storage = memoryStorage();
        vi.stubGlobal('sessionStorage', storage);
        expect(usage.claimUsagePrompt(NOW)).toBe(true);
        expect(storage.items.get(KEY)).toBe(String(NOW));

        vi.resetModules();
        const reloaded = await import('./usageExhausted.js');
        expect(reloaded.claimUsagePrompt(NOW + MINUTE)).toBe(false);
        expect(reloaded.claimUsagePrompt(NOW + 5 * MINUTE)).toBe(true);
    });

    it.each([
        ['in the future', String(NOW + MINUTE)],
        ['not a number', 'yesterday'],
        ['empty', ''],
    ])('counts a stored time that is %s as expired', (_label, stored) => {
        const storage = memoryStorage();
        storage.items.set(KEY, stored);
        vi.stubGlobal('sessionStorage', storage);
        expect(usage.claimUsagePrompt(NOW)).toBe(true);
        expect(storage.items.get(KEY)).toBe(String(NOW));
    });

    it('still throttles where session storage refuses access', () => {
        // A sandboxed frame throws on the property itself.
        Object.defineProperty(globalThis, 'sessionStorage', {
            configurable: true,
            get () {
                throw new DOMException('denied', 'SecurityError');
            },
        });
        try {
            expect(usage.claimUsagePrompt(NOW)).toBe(true);
            expect(usage.claimUsagePrompt(NOW + MINUTE)).toBe(false);
        } finally {
            delete globalThis.sessionStorage;
        }
    });

    it('still throttles when writing to session storage fails', () => {
        vi.stubGlobal('sessionStorage', {
            getItem: () => null,
            setItem: () => {
                throw new DOMException('full', 'QuotaExceededError');
            },
        });
        expect(usage.claimUsagePrompt(NOW)).toBe(true);
        expect(usage.claimUsagePrompt(NOW + MINUTE)).toBe(false);
    });
});

describe('noteUsageExhausted', () => {
    const sdk = (env, extra = {}) => ({ env, APIOrigin: API, ...extra });

    beforeEach(() => {
        vi.useFakeTimers({ now: NOW });
        vi.stubGlobal('window', globalThis);
    });

    it.each(['web', 'app', 'gui'])('prompts in the %s environment, after the response is handled', (env) => {
        const puter = sdk(env);
        usage.noteUsageExhausted(response(), `${API}/drivers/call`, puter);
        expect(promptUsageExhausted).not.toHaveBeenCalled();
        vi.runAllTimers();
        expect(promptUsageExhausted).toHaveBeenCalledWith(puter);
    });

    it('prompts once for many stamped responses landing together, and again after 5 minutes', () => {
        const puter = sdk('web');
        for ( let i = 0; i < 5; i++ ) usage.noteUsageExhausted(response(), `${API}/read?file=${i}`, puter);
        vi.runAllTimers();
        expect(promptUsageExhausted).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(5 * MINUTE);
        usage.noteUsageExhausted(response(), `${API}/read?file=a`, puter);
        vi.runAllTimers();
        expect(promptUsageExhausted).toHaveBeenCalledTimes(2);
    });

    it('prompts through the global instance when not handed one', () => {
        vi.stubGlobal('puter', sdk('app'));
        usage.noteUsageExhausted(response(), `${API}/drivers/call`);
        vi.runAllTimers();
        expect(promptUsageExhausted).toHaveBeenCalledWith(globalThis.puter);
    });

    it.each(['nodejs', 'web-worker', 'service-worker', undefined])(
        'does nothing in the %s environment',
        (env) => {
            usage.noteUsageExhausted(response(), `${API}/drivers/call`, sdk(env));
            vi.runAllTimers();
            expect(promptUsageExhausted).not.toHaveBeenCalled();
        },
    );

    it('does nothing without an SDK instance', () => {
        usage.noteUsageExhausted(response(), `${API}/drivers/call`);
        vi.runAllTimers();
        expect(promptUsageExhausted).not.toHaveBeenCalled();
    });

    it('does nothing in a runtime without a page', () => {
        vi.unstubAllGlobals();
        usage.noteUsageExhausted(response(), `${API}/drivers/call`, sdk('web'));
        vi.runAllTimers();
        expect(promptUsageExhausted).not.toHaveBeenCalled();
    });

    it('does nothing for a response without the stamp', () => {
        usage.noteUsageExhausted(response('content-type: application/json'), `${API}/drivers/call`, sdk('web'));
        vi.runAllTimers();
        expect(promptUsageExhausted).not.toHaveBeenCalled();
    });

    it.each([
        ['another origin', 'https://elsewhere.example/drivers/call'],
        ['a host that only starts like the API', 'https://api.example.evil.test/drivers/call'],
        ['a URL that does not parse', 'not a url'],
    ])('ignores a stamp from %s', (_label, url) => {
        usage.noteUsageExhausted(response(), url, sdk('web'));
        vi.runAllTimers();
        expect(promptUsageExhausted).not.toHaveBeenCalled();
    });

    it.each([429, 404, 500])('ignores a stamp on a %s response', (status) => {
        usage.noteUsageExhausted(response(undefined, status), `${API}/fs/read`, sdk('web'));
        vi.runAllTimers();
        expect(promptUsageExhausted).not.toHaveBeenCalled();
    });

    it('prompts for a partial read', () => {
        usage.noteUsageExhausted(response(undefined, 206), `${API}/fs/read`, sdk('web'));
        vi.runAllTimers();
        expect(promptUsageExhausted).toHaveBeenCalledTimes(1);
    });

    it('leaves session storage alone until after the response is handled', () => {
        const storage = memoryStorage();
        const getItem = vi.spyOn(storage, 'getItem');
        const setItem = vi.spyOn(storage, 'setItem');
        vi.stubGlobal('sessionStorage', storage);
        usage.noteUsageExhausted(response(), `${API}/drivers/call`, sdk('web'));
        expect(getItem).not.toHaveBeenCalled();
        expect(setItem).not.toHaveBeenCalled();
        vi.runAllTimers();
        expect(setItem).toHaveBeenCalledWith(KEY, String(NOW));
    });

    it('ignores a stamp from a server the API redirected to', () => {
        const redirected = { ...response(), responseURL: 'https://elsewhere.example/file' };
        usage.noteUsageExhausted(redirected, `${API}/fs/read`, sdk('web'));
        vi.runAllTimers();
        expect(promptUsageExhausted).not.toHaveBeenCalled();
    });

    it('schedules one check for a burst, and none during the cooldown', () => {
        const storage = memoryStorage();
        const getItem = vi.spyOn(storage, 'getItem');
        vi.stubGlobal('sessionStorage', storage);
        const puter = sdk('web');
        for ( let i = 0; i < 50; i++ ) usage.noteUsageExhausted(response(), `${API}/drivers/call`, puter);
        expect(vi.getTimerCount()).toBe(1);
        vi.runAllTimers();
        expect(getItem).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(MINUTE);
        usage.noteUsageExhausted(response(), `${API}/drivers/call`, puter);
        expect(vi.getTimerCount()).toBe(0);
        expect(getItem).toHaveBeenCalledTimes(1);
        expect(promptUsageExhausted).toHaveBeenCalledTimes(1);
    });

    it('ignores a stamp when the instance has no API origin', () => {
        usage.noteUsageExhausted(response(), `${API}/drivers/call`, { env: 'web' });
        vi.runAllTimers();
        expect(promptUsageExhausted).not.toHaveBeenCalled();
    });

    it('never throws, whether the headers or the prompt fail', () => {
        const unreadable = { getAllResponseHeaders: () => {
            throw new Error('headers gone');
        } };
        expect(() => usage.noteUsageExhausted(unreadable, `${API}/drivers/call`, sdk('web'))).not.toThrow();

        promptUsageExhausted.mockImplementationOnce(() => {
            throw new Error('no dialog');
        });
        expect(() => usage.noteUsageExhausted(response(), `${API}/drivers/call`, sdk('web'))).not.toThrow();
        expect(() => vi.runAllTimers()).not.toThrow();
        expect(promptUsageExhausted).toHaveBeenCalledTimes(1);
    });
});
