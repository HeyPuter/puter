import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockFetchUrl = vi.fn();
vi.mock('../../lib/networkUtils.js', async (importOriginal) => ({
    ...await importOriginal(),
    fetchUrl: (...args) => mockFetchUrl(...args),
}));

const { TeamsModule } = await import('./index.js');
const {
    FLUSH_DELAY_MS, MAX_BATCH_BYTES, MAX_BATCH_EVENTS, MAX_WAITING, RETRY_DELAY_MS,
} = await import('./lib/activityQueue.js');

const URL = 'https://api.test/teams/t-1/activity/events';
const LEGACY_URL = 'https://api.test/teams/audit/events';
const OK = { status: 200, body: { recorded: true } };

const reply = ({ status, body }) => ({ status, json: async () => body });
const numbered = (count, from = 0) =>
    Array.from({ length: count }, (_, i) => ({ action: 'board.opened', target: { type: 'board', id: `${from + i}` } }));

/** The events of each request a mock received, as sent. */
const sentBy = (mock) => mock.mock.calls.map(([, options]) => JSON.parse(options.body).events);
/** The same without the ids they were given. */
const eventsOf = (mock) => sentBy(mock).map(events => events.map(({ id: _id, ...event }) => event));

const makePuter = (env) => {
    const listeners = new Set();
    return {
        env,
        APIOrigin: 'https://api.test',
        authToken: 'token-a',
        onAuthStateChanged: (listener) => listeners.add(listener),
        signInAs (token) {
            this.authToken = token;
            for ( const listener of listeners ) listener();
        },
    };
};

beforeEach(() => {
    mockFetchUrl.mockReset();
    mockFetchUrl.mockImplementation(async () => reply(OK));
});

