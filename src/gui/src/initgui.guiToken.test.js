// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://puter.test/"}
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

// A signed-in dashboard boot with the real SDK (env `gui`), globals.js,
// helpers.js and initgui.js; fetch, XHR and sockets are answered locally and
// every request is recorded in order.
import { Blob as NodeBlob } from 'node:buffer';
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import jQuery from './lib/jquery-3.6.1/jquery-3.6.1.min.js';
import { tokenClaimsDigest } from './helpers/guiToken.js';

// Each boot loads the SDK and the GUI's modules afresh.
vi.setConfig({ testTimeout: 30_000 });

const { sockets, dashboard } = vi.hoisted(() => ({ sockets: [], dashboard: { calls: [] } }));

vi.mock('socket.io-client', () => ({
    io: (origin, opts) => {
        const s = {
            origin,
            token: opts?.auth?.auth_token,
            active: true,
            on () {},
            off () {},
            emit () {},
            disconnect () {
                s.active = false;
            },
        };
        sockets.push(s);
        return s;
    },
}));
vi.mock('../../puter-js/src/lib/polyfills/localStorage.js', () => ({ default: {} }));
vi.mock('../../puter-js/src/lib/polyfills/xhrshim.js', () => ({ default: class {} }));
vi.mock('./UI/Dashboard/UIDashboard.js', () => ({
    default: vi.fn(async () => {
        dashboard.calls.push(dashboard.onRender?.());
        return null;
    }),
}));
vi.mock('./UI/Dashboard/TabApps.js', () => ({ default: {} }));
vi.mock('./UI/UIDesktop.js', () => ({ default: vi.fn(async () => null) }));
vi.mock('./UI/UIAlert.js', () => ({ default: vi.fn(async () => undefined) }));
vi.mock('./UI/UIWindowAuthMe.js', () => ({ default: vi.fn(async () => false) }));
vi.mock('./UI/UIItem.js', () => ({ default: vi.fn() }));
vi.mock('./UI/UIWindow.js', () => ({ default: vi.fn(async () => null) }));
vi.mock('./UI/UIWindowProgress.js', () => ({ default: vi.fn() }));
vi.mock('./UI/UIWindowSaveAccount.js', () => ({ default: vi.fn() }));
vi.mock('./UI/Auth/UIAuthConfirmOpener.js', () => ({ default: vi.fn(async () => false) }));
vi.mock('./UI/Auth/UIAuthLogin.js', () => ({ default: vi.fn(async () => false) }));
vi.mock('./UI/Auth/UIAuthSignup.js', () => ({ default: vi.fn(async () => false) }));
vi.mock('./UI/Auth/UIAuthAccountPicker.js', () => ({ default: vi.fn(async () => true) }));
vi.mock('./helpers/updateUsernameInGui.js', () => ({ default: vi.fn() }));

const GUI = 'https://puter.test';
const API = 'https://api.puter.test';
const USER = { uuid: '5d4adce0-a381-4982-9c02-6e2540026238', username: 'alice', email: 'a@x.test', email_confirmed: true, is_temp: false };
const OTHER = 'a1b2c3d4-0000-4000-8000-00000000beef';
const SESSION = '6f1e2d3c-0000-4000-8000-000000000001';

const b64 = (hex) => Buffer.from(hex.replace(/-/g, ''), 'hex').toString('base64');
const b64url = (v) => Buffer.from(v).toString('base64url');
let iat = 1_800_000_000;
/** A GUI token as the server signs it: a fresh `iat`, so a new string per call. */
const guiToken = ({ session = SESSION, user = USER.uuid } = {}) => `${b64url('{"alg":"HS256","typ":"JWT","kid":"v2"}')}.${b64url(JSON.stringify({
    t: 'gui', v: '2', u: b64(session), su: b64(session), uu: b64(user), ai: b64(user), iat: ++iat,
}))}.sig${iat}`;

const STORED = guiToken();
const DESKTOP = '/alice/Desktop';
const LAST_VALID_TS = 'last_valid_ts';

let requests;
// [path, token] of each fetch, in order.
let sentTokens = [];
let routes;

// Each test loads the page's modules afresh into the same window.
const defineElement = customElements.define.bind(customElements);
customElements.define = (name, ...rest) => {
    if ( ! customElements.get(name) ) defineElement(name, ...rest);
};

const record = (method, url) => {
    const u = new URL(url, GUI);
    requests.push(`${method.toUpperCase()} ${u.origin === GUI ? 'gui' : 'api'}${u.pathname}`);
    return u;
};
const answer = (u) => (routes[u.pathname] ?? (() => [200, {}]))();

class RecordingXHR {
    _l = {};
    status = 200;
    readyState = 0;
    responseType = '';
    upload = { addEventListener () {} };
    open (method, url) {
        this._u = record(method, url);
    }
    setRequestHeader () {}
    addEventListener (t, f) {
        (this._l[t] ??= []).push(f);
    }
    getResponseHeader (n) {
        return n.toLowerCase() === 'content-type' ? 'application/json' : null;
    }
    getAllResponseHeaders () {
        return 'content-type: application/json\r\n';
    }
    abort () {}
    send () {
        const [status, body, delay = 1] = answer(this._u);
        setTimeout(() => {
            this.status = status;
            this.responseText = body === null ? '' : JSON.stringify(body);
            this.response = this.responseType === 'blob'
                ? new NodeBlob([this.responseText], { type: 'application/json' })
                : this.responseText;
            this.readyState = 4;
            if ( this._u.pathname === '/cache/last-change-timestamp' ) dashboard.timestampAnswered = true;
            for ( const f of this._l.readystatechange ?? [] ) f.call(this);
            for ( const f of this._l.load ?? [] ) f.call(this, { target: this });
            // jQuery listens here.
            this.onload?.();
        }, delay);
    }
}

