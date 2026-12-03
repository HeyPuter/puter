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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Actor } from '../../actor.js';
import { runWithContext } from '../../context.js';
import { setupPuterTestEnv, type PuterTestEnv } from '../../../testUtil.js';

const WORKER_NAME = 'stream-abandoned';
const TEST_TIMEOUT_MS = 60_000;

// `/stream` never ends and counts every chunk it produces; `/ticks` reads the count.
const SOURCE = `
let ticks = 0;
router.get('/ticks', () => Response.json({ ticks }));
router.get('/stream', () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
        start(controller) {
            setInterval(() => {
                ticks++;
                controller.enqueue(encoder.encode('tick\\n'));
            }, 50);
        },
    });
    return new Response(body, {
        headers: { 'content-type': 'application/x-ndjson' },
    });
});
`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a client that disconnects from a local worker stream', () => {
    let env: PuterTestEnv;
    let port: number;

    beforeAll(async () => {
        env = await setupPuterTestEnv({
            workers: { localServer: true },
        } as never);
        port = Number(new URL(env.origin).port);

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

    const request = (path: string, onResponse: (res: http.IncomingMessage) => void) => {
        const req = http.request(
            {
                host: '127.0.0.1',
                port,
                path,
                agent: false,
                headers: {
                    host: `${WORKER_NAME}.workers.puter.localhost:${port}`,
                },
            },
            onResponse,
        );
        req.on('error', () => {});
        req.end();
        return req;
    };

    /** How many chunks the worker has produced so far. */
    const ticks = () =>
        new Promise<number>((resolve, reject) => {
            request('/ticks', (res) => {
                let body = '';
                res.on('data', (chunk) => (body += chunk));
                res.on('end', () => resolve(JSON.parse(body).ticks));
                res.on('error', reject);
            });
        });

    it(
        'stops the worker producing the stream',
        async () => {
            // The stream must not be the first request the instance serves.
            await ticks();
            await new Promise<void>((resolve) => {
                const req = request('/stream', (res) => {
                    res.once('data', () => {
                        req.destroy();
                        resolve();
                    });
                    res.on('error', () => {});
                });
            });
            await sleep(500);
            const afterDisconnect = await ticks();
            await sleep(1000);

            // Left running, the worker produces 20 more chunks in this second.
            expect(await ticks()).toBe(afterDisconnect);
        },
        TEST_TIMEOUT_MS,
    );
});
