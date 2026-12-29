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

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import registerOAuthRoutes from './oauth.js';

const routes = {};
registerOAuthRoutes({
    get: (path, handler) => {
        routes[`GET ${path}`] = handler;
    },
    post: (path, handler) => {
        routes[`POST ${path}`] = handler;
    },
});

const call = (method, pathAndQuery, init = {}) =>
    routes[`${method} ${pathAndQuery.split('?')[0]}`]({
        request: new Request(`https://mcp.example${pathAndQuery}`, { method, ...init }),
    });

const registerClient = async (redirectUris) => {
    const res = await call('POST', '/register', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: redirectUris }),
    });
    return { status: res.status, body: await res.json() };
};

const authorize = (params) =>
    call('GET', `/authorize?${new URLSearchParams({ response_type: 'code', ...params })}`);

describe('mcp oauth bridge', () => {
    it('delivers the token to a registered redirect_uri', async () => {
        const redirectUri = 'https://client.example/callback';
        const { body: client } = await registerClient([redirectUri]);
        const verifier = 'a-verifier-long-enough-for-pkce-0123456789abcdef';

        const res = await authorize({
            client_id: client.client_id,
            redirect_uri: redirectUri,
            state: 'client-state',
            code_challenge: createHash('sha256').update(verifier).digest('base64url'),
            code_challenge_method: 'S256',
        });
        expect(res.status).toBe(302);
        const authme = new URL(res.headers.get('Location'));
        expect(authme.searchParams.get('action')).toBe('authme');

        // What authme does once the user approves.
        const callbackUrl = new URL(authme.searchParams.get('redirectURL'));
        expect(callbackUrl.searchParams.get('forwards_to')).toBe('client.example');
        callbackUrl.searchParams.set('token', 'puter-token');
        const callback = await call('GET', `${callbackUrl.pathname}${callbackUrl.search}`);
        expect(callback.status).toBe(302);
        const delivered = new URL(callback.headers.get('Location'));
        expect(`${delivered.origin}${delivered.pathname}`).toBe(redirectUri);
        expect(delivered.searchParams.get('state')).toBe('client-state');

        const tokenRes = await call('POST', '/token', {
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'authorization_code',
                code: delivered.searchParams.get('code'),
                code_verifier: verifier,
                client_id: client.client_id,
                redirect_uri: redirectUri,
            }),
        });
        expect((await tokenRes.json()).access_token).toBe('puter-token');
    });

    /** A code for `redirectUri`, issued to a fresh client. */
    const issueCode = async (redirectUri) => {
        const { body: client } = await registerClient([redirectUri]);
        const res = await authorize({ client_id: client.client_id, redirect_uri: redirectUri });
        const callbackUrl = new URL(new URL(res.headers.get('Location')).searchParams.get('redirectURL'));
        callbackUrl.searchParams.set('token', 'puter-token');
        const callback = await call('GET', `${callbackUrl.pathname}${callbackUrl.search}`);
        const code = new URL(callback.headers.get('Location')).searchParams.get('code');
        return { clientId: client.client_id, code };
    };

    const exchange = (fields) =>
        call('POST', '/token', {
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'authorization_code', ...fields }),
        });

    it('redeems a code once', async () => {
        const redirectUri = 'https://client.example/callback';
        const { clientId, code } = await issueCode(redirectUri);
        const fields = { code, client_id: clientId, redirect_uri: redirectUri };

        const first = await exchange(fields);
        expect(first.status).toBe(200);
        const replay = await exchange(fields);
        expect(replay.status).toBe(400);
        expect((await replay.json()).error).toBe('invalid_grant');
    });

    it('keeps a code redeemable when recording its redemption fails', async () => {
        const redirectUri = 'https://client.example/callback';
        const { clientId, code } = await issueCode(redirectUri);
        const fields = { code, client_id: clientId, redirect_uri: redirectUri };

        const stored = new Map();
        let failPut = true;
        globalThis.OAUTH_CODES = {
            get: async (key) => stored.get(key) ?? null,
            put: async (key, value) => {
                if (failPut) {
                    failPut = false;
                    throw new Error('kv unavailable');
                }
                stored.set(key, value);
            },
        };
        try {
            let failed = false;
            try {
                const first = await exchange(fields);
                failed = first.status >= 500;
            } catch {
                failed = true;
            }
            expect(failed).toBe(true);

            const retry = await exchange(fields);
            expect((await retry.json()).access_token).toBe('puter-token');
            const replay = await exchange(fields);
            expect(replay.status).toBe(400);
        } finally {
            delete globalThis.OAUTH_CODES;
        }
    });

    it('redeems a code only for the client_id and redirect_uri it was issued to', async () => {
        const redirectUri = 'http://127.0.0.1:33418/callback';
        const { clientId, code } = await issueCode(redirectUri);
        const { body: other } = await registerClient([redirectUri]);

        for (const fields of [
            { client_id: other.client_id, redirect_uri: redirectUri },
            { client_id: clientId, redirect_uri: 'http://127.0.0.1:50123/callback' },
            { client_id: clientId },
            { redirect_uri: redirectUri },
        ]) {
            const refused = await exchange({ code, ...fields });
            expect(refused.status).toBe(400);
            expect((await refused.json()).error).toBe('invalid_grant');
        }

        // The refusals didn't use it up.
        const ok = await exchange({ code, client_id: clientId, redirect_uri: redirectUri });
        expect((await ok.json()).access_token).toBe('puter-token');
    });

    it('completes only a flow that still names the host it delivers to', async () => {
        const redirectUri = 'http://127.0.0.1:33418/callback';
        const { body: client } = await registerClient([redirectUri]);
        const res = await authorize({ client_id: client.client_id, redirect_uri: redirectUri });
        const approved = new URL(new URL(res.headers.get('Location')).searchParams.get('redirectURL'));
        // A loopback client is named with its port.
        expect(approved.searchParams.get('forwards_to')).toBe('127.0.0.1:33418');
        approved.searchParams.set('token', 'puter-token');

        const deliver = (edit) => {
            const url = new URL(approved);
            edit(url.searchParams);
            return call('GET', `${url.pathname}${url.search}`);
        };

        for (const edit of [
            (p) => p.set('forwards_to', 'client.example'),
            (p) => p.delete('forwards_to'),
            // The dialog reads the first value, so the first one is what counts.
            (p) => {
                p.delete('forwards_to');
                p.append('forwards_to', 'client.example');
                p.append('forwards_to', '127.0.0.1:33418');
            },
        ]) {
            const refused = await deliver(edit);
            expect(refused.status).toBe(400);
            expect(refused.headers.get('Location')).toBeNull();
        }

        expect((await deliver(() => {})).status).toBe(302);
    });

    it('refuses a redirect_uri the client did not register', async () => {
        const { body: client } = await registerClient(['https://client.example/callback']);

        const res = await authorize({
            client_id: client.client_id,
            redirect_uri: 'https://evil.example/callback',
        });
        expect(res.status).toBe(400);
        expect(res.headers.get('Location')).toBeNull();
    });

    it('refuses a missing or unissued client_id', async () => {
        const redirectUri = 'https://client.example/callback';

        expect((await authorize({ redirect_uri: redirectUri })).status).toBe(400);
        const res = await authorize({
            client_id: 'puter-mcp-00000000-0000-0000-0000-000000000000',
            redirect_uri: redirectUri,
        });
        expect(res.status).toBe(400);
        expect(res.headers.get('Location')).toBeNull();
    });

    it('lets a loopback redirect change port but not path', async () => {
        const { body: client } = await registerClient(['http://127.0.0.1:33418/callback']);

        const otherPort = await authorize({
            client_id: client.client_id,
            redirect_uri: 'http://127.0.0.1:50123/callback',
        });
        expect(otherPort.status).toBe(302);
        const otherPath = await authorize({
            client_id: client.client_id,
            redirect_uri: 'http://127.0.0.1:50123/elsewhere',
        });
        expect(otherPath.status).toBe(400);
    });

    it('validates redirect_uris at registration', async () => {
        const accepted = await registerClient([
            'http://localhost:8123/callback',
            'cursor://anysphere.cursor-mcp/oauth/callback',
            // The longest destination the consent dialog shows.
            `client://${'a'.repeat(255 - 'client://'.length)}/callback`,
        ]);
        expect(accepted.status).toBe(201);

        for (const redirectUris of [
            undefined,
            [],
            ['http://client.example/callback'],
            ['https://client.example/callback#fragment'],
            ['not a url'],
            // No host for the consent dialog to name.
            ['client:/callback'],
            ['client:callback'],
            [`client://${'a'.repeat(256 - 'client://'.length)}/callback`],
        ]) {
            const { status, body } = await registerClient(redirectUris);
            expect(status).toBe(400);
            expect(body.error).toBe('invalid_redirect_uri');
        }
    });

    it('names a custom-scheme destination with its scheme', async () => {
        const redirectUri = 'client://client.example/callback';
        const { body: client } = await registerClient([redirectUri]);
        const res = await authorize({ client_id: client.client_id, redirect_uri: redirectUri });
        const approved = new URL(new URL(res.headers.get('Location')).searchParams.get('redirectURL'));
        expect(approved.searchParams.get('forwards_to')).toBe('client://client.example');
        approved.searchParams.set('token', 'puter-token');

        const deliver = () => call('GET', `${approved.pathname}${approved.search}`);
        expect((await deliver()).headers.get('Location')).toMatch(/^client:\/\/client\.example\/callback\?/);
        approved.searchParams.set('forwards_to', 'client.example');
        expect((await deliver()).status).toBe(400);
    });

    it("refuses redirect_uris on the deployment's own hosts", async () => {
        for (const uri of [
            'https://puter.com/callback',
            'https://api.puter.com/callback',
            'https://API.Puter.com/callback',
            'https://api.puter.com./callback',
            'https://puter.com:8443/callback',
            'https://a.b.puter.com/callback',
        ]) {
            const { status, body } = await registerClient([uri]);
            expect(status).toBe(400);
            expect(body.error).toBe('invalid_redirect_uri');
        }
        expect((await registerClient(['https://notputer.com/callback'])).status).toBe(201);
        expect((await registerClient(['https://puter.com.example/callback'])).status).toBe(201);
    });

    it('refuses a client_id sealed with a deployment-host redirect_uri', async () => {
        const redirectUri = 'https://api.puter.com/callback';
        globalThis.puter_gui_origin = 'https://other.example';
        let client;
        try {
            ({ body: client } = await registerClient([redirectUri]));
        } finally {
            delete globalThis.puter_gui_origin;
        }
        expect(client.client_id).toBeTruthy();

        const res = await authorize({ client_id: client.client_id, redirect_uri: redirectUri });
        expect(res.status).toBe(400);
        expect(res.headers.get('Location')).toBeNull();
    });

    it('keeps loopback redirects working when the GUI runs on loopback', async () => {
        globalThis.puter_gui_origin = 'http://localhost:4100';
        try {
            const { status, body: client } = await registerClient(['http://localhost:8123/callback']);
            expect(status).toBe(201);
            const res = await authorize({
                client_id: client.client_id,
                redirect_uri: 'http://localhost:50123/callback',
            });
            expect(res.status).toBe(302);
        } finally {
            delete globalThis.puter_gui_origin;
        }
    });
});
