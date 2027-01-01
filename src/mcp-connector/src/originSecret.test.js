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
    afterEach,
    beforeAll,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import registerMcpRoutes from './mcp.js';
import registerOAuthRoutes from './oauth.js';
import initS2w from './s2w-router.js';

const SECRET = 'a-long-random-value-0123456789abcdef';
const ORIGIN = 'https://puter-mcp.example.workers.dev';
const PUBLIC_ORIGIN = 'https://mcp.example';

describe('ORIGIN_SECRET', () => {
    const original = {
        self: globalThis.self,
        router: globalThis.router,
        initPuter: globalThis.init_puter_portable,
    };
    const initPuter = vi.fn(() => ({}));
    let router;

    beforeAll(() => {
        globalThis.self = { addEventListener: () => {} };
        globalThis.init_puter_portable = initPuter;
        initS2w();
        router = globalThis.router;
        registerMcpRoutes(router);
        registerOAuthRoutes(router);
    });

    afterEach(() => {
        delete globalThis.ORIGIN_SECRET;
        delete globalThis.OVERRIDE_ORIGIN;
        vi.clearAllMocks();
    });

    afterAll(() => {
        globalThis.self = original.self;
        globalThis.router = original.router;
        globalThis.init_puter_portable = original.initPuter;
    });

    const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
    const send = (method, path, headers = {}) =>
        router.route({
            request: new Request(ORIGIN + path, {
                method,
                headers,
                ...(method === 'POST' ? { body: ping } : {}),
            }),
        });

    it('accepts every request when it is not set', async () => {
        expect((await send('GET', '/')).status).toBe(200);
        const headers = {
            'x-origin-secret': 'anything',
            authorization: 'Bearer user-token',
        };
        expect((await send('POST', '/mcp', headers)).status).toBe(200);
    });

    it('accepts a request that carries it', async () => {
        globalThis.ORIGIN_SECRET = SECRET;
        const headers = {
            'x-origin-secret': SECRET,
            authorization: 'Bearer user-token',
        };

        expect((await send('POST', '/mcp', headers)).status).toBe(200);
        expect(initPuter.mock.calls[0][0]).toBe('user-token');
        const preflight = await send('OPTIONS', '/mcp', {
            'x-origin-secret': SECRET,
            origin: 'https://client.example',
            'access-control-request-method': 'POST',
            'access-control-request-headers': 'authorization',
        });
        expect(preflight.status).toBe(200);
        expect(preflight.headers.get('access-control-allow-headers')).toBe(
            'authorization',
        );
    });

    it.each([
        ['missing', undefined],
        ['empty', ''],
        ['different, same length', `${SECRET.slice(0, -1)}X`],
        ['a prefix', SECRET.slice(0, -1)],
        ['longer', `${SECRET}0`],
    ])('refuses a request when the header is %s', async (_name, value) => {
        globalThis.ORIGIN_SECRET = SECRET;
        const headers = { authorization: 'Bearer user-token' };
        if (value !== undefined) headers['x-origin-secret'] = value;

        for (const [method, path] of [
            ['GET', '/'],
            ['GET', '/mcp'],
            ['GET', '/health'],
            ['POST', '/'],
            ['POST', '/mcp'],
            ['OPTIONS', '/mcp'],
            ['POST', '/register'],
            ['GET', '/authorize'],
            ['GET', '/oauth/callback'],
            ['POST', '/token'],
            ['GET', '/.well-known/../mcp'],
        ]) {
            expect(
                (await send(method, path, headers)).status,
                `${method} ${path}`,
            ).toBe(403);
        }
        expect(initPuter).not.toHaveBeenCalled();
    });

    it('names the public address in the refusal', async () => {
        globalThis.ORIGIN_SECRET = SECRET;
        globalThis.OVERRIDE_ORIGIN = PUBLIC_ORIGIN;

        const body = await (await send('GET', '/')).json();
        expect(body.error.message).toContain(PUBLIC_ORIGIN);
        expect(JSON.stringify(body)).not.toContain(SECRET);
    });

    it("leaves a custom domain's own origin in the sign-in response", async () => {
        globalThis.OVERRIDE_ORIGIN = PUBLIC_ORIGIN;

        const res = await router.route({
            request: new Request('https://myworkers.dev/mcp', {
                method: 'POST',
                body: ping,
            }),
        });
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toContain(
            '"https://myworkers.dev/.well-known/',
        );
    });

    it('starts sign-in on the public address, and keeps discovery open on both', async () => {
        globalThis.ORIGIN_SECRET = SECRET;
        globalThis.OVERRIDE_ORIGIN = PUBLIC_ORIGIN;

        const res = await send('POST', '/mcp', { 'x-origin-secret': SECRET });
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toBe(
            `Bearer resource_metadata="${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource"`,
        );

        for (const doc of [
            'oauth-protected-resource',
            'oauth-authorization-server',
        ]) {
            for (const suffix of ['', '/mcp']) {
                const found = await send('GET', `/.well-known/${doc}${suffix}`);
                expect(found.status).toBe(200);
                const body = await found.json();
                expect(body.resource ?? body.issuer).toBe(PUBLIC_ORIGIN);
            }
        }
    });
});