const recordingFetch = async (input, init = {}) => {
    const u = record(init.method ?? 'GET', input.url ?? input);
    sentTokens.push([u.pathname, init.headers?.Authorization?.replace('Bearer ', '')]);
    const [status, body, delay = 1] = answer(u);
    await new Promise((r) => setTimeout(r, delay));
    return new Response(body === null ? null : JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    });
};

const settle = async () => {
    for ( let i = 0; i < 80; i++ ) await new Promise((r) => setTimeout(r, 2));
};

const count = (entry) => requests.filter((r) => r === entry).length;
const apiSockets = () => sockets.filter((s) => s.origin === API);

/**
 * Loads the page and runs `initgui` the way a signed-in dashboard visit does.
 * `navigation` is the page's Navigation Timing entry; `guiParams` what the
 * shell rendered; `savedUsers` the browser's other saved accounts; `mocks` runs
 * once this page's modules are loaded, to set what its dialogs answer.
 */
const boot = async ({ guiParams = {}, navigation = { type: 'navigate', transferSize: 4096 }, beforeInit, url = '/', savedUsers = [], signedOut = false, mocks } = {}) => {
    // The previous test's page keeps its timers; they write the local cache mark.
    globalThis.puter?.fs?.stopCacheUpdateTimer?.();
    clearInterval(globalThis.puter?.guiFSCacheTimer_);
    vi.resetModules();
    localStorage.clear();
    sockets.length = 0;
    dashboard.calls.length = 0;
    dashboard.timestampAnswered = false;
    history.replaceState(null, '', url);

    globalThis.$ = jQuery;
    globalThis.jQuery = jQuery;
    // UIWindow.js adds this, and is mocked.
    jQuery.fn.close ??= function () {
        return this;
    };
    globalThis.i18n = (k) => k;
    globalThis.html_encode = (v) => jQuery('<div>').text(v).html();
    globalThis.def = globalThis.def ?? ((v) => v);
    globalThis.use = globalThis.use ?? (() => class {});
    globalThis.isMobile = { phone: false, tablet: false };
    globalThis.service_script_api_promise = { resolve () {} };
    globalThis.XMLHttpRequest = RecordingXHR;
    globalThis.fetch = recordingFetch;
    globalThis.PUTER_API_ORIGIN = API;
    if ( ! globalThis.crypto?.subtle ) {
        Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
    }
    performance.getEntriesByType = (type) => (type === 'navigation' && navigation ? [navigation] : []);
    window.matchMedia = () => ({ matches: false, addEventListener () {} });
    window.close = () => {};
    window.open = () => ({ close () {} });

    window.puter_gui_enabled = true;
    window.gui_origin = GUI;
    window.api_origin = API;
    window.gui_params = guiParams;
    window.icons = {};
    window.ipc_handlers = {};
    if ( ! signedOut ) {
        localStorage.setItem('auth_token_v2', STORED);
        localStorage.setItem('user', JSON.stringify(USER));
    }
    localStorage.setItem('logged_in_users', JSON.stringify([
        ...(signedOut ? [] : [{ ...USER, auth_token: STORED }]),
        ...savedUsers,
    ]));
    localStorage.setItem('has_visited_before', 'true');
    await import('./globals.js');

    // Hide `process` from the SDK's environment probe only.
    const realProcess = globalThis.process;
    Object.defineProperty(globalThis, 'process', {
        configurable: true,
        get () {
            const caller = (new Error().stack ?? '').split('\n')[2] ?? '';
            return /puter-js\/src\/index\.js:\d+/.test(caller) ? undefined : realProcess;
        },
    });
    let puter;
    try {
        ({ puter } = await import('../../puter-js/src/index.js'));
    } finally {
        Object.defineProperty(globalThis, 'process', { value: realProcess, configurable: true, writable: true });
    }
    globalThis.puter = puter;
    await import('./helpers.js');
    window.available_templates = () => {};
    await import('./initgui.js');

    // What an earlier visit cached under this token, persisted across reloads.
    puter._cache.set(puter.fsCacheKey('item', DESKTOP), { uid: 'uid-desktop', path: DESKTOP });
    dashboard.onRender = () => ({
        staleDesktopCached: !!puter._cache.get(puter.fsCacheKey('item', DESKTOP)),
        timestampAnswered: dashboard.timestampAnswered,
        user: window.user?.uuid,
        locale: window.locale,
        url: location.pathname + location.search + location.hash,
    });
    await mocks?.();
    beforeInit?.(puter);

    requests = [];
    sentTokens = [];
    await window.initgui({});
    await settle();
    return puter;
};

beforeEach(() => {
    routes = {
        '/get-gui-token': () => [200, { token: guiToken() }],
        '/whoami': () => [200, { ...USER }],
        '/session/sync-cookie': () => [204, null],
        '/cache/last-change-timestamp': () => [200, { timestamp: 1 }],
        '/drivers/call': () => [200, { success: true, result: null }],
        '/readdir': () => [200, []],
    };
});

