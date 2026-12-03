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

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
    setupPuterTestEnv,
    TEST_USER_CREDENTIALS,
    type PuterTestEnv,
} from '../../testUtil.js';

describe('WebDAV If-Match / If-None-Match', () => {
    let env: PuterTestEnv;
    let dir: string;

    beforeAll(async () => {
        env = await setupPuterTestEnv();
        dir = `/${env.users.user.username}/Documents/pre-${randomUUID()}`;
        expect((await dav('MKCOL', dir)).status).toBe(201);
    }, 60_000);

    afterAll(async () => {
        await env?.shutdown();
    });

    const url = (path: string) =>
        `http://dav.puter.localhost:${new URL(env.apiOrigin).port}${encodeURI(path)}`;

    const dav = (
        method: string,
        path: string,
        headers: Record<string, string> = {},
        body?: string,
    ) => {
        const auth = Buffer.from(
            `${TEST_USER_CREDENTIALS.username}:${TEST_USER_CREDENTIALS.password}`,
        ).toString('base64');
        return fetch(url(path), {
            method,
            body,
            headers: { Authorization: `Basic ${auth}`, ...headers },
        });
    };

    const fresh = () => `${dir}/${randomUUID()}.txt`;

    const put = (path: string, body: string, headers = {}) =>
        dav(
            'PUT',
            path,
            { 'Content-Length': String(body.length), ...headers },
            body,
        );

    const content = async (path: string) => {
        const res = await dav('GET', path);
        return res.status === 200 ? await res.text() : res.status;
    };

    const created = async (body = 'original') => {
        const path = fresh();
        const res = await put(path, body);
        expect(res.status).toBe(201);
        const etag = res.headers.get('etag');
        expect(etag).toMatch(/^".+"$/);
        return { path, etag: etag! };
    };

    describe('PUT', () => {
        it('If-None-Match: * creates a file that is not there', async () => {
            const path = fresh();
            const res = await put(path, 'new', { 'If-None-Match': '*' });
            expect(res.status).toBe(201);
            expect(await content(path)).toBe('new');
        });

        it('If-None-Match: * refuses to overwrite a file that is there', async () => {
            const { path } = await created();
            const res = await put(path, 'xyz', { 'If-None-Match': '*' });
            expect(res.status).toBe(412);
            expect(await content(path)).toBe('original');
        });

        it('a matching If-Match overwrites', async () => {
            const { path, etag } = await created();
            const res = await put(path, 'updated', { 'If-Match': etag });
            expect(res.status).toBe(204);
            expect(await content(path)).toBe('updated');
        });

        it('the ETag PROPFIND reports matches as If-Match', async () => {
            const { path } = await created();
            const listing = await dav('PROPFIND', path, { Depth: '0' });
            const etag = (await listing.text()).match(
                /<D:getetag>(.+?)<\/D:getetag>/,
            )?.[1];
            expect(etag).toBeDefined();
            const res = await put(path, 'synced', { 'If-Match': etag! });
            expect(res.status).toBe(204);
            expect(await content(path)).toBe('synced');
        });

        it('a stale If-Match is refused and the file is unchanged', async () => {
            const { path, etag } = await created();
            const stale = etag.replace(
                /-(\d+)"$/,
                (_, s) => `-${Number(s) - 60}"`,
            );
            const res = await put(path, 'abc', { 'If-Match': stale });
            expect(res.status).toBe(412);
            expect(await content(path)).toBe('original');
        });

        it('If-Match: * is refused when there is no file, and none is created', async () => {
            const path = fresh();
            const res = await put(path, 'abc', { 'If-Match': '*' });
            expect(res.status).toBe(412);
            expect(await content(path)).toBe(404);
        });

        it('If-Match: * overwrites a file that is there', async () => {
            const { path } = await created();
            const res = await put(path, 'abc', { 'If-Match': '*' });
            expect(res.status).toBe(204);
            expect(await content(path)).toBe('abc');
        });

        it('If-Match passes when any tag in the list matches', async () => {
            const { path, etag } = await created();
            const res = await put(path, 'listed', {
                'If-Match': `"one", "t,wo", ${etag}`,
            });
            expect(res.status).toBe(204);
            expect(await content(path)).toBe('listed');
        });

        it('If-Match fails when no tag in the list matches', async () => {
            const { path } = await created();
            const res = await put(path, 'listed', {
                'If-Match': '"one", "two"',
            });
            expect(res.status).toBe(412);
            expect(await content(path)).toBe('original');
        });

        it('If-Match compares strongly, so a weak tag never matches', async () => {
            const { path, etag } = await created();
            const res = await put(path, 'weak', { 'If-Match': `W/${etag}` });
            expect(res.status).toBe(412);
            expect(await content(path)).toBe('original');
        });

        it('If-None-Match compares weakly, so a weak tag of the current file fails', async () => {
            const { path, etag } = await created();
            const res = await put(path, 'weak', {
                'If-None-Match': `W/${etag}`,
            });
            expect(res.status).toBe(412);
            expect(await content(path)).toBe('original');
        });

        it('If-None-Match with a different tag overwrites', async () => {
            const { path } = await created();
            const res = await put(path, 'other', {
                'If-None-Match': '"other"',
            });
            expect(res.status).toBe(204);
            expect(await content(path)).toBe('other');
        });

        it('If-Match is evaluated before If-None-Match', async () => {
            const { path, etag } = await created();
            const res = await put(path, 'both', {
                'If-Match': '"stale"',
                'If-None-Match': '"other"',
            });
            expect(res.status).toBe(412);
            expect(await content(path)).toBe('original');
            const ok = await put(path, 'both', {
                'If-Match': etag,
                'If-None-Match': '"other"',
            });
            expect(ok.status).toBe(204);
        });

        it('If-Match is checked against the stored row, not a cached copy', async () => {
            const { path, etag } = await created();
            const [, uuid, seconds] = etag.match(/^"(.+)-(\d+)"$/)!;
            const modified = Number(seconds) + 100;
            // A write the cached row hasn't heard about, as from another region.
            await env.server.clients.db.write(
                'UPDATE fsentries SET modified = ? WHERE uuid = ?',
                [modified, uuid],
            );
            const stale = await put(path, 'stale', { 'If-Match': etag });
            expect(stale.status).toBe(412);
            const res = await put(path, 'current', {
                'If-Match': `"${uuid}-${modified}"`,
            });
            expect(res.status).toBe(204);
            expect(await content(path)).toBe('current');
        });

        it('If-None-Match: * refuses a file created after the check', async () => {
            const path = fresh();
            const fs = env.server.services.fs;
            const write = fs.write.bind(fs);
            const spy = vi
                .spyOn(fs, 'write')
                .mockImplementation(async (userId, request, ...rest) => {
                    // Another writer lands the file between the check and this write.
                    if (request.fileMetadata.path === path) {
                        await write(userId, {
                            fileMetadata: { path, size: 5 },
                            fileContent: Buffer.from('other'),
                        });
                    }
                    return write(userId, request, ...rest);
                });
            try {
                const res = await put(path, 'create-only', {
                    'If-None-Match': '*',
                });
                expect(res.status).toBe(412);
            } finally {
                spy.mockRestore();
            }
            expect(await content(path)).toBe('other');
        });

        it('a matching If-Match works alongside a held lock token', async () => {
            const { path, etag } = await created();
            const lock = await dav('LOCK', path, {
                'Content-Type': 'application/xml',
            });
            expect(lock.status).toBe(200);
            const token = lock.headers.get('lock-token')!;
            const refused = await put(path, 'locked', {
                If: `(${token})`,
                'If-Match': '"stale"',
            });
            expect(refused.status).toBe(412);
            const res = await put(path, 'locked', {
                If: `(${token})`,
                'If-Match': etag,
            });
            expect(res.status).toBe(204);
            expect(await content(path)).toBe('locked');
        });
    });

    describe('DELETE', () => {
        it('a stale If-Match is refused and the file stays', async () => {
            const { path } = await created();
            const res = await dav('DELETE', path, { 'If-Match': '"stale"' });
            expect(res.status).toBe(412);
            expect(await content(path)).toBe('original');
        });

        it('a matching If-Match deletes', async () => {
            const { path, etag } = await created();
            const res = await dav('DELETE', path, { 'If-Match': etag });
            expect(res.status).toBe(204);
            expect(await content(path)).toBe(404);
        });
    });

    describe('MOVE and COPY', () => {
        it('MOVE with a stale If-Match leaves the source where it is', async () => {
            const { path } = await created();
            const dest = fresh();
            const res = await dav('MOVE', path, {
                Destination: url(dest),
                'If-Match': '"stale"',
            });
            expect(res.status).toBe(412);
            expect(await content(path)).toBe('original');
            expect(await content(dest)).toBe(404);
        });

        it('MOVE with a matching If-Match moves', async () => {
            const { path, etag } = await created();
            const dest = fresh();
            const res = await dav('MOVE', path, {
                Destination: url(dest),
                'If-Match': etag,
            });
            expect(res.status).toBe(201);
            expect(await content(dest)).toBe('original');
        });

        it('COPY with a stale If-Match creates nothing', async () => {
            const { path } = await created();
            const dest = fresh();
            const res = await dav('COPY', path, {
                Destination: url(dest),
                'If-Match': '"stale"',
            });
            expect(res.status).toBe(412);
            expect(await content(dest)).toBe(404);
        });
    });
});
