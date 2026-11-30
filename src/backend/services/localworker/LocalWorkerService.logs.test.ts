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

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PuterServer } from '../../server.js';
import { setupTestServer } from '../../testUtil.js';
import type { LocalWorkerService } from './LocalWorkerService.js';

const NAME = 'lws-logs';
const TAG = `[worker:${NAME}]`;

const SCRIPT = `addEventListener('fetch', (e) => {
    const { pathname } = new URL(e.request.url);
    if (pathname === '/log') {
        console.log('hello from the worker', { a: 1 }, 42);
        console.error('it went wrong');
        return e.respondWith(new Response('ok'));
    }
    if (pathname === '/lines') {
        console.log('line one\\nline two');
        return e.respondWith(new Response('ok'));
    }
    if (pathname === '/throw') {
        throw new Error('thrown in the handler');
    }
    if (pathname === '/background') {
        e.waitUntil(Promise.reject(new Error('rejected after the response')));
        return e.respondWith(new Response('ok'));
    }
    if (pathname === '/blocked') {
        return e.respondWith(
            fetch('http://169.254.169.254/').then(
                () => new Response('reached'),
                () => new Response('blocked'),
            ),
        );
    }
    e.respondWith(new Response('quiet'));
});`;

let server: PuterServer;
let localWorkers: LocalWorkerService;

const call = (path: string) =>
    localWorkers.cfCallLocal(
        NAME,
        new Request(`http://${NAME}.workers.puter.localhost${path}`),
    );

/** Every line a console method was given, each call joined into one string. */
const printed = (spy: { mock: { calls: unknown[][] } }): string[] =>
    spy.mock.calls.map((args) => args.join(' '));

beforeAll(async () => {
    server = await setupTestServer({
        api_base_url: 'http://api.puter.localhost:4100',
    } as never);
    localWorkers = server.services
        .localworkerservice as unknown as LocalWorkerService;
    await localWorkers.cfDeployLocal(NAME, 'auth', SCRIPT);
}, 60_000);

afterAll(async () => {
    await localWorkers?.onServerShutdown();
    await server?.shutdown();
}, 60_000);

afterEach(() => {
    vi.restoreAllMocks();
});

describe('LocalWorkerService and what a worker logs', () => {
    it('prints its console calls on the server console, under its name', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});

        expect(await (await call('/log')).text()).toBe('ok');

        await vi.waitFor(() => {
            expect(printed(log)).toContain(
                `${TAG} hello from the worker {"a":1} 42`,
            );
            expect(printed(log)).toContain(`${TAG} it went wrong`);
        });
    }, 60_000);

    it('prints every line of a multi-line message under its name', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});

        expect(await (await call('/lines')).text()).toBe('ok');

        await vi.waitFor(() => {
            expect(printed(log)).toContain(`${TAG} line one`);
            expect(printed(log)).toContain(`${TAG} line two`);
        });
    }, 60_000);

    it('prints an error its handler throws', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});

        expect((await call('/throw')).status).toBe(500);

        await vi.waitFor(() => {
            expect(
                printed(error).some(
                    (line) =>
                        line.startsWith(`${TAG} Uncaught`) &&
                        line.includes('thrown in the handler'),
                ),
            ).toBe(true);
        });
    }, 60_000);

    it('prints an error that no response carries', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});

        expect(await (await call('/background')).text()).toBe('ok');

        await vi.waitFor(() => {
            expect(
                printed(error).some(
                    (line) =>
                        line.startsWith(`${TAG} Uncaught (in promise)`) &&
                        line.includes('rejected after the response'),
                ),
            ).toBe(true);
        });
    }, 60_000);

    it('still prints the runtime errors that follow an uncaught error', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});

        expect((await call('/throw')).status).toBe(500);
        expect(await (await call('/blocked')).text()).toBe('blocked');

        await vi.waitFor(() => {
            expect(
                printed(error).some(
                    (line) =>
                        line.startsWith(TAG) &&
                        line.includes('restrictPeers()'),
                ),
            ).toBe(true);
        });
    }, 60_000);

    it('prints nothing for a request that logs nothing', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});

        expect(await (await call('/')).text()).toBe('quiet');
        await new Promise((resolve) => setTimeout(resolve, 300));

        expect(printed(log).filter((line) => line.startsWith(TAG))).toEqual([]);
        expect(printed(error).filter((line) => line.startsWith(TAG))).toEqual(
            [],
        );
    }, 60_000);
});
