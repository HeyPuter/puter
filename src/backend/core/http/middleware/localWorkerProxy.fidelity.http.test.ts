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

import http from 'node:http';
import { connect } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Actor } from '../../actor.js';
import { runWithContext } from '../../context.js';
import { setupPuterTestEnv, type PuterTestEnv } from '../../../testUtil.js';

const WORKER_NAME = 'fidelity';
const TEST_TIMEOUT_MS = 60_000;

// `/echo` reports the request as the worker saw it; `/sized` answers with a
// body of a known length and one header of the worker's own.
const SOURCE = `
router.handleCors = false;
router.get('/echo', ({ request }) => Response.json({
    url: request.url,
    host: request.headers.get('host'),
    clientAddress: request.headers.get('cf-connecting-ip'),
    fetchMode: request.headers.get('sec-fetch-mode'),
}));
router.get('/cookies', () => {
    const headers = new Headers();
    headers.append('set-cookie', 'a=1');
    headers.append('set-cookie', 'b=2');
    return new Response('ok', { headers });
});
router.get('/away', () => Response.redirect('http://127.0.0.1:9/elsewhere', 302));
const sized = { 'content-type': 'application/octet-stream', 'x-from-worker': 'yes' };
router.get('/sized', () => new Response('x'.repeat(1234), { headers: sized }));
router.custom('HEAD', '/sized', () => new Response(null, {
    headers: { ...sized, 'content-length': '1234' },
}));
`;

interface Reply {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: string;
}

describe('a request and its response on the local worker runtime', () => {
    let env: PuterTestEnv;
    let port: number;
    let workerHost: string;

    beforeAll(async () => {
        env = await setupPuterTestEnv({
            workers: { localServer: true },
        } as never);
        port = Number(new URL(env.origin).port);
        workerHost = `${WORKER_NAME}.workers.puter.localhost:${port}`;

        const server = env.server;
        const { username, token } = env.users.user;
        const user = (await server.stores.user.getByUsername(username))!;
        const actor: Actor = {
            user: { ...user, email_confirmed: true } as Actor['user'],
        };
        const filePath = `/${username}/${WORKER_NAME}.js`;
        const content = Buffer.from(SOURCE);
        await runWithContext({ actor }, () =>
            server.services.fs.write(user.id, {
                fileMetadata: {
                    path: filePath,
                    size: content.length,
                    overwrite: true,
                },
                fileContent: content,
            }),
        );
        const res = await fetch(new URL('/drivers/call', env.apiOrigin), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
                interface: 'workers',
                driver: 'worker-service',
                method: 'create',
                args: {
                    authorization: token,
                    filePath,
                    workerName: WORKER_NAME,
                },
            }),
        });
        const body = (await res.json()) as { result?: { success?: boolean } };
        expect(body.result?.success).toBe(true);
    }, 120_000);
    afterAll(async () => {
        await env?.shutdown();
    });

    const send = (
        method: string,
        path: string,
        headers: Record<string, string> = {},
    ) =>
        new Promise<Reply>((resolve, reject) => {
            const req = http.request(
                {
                    host: '127.0.0.1',
                    port,
                    method,
                    path,
                    agent: false,
                    headers: { host: workerHost, ...headers },
                },
                (res) => {
                    let body = '';
                    res.on('data', (chunk) => (body += chunk));
                    res.on('end', () =>
                        resolve({
                            status: res.statusCode ?? 0,
                            headers: res.headers,
                            body,
                        }),
                    );
                    res.on('error', reject);
                },
            );
            req.on('error', reject);
            req.end();
        });

    it(
        "carries the worker's own headers and none of Puter's API headers",
        async () => {
            const res = await send('GET', '/sized', {
                origin: 'http://app.example.test',
            });

            expect(res.status).toBe(200);
            expect(res.headers['x-from-worker']).toBe('yes');
            for (const name of [
                'access-control-allow-origin',
                'access-control-allow-methods',
                'access-control-allow-headers',
                'x-content-type-options',
                'strict-transport-security',
                'cross-origin-resource-policy',
                'mf-content-encoding',
            ]) {
                expect(res.headers[name], name).toBeUndefined();
            }
        },
        TEST_TIMEOUT_MS,
    );

    it(
        "keeps the worker's Content-Length on GET and on HEAD",
        async () => {
            const get = await send('GET', '/sized');
            expect(get.headers['content-length']).toBe('1234');
            expect(get.headers['transfer-encoding']).toBeUndefined();
            expect(get.body).toHaveLength(1234);

            const head = await send('HEAD', '/sized');
            expect(head.status).toBe(200);
            expect(head.headers['content-length']).toBe('1234');
        },
        TEST_TIMEOUT_MS,
    );

    it(
        'answers a request whose target is in absolute form',
        async () => {
            const raw = await new Promise<string>((resolve, reject) => {
                const socket = connect(port, '127.0.0.1', () => {
                    socket.write(
                        `GET http://${workerHost}/echo?q=1 HTTP/1.1\r\n` +
                            `Host: ${workerHost}\r\nConnection: close\r\n\r\n`,
                    );
                });
                let text = '';
                socket.on('data', (chunk) => (text += chunk));
                socket.on('end', () => resolve(text));
                socket.on('error', reject);
            });

            expect(raw.split('\r\n')[0]).toBe('HTTP/1.1 200 OK');
            expect(raw).toContain(`"url":"http://${workerHost}/echo?q=1"`);
        },
        TEST_TIMEOUT_MS,
    );

    it(
        'carries every cookie the worker sets',
        async () => {
            const res = await send('GET', '/cookies');

            expect(res.headers['set-cookie']).toEqual(['a=1', 'b=2']);
        },
        TEST_TIMEOUT_MS,
    );

    it(
        "returns the worker's redirect without following it",
        async () => {
            const res = await send('GET', '/away');

            expect(res.status).toBe(302);
            expect(res.headers.location).toBe('http://127.0.0.1:9/elsewhere');
        },
        TEST_TIMEOUT_MS,
    );

    it(
        'drops a Miniflare instruction the client sent',
        async () => {
            const res = await send('GET', '/echo', {
                'mf-sec-fetch-mode': 'navigate',
            });

            expect(JSON.parse(res.body).fetchMode).not.toBe('navigate');
        },
        TEST_TIMEOUT_MS,
    );

    it(
        'tells the worker the address the client connected from',
        async () => {
            const res = await send('GET', '/echo', {
                'cf-connecting-ip': '203.0.113.9',
            });

            expect(JSON.parse(res.body).clientAddress).toBe('127.0.0.1');
        },
        TEST_TIMEOUT_MS,
    );

    it(
        'gives the worker the Host and Sec-Fetch-Mode the client sent',
        async () => {
            const res = await send('GET', '/echo', {
                'sec-fetch-mode': 'navigate',
            });

            const seen = JSON.parse(res.body);
            expect(seen.host).toBe(workerHost);
            expect(seen.fetchMode).toBe('navigate');
            expect(seen.url).toBe(`http://${workerHost}/echo`);
        },
        TEST_TIMEOUT_MS,
    );
});
