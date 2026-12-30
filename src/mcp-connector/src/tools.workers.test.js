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

import { createServer } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkersHandler } from '../../puter-js/src/modules/Workers.js';
import { TOOL_MAP } from './tools.js';

const WORKER_URL = 'https://my-worker.puter.work';

/** A local server that records the `puter-auth` header of each request. */
const startServer = async (respond) => {
    const seen = [];
    const server = createServer((req, res) => {
        seen.push(req.headers['puter-auth']);
        respond(req, res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, seen, origin: `http://127.0.0.1:${server.address().port}` };
};

describe('workers_exec', () => {
    let worker;
    let other;
    const puter = { authToken: 'user-token' };
    puter.workers = new WorkersHandler(puter);
    const exec = (path) => TOOL_MAP.get('workers_exec').handler(puter, { url: WORKER_URL + path });

    beforeAll(async () => {
        other = await startServer((_req, res) => res.end('other host'));
        worker = await startServer((req, res) => {
            if (req.url === '/away') {
                res.writeHead(302, { location: `${other.origin}/landing` });
                return res.end();
            }
            if (req.url === '/created') res.writeHead(201, { location: '/items/1' });
            res.end('from the worker');
        });
        // Only the host is swapped: redirects run through the real fetch.
        const realFetch = globalThis.fetch;
        vi.stubGlobal('fetch', (req) =>
            realFetch(new Request(req.url.replace(WORKER_URL, worker.origin), req)));
    });

    beforeEach(() => {
        worker.seen.length = 0;
        other.seen.length = 0;
    });

    afterAll(() => {
        vi.unstubAllGlobals();
        worker.server.close();
        other.server.close();
    });

    it('calls the worker with the auth header', async () => {
        const result = await exec('/hello');
        expect(result.text).toBe('from the worker');
        expect(result._meta.status).toBe(200);
        expect(worker.seen).toEqual(['user-token']);
    });

    it('reports a redirect without following it', async () => {
        const result = await exec('/away');
        expect(other.seen).toEqual([]);
        expect(result._meta).toMatchObject({ status: 302, location: `${other.origin}/landing` });
        expect(result.text).toContain(`${other.origin}/landing`);
    });

    it('keeps the body of a non-redirect that names a location', async () => {
        const result = await exec('/created');
        expect(result._meta.status).toBe(201);
        expect(result.text).toBe('from the worker');
    });
});