describe('reportActivity in a page', () => {
    let puter;
    let teams;
    let page;
    const fetch = vi.fn();
    /** Lets the requests in flight settle without firing a timer. */
    const settle = () => vi.advanceTimersByTimeAsync(0);
    const hide = () => {
        page.visibilityState = 'hidden';
        page.dispatchEvent(new Event('visibilitychange'));
    };

    beforeEach(() => {
        vi.useFakeTimers();
        fetch.mockReset();
        fetch.mockImplementation(async () => reply(OK));
        page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
        const target = new EventTarget();
        vi.stubGlobal('fetch', fetch);
        vi.stubGlobal('document', page);
        vi.stubGlobal('addEventListener', target.addEventListener.bind(target));
        vi.stubGlobal('dispatchEvent', target.dispatchEvent.bind(target));
        puter = makePuter('app');
        teams = new TeamsModule(puter);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it('sends what was reported together, after the delay', async () => {
        await teams.reportActivity('t-1', {
            action: 'board.opened',
            target: { type: 'board', id: 'b-1', owner: 'ignored' },
            details: { via: 'link' },
            username: 'ignored',
        });
        await teams.reportActivity('t-1', [{ action: 'board.closed' }]);
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS - 1);
        expect(fetch).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(fetch).toHaveBeenCalledTimes(1);
        const [url, options] = fetch.mock.calls[0];
        expect(url).toBe(URL);
        expect(options).toMatchObject({
            method: 'POST',
            keepalive: true,
            headers: { Authorization: 'Bearer token-a' },
        });
        expect(eventsOf(fetch)).toEqual([[
            { action: 'board.opened', target: { type: 'board', id: 'b-1' }, details: { via: 'link' } },
            { action: 'board.closed' },
        ]]);

        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS * 3);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('sends what happened, not what the caller changed later', async () => {
        const details = { count: 1 };
        await teams.reportActivity('t-1', { action: 'board.opened', details });
        details.count = 2;
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        expect(eventsOf(fetch)[0][0].details).toEqual({ count: 1 });
    });

    it('sends at once when a request is full', async () => {
        await teams.reportActivity('t-1', numbered(MAX_BATCH_EVENTS - 1));
        await settle();
        expect(fetch).not.toHaveBeenCalled();
        await teams.reportActivity('t-1', numbered(3, MAX_BATCH_EVENTS - 1));
        await settle();
        expect(eventsOf(fetch).map(batch => batch.length)).toEqual([MAX_BATCH_EVENTS, 2]);
        expect(eventsOf(fetch).flat()).toEqual(numbered(MAX_BATCH_EVENTS + 2));
    });

    it.each([
        ['hidden', () => hide()],
        ['closed', () => globalThis.dispatchEvent(new Event('pagehide'))],
    ])('sends at once when the page is %s', async (_how, leave) => {
        await teams.reportActivity('t-1', { action: 'board.opened' });
        leave();
        // Before the handler returns, or a closing page never sends it.
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch.mock.calls[0][1].keepalive).toBe(true);
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('keeps every request under the keepalive limit', async () => {
        const large = numbered(40).map(event => ({ ...event, details: { text: 'é'.repeat(1900) } }));
        await teams.reportActivity('t-1', large);
        hide();
        await settle();
        expect(fetch.mock.calls.length).toBeGreaterThan(1);
        for ( const [, options] of fetch.mock.calls ) {
            expect(new TextEncoder().encode(options.body).length).toBeLessThan(MAX_BATCH_BYTES + 100);
        }
        expect(eventsOf(fetch).flat()).toHaveLength(40);
    });

    it.each([
        ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
        ['a server error', async () => reply({ status: 503 })],
        ['a rate limit', async () => reply({ status: 429, body: { code: 'too_many_requests' } })],
    ])('tries once more after %s, then drops it', async (_what, fail) => {
        fetch.mockImplementation(fail);
        mockFetchUrl.mockImplementation(fail);
        await expect(teams.reportActivity('t-1', { action: 'board.opened' })).resolves.toBeUndefined();
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(mockFetchUrl).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
        expect(mockFetchUrl).toHaveBeenCalledTimes(1);
        expect(mockFetchUrl.mock.calls[0][1]).toMatchObject({
            authToken: 'token-a',
            interactiveReauth: false,
            retry: false,
        });
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS * 3);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(mockFetchUrl).toHaveBeenCalledTimes(1);
    });

    it('gives each event an id that its retry repeats', async () => {
        fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        await teams.reportActivity('t-1', numbered(2));
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS + RETRY_DELAY_MS);
        const [[first, second]] = sentBy(fetch);
        expect(first.id).toMatch(/^[0-9a-f-]{36}$/);
        expect(second.id).not.toBe(first.id);
        expect(sentBy(mockFetchUrl)).toEqual([[first, second]]);
    });

    it('sends a batch waiting for its retry when the page closes', async () => {
        fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        await teams.reportActivity('t-1', { action: 'board.opened' });
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        hide();
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(fetch.mock.calls[1][1].keepalive).toBe(true);
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        expect(mockFetchUrl).not.toHaveBeenCalled();
    });

    it('does not retry a request the server refused', async () => {
        fetch.mockImplementation(async () => reply({ status: 400, body: { code: 'bad_request' } }));
        await teams.reportActivity('t-1', { action: 'board.opened' });
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS * 3);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(mockFetchUrl).not.toHaveBeenCalled();
    });

    it('keeps only the newest events while requests fail', async () => {
        let fail;
        fetch.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
        await teams.reportActivity('t-1', numbered(MAX_BATCH_EVENTS));
        await teams.reportActivity('t-1', numbered(MAX_WAITING + 10, 1000));
        // One request at a time, however many are waiting.
        expect(fetch).toHaveBeenCalledTimes(1);
        fail(new TypeError('Failed to fetch'));
        await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
        const sent = eventsOf(fetch).slice(1).flat();
        expect(sent).toHaveLength(MAX_WAITING);
        expect(sent.at(-1).target.id).toBe(`${1000 + MAX_WAITING + 9}`);
    });

    it('stops for good once the app is refused', async () => {
        fetch.mockImplementation(async () => reply({ status: 403, body: { code: 'audit_app_not_allowed' } }));
        await teams.reportActivity('t-1', numbered(MAX_BATCH_EVENTS + 5));
        await settle();
        expect(fetch).toHaveBeenCalledTimes(1);
        await teams.reportActivity('t-1', { action: 'board.opened' });
        puter.signInAs('token-b');
        await teams.reportActivity('t-1', { action: 'board.opened' });
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS * 3);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('keeps reporting after a refusal that is about the account', async () => {
        fetch.mockImplementationOnce(async () => reply({ status: 403, body: { code: 'account_is_not_verified' } }));
        await teams.reportActivity('t-1', { action: 'board.opened' });
        puter.signInAs('token-b');
        await teams.reportActivity('t-1', { action: 'board.closed' });
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        expect(eventsOf(fetch)).toEqual([[{ action: 'board.opened' }], [{ action: 'board.closed' }]]);
    });

    it('checks details as they are sent', async () => {
        let calls = 0;
        const details = { toJSON: () => ({ text: 'x'.repeat(calls++ === 0 ? 10 : 70_000) }) };
        await teams.reportActivity('t-1', { action: 'board.opened', details });
        hide();
        expect(eventsOf(fetch)[0][0].details).toEqual({ text: 'x'.repeat(10) });
    });

    it('stops for an account in no team, until another signs in', async () => {
        fetch.mockImplementationOnce(async () => reply({ status: 200, body: { recorded: false } }));
        await teams.reportActivity('t-1', numbered(MAX_BATCH_EVENTS + 5));
        await settle();
        await teams.reportActivity('t-1', { action: 'board.opened' });
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS * 3);
        expect(fetch).toHaveBeenCalledTimes(1);

        puter.signInAs('token-b');
        await teams.reportActivity('t-1', { action: 'board.closed' });
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(fetch.mock.calls[1][1].headers.Authorization).toBe('Bearer token-b');
    });

    it('sends each event under the account it happened in', async () => {
        await teams.reportActivity('t-1', { action: 'board.opened' });
        puter.signInAs('token-b');
        // At once, while the token that is leaving still works.
        expect(fetch).toHaveBeenCalledTimes(1);
        await teams.reportActivity('t-1', { action: 'board.closed' });
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        expect(fetch.mock.calls.map(([, o]) => [o.headers.Authorization, JSON.parse(o.body).events[0].action])).toEqual([
            ['Bearer token-a', 'board.opened'],
            ['Bearer token-b', 'board.closed'],
        ]);
    });

    it('retries under the account it happened in after a switch', async () => {
        fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        await teams.reportActivity('t-1', { action: 'board.opened' });
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        puter.signInAs('token-b');
        await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
        expect(mockFetchUrl).toHaveBeenCalledTimes(1);
        expect(mockFetchUrl.mock.calls[0][1].authToken).toBe('token-a');
    });

    it('drops what happens while nobody is signed in', async () => {
        puter.authToken = null;
        await teams.reportActivity('t-1', { action: 'board.opened' });
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        expect(fetch).not.toHaveBeenCalled();
    });

    it.each([
        ['nothing', undefined],
        ['a spaced action', { action: 'board opened' }],
        ['a long action', { action: 'a'.repeat(65) }],
        ['a text target', { action: 'a', target: 'b-1' }],
        ['a target without a type', { action: 'a', target: { id: 'b-1' } }],
        ['a numeric target id', { action: 'a', target: { type: 'board', id: 1 } }],
        ['a long target name', { action: 'a', target: { type: 'board', name: 'n'.repeat(513) } }],
        ['a list of details', { action: 'a', details: [1] }],
        ['details that are sent as text', { action: 'a', details: new Date() }],
        ['details over 4096 bytes', { action: 'a', details: { text: 'é'.repeat(2048) } }],
        ['details that are not JSON', { action: 'a', details: { big: 1n } }],
    ])('refuses %s without queueing the rest', async (_what, event) => {
        await expect(teams.reportActivity('t-1', [{ action: 'board.opened' }, event]))
            .rejects.toMatchObject({ code: 'invalid_request' });
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        expect(fetch).not.toHaveBeenCalled();
    });

    it('sends each team`s events in requests of their own', async () => {
        await teams.reportActivity('t-1', { action: 'board.opened' });
        await teams.reportActivity('t-2', { action: 'board.closed' });
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        expect(fetch.mock.calls.map(([url]) => url)).toEqual([URL, 'https://api.test/teams/t-2/activity/events']);
        expect(eventsOf(fetch)).toEqual([[{ action: 'board.opened' }], [{ action: 'board.closed' }]]);
    });

    it('keeps reporting to a team after another said it records nothing', async () => {
        fetch.mockImplementationOnce(async () => reply({ status: 200, body: { recorded: false } }));
        await teams.reportActivity('t-2', { action: 'board.opened' });
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        await teams.reportActivity('t-2', { action: 'board.opened' });
        await teams.reportActivity('t-1', { action: 'board.closed' });
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        expect(fetch.mock.calls.map(([url]) => url)).toEqual(['https://api.test/teams/t-2/activity/events', URL]);
    });

    it('sends the one-argument form to the older route', async () => {
        await teams.reportActivity({ action: 'board.opened' });
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        expect(fetch.mock.calls[0][0]).toBe(LEGACY_URL);
        expect(eventsOf(fetch)).toEqual([[{ action: 'board.opened' }]]);
    });

    it('refuses a blank team or no events without queueing', async () => {
        await expect(teams.reportActivity('', { action: 'a' })).rejects.toMatchObject({ code: 'invalid_request' });
        await expect(teams.reportActivity('t-1')).rejects.toMatchObject({ code: 'invalid_request' });
        await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        expect(fetch).not.toHaveBeenCalled();
    });
});

