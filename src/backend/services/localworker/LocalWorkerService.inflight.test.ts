/**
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
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import type { PuterServer } from '../../server.js';
import { setupTestServer } from '../../testUtil.js';
import type { LocalWorkerService } from './LocalWorkerService.js';

const NAME = 'lws-inflight';
// How long the worker holds a response open before finishing it.
const HOLD_MS = 1500;
const SIX_MINUTES_MS = 6 * 60 * 1000;

// `/v` names the deployed version, `/slow` answers after HOLD_MS, and any
// other path streams 'first ' at once and 'last <version>' after HOLD_MS.
const script = (version: string) => `addEventListener('fetch', (e) => {
    const { pathname } = new URL(e.request.url);
    if (pathname === '/v') {
        return e.respondWith(new Response('${version}'));
    }
    if (pathname === '/slow') {
        return e.respondWith(new Promise((resolve) => setTimeout(
            () => resolve(new Response('slow ${version}')),
            ${HOLD_MS},
        )));
    }
    const encoder = new TextEncoder();
    e.respondWith(new Response(
        new ReadableStream({
            start(controller) {
                controller.enqueue(encoder.encode('first '));
                setTimeout(() => {
                    controller.enqueue(encoder.encode('last ${version}'));
                    controller.close();
                }, ${HOLD_MS});
            },
        }),
        { headers: { 'content-type': 'application/octet-stream' } },
    ));
});`;

let server: PuterServer;
let localWorkers: LocalWorkerService;

const call = (path: string) =>
    localWorkers.cfCallLocal(
        NAME,
        new Request(`http://${NAME}.workers.puter.localhost${path}`),
    );

/** Reads the stream's first chunk and returns a reader for the rest. */
const openStream = async () => {
    const res = await call('/stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const first = decoder.decode((await reader.read()).value);
    const rest = async () => {
        let text = '';
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return text;
            text += decoder.decode(value);
        }
    };
    return { first, rest };
};

beforeAll(async () => {
    server = await setupTestServer({
        api_base_url: 'http://api.puter.localhost:4100',
    } as never);
    localWorkers = server.services
        .localworkerservice as unknown as LocalWorkerService;
}, 60_000);

afterAll(async () => {
    await localWorkers?.onServerShutdown();
    await server?.shutdown();
}, 60_000);

// Each test starts with nothing resident and no sweep timer.
beforeEach(async () => {
    await localWorkers.onServerShutdown();
});
afterEach(() => {
    vi.useRealTimers();
});

describe('LocalWorkerService with a request in flight', () => {
    it('lets a request waiting for its response finish on the instance a redeploy replaces', async () => {
        await localWorkers.cfDeployLocal(NAME, 'auth', script('v1'));
        const slow = call('/slow');

        const redeploy = await localWorkers.cfDeployLocal(
            NAME,
            'auth',
            script('v2'),
        );

        expect(redeploy.success).toBe(true);
        expect(await (await slow).text()).toBe('slow v1');
        expect(await (await call('/v')).text()).toBe('v2');
    }, 60_000);

    it('lets a response that is still streaming finish on the instance a redeploy replaces', async () => {
        await localWorkers.cfDeployLocal(NAME, 'auth', script('v1'));
        const stream = await openStream();
        expect(stream.first).toBe('first ');

        const redeploy = await localWorkers.cfDeployLocal(
            NAME,
            'auth',
            script('v2'),
        );

        expect(redeploy.success).toBe(true);
        expect(await stream.rest()).toBe('last v1');
        expect(await (await call('/v')).text()).toBe('v2');
    }, 60_000);

    it('keeps a worker resident while a response is streaming, then collects it once idle', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
        await localWorkers.cfDeployLocal(NAME, 'auth', script('v1'));
        const stream = await openStream();
        expect(stream.first).toBe('first ');

        // Six sweeps, the clock now past the idle timeout since the request began.
        vi.advanceTimersByTime(SIX_MINUTES_MS);
        expect(await stream.rest()).toBe('last v1');

        // Idle for the whole timeout after the body ended: the sweep collects it.
        vi.advanceTimersByTime(SIX_MINUTES_MS);
        expect((await call('/v')).status).toBe(404);
    }, 60_000);
});