describe('/get-gui-token at boot', () => {
    it('keeps the stored token when it hands over one for the same session', async () => {
        const puter = await boot();

        expect(count('GET gui/get-gui-token')).toBe(1);
        expect(localStorage.getItem('auth_token_v2')).toBe(STORED);
        expect(puter.authToken).toBe(STORED);
        // The FS socket opened with the stored token at load is the only one.
        expect(apiSockets().map((s) => s.token)).toEqual([STORED]);
        // The boot's own read; handing puter.js the same token reads nothing.
        expect(count('GET api/whoami')).toBe(1);
        expect(count('GET api/cache/last-change-timestamp')).toBe(1);
        // A cookie boot still renders from an empty FS cache.
        expect(dashboard.calls.map((c) => c.staleDesktopCached)).toEqual([false]);
    });

    it('replaces the stored token when the cookie is for another session', async () => {
        const cookieToken = guiToken({ session: 'b0b0b0b0-0000-4000-8000-000000000002', user: OTHER });
        routes['/get-gui-token'] = () => [200, { token: cookieToken }];
        const puter = await boot();

        expect(localStorage.getItem('auth_token_v2')).toBe(cookieToken);
        expect(puter.authToken).toBe(cookieToken);
        expect(apiSockets().at(-1).token).toBe(cookieToken);
        expect(dashboard.calls.map((c) => c.staleDesktopCached)).toEqual([false]);
    });

    it('replaces the stored token when any claim but iat differs', async () => {
        const extra = STORED.split('.');
        const claims = JSON.parse(Buffer.from(extra[1], 'base64url').toString());
        const cookieToken = `${extra[0]}.${b64url(JSON.stringify({ ...claims, iat: claims.iat + 1, x: 1 }))}.sig`;
        routes['/get-gui-token'] = () => [200, { token: cookieToken }];
        const puter = await boot();

        expect(puter.authToken).toBe(cookieToken);
        expect(localStorage.getItem('auth_token_v2')).toBe(cookieToken);
    });
});

describe('the shell naming the session cookie', () => {
    it('skips /get-gui-token when it names the stored token', async () => {
        const puter = await boot({ guiParams: { guiTokenDigest: await tokenClaimsDigest(STORED, webcrypto.subtle) } });

        expect(count('GET gui/get-gui-token')).toBe(0);
        expect(puter.authToken).toBe(STORED);
        expect(apiSockets().map((s) => s.token)).toEqual([STORED]);
        expect(dashboard.calls.map((c) => c.staleDesktopCached)).toEqual([false]);
    });

    it('asks /get-gui-token when it names another session', async () => {
        const cookieToken = guiToken({ session: 'b0b0b0b0-0000-4000-8000-000000000002', user: OTHER });
        routes['/get-gui-token'] = () => [200, { token: cookieToken }];
        const puter = await boot({ guiParams: { guiTokenDigest: await tokenClaimsDigest(cookieToken, webcrypto.subtle) } });

        expect(count('GET gui/get-gui-token')).toBe(1);
        expect(puter.authToken).toBe(cookieToken);
    });

    it('asks /get-gui-token when the page may be a cached copy', async () => {
        await boot({
            guiParams: { guiTokenDigest: await tokenClaimsDigest(STORED, webcrypto.subtle) },
            navigation: { type: 'back_forward', transferSize: 0 },
        });
        expect(count('GET gui/get-gui-token')).toBe(1);

        await boot({ guiParams: { guiTokenDigest: null }, navigation: { type: 'navigate', transferSize: 0 } });
        expect(count('GET gui/get-gui-token')).toBe(1);
    });

    it('skips /get-gui-token when there is no session cookie', async () => {
        const puter = await boot({ guiParams: { guiTokenDigest: null } });

        expect(count('GET gui/get-gui-token')).toBe(0);
        expect(puter.authToken).toBe(STORED);
    });

    it('signs out a kept token the server refuses, through the invalid-session path', async () => {
        routes['/whoami'] = () => [401, { code: 'token_auth_failed' }];
        const { default: UIAlert } = await import('./UI/UIAlert.js');
        UIAlert.mockClear();
        await boot({ guiParams: { guiTokenDigest: await tokenClaimsDigest(STORED, webcrypto.subtle) } });

        expect(count('GET gui/get-gui-token')).toBe(0);
        expect(UIAlert.mock.calls[0]?.[0]?.message).toBe('Your session is invalid. You will be logged out.');
        // Nothing stored, so the next boot asks /get-gui-token again.
        expect(localStorage.getItem('auth_token_v2')).toBe(null);
        expect(dashboard.calls).toEqual([]);
    });
});

describe('a boot that keeps the persisted FS cache', () => {
    // Changed on the server after this browser last held a live cache.
    const changedSince = () => {
        localStorage.setItem(LAST_VALID_TS, String(Date.now() - 60_000));
        routes['/cache/last-change-timestamp'] = () => [200, { timestamp: Date.now() }, 60];
    };

    it('purges it before the first render when there is no session cookie', async () => {
        routes['/get-gui-token'] = () => [401, { code: 'token_auth_failed' }];
        await boot({ beforeInit: changedSince });

        expect(dashboard.calls).toMatchObject([{ staleDesktopCached: false, timestampAnswered: true }]);
    });

    it('purges it before the first render when the shell says there is no session cookie', async () => {
        await boot({ guiParams: { guiTokenDigest: null }, beforeInit: changedSince });

        expect(count('GET gui/get-gui-token')).toBe(0);
        expect(dashboard.calls).toMatchObject([{ staleDesktopCached: false, timestampAnswered: true }]);
    });
});