describe.each(['service-worker', 'web-worker', 'nodejs'])('reportActivity in %s', (env) => {
    let teams;

    beforeEach(() => {
        teams = new TeamsModule(makePuter(env));
    });

    it('sends at once, sets no timer and resolves when sent', async () => {
        const setTimer = vi.spyOn(globalThis, 'setTimeout');
        try {
            let respond;
            mockFetchUrl.mockImplementation(() => new Promise((resolve) => { respond = resolve; }));
            let done = false;
            const sending = teams.reportActivity('t-1', { action: 'board.opened' }).then(() => { done = true; });
            expect(mockFetchUrl).toHaveBeenCalledTimes(1);
            expect(mockFetchUrl.mock.calls[0][0]).toBe(URL);
            expect(mockFetchUrl.mock.calls[0][1]).toMatchObject({ authToken: 'token-a', interactiveReauth: false });
            await Promise.resolve();
            expect(done).toBe(false);
            respond(reply(OK));
            await sending;
            expect(setTimer).not.toHaveBeenCalled();
        } finally {
            setTimer.mockRestore();
        }
    });

    it('splits a long list, and stops when the account is in no team', async () => {
        await teams.reportActivity('t-1', numbered(MAX_BATCH_EVENTS + 1));
        expect(eventsOf(mockFetchUrl).map(batch => batch.length)).toEqual([MAX_BATCH_EVENTS, 1]);

        mockFetchUrl.mockClear();
        mockFetchUrl.mockImplementation(async () => reply({ status: 200, body: { recorded: false } }));
        await teams.reportActivity('t-1', numbered(MAX_BATCH_EVENTS + 1));
        expect(mockFetchUrl).toHaveBeenCalledTimes(1);
    });

    it('sends the one-argument form to the older route', async () => {
        await teams.reportActivity({ action: 'a' });
        expect(mockFetchUrl.mock.calls[0][0]).toBe(LEGACY_URL);
    });

    it('tries once more, then rejects', async () => {
        mockFetchUrl.mockImplementationOnce(async () => reply({ status: 503 }));
        await expect(teams.reportActivity('t-1', { action: 'a' })).resolves.toBeUndefined();
        expect(mockFetchUrl).toHaveBeenCalledTimes(2);

        mockFetchUrl.mockClear();
        mockFetchUrl.mockRejectedValue(new TypeError('Failed to fetch'));
        await expect(teams.reportActivity('t-1', { action: 'a' })).rejects.toThrow('Failed to fetch');
        expect(mockFetchUrl).toHaveBeenCalledTimes(2);

        mockFetchUrl.mockClear();
        mockFetchUrl.mockImplementation(async () =>
            reply({ status: 403, body: { message: 'no', code: 'audit_app_not_allowed' } }));
        await expect(teams.reportActivity('t-1', { action: 'a' })).rejects.toMatchObject({ code: 'audit_app_not_allowed' });
        expect(mockFetchUrl).toHaveBeenCalledTimes(1);
    });
});
