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

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupPuterTestEnv, type PuterTestEnv } from '../../testUtil.js';

let env: PuterTestEnv;
let user: PuterTestEnv['users']['user'];

beforeAll(async () => {
    env = await setupPuterTestEnv();
    user = env.users.user;
}, 120_000);

afterAll(async () => {
    await env?.shutdown();
});

const send = (path: string, contentType: string, body: string) =>
    fetch(new URL(path, env.apiOrigin), {
        method: 'POST',
        headers: {
            'Content-Type': contentType,
            Authorization: `Bearer ${user.token}`,
        },
        body,
    });
const post = (path: string, body: unknown) =>
    send(path, 'application/json', JSON.stringify(body));

const newPath = () =>
    `/${user.username}/Documents/upload-${crypto.randomUUID()}.bin`;
const contentOf = async (path: string) => {
    const url = new URL('/read', env.apiOrigin);
    url.searchParams.set('file', path);
    const response = await fetch(url, {
        headers: { Authorization: `Bearer ${user.token}` },
    });
    return response.status === 200 ? await response.text() : null;
};
const writeText = async (path: string, text: string) => {
    const response = await post('/fs/write', {
        fileMetadata: { path, size: text.length },
        fileContent: text,
    });
    expect(response.status).toBe(200);
};
const expectBadRequest = async (response: Response, message: RegExp) => {
    const body = await response.json();
    expect([response.status, body]).toEqual([
        400,
        expect.objectContaining({ code: 'bad_request' }),
    ]);
    expect(body.message).toMatch(message);
};

const FORM = 'multipart/form-data; boundary=x';
const batchBody = (path: string, size: number, content: string) =>
    [
        '--x',
        'Content-Disposition: form-data; name="manifest"',
        '',
        JSON.stringify({
            items: [{ index: 0, fileMetadata: { path, size } }],
        }),
        '--x',
        'Content-Disposition: form-data; name="file"; filename="a"',
        'Content-Type: application/octet-stream',
        '',
        content,
        '--x--',
        '',
    ].join('\r\n');

describe('multipart /fs/batchWrite', () => {
    it.each([
        ['an empty body', FORM, ''],
        ['a boundary other than the header names', FORM, '--y\r\n\r\n--y--'],
        ['a part with no headers', FORM, '--x\r\n\r\nhi\r\n--x--\r\n'],
        ['a malformed content type', `${FORM}; charset`, ''],
    ])('answers 400 for %s', async (_, contentType, body) => {
        await expectBadRequest(
            await send('/fs/batchWrite', contentType, body),
            /^Malformed multipart body/,
        );
    });

    it('answers 400 for a body cut off inside a file', async () => {
        const path = newPath();
        const body = batchBody(path, 5, 'hello');
        await expectBadRequest(
            await send('/fs/batchWrite', FORM, body.slice(0, -12)),
            /^Malformed multipart body/,
        );
        expect(await contentOf(path)).toBeNull();
    });

    it('refuses a file shorter than declared', async () => {
        const path = newPath();
        await expectBadRequest(
            await send('/fs/batchWrite', FORM, batchBody(path, 5000, 'abc')),
            /shorter than its declared size/,
        );
        expect(await contentOf(path)).toBeNull();
    });

    it('stores a file of exactly its declared size', async () => {
        const path = newPath();
        const response = await send(
            '/fs/batchWrite',
            FORM,
            batchBody(path, 3, 'abc'),
        );
        expect(response.status).toBe(200);
        expect(await contentOf(path)).toBe('abc');
    });
});

describe('/update-fsentry-thumbnail', () => {
    it.each([true, 7, {}, ['data:image/png;base64,AA==']])(
        'answers 400 for the thumbnail %j',
        async (thumbnail) => {
            await expectBadRequest(
                await post('/update-fsentry-thumbnail', {
                    uid: 'x',
                    thumbnail,
                }),
                /must be a data: URL/,
            );
        },
    );
});

describe('string content encodings', () => {
    const write = (path: string, encoding: unknown) => ({
        fileMetadata: { path, size: 5 },
        fileContent: 'hello',
        encoding,
    });

    it('answers 400 for one Node does not know', async () => {
        const single = await post('/fs/write', write(newPath(), 'nope'));
        await expectBadRequest(single, /Unknown `encoding`/);
        const batch = await post('/fs/batchWrite', [write(newPath(), 'nope')]);
        await expectBadRequest(batch, /Unknown `encoding`/);
    });

    it.each(['utf8', 'latin1', '', null, 5])(
        'still takes %j',
        async (value) => {
            const path = newPath();
            expect((await post('/fs/write', write(path, value))).status).toBe(
                200,
            );
            expect(await contentOf(path)).toBe('hello');
        },
    );
});