describe('AuthMe at boot', () => {
    const authme = (redirectURL) => `/?action=authme&redirectURL=${encodeURIComponent(redirectURL)}`;
    const RELAY = 'https://relay.puter.test';

    it('refuses a redirect back onto the GUI before asking', async () => {
        const { default: UIAlert } = await import('./UI/UIAlert.js');
        const { default: UIWindowAuthMe } = await import('./UI/UIWindowAuthMe.js');
        UIAlert.mockClear();
        UIWindowAuthMe.mockClear();
        await boot({
            url: authme(`${GUI}/app/some-app?forwards_to=client.example`),
            guiParams: { authmeRelayOrigins: [RELAY] },
        });

        expect(UIAlert.mock.calls.map(([o]) => o?.message)).toEqual([
            'This authorization request was cancelled because its destination is a Puter page, not an app or site. Nothing has been shared with it.',
        ]);
        expect(UIWindowAuthMe).not.toHaveBeenCalled();
        expect(count('POST api/auth/create-access-token')).toBe(0);
    });

    it('names the forwarded host only for a configured relay', async () => {
        const { default: UIWindowAuthMe } = await import('./UI/UIWindowAuthMe.js');
        UIWindowAuthMe.mockClear();
        await boot({
            url: authme(`${RELAY}/cb?forwards_to=client.example`),
            guiParams: { authmeRelayOrigins: [RELAY] },
        });
        await boot({
            url: authme('https://other.puter.test/cb?forwards_to=client.example'),
            guiParams: { authmeRelayOrigins: [RELAY] },
        });

        expect(UIWindowAuthMe.mock.calls.map(([o]) => o.forwards_to)).toEqual(['client.example', null]);
        expect(count('POST api/auth/create-access-token')).toBe(0);
    });
});

