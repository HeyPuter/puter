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

const WORKER_NAME = 'stream-live';
const TEST_TIMEOUT_MS = 60_000;
// The worker sends one event at once and the last one this much later.
const GAP_MS = 2000;

const SOURCE = `
router.get('/events', ({ request }) => {
    const type = new URL(request.url).searchParams.get('type');
    const encoder = new TextEncoder();
    const body = new ReadableStream({
        start(controller) {
            controller.enqueue(encoder.encode('data: first\\n\\n'));
            setTimeout(() => {
                controller.enqueue(encoder.encode('data: last\\n\\n'));
                controller.close();
            }, ${GAP_MS});
        },
    });
    return new Response(body, { headers: { 'content-type': type } });
});
`;

describe('a streamed response on the local worker runtime', () => {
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

    /** Milliseconds between the first body bytes and the end of the response. */
    const timeFromFirstBytesToEnd = (
        contentType: string,
        headers: Record<string, string>,
    ) =>
        new Promise<number>((resolve, reject) => {
            const req = http.request(
                {
                    host: '127.0.0.1',
                    port,
                    path: `/events?type=${encodeURIComponent(contentType)}`,
                    agent: false,
                    headers: {
                        host: `${WORKER_NAME}.workers.puter.localhost:${port}`,
                        ...headers,
                    },
                },
                (res) => {
                    let firstBytesAt: number | undefined;
                    res.on('data', () => {
                        firstBytesAt ??= Date.now();
                    });
                    res.on('end', () =>
                        resolve(Date.now() - (firstBytesAt ?? Date.now())),
                    );
                    res.on('error', reject);
                },
            );
            req.on('error', reject);
            req.end();
        });

    it.each([
        [
            'server-sent events to a client that accepts compression',
            'text/event-stream',
            { 'accept-encoding': 'gzip, deflate, br, zstd' },
        ],
        ['plain text to a client that names no encoding', 'text/plain', {}],
    ])(
        'delivers %s as the worker produces them',
        async (_label, contentType, headers) => {
            const gap = await timeFromFirstBytesToEnd(contentType, headers);

            // Held back, the first event arrives together with the last one.
            expect(gap).toBeGreaterThan(GAP_MS / 2);
        },
        TEST_TIMEOUT_MS,
    );
});