describe('content types', () => {
    const unsendable = [
        'text/plain\r\nX-A: 1',
        'a/😀',
        { a: 1 },
        ['text/plain'],
        5,
    ];
    const start = (path: string, contentType: unknown, extra = {}) => ({
        fileMetadata: { path, size: 5, contentType, ...extra },
    });

    it.each(unsendable)('refuses %j where it reaches storage', async (type) => {
        const write = { ...start(newPath(), type), fileContent: 'hello' };
        const multipart = {
            ...start(newPath(), type),
            uploadMode: 'multipart',
        };
        for (const [path, body] of [
            ['/fs/write', write],
            ['/fs/batchWrite', [write]],
            ['/fs/startWrite', multipart],
            ['/fs/startBatchWrite', [multipart]],
        ] as const) {
            await expectBadRequest(
                await post(path, body),
                /Invalid `contentType`/,
            );
        }
    });

    it('refuses a signed overwrite on completion and saves the rest of its batch', async () => {
        const [kept, added] = [newPath(), newPath()];
        await writeText(kept, 'good');
        const started = await post('/fs/startBatchWrite', [
            start(kept, 'a/😀', { overwrite: true }),
            start(added, 'text/plain'),
        ]);
        expect(started.status).toBe(200);
        const sessions = await started.json();
        const complete = async ({ url, sessionId }: Record<string, string>) => {
            await fetch(url!, { method: 'PUT', body: 'hello' });
            return post('/fs/completeWrite', { uploadId: sessionId });
        };
        await expectBadRequest(
            await complete(sessions[0]),
            /Invalid `contentType`/,
        );
        expect(await contentOf(kept)).toBe('good');
        expect((await complete(sessions[1])).status).toBe(200);
        expect(await contentOf(added)).toBe('hello');
    });

    it('replaces no file of a batch when one of its overwrites is refused', async () => {
        const [good, bad] = [newPath(), newPath()];
        await writeText(good, 'good');
        await writeText(bad, 'good');
        const started = await post('/fs/startBatchWrite', [
            start(good, 'text/plain', { overwrite: true }),
            start(bad, 'a/😀', { overwrite: true }),
        ]);
        const sessions = (await started.json()) as Array<
            Record<string, string>
        >;
        for (const { url } of sessions) {
            await fetch(url!, { method: 'PUT', body: 'hello' });
        }
        const items = sessions.map(({ sessionId }) => ({
            uploadId: sessionId,
        }));

        await expectBadRequest(
            await post('/fs/completeBatchWrite', items),
            /Invalid `contentType`/,
        );
        expect(await contentOf(good)).toBe('good');
        expect(await contentOf(bad)).toBe('good');

        const retried = await post('/fs/completeBatchWrite', [items[0]]);
        expect(retried.status).toBe(200);
        expect(await contentOf(good)).toBe('hello');
    });

    it('leaves a new single signed upload alone', async () => {
        const response = await post('/fs/startWrite', start(newPath(), 'a/😀'));
        expect(response.status).toBe(200);
    });

    it.each(['', null, 'text/plain; name="café.txt"'])(
        'still takes %j',
        async (type) => {
            const response = await post('/fs/write', {
                ...start(newPath(), type),
                fileContent: 'hello',
            });
            expect(response.status).toBe(200);
        },
    );
});

describe('completing a multipart upload', () => {
    // The tests above use up most of the first user's write rate limit.
    beforeAll(() => {
        user = env.users.admin;
    });

    /** A two-part upload with both parts sent, ready to complete. */
    const uploadTwoParts = async (path: string, overwrite = false) => {
        const started = await post('/fs/startWrite', {
            fileMetadata: {
                path,
                size: env.server.services.fs.getMaxSingleUploadSize() + 10,
                overwrite,
            },
            uploadMode: 'multipart',
        });
        expect(started.status).toBe(200);
        const session = await started.json();
        expect(session.multipartPartCount).toBe(2);
        const parts: Array<{ partNumber: number; etag: string }> = [];
        for (const { partNumber, url } of session.multipartPartUrls) {
            const put = await fetch(url, {
                method: 'PUT',
                body: 'x'.repeat(
                    partNumber === 1 ? session.multipartPartSize : 10,
                ),
            });
            parts.push({ partNumber, etag: put.headers.get('etag')! });
        }
        return { session, parts };
    };

    it.each([
        ['/fs/completeWrite', (body: unknown) => body],
        ['/fs/completeBatchWrite', (body: unknown) => [body]],
    ])('%s needs every part', async (route, wrap) => {
        const path = newPath();
        await writeText(path, 'good');
        const { session, parts } = await uploadTwoParts(path, true);
        const complete = (sent: typeof parts) =>
            post(route, wrap({ uploadId: session.sessionId, parts: sent }));

        await expectBadRequest(await complete([parts[1]!]), /every part/);
        expect(await contentOf(path)).toBe('good');
    });

    it('leaves the rest of a batch to complete after one item lacks a part', async () => {
        const [bad, good] = await Promise.all([
            uploadTwoParts(newPath()),
            uploadTwoParts(newPath()),
        ]);
        const item = { uploadId: good.session.sessionId, parts: good.parts };

        await expectBadRequest(
            await post('/fs/completeBatchWrite', [
                { uploadId: bad.session.sessionId, parts: [bad.parts[0]!] },
                item,
            ]),
            /every part/,
        );

        expect((await post('/fs/completeBatchWrite', [item])).status).toBe(200);
    });
});