describe('a link naming an account', () => {
    const BOB = { uuid: OTHER, username: 'bob', email: 'b@x.test', email_confirmed: true, is_temp: false };
    const BOB_TOKEN = guiToken({ session: 'b0b0b0b0-0000-4000-8000-000000000002', user: OTHER });
    const savedUsers = [{ ...BOB, auth_token: BOB_TOKEN }];
    const signedInAs = (puter) => ({
        page: window.user?.uuid,
        sdk: puter.authToken,
        stored: localStorage.getItem('auth_token_v2'),
        storedUser: JSON.parse(localStorage.getItem('user')).uuid,
    });
    const asAlice = { page: USER.uuid, sdk: STORED, stored: STORED, storedUser: USER.uuid };
    const asBob = { page: OTHER, sdk: BOB_TOKEN, stored: BOB_TOKEN, storedUser: OTHER };
    const answerAsBob = () => {
        routes['/whoami'] = () => [200, { ...BOB }];
    };
    const tokensSentTo = (path) => sentTokens.filter(([p]) => p === path).map(([, token]) => token);

    it('renders once, as that account, when it is saved here', async () => {
        answerAsBob();
        const puter = await boot({ url: `/dashboard/?topup=&user_uuid=${OTHER}#usage`, savedUsers });

        expect(signedInAs(puter)).toEqual(asBob);
        expect(dashboard.calls).toMatchObject([{ user: OTHER, url: '/dashboard/?topup=#usage', staleDesktopCached: false }]);
        expect(tokensSentTo('/session/sync-cookie')).toEqual([BOB_TOKEN]);
        // Both stay signed in.
        expect(JSON.parse(localStorage.getItem('logged_in_users')).map((u) => u.uuid)).toEqual([USER.uuid, OTHER]);
    });

    // Rendering in the last account's language would reload into this one's,
    // closing the dialog the link opened.
    it('renders with that account\'s preferences', async () => {
        answerAsBob();
        // One answer for every key: not the hidden-files JSON, and not a list.
        routes['/drivers/call'] = () => [200, { success: true, result: 'de' }, 20];
        await boot({
            url: `/?user_uuid=${OTHER}`,
            savedUsers,
            beforeInit: () => {
                window.user_preferences = { language: 'fr', show_hidden_files: false };
            },
        });

        expect(dashboard.calls).toMatchObject([{ user: OTHER, locale: 'de' }]);
    });

    it('signs in as that account when none is active', async () => {
        answerAsBob();
        routes['/get-gui-token'] = () => [401, { code: 'token_auth_failed' }];
        const puter = await boot({ url: `/?user_uuid=${OTHER}`, savedUsers, signedOut: true });

        expect(signedInAs(puter)).toEqual(asBob);
        expect(dashboard.calls).toMatchObject([{ user: OTHER, url: '/' }]);
    });

    // An OIDC sign-in sets only the cookie, so the stored user can be behind it.
    it('syncs the cookie even when the stored user is already that account', async () => {
        answerAsBob();
        const puter = await boot({
            url: `/?user_uuid=${OTHER}`,
            savedUsers,
            beforeInit: () => {
                window.user = { ...BOB };
            },
        });

        expect(signedInAs(puter)).toEqual(asBob);
        expect(tokensSentTo('/session/sync-cookie')).toEqual([BOB_TOKEN]);
    });

    it('asks for nothing more when that account is already active', async () => {
        const puter = await boot({ url: `/?user_uuid=${USER.uuid}#usage`, savedUsers });

        expect(signedInAs(puter)).toEqual(asAlice);
        expect(dashboard.calls).toMatchObject([{ user: USER.uuid, url: '/#usage' }]);
        expect(count('GET api/whoami')).toBe(1);
        expect(count('GET gui/session/sync-cookie')).toBe(0);
    });

    it('stays on the active account when that one is not saved here', async () => {
        const { default: UIAlert } = await import('./UI/UIAlert.js');
        UIAlert.mockClear();
        const puter = await boot({ url: `/?user_uuid=${OTHER}` });

        expect(signedInAs(puter)).toEqual(asAlice);
        expect(dashboard.calls).toMatchObject([{ user: USER.uuid, url: '/' }]);
        expect(UIAlert).not.toHaveBeenCalled();
    });

    it('stays on the active account when the saved session has ended', async () => {
        const { default: UIAlert } = await import('./UI/UIAlert.js');
        UIAlert.mockClear();
        // Only the first read is made with the saved token.
        let reads = 0;
        routes['/whoami'] = () => (reads++ === 0 ? [401, { code: 'token_auth_failed' }] : [200, { ...USER }]);
        const puter = await boot({ url: `/?user_uuid=${OTHER}`, savedUsers });

        expect(tokensSentTo('/whoami')[0]).toBe(BOB_TOKEN);
        expect(signedInAs(puter)).toEqual(asAlice);
        expect(JSON.parse(localStorage.getItem('logged_in_users')).map((u) => u.uuid)).toEqual([USER.uuid]);
        expect(dashboard.calls).toMatchObject([{ user: USER.uuid, url: '/' }]);
        expect(count('GET gui/session/sync-cookie')).toBe(0);
        expect(UIAlert).not.toHaveBeenCalled();
    });

    it('leaves an action page on the active account', async () => {
        const puter = await boot({ url: `/?action=authme&user_uuid=${OTHER}`, savedUsers });

        expect(signedInAs(puter)).toEqual(asAlice);
        expect(tokensSentTo('/whoami')).not.toContain(BOB_TOKEN);
    });

    it.each([
        ['refuses', () => [429, { code: 'too_many_requests' }]],
        ['never answers', () => {
            throw new TypeError('Failed to fetch');
        }],
    ])('stays on the active account when the server %s its cookie', async (_, syncCookie) => {
        const { default: UIAlert } = await import('./UI/UIAlert.js');
        UIAlert.mockClear();
        // Only the first read is made with the saved token.
        let reads = 0;
        routes['/whoami'] = () => [200, reads++ === 0 ? { ...BOB } : { ...USER }];
        routes['/session/sync-cookie'] = syncCookie;
        const puter = await boot({ url: `/?user_uuid=${OTHER}`, savedUsers });

        expect(tokensSentTo('/session/sync-cookie')).toEqual([BOB_TOKEN]);
        expect(signedInAs(puter)).toEqual(asAlice);
        expect(JSON.parse(localStorage.getItem('logged_in_users')).map((u) => u.uuid)).toEqual([USER.uuid, OTHER]);
        expect(dashboard.calls).toMatchObject([{ user: USER.uuid, url: '/' }]);
        expect(UIAlert).not.toHaveBeenCalled();
    });

    // That token's account is confirmed with the user before it is adopted.
    it('leaves the account to a token in the URL', async () => {
        const urlToken = guiToken({ session: 'c0c0c0c0-0000-4000-8000-000000000003', user: 'c1b2c3d4-0000-4000-8000-00000000beef' });
        routes['/whoami'] = () => [sentTokens.at(-1)?.[1] === BOB_TOKEN ? 200 : 503, { ...BOB }];
        await boot({ url: `/?auth_token=${urlToken}&user_uuid=${OTHER}`, savedUsers });

        expect(tokensSentTo('/whoami')).not.toContain(BOB_TOKEN);
        expect(localStorage.getItem('auth_token_v2')).toBe(STORED);
        expect(localStorage.getItem('logged_in_users')).not.toContain(urlToken);
    });

    describe('in a share email', () => {
        const SHARE = `/?shared=${encodeURIComponent('/carol/11111111-2222-4333-8444-555555555555/a.txt')}`;

        it('opens the share as that account when it is saved here', async () => {
            answerAsBob();
            const puter = await boot({ url: `${SHARE}&user_uuid=${OTHER}`, savedUsers });

            expect(signedInAs(puter)).toEqual(asBob);
            expect(dashboard.calls).toMatchObject([{ user: OTHER }]);
            expect(new URLSearchParams(location.search).has('shared')).toBe(true);
            expect(new URLSearchParams(location.search).has('user_uuid')).toBe(false);
        });

        it('offers to sign in to it when it is not', async () => {
            const { default: UIAlert } = await import('./UI/UIAlert.js');
            UIAlert.mockClear();
            await boot({ url: `${SHARE}&user_uuid=${OTHER}` });

            expect(UIAlert.mock.calls.map(([o]) => o?.message)).toEqual([expect.stringMatching(/account/)]);
            expect(dashboard.calls).toMatchObject([{ user: USER.uuid }]);
        });
    });
});

describe('logging out of a temporary account', () => {
    const bootAsTempUser = async () => {
        // Each boot adds its own listener; keep only this one.
        jQuery(document).off('logout');
        await boot();
        window.user = { ...window.user, is_temp: true };
        requests = [];
    };

    it('keeps the account when the save window closes without saving', async () => {
        const { default: UIAlert } = await import('./UI/UIAlert.js');
        const { default: UIWindowSaveAccount } = await import('./UI/UIWindowSaveAccount.js');
        await bootAsTempUser();
        UIAlert.mockClear().mockResolvedValueOnce('save_account');
        UIWindowSaveAccount.mockReset().mockResolvedValueOnce(false);

        window.logout();
        await settle();

        expect(UIWindowSaveAccount).toHaveBeenCalledTimes(1);
        expect(count('POST gui/logout')).toBe(0);
        expect(window.user?.uuid).toBe(USER.uuid);
    });

    it.each([
        ['closes the save window', 'save_account'],
        ['picks Cancel', undefined],
    ])('leaves the stored token and cache alone when the user %s', async (_, choice) => {
        const { default: UIAlert } = await import('./UI/UIAlert.js');
        const { default: UIWindowSaveAccount } = await import('./UI/UIWindowSaveAccount.js');
        await bootAsTempUser();
        const stored = localStorage.getItem('auth_token_v2');
        UIAlert.mockClear().mockResolvedValueOnce(choice);
        UIWindowSaveAccount.mockReset().mockResolvedValueOnce(false);
        const flushes = vi.spyOn(puter._cache, 'flushall');
        const removals = vi.spyOn(Storage.prototype, 'removeItem');
        let removed;
        try {
            window.logout();
            await settle();
            removed = removals.mock.calls.map(([key]) => key);
        } finally {
            removals.mockRestore();
            flushes.mockRestore();
        }

        expect(stored).toBeTruthy();
        expect(localStorage.getItem('auth_token_v2')).toBe(stored);
        expect(removed).toEqual([]);
        expect(flushes).not.toHaveBeenCalled();
    });

    it('logs the saved account out once', async () => {
        const { default: UIAlert } = await import('./UI/UIAlert.js');
        const { default: UIWindowSaveAccount } = await import('./UI/UIWindowSaveAccount.js');
        await bootAsTempUser();
        UIAlert.mockClear().mockResolvedValueOnce('save_account');
        UIWindowSaveAccount.mockReset().mockImplementationOnce(async () => {
            window.user = { ...window.user, is_temp: false };
            return true;
        });

        window.logout();
        await settle();

        expect(count('POST gui/logout')).toBe(1);
    });

    it('asks once and logs out once when the user picks Log out', async () => {
        const { default: UIAlert } = await import('./UI/UIAlert.js');
        await bootAsTempUser();
        UIAlert.mockClear().mockResolvedValueOnce('log_out');

        window.logout();
        await settle();

        expect(UIAlert).toHaveBeenCalledTimes(1);
        expect(count('POST gui/logout')).toBe(1);
        expect(localStorage.getItem('auth_token_v2')).toBeNull();
    });
});

describe('a link token the server refuses at boot', () => {
    const DEAD = guiToken({ session: 'dead0000-0000-4000-8000-000000000004' });
    // The token each /whoami was asked with; it goes over XHR, so read the SDK's.
    let whoamiTokens;
    const refuseDead = (user) => {
        whoamiTokens = [];
        routes['/whoami'] = () => {
            whoamiTokens.push(globalThis.puter.authToken);
            return globalThis.puter.authToken === DEAD
                ? [401, { code: 'token_auth_failed' }]
                : [200, { ...user }];
        };
    };

    it('boots with the stored temporary account and drops the token from the URL', async () => {
        const tempUser = { ...USER, is_temp: true };
        refuseDead(tempUser);
        jQuery(document).off('logout');
        const puter = await boot({
            url: `/?auth_token=${DEAD}`,
            beforeInit: () => {
                window.user = tempUser;
            },
        });

        expect([...new Set(whoamiTokens)]).toEqual([DEAD, STORED]);
        expect(puter.authToken).toBe(STORED);
        expect(localStorage.getItem('auth_token_v2')).toBe(STORED);
        expect(new URLSearchParams(location.search).has('auth_token')).toBe(false);
        expect(dashboard.calls).toMatchObject([{ user: USER.uuid, url: '/' }]);
    });

    it('asks a browser with no session to sign in, without a temporary account', async () => {
        const { default: UIAuthLogin } = await import('./UI/Auth/UIAuthLogin.js');
        UIAuthLogin.mockClear();
        refuseDead(USER);
        routes['/get-gui-token'] = () => [401, { code: 'token_auth_failed' }];
        await boot({
            url: `/?auth_token=${DEAD}`,
            signedOut: true,
            beforeInit: () => {
                window.first_visit_ever = true;
            },
        });

        expect(UIAuthLogin).toHaveBeenCalledTimes(1);
        expect(count('POST gui/signup')).toBe(0);
        expect(localStorage.getItem('auth_token_v2')).toBeNull();
    });
});

describe('the API origin the stored token is sent to', () => {
    it('is the configured one before the SDK gets the token', async () => {
        const origins = [];
        await boot({
            beforeInit: (puter) => {
                puter.setAPIOrigin('https://api.other.test');
                puter.authToken = null;
                const { setAuthToken } = puter;
                puter.setAuthToken = function (token) {
                    origins.push(this.APIOrigin);
                    return setAuthToken.call(this, token);
                };
            },
        });

        expect(origins.length).toBeGreaterThan(0);
        expect([...new Set(origins)]).toEqual([API]);
    });
});

describe('a popup that signs its opener in', () => {
    const SITE = 'https://site.test';
    const APP = { token: 'app-token', app_uid: 'app-1' };
    const TEMP = { ...USER, username: 'temp_user', is_temp: true };
    let opener;
    let UIAuthConfirmOpener;
    let UIAuthLogin;
    let UIAuthSignup;
    let UIAuthAccountPicker;

    beforeEach(() => {
        opener = { postMessage: vi.fn() };
        window.opener = opener;
        window.is_dashboard_mode = false;
        delete window.popup_signin_consent;
        delete window.attempt_temp_user_creation;
        Object.defineProperty(document, 'referrer', { value: `${SITE}/`, configurable: true });
        jQuery(document).off('login');
        routes['/auth/get-user-app-token'] = () => [200, APP];
        routes['/auth/check-app'] = () => [200, { app_uid: APP.app_uid, authenticated: false }];
        routes['/auth/app-uid-from-origin'] = () => [200, { uid: APP.app_uid }];
    });

    afterEach(() => {
        jQuery(document).off('login');
        delete document.referrer;
        delete window.embedded_in_popup;
        delete window.is_dashboard_mode;
        delete window.popup_signin_consent;
        delete window.attempt_temp_user_creation;
        window.opener = null;
    });

    const bootPopup = async ({ action, params = '', session = true, firstVisit = false, savedUsers = [], answers = {} }) => {
        if ( ! session ) routes['/get-gui-token'] = () => [401, { code: 'token_auth_failed' }];
        return boot({
            url: `${action ? `/action/${action}` : '/'}?embedded_in_popup=true&msg_id=m1${params}`,
            // A session known only from its cookie, unless a test stores one.
            signedOut: firstVisit || ! session,
            savedUsers,
            beforeInit: () => {
                window.first_visit_ever = firstVisit;
            },
            mocks: async () => {
                ({ default: UIAuthConfirmOpener } = await import('./UI/Auth/UIAuthConfirmOpener.js'));
                ({ default: UIAuthLogin } = await import('./UI/Auth/UIAuthLogin.js'));
                ({ default: UIAuthSignup } = await import('./UI/Auth/UIAuthSignup.js'));
                ({ default: UIAuthAccountPicker } = await import('./UI/Auth/UIAuthAccountPicker.js'));
                for ( const dialog of [UIAuthConfirmOpener, UIAuthLogin, UIAuthSignup, UIAuthAccountPicker] ) dialog.mockClear();
                UIAuthConfirmOpener.mockResolvedValue(!!answers.confirm);
                UIAuthLogin.mockResolvedValue(!!answers.login);
                UIAuthSignup.mockResolvedValue(!!answers.signup);
                UIAuthAccountPicker.mockResolvedValue(!!answers.picker);
            },
        });
    };
    const tokensHandedOver = () => opener.postMessage.mock.calls
        .filter(([m]) => m?.msg === 'puter.token' && m.token)
        .map(([m, target]) => [m.token, new URL(target).origin]);
    const refusals = () => opener.postMessage.mock.calls
        .filter(([m]) => m?.msg === 'puter.token' && m.success === false).length;

    const TEMP_REQUEST = '&attempt_temp_user_creation=true';

    it('shows the account picker for a session found on a first visit that asks for a temporary user', async () => {
        await bootPopup({ action: 'sign-in', params: TEMP_REQUEST, firstVisit: true, answers: { picker: false } });

        expect(UIAuthAccountPicker).toHaveBeenCalledTimes(1);
        expect(tokensHandedOver()).toEqual([]);
        expect(refusals()).toBe(1);
        expect(count('POST api/auth/get-user-app-token')).toBe(0);
        expect(count('POST gui/signup')).toBe(0);
    });

    it('hands over the token once the account is picked there', async () => {
        await bootPopup({ action: 'sign-in', params: TEMP_REQUEST, firstVisit: true, answers: { picker: true } });

        expect(tokensHandedOver()).toEqual([[APP.token, SITE]]);
    });

    it('relays no token for that session until the account is picked', async () => {
        const params = `${TEMP_REQUEST}&cross_origin_isolated=true&signin_session=s1`;
        await bootPopup({ action: 'sign-in', params, firstVisit: true, answers: { confirm: true, picker: false } });
        expect(count('POST api/login/set')).toBe(0);

        await bootPopup({ action: 'sign-in', params, firstVisit: true, answers: { confirm: true, picker: true } });
        expect(count('POST api/login/set')).toBe(1);
    });

    describe('through the relay', () => {
        const RELAY = '&cross_origin_isolated=true&signin_session=s1';
        const everyForm = { login: true, signup: true, picker: true };

        it.each([
            ['an action-less popup', { action: '' }],
            ['the account picker', { action: 'sign-in' }],
            ['several saved accounts', {
                action: 'sign-in',
                params: '&request_auth=true',
                savedUsers: [{ uuid: OTHER, username: 'bob', auth_token: guiToken({ user: OTHER }) }],
            }],
            ['a provider sign-in that just finished', { action: 'sign-in', params: '&opener_state=proof', provider: true }],
            ['a login form', { action: 'login' }],
            ['a signup form', { action: 'signup' }],
            ['a signup without a session', { action: 'sign-in', session: false }],
            ['a temporary user', { action: 'sign-in', params: TEMP_REQUEST, session: false, firstVisit: true }],
        ])('asks for %s to confirm the site before anything else', async (_, { provider, params = '', ...popup }) => {
            // The site is connected already, so the check below returns a token too.
            routes['/auth/check-app'] = () => [200, { ...APP, authenticated: true }];
            if ( provider ) {
                routes['/auth/oidc/verify-popup-return'] = () => [200, {
                    valid: true, opener_origin: SITE, oidc_login: true, user_uuid: USER.uuid,
                }];
            }
            await bootPopup({ ...popup, params: `${params}${RELAY}`, answers: { ...everyForm, confirm: false } });

            expect(UIAuthConfirmOpener).toHaveBeenCalledTimes(1);
            for ( const dialog of [UIAuthLogin, UIAuthSignup, UIAuthAccountPicker] ) expect(dialog).not.toHaveBeenCalled();
            for ( const path of ['api/auth/get-user-app-token', 'api/auth/check-app', 'api/login/set', 'gui/signup'] ) {
                expect(count(`POST ${path}`)).toBe(0);
            }
            expect(tokensHandedOver()).toEqual([]);
        });

        it.each(['', 'sign-in', 'login', 'signup'])('relays the token once the site is confirmed (action: "%s")', async (action) => {
            await bootPopup({ action, params: RELAY, answers: { ...everyForm, confirm: true } });

            expect(UIAuthConfirmOpener).toHaveBeenCalledTimes(1);
            expect(count('POST api/login/set')).toBe(1);
        });

        it('asks nothing more of a popup that answers its opener directly', async () => {
            await bootPopup({ action: 'sign-in', answers: { picker: true } });

            expect(UIAuthConfirmOpener).not.toHaveBeenCalled();
            expect(tokensHandedOver()).toEqual([[APP.token, SITE]]);
        });
    });

    it('creates the temporary user and signs the opener in without a picker when there is no session', async () => {
        routes['/signup'] = () => [200, { token: guiToken(), user: TEMP }];
        window.turnstile_success_ts = 0;
        // The page ends its sign-in with this event, after the hand-over.
        const finished = new Promise((r) => document.addEventListener('login', r, { once: true }));
        await bootPopup({ action: 'sign-in', params: TEMP_REQUEST, session: false, firstVisit: true });

        expect(count('POST gui/signup')).toBe(1);
        await finished;
        await settle();
        expect(tokensHandedOver()).toContainEqual([APP.token, SITE]);
        expect(UIAuthAccountPicker).not.toHaveBeenCalled();
        expect(UIAuthSignup).not.toHaveBeenCalled();
    });

    it.each(['login', 'signup'])('hands over nothing when the %s form is dismissed, also for a connected site', async (action) => {
        routes['/auth/check-app'] = () => [200, { ...APP, authenticated: true }];
        await bootPopup({ action });

        expect(action === 'login' ? UIAuthLogin : UIAuthSignup).toHaveBeenCalledTimes(1);
        expect(tokensHandedOver()).toEqual([]);
        expect(refusals()).toBe(1);
        expect(count('POST api/auth/get-user-app-token')).toBe(0);
    });

    it.each(['login', 'signup'])('hands over the token when the %s form is completed', async (action) => {
        await bootPopup({ action, answers: { [action]: true } });

        const form = action === 'login' ? UIAuthLogin : UIAuthSignup;
        expect(form.mock.calls[0][0]).toMatchObject({ reload_on_success: false });
        expect(tokensHandedOver()).toEqual([[APP.token, SITE]]);
        expect(count('POST api/auth/get-user-app-token')).toBe(1);
    });

    it.each([
        ['login', true], ['login', false], ['signup', true], ['signup', false],
    ])('takes the %s form as the whole answer with several saved accounts (completed: %s)', async (action, completed) => {
        await bootPopup({
            action,
            params: '&request_auth=true',
            savedUsers: [{ uuid: OTHER, username: 'bob', auth_token: guiToken({ user: OTHER }) }],
            answers: { [action]: completed, picker: ! completed },
        });

        expect(UIAuthAccountPicker).not.toHaveBeenCalled();
        expect(tokensHandedOver()).toEqual(completed ? [[APP.token, SITE]] : []);
    });

    it('signs a connected site in from the account picker', async () => {
        routes['/auth/check-app'] = () => [200, { ...APP, authenticated: true }];
        await bootPopup({ action: 'sign-in', answers: { picker: true } });

        expect(UIAuthAccountPicker).toHaveBeenCalledTimes(1);
        expect(tokensHandedOver()).toEqual([[APP.token, SITE]]);
    });

    it('opens a file picker without asking to sign in, and hands over nothing before its answer', async () => {
        await bootPopup({ action: 'show-open-file-picker' });

        const { default: UIWindow } = await import('./UI/UIWindow.js');
        expect(UIWindow).toHaveBeenCalled();
        expect(UIAuthAccountPicker).not.toHaveBeenCalled();
        expect(tokensHandedOver()).toEqual([]);
        expect(refusals()).toBe(0);
    });
});
