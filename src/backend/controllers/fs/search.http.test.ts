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
import {
    afterAll,
    beforeAll,
    describe,
    expect,
    it,
    onTestFinished,
    vi,
} from 'vitest';
import { makeActor } from '../../core/actor.js';
import { runWithContext } from '../../core/context.js';
import {
    acquireConcurrent,
    claimRateLimit,
    peekRateLimit,
} from '../../core/http/middleware/rateLimit.js';
import type { TeamRow, TeamStoreContract } from '../../core/teams.js';
import { ReadUnansweredError } from '../../clients/database/DatabaseClient.js';
import { parseMetadataChanges } from '../../services/fileMetadata/metadataRules.js';
import { FileSearchQueryStore } from '../../stores/fileSearch/FileSearchQueryStore.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import { installSeatStub } from '../../testFixtures/seatStub.js';
import {
    createTestUser,
    setupPuterTestEnv,
    type PuterTestEnv,
    type TestUserCredentials,
} from '../../testUtil.js';
import type { IConfig } from '../../types.js';
import {
    FS_SEARCH_CONCURRENT,
    FS_SEARCH_COUNT_LIMIT,
    FS_SEARCH_LIMIT,
    FS_SEARCH_REQUEST_LIMIT,
} from './limits.js';

interface Answer {
    items: Array<{
        name: string;
        path: string;
        uuid: string;
        customMetadata?: unknown;
    }>;
    cursor?: string;
    total?: number;
    indexing?: boolean;
    sharesOmitted?: boolean;
}
interface Counts {
    total?: number;
    fields: Array<{
        name: string;
        type: string;
        values?: Array<{ value: string; count: number }>;
    }>;
    indexing?: boolean;
    sharesOmitted?: boolean;
}
type User = TestUserCredentials & { id: number; home: string };

describe('POST /fs/search', () => {
    let env: PuterTestEnv;

    beforeAll(async () => {
        env = await setupPuterTestEnv({
            fileLibrary: { metadata: true },
            enable_public_folders: true,
        } as IConfig);
    }, 180_000);

    afterAll(async () => {
        await env?.shutdown();
    });

    // -- Helpers ----------------------------------------------------------

    const post = async (route: string, token: string, body: unknown) => {
        const res = await fetch(new URL(route, env.apiOrigin), {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(body),
        });
        return {
            status: res.status,
            json: (await res.json()) as Record<string, unknown>,
        };
    };

    const search = async (token: string, body: unknown): Promise<Answer> => {
        const { status, json } = await post('/fs/search', token, body);
        expect(status, JSON.stringify(json)).toBe(200);
        return json as unknown as Answer;
    };
    const counts = async (token: string, body: unknown): Promise<Counts> => {
        const { status, json } = await post('/fs/search/counts', token, body);
        expect(status, JSON.stringify(json)).toBe(200);
        return json as unknown as Counts;
    };
    const valuesOf = ({ fields }: Counts, name: string): string[] =>
        fields
            .find((field) => field.name === name)!
            .values!.map(({ value }) => value);
    /** Names found, and what the counts say, which must agree. */
    const names = async (
        token: string,
        body: Record<string, unknown>,
    ): Promise<string[]> => {
        const found = await search(token, {
            includeTotal: true,
            limit: 200,
            ...body,
        });
        const list = found.items.map((item) => item.name).sort();
        expect(found.total).toBe(list.length);
        const counted = await counts(token, { ...body, fields: ['kind'] });
        expect(counted.total).toBe(list.length);
        expect(
            counted.fields[0]!.values!.reduce(
                (sum, { count }) => sum + count,
                0,
            ),
        ).toBe(list.length);
        return list;
    };

    const makeUser = async (): Promise<User> => {
        const user = await createTestUser(env.server, {
            username: `fsq${randomUUID().slice(0, 8)}`,
            password: 'puter-test-user-password',
        });
        const row = await env.server.stores.user.getByUsername(user.username);
        return { ...user, id: row!.id, home: `/${user.username}` };
    };
    const actorOf = async (user: User) =>
        makeActor({ user: (await env.server.stores.user.getById(user.id))! });

    /** A file, indexed with these values. */
    const add = async (
        user: User,
        path: string,
        values?: Record<string, unknown>,
    ): Promise<FSEntry> => {
        const { services } = env.server;
        const { fsEntry } = await services.fs.write(user.id, {
            fileMetadata: { path, size: 1, createMissingParents: true },
            fileContent: 'x',
        });
        if (values)
            await services.fileMetadata.set(
                [fsEntry],
                parseMetadataChanges(values),
                user.id,
            );
        await services.fileSearch.indexNow([fsEntry]);
        return fsEntry;
    };
    const entryAt = async (path: string): Promise<FSEntry> =>
        (await env.server.stores.fsEntry.getEntryByPath(path))!;
    /** Let the index catch up with moves and deletions. */
    const settle = () => env.server.services.backgroundTasks.sweep();
    /** An account whose library is indexed, so that answers don't say it isn't. */
    const makeIndexedUser = async (): Promise<User> => {
        const user = await makeUser();
        await search(user.token, { where: {} });
        await settle();
        return user;
    };

    const share = async (
        owner: User,
        entry: FSEntry,
        recipient: unknown,
        mode = 'read',
    ) => {
        const { status, json } = await post('/share', owner.token, {
            recipients: [recipient],
            items: [{ uid: entry.uuid }],
            mode,
        });
        expect(status, JSON.stringify(json)).toBe(200);
        expect(json.status, JSON.stringify(json)).toBe('success');
    };

    const makeApp = async (user: User) => {
        const actor = await actorOf(user);
        const app = (await env.server.stores.app.create(
            {
                name: `fsq-${randomUUID()}`,
                title: 'Search app',
                index_url: `https://fsq-${randomUUID()}.test/`,
            },
            { ownerUserId: user.id },
        )) as { uid: string };
        return {
            uid: app.uid,
            token: await env.server.services.auth.getUserAppToken(
                actor,
                app.uid,
            ),
            grant: (permission: string) =>
                runWithContext({ actor }, () =>
                    env.server.services.permission.grantUserAppPermission(
                        actor,
                        app.uid,
                        permission,
                    ),
                ),
        };
    };

    // -- A name search on its own -----------------------------------------

    describe('a plain name search', () => {
        it('answers as before, and starts no library', async () => {
            const user = await makeUser();
            const { services } = env.server;
            await services.fs.write(user.id, {
                fileMetadata: { path: `${user.home}/plain-one.txt`, size: 1 },
                fileContent: 'x',
            });
            for (const body of [
                { query: 'lain-o' },
                { text: 'lain-o', limit: 5 },
            ]) {
                const { status, json } = await post(
                    '/fs/search',
                    user.token,
                    body,
                );
                expect(status).toBe(200);
                expect(json).toEqual([
                    expect.objectContaining({ name: 'plain-one.txt' }),
                ]);
            }
            for (const body of [{}, { query: ' ' }, { text: '' }]) {
                expect(
                    await post('/fs/search', user.token, body),
                ).toMatchObject({
                    status: 400,
                    json: { code: 'bad_request', message: 'Missing `query`' },
                });
            }
            const libraries = await env.server.stores.fileSearch.getLibraries(
                [user.id],
                { primary: true },
            );
            expect(libraries.size).toBe(0);
        });

        it('spends its own budget and not the other one', async () => {
            const spend = async (user: User, spec: typeof FS_SEARCH_LIMIT) => {
                const key = `${spec.scope}:${user.id}`;
                await claimRateLimit(key, spec.limit, spec.window, spec.limit);
            };
            const plain = { query: 'a' };
            const filtered = { query: 'a', where: {} };
            const status = async (user: User, body: unknown) =>
                (await post('/fs/search', user.token, body)).status;

            const first = await makeUser();
            await spend(first, FS_SEARCH_REQUEST_LIMIT);
            expect(await status(first, filtered)).toBe(429);
            expect(await status(first, plain)).toBe(200);

            const second = await makeUser();
            await spend(second, FS_SEARCH_LIMIT);
            expect(await status(second, plain)).toBe(429);
            expect(await status(second, filtered)).toBe(200);

            // Nor does either leave a mark on the other.
            const third = await makeUser();
            for (const [body, spec] of [
                [plain, FS_SEARCH_REQUEST_LIMIT],
                [filtered, FS_SEARCH_LIMIT],
            ] as const) {
                const fresh = body === plain ? third : await makeUser();
                expect(await status(fresh, body)).toBe(200);
                expect(
                    await peekRateLimit(
                        `${spec.scope}:${fresh.id}`,
                        1,
                        spec.window,
                    ),
                ).toBe(true);
            }
        });

        it('refuses scoped tokens, then too many, then too many at once', async () => {
            const user = await makeUser();
            const documents = await entryAt(`${user.home}/Documents`);
            const minted = await post('/auth/create-access-token', user.token, {
                permissions: [`fs:${documents.uuid}:read`],
            });
            const find = (token: string) =>
                post('/fs/search', token, { query: 'a' });
            const { scope, limit, window } = FS_SEARCH_LIMIT;
            const key = `${scope}:${user.id}`;
            const slots = await Promise.all(
                Array.from({ length: FS_SEARCH_CONCURRENT.limit }, () =>
                    acquireConcurrent(
                        `${FS_SEARCH_CONCURRENT.scope}:${user.id}`,
                        FS_SEARCH_CONCURRENT.limit,
                    ),
                ),
            );
            try {
                expect(await find(minted.json.token as string)).toMatchObject({
                    status: 403,
                    json: { code: 'forbidden' },
                });
                expect(await peekRateLimit(key, 1, window)).toBe(true);
                // Charged, though there is no room for it to run.
                expect(await find(user.token)).toMatchObject({
                    status: 429,
                    json: { message: 'Too many concurrent requests.' },
                });
                expect(await peekRateLimit(key, 1, window)).toBe(false);
                await claimRateLimit(key, limit, window, limit);
                expect(await find(user.token)).toMatchObject({
                    status: 429,
                    json: { message: 'Too many requests.' },
                });
            } finally {
                await Promise.all(slots.map(({ release }) => release()));
            }
        });
    });

    // -- One account ------------------------------------------------------

    describe('in one account', () => {
        it('finds by words, values and the file itself, with metadata', async () => {
            const user = await makeUser();
            const docs = `${user.home}/Documents`;
            await add(user, `${docs}/Convocation One.jpg`, {
                dept: 'Fine Arts',
                year: 2018,
            });
            await add(user, `${docs}/Two.jpg`, {
                dept: 'Law',
                note: 'before convocation',
            });
            await add(user, `${docs}/Three.txt`, { dept: 'Law', year: 2019 });

            expect(
                await names(user.token, { query: 'convoc', path: docs }),
            ).toEqual(['Convocation One.jpg', 'Two.jpg']);
            expect(
                await names(user.token, { where: { dept: 'fine arts' } }),
            ).toEqual(['Convocation One.jpg']);
            expect(
                await names(user.token, {
                    where: { year: { from: 2018, to: 2019 } },
                }),
            ).toEqual(['Convocation One.jpg', 'Three.txt']);
            expect(
                await names(user.token, {
                    query: 'convocation',
                    where: { kind: 'image', dept: ['Law', 'Music'] },
                }),
            ).toEqual(['Two.jpg']);
            expect(
                await names(user.token, { where: { name: 'three.TXT' } }),
            ).toEqual(['Three.txt']);
            expect(
                await names(user.token, { query: '?!', path: docs }),
            ).toEqual([]);

            const plain = await search(user.token, {
                where: { year: 2018 },
            });
            expect(plain.items[0]).not.toHaveProperty('customMetadata');
            const full = await search(user.token, {
                query: 'one',
                where: { year: 2018 },
                customMetadata: true,
            });
            expect(full.items).toEqual([
                expect.objectContaining({
                    name: 'Convocation One.jpg',
                    path: `${docs}/Convocation One.jpg`,
                    customMetadata: { dept: 'Fine Arts', year: 2018 },
                }),
            ]);
        });

        it('finds what is inside a word by three letters or more', async () => {
            const user = await makeUser();
            const docs = `${user.home}/Documents`;
            await add(user, `${docs}/Convocation 2018.txt`);
            await add(user, `${docs}/inner.txt`, { note: 'Préconvocation' });
            await add(user, `${docs}/vocal.txt`);
            const both = ['Convocation 2018.txt', 'inner.txt'];
            const found = (query: string) =>
                names(user.token, { query, where: {} });
            expect(await found('vocation')).toEqual(both);
            expect(await found('ÉCO cat')).toEqual(['inner.txt']);
            expect(await found('voc')).toEqual([...both, 'vocal.txt']);
            // Shorter ones start a word.
            expect(await found('vo')).toEqual(['vocal.txt']);
            expect(await found('vo voc')).toEqual(['vocal.txt']);
            expect(await found('vo vocation')).toEqual([]);
            expect(await found('ation2')).toEqual([]);
        });

        it('says when files are still being indexed', async () => {
            const user = await makeUser();
            expect(
                (await search(user.token, { where: { a: 1 } })).indexing,
            ).toBe(true);
            await settle();
            expect(
                await search(user.token, { where: { a: 1 } }),
            ).not.toHaveProperty('indexing');
        });

        it('keeps ranges to numbers or to dates', async () => {
            const user = await makeUser();
            for (const [name, rating] of [
                ['low', 3],
                ['high', 9],
                ['words', 'zebra'],
                ['date', '2018-06-01'],
                ['later', '2020-01-01'],
            ] as const)
                await add(user, `${user.home}/Documents/${name}.txt`, {
                    rating,
                });
            const rated = (range: Record<string, unknown>) =>
                names(user.token, { where: { rating: range } });
            expect(await rated({ from: 5 })).toEqual(['high.txt']);
            expect(await rated({ to: 5 })).toEqual(['low.txt']);
            expect(await rated({ from: '2018', to: '2018' })).toEqual([
                'date.txt',
            ]);
            expect(await rated({ from: '2018' })).toEqual([
                'date.txt',
                'later.txt',
            ]);
        });

        it('counts what a search finds, by the fields in use', async () => {
            const user = await makeIndexedUser();
            const docs = `${user.home}/Documents`;
            for (let i = 0; i < 12; i++)
                await add(user, `${docs}/Herd/yak ${i}.txt`, {
                    title: `Yak number ${i}`,
                    assetId: 5000 + i,
                    dept: ['Law', 'Music'][i % 2],
                    year: 2015 + (i % 3),
                    tags: i < 4 ? ['Press', 'outdoor'] : ['press'],
                    dateTaken: `2018-06-${10 + i}`,
                    ...(i < 5 ? { approved: i < 2 } : {}),
                });
            await add(user, `${docs}/other.txt`, { unrelated: 'x' });
            const folder = { path: `${docs}/Herd` };
            const all = {
                total: 12,
                fields: [
                    {
                        name: 'kind',
                        type: 'text',
                        values: [{ value: 'text', count: 12 }],
                    },
                    {
                        name: 'dept',
                        type: 'text',
                        values: [
                            { value: 'Law', count: 6 },
                            { value: 'Music', count: 6 },
                        ],
                    },
                    {
                        name: 'tags',
                        type: 'list',
                        values: [
                            { value: 'Press', count: 12 },
                            { value: 'outdoor', count: 4 },
                        ],
                    },
                    { name: 'year', type: 'number' },
                    {
                        name: 'approved',
                        type: 'boolean',
                        values: [
                            { value: 'false', count: 3 },
                            { value: 'true', count: 2 },
                        ],
                    },
                    { name: 'dateTaken', type: 'date' },
                ],
            };
            expect(await counts(user.token, folder)).toEqual(all);
            expect(await counts(user.token, { query: 'yak' })).toEqual(all);

            // Few matches say little of a field, so the rest of them do.
            const few = await counts(user.token, {
                ...folder,
                where: { name: ['yak 1.txt', 'yak 4.txt'] },
            });
            expect(few.total).toBe(2);
            expect(few.fields.map(({ name }) => name).sort()).toEqual([
                'approved',
                'dateTaken',
                'dept',
                'kind',
                'tags',
                'year',
            ]);
        });

        it('counts the fields named, and nothing but the total for none', async () => {
            const user = await makeIndexedUser();
            for (const [name, title] of [
                ['a', 'One'],
                ['b', 'Two'],
            ] as const)
                await add(user, `${user.home}/Documents/${name}.txt`, {
                    title,
                    taken: '2018-06-01',
                });
            const body = { where: { taken: '2018-06-01' } };
            expect(
                await counts(user.token, {
                    ...body,
                    fields: ['title', 'taken', 'unheard'],
                }),
            ).toEqual({
                total: 2,
                fields: [
                    {
                        name: 'title',
                        type: 'text',
                        values: [
                            { value: 'One', count: 1 },
                            { value: 'Two', count: 1 },
                        ],
                    },
                    { name: 'taken', type: 'date' },
                    { name: 'unheard', type: 'text', values: [] },
                ],
            });
            expect(await counts(user.token, { ...body, fields: [] })).toEqual({
                total: 2,
                fields: [],
            });
            // Text without a word in it finds nothing.
            expect(await counts(user.token, { query: '?!' })).toEqual({
                total: 0,
                fields: [],
            });
        });

        it('reads the type of a field too few files have to notice', async () => {
            const user = await makeIndexedUser();
            const { limits } = FileSearchQueryStore;
            const { fieldSample } = limits;
            for (let i = 0; i < 6; i++)
                await add(user, `${user.home}/Documents/rare ${i}.txt`, {
                    ...(i === 0 ? { width: 5, iso: 100 } : { iso: 'auto' }),
                    ...(i === 1 ? { roll: 7 } : {}),
                });
            const ask = async () =>
                (
                    await counts(user.token, {
                        query: 'rare',
                        fields: ['iso', 'roll', 'width'],
                    })
                ).fields.map(({ type }) => type);
            try {
                expect(await ask()).toEqual(['text', 'number', 'number']);
                limits.fieldSample = 0;
                expect(await ask()).toEqual(['text', 'number', 'number']);
            } finally {
                limits.fieldSample = fieldSample;
            }
        });

        it('leaves out counts that take too long, and says which', async () => {
            const user = await makeIndexedUser();
            await add(user, `${user.home}/Documents/slow.txt`, {
                dept: 'Law',
                place: 'Hall',
            });
            const { db } = env.server.clients;
            const real = db.readAlone.bind(db);
            const alone = vi.spyOn(db, 'readAlone');
            /** Has counts fail, which unlike the page have a deadline. */
            const failCounts = (error: Error) =>
                alone.mockImplementation(async (sql, params, options) => {
                    if (options?.deadline !== undefined) throw error;
                    return real(sql, params, options);
                });
            const body = { query: 'slow', where: { dept: 'Law' } };
            const named = { ...body, fields: ['dept', 'place'] };
            const dept = {
                name: 'dept',
                type: 'text',
                values: [{ value: 'Law', count: 1 }],
            };
            try {
                failCounts(new ReadUnansweredError());
                const found = await search(user.token, {
                    ...body,
                    includeTotal: true,
                });
                expect(found.items).toHaveLength(1);
                expect(found).not.toHaveProperty('total');
                for (const asked of [body, named])
                    expect(await counts(user.token, asked)).toEqual({
                        fields: [],
                    });

                // Only the statement counting `place` is slow.
                alone.mockImplementation(async (sql, params = [], options) => {
                    if (params.includes('place'))
                        throw new ReadUnansweredError();
                    return real(sql, params, options);
                });
                expect(await counts(user.token, named)).toEqual({
                    total: 1,
                    fields: [dept],
                });

                failCounts(new Error('broken'));
                for (const [route, asked] of [
                    ['/fs/search', { ...body, includeTotal: true }],
                    ['/fs/search/counts', body],
                ] as const)
                    expect((await post(route, user.token, asked)).status).toBe(
                        500,
                    );
            } finally {
                alone.mockRestore();
            }
        });

        it('suggests the names and values in use', async () => {
            const user = await makeIndexedUser();
            const docs = `${user.home}/Documents`;
            await add(user, `${docs}/Set/one.txt`, {
                assetId: 'A1',
                tags: ['Été', 'Eternal'],
                crew: ['Ana', 'Bo'],
                shelf: 7,
            });
            await add(user, `${docs}/Set/two.txt`, {
                assetId: 'A2',
                tags: ['été', '1984'],
            });
            await add(user, `${docs}/three.txt`, {
                Asset_ID: 'b1',
                assembled: true,
                tags: ['été', 'Eton'],
            });
            const ask = (body: Record<string, unknown>) =>
                counts(user.token, body);
            const field = (name: string, type: string) => ({ name, type });
            const tags = (...values: Array<[string, number]>) => ({
                fields: [
                    {
                        ...field('tags', 'list'),
                        values: values.map(([value, count]) => ({
                            value,
                            count,
                        })),
                    },
                ],
            });

            expect(await ask({ fieldPrefix: 'ÁS' })).toEqual({
                fields: [
                    field('assembled', 'boolean'),
                    field('assetId', 'text'),
                ],
            });
            for (const typed of ['asset i', 'ASSET_ID', ' Asset-'])
                expect(await ask({ fieldPrefix: typed })).toEqual({
                    fields: [field('assetId', 'text')],
                });
            expect(await ask({ fieldPrefix: '' })).toEqual({
                fields: [
                    field('assembled', 'boolean'),
                    field('assetId', 'text'),
                    field('crew', 'list'),
                    field('kind', 'text'),
                    field('shelf', 'number'),
                    field('tags', 'list'),
                ],
            });
            for (const typed of ['-', 'set', 'asßet', '%'])
                expect(await ask({ fieldPrefix: typed })).toEqual({
                    fields: [],
                });

            const valuePrefix = 'ET';
            expect(await ask({ fields: ['tags'], valuePrefix })).toEqual(
                tags(['été', 3], ['Eternal', 1], ['Eton', 1]),
            );
            expect(await ask({ fields: ['tags'], valuePrefix: '19' })).toEqual(
                tags(['1984', 1]),
            );
            expect(
                await ask({
                    fields: ['crew', 'shelf', 'dateTaken', 'unheard'],
                    valuePrefix: 'a',
                }),
            ).toEqual({
                fields: [
                    {
                        ...field('crew', 'list'),
                        values: [{ value: 'Ana', count: 1 }],
                    },
                    field('shelf', 'number'),
                    field('dateTaken', 'date'),
                    { ...field('unheard', 'text'), values: [] },
                ],
            });

            // In a folder, and among what a search finds.
            expect(
                await ask({ path: `${docs}/Set`, fieldPrefix: 'as' }),
            ).toEqual({ fields: [field('assetId', 'text')] });
            expect(
                await ask({ where: { assembled: true }, fieldPrefix: 'asset' }),
            ).toEqual({ fields: [field('Asset_ID', 'text')] });
            expect(
                await ask({
                    path: `${docs}/Set`,
                    query: 'one',
                    fields: ['tags'],
                    valuePrefix,
                }),
            ).toEqual(tags(['Été', 1], ['Eternal', 1]));
            // What is picked of the field itself leaves its others on offer.
            expect(
                await ask({
                    where: { tags: 'eton', assembled: true },
                    fields: ['tags'],
                    valuePrefix,
                }),
            ).toEqual(tags(['été', 1], ['Eton', 1]));
            // Text without a word in it finds nothing.
            expect(await ask({ query: '?!', fieldPrefix: 'as' })).toEqual({
                fields: [],
            });

            const alone = vi
                .spyOn(env.server.clients.db, 'readAlone')
                .mockRejectedValue(new ReadUnansweredError());
            try {
                for (const body of [
                    { fieldPrefix: 'as' },
                    { fields: ['tags'], valuePrefix },
                ])
                    expect(await ask(body)).toEqual({ fields: [] });
            } finally {
                alone.mockRestore();
            }
        });

        it('suggests nothing from Trash, or from AppData unless it is named', async () => {
            const user = await makeIndexedUser();
            await add(user, `${user.home}/AppData/some-app/a.txt`, {
                gnuApp: 'Gnu app',
            });
            const gone = await add(user, `${user.home}/Documents/b.txt`, {
                gnuGone: 'Gnu gone',
            });
            const suggested = async (path?: string) =>
                (
                    await counts(user.token, {
                        ...(path ? { path } : {}),
                        fieldPrefix: 'gnu',
                    })
                ).fields.map(({ name }) => name);
            expect(await suggested()).toEqual(['gnuGone']);
            await post('/fs/move', user.token, {
                source: { uid: gone.uuid },
                destination: { path: `${user.home}/Trash` },
            });
            await vi.waitFor(async () => expect(await suggested()).toEqual([]));
            expect(await suggested(`${user.home}/AppData`)).toEqual(['gnuApp']);
            expect(await suggested(`${user.home}/Trash`)).toEqual([]);
        });

        it('answers in time while every count is stuck', async () => {
            const user = await makeIndexedUser();
            await add(user, `${user.home}/Documents/stuck.txt`);
            const { db } = env.server.clients;
            const { limits } = FileSearchQueryStore;
            const { countMs } = limits;
            const { promise: held, resolve: release } =
                Promise.withResolvers<void>();
            const alone = vi
                .spyOn(db, 'readAlone')
                .mockImplementation(async () => {
                    await held;
                    return [];
                });
            const body = { query: 'stuck', where: { isDir: false } };
            const both = { ...body, includeTotal: true };
            try {
                limits.countMs = 50;
                for (let i = 0; i < 4; i++) {
                    const found = await search(user.token, both);
                    expect(found.items).toHaveLength(1);
                    expect(found).not.toHaveProperty('total');
                    expect(await counts(user.token, body)).toEqual({
                        fields: [],
                    });
                }
                expect(alone).toHaveBeenCalledTimes(4);
            } finally {
                limits.countMs = countMs;
                release();
                alone.mockRestore();
            }
            expect((await search(user.token, both)).total).toBe(1);
        }, 10_000);

        it('keeps other values of a picked field on offer', async () => {
            const user = await makeIndexedUser();
            for (const [name, dept, place] of [
                ['a', 'Law', 'Hall'],
                ['b', 'Law', 'Lawn'],
                ['c', 'Music', 'Hall'],
            ] as const)
                await add(user, `${user.home}/Documents/${name}.txt`, {
                    dept,
                    place,
                });
            for (let i = 0; i < 12; i++)
                await add(user, `${user.home}/Documents/more ${i}.txt`, {
                    assetId: i,
                });
            const dept = {
                name: 'dept',
                type: 'text',
                values: [
                    { value: 'Law', count: 2 },
                    { value: 'Music', count: 1 },
                ],
            };
            for (const fields of [undefined, ['dept', 'kind', 'place']])
                expect(
                    await counts(user.token, {
                        where: { dept: 'Law', isDir: false },
                        fields,
                    }),
                ).toEqual({
                    total: 2,
                    fields: [
                        dept,
                        {
                            name: 'kind',
                            type: 'text',
                            values: [{ value: 'text', count: 2 }],
                        },
                        {
                            name: 'place',
                            type: 'text',
                            values: [
                                { value: 'Hall', count: 1 },
                                { value: 'Lawn', count: 1 },
                            ],
                        },
                    ],
                });
            // Other filters stay on offer too, by the type they have.
            for (const from of [5, 500])
                expect(
                    (
                        await counts(user.token, {
                            where: { assetId: { from } },
                        })
                    ).fields[0],
                ).toEqual({ name: 'assetId', type: 'number' });
            // Also when nothing is left of the matches.
            expect(
                await counts(user.token, {
                    query: 'b',
                    where: { dept: 'Music' },
                }),
            ).toEqual({
                total: 0,
                fields: [{ ...dept, values: [{ value: 'Law', count: 1 }] }],
            });
        });

        it('keeps the type of a picked field with the values on offer', async () => {
            const user = await makeIndexedUser();
            for (const [name, level] of [
                ['a', '5'],
                ['b', 5],
                ['c', 'arts'],
            ] as const)
                await add(user, `${user.home}/Documents/${name}.txt`, {
                    level,
                });
            const level = {
                name: 'level',
                type: 'text',
                values: [
                    { value: '5', count: 2 },
                    { value: 'arts', count: 1 },
                ],
            };
            for (const where of [{}, { level: '5' }, { level: 'arts' }])
                expect(
                    (await counts(user.token, { where, fields: ['level'] }))
                        .fields,
                    JSON.stringify(where),
                ).toEqual([level]);

            // Left out when finding its type is what takes too long.
            const { db } = env.server.clients;
            const real = db.readAlone.bind(db);
            const alone = vi
                .spyOn(db, 'readAlone')
                .mockImplementation(async (sql, params, options) => {
                    if (sql.includes('t.field = ? GROUP BY'))
                        throw new ReadUnansweredError();
                    return real(sql, params, options);
                });
            try {
                expect(
                    await counts(user.token, {
                        where: { level: '5' },
                        fields: ['level'],
                    }),
                ).toEqual({ total: 2, fields: [] });
            } finally {
                alone.mockRestore();
            }
        });

        it('tells long values and names apart, and finds each by its count', async () => {
            const user = await makeIndexedUser();
            const start = 'a caption that goes on '.repeat(80);
            const captions = [
                `${start}one`,
                `${start}two`,
                // Longer than its folded form, which fits the index.
                'e\u0301'.repeat(120),
            ];
            for (const [i, caption] of captions.entries())
                await add(
                    user,
                    `${user.home}/Documents/${'n'.repeat(200)}${i}.txt`,
                    { caption, description: `${start}${i}` },
                );
            const { fields } = await counts(user.token, {
                where: {},
                fields: ['caption', 'description'],
            });
            for (const { name, values } of fields) {
                expect(values).toHaveLength(3);
                for (const { value, count } of values!)
                    expect(
                        await names(user.token, { where: { [name]: value } }),
                    ).toHaveLength(count);
            }
            expect(valuesOf({ fields }, 'caption').toSorted()).toEqual(
                captions.toSorted(),
            );
            const name = `${'N'.repeat(200)}1.TXT`;
            expect(await names(user.token, { where: { name } })).toEqual([
                name.toLowerCase(),
            ]);
        });

        it('counts on a budget of its own', async () => {
            const user = await makeUser();
            const { scope, limit, window } = FS_SEARCH_COUNT_LIMIT;
            await claimRateLimit(`${scope}:${user.id}`, limit, window, limit);
            const body = { query: 'a', where: {} };
            expect(
                (await post('/fs/search/counts', user.token, body)).status,
            ).toBe(429);
            expect((await post('/fs/search', user.token, body)).status).toBe(
                200,
            );
        });

        it('stays in the folder named', async () => {
            const user = await makeUser();
            const docs = `${user.home}/Documents`;
            await add(user, `${docs}/Lib/zed in.txt`);
            await add(user, `${docs}/Lib/Sub/zed sub.txt`);
            await add(user, `${docs}/Library/zed out.txt`);
            await add(user, `${docs}/Li_/zed under.txt`);
            const at = (path: string) =>
                names(user.token, { query: 'zed', path });
            expect(await at(`${docs}/Lib`)).toEqual([
                'zed in.txt',
                'zed sub.txt',
            ]);
            expect(await at(`${docs}/Li_`)).toEqual(['zed under.txt']);
            expect(await at(`~/Documents/Lib/Sub`)).toEqual(['zed sub.txt']);
            // The folder itself is not among its own contents.
            expect(
                await names(user.token, {
                    path: `${docs}/Lib`,
                    where: { isDir: true },
                }),
            ).toEqual(['Sub']);

            expect(
                await post('/fs/search', user.token, {
                    path: `${docs}/Lib/zed in.txt`,
                }),
            ).toMatchObject({
                status: 400,
                json: { code: 'dest_is_not_a_directory' },
            });
            expect(
                (await post('/fs/search', user.token, { path: `${docs}/no` }))
                    .status,
            ).toBe(404);
        });

        it('leaves out Trash always, and AppData unless it is named', async () => {
            const user = await makeUser();
            await add(user, `${user.home}/Documents/yak kept.txt`);
            await add(user, `${user.home}/AppData/some-app/yak app.txt`);
            const gone = await add(user, `${user.home}/Documents/yak gone.txt`);
            expect(
                await names(user.token, { query: 'yak', where: {} }),
            ).toEqual(['yak gone.txt', 'yak kept.txt']);
            await post('/fs/move', user.token, {
                source: { uid: gone.uuid },
                destination: { path: `${user.home}/Trash` },
            });

            for (const [path, found] of [
                [undefined, ['yak kept.txt']],
                [user.home, ['yak app.txt', 'yak kept.txt']],
                [`${user.home}/AppData`, ['yak app.txt']],
                [`${user.home}/Trash`, []],
            ] as const) {
                const body = { query: 'yak', where: {}, ...(path && { path }) };
                const { items } = await search(user.token, body);
                expect(items.map((item) => item.name).sort()).toEqual(found);
                // Counts follow a moved file once it is indexed again.
                await vi.waitFor(async () =>
                    expect(await names(user.token, body)).toEqual(found),
                );
            }
        });

        it('pages without skipping or repeating files of one second', async () => {
            const user = await makeUser();
            const entries: FSEntry[] = [];
            for (let i = 0; i < 7; i++)
                entries.push(
                    await add(user, `${user.home}/Documents/tie ${i}.txt`),
                );
            // Of the files too, or upkeep still waiting puts their own times back.
            for (const table of ['fsentries', 'fsentry_search_docs'])
                await env.server.clients.db.write(
                    `UPDATE \`${table}\` SET \`modified\` = 5 WHERE \`user_id\` = ?`,
                    [user.id],
                );
            const seen: string[] = [];
            let cursor: string | undefined;
            do {
                const page: Answer = await search(user.token, {
                    query: 'tie',
                    where: {},
                    limit: 2,
                    cursor,
                });
                expect(page.items.length).toBeLessThanOrEqual(2);
                seen.push(...page.items.map((item) => item.name));
                cursor = page.cursor;
            } while (cursor);
            expect(seen).toEqual(entries.map((entry) => entry.name).reverse());
        });

        it('refuses a cursor of another search', async () => {
            const user = await makeUser();
            const other = await makeUser();
            for (const name of ['one', 'two'])
                await add(user, `${user.home}/Documents/cur ${name}.txt`);
            const body = { query: 'cur', where: {}, limit: 1 };
            const { cursor } = await search(user.token, body);
            expect(cursor).toBeTruthy();
            // Page size and the total may change on the way.
            expect(
                (
                    await search(user.token, {
                        ...body,
                        cursor,
                        limit: 9,
                        includeTotal: true,
                    })
                ).items,
            ).toHaveLength(1);
            for (const [token, changed] of [
                [user.token, { query: 'cu' }],
                [user.token, { where: { a: 1 } }],
                [user.token, { sortBy: 'name' }],
                [user.token, { sortOrder: 'asc' }],
                [user.token, { path: user.home }],
                [user.token, { cursor: 'nonsense' }],
                [other.token, {}],
            ] as const)
                expect(
                    await post('/fs/search', token, {
                        ...body,
                        cursor,
                        ...changed,
                    }),
                ).toMatchObject({
                    status: 400,
                    json: { code: 'bad_request' },
                });

            // The same words, but one of them asks for nothing.
            const all = await search(user.token, { path: user.home, limit: 1 });
            expect(all.cursor).toBeTruthy();
            expect(
                await post('/fs/search', user.token, {
                    path: user.home,
                    limit: 1,
                    query: '?!',
                    cursor: all.cursor,
                }),
            ).toMatchObject({ status: 400, json: { code: 'bad_request' } });
        });

        it('drops a file that changed hands since it was indexed, keeping the cursor', async () => {
            const user = await makeUser();
            const first = await add(user, `${user.home}/Documents/live a.txt`);
            const second = await add(user, `${user.home}/Documents/live b.txt`);
            const { db } = env.server.clients;
            // Upkeep still waiting would take the file out of the index first.
            const upkeep = vi
                .spyOn(env.server.services.fileSearch, 'reindex')
                .mockResolvedValue();
            onTestFinished(() => upkeep.mockRestore());
            // Indexed for this owner, but belonging to someone else by now.
            const other = await makeUser();
            await db.write(
                'UPDATE `fsentries` SET `user_id` = ? WHERE `id` = ?',
                [other.id, second.id],
            );
            await env.server.stores.fsEntry.invalidateEntryCacheById(second.id);
            const page = await search(user.token, {
                query: 'live',
                path: `${user.home}/Documents`,
                sortBy: 'name',
                sortOrder: 'desc',
                limit: 1,
            });
            expect(page.items).toEqual([]);
            expect(page.cursor).toBeTruthy();
            const next = await search(user.token, {
                query: 'live',
                path: `${user.home}/Documents`,
                sortBy: 'name',
                sortOrder: 'desc',
                limit: 1,
                cursor: page.cursor,
            });
            expect(next.items.map((item) => item.uuid)).toEqual([first.uuid]);
        });
    });

    // -- Shared items -----------------------------------------------------

    describe('across accounts', () => {
        /** An owner's folder of two files, and one file beside it. */
        const scene = async () => {
            const owner = await makeUser();
            const reader = await makeUser();
            const root = `${owner.home}/Documents/Press`;
            await add(owner, `${root}/gnu a.txt`, { dept: 'Law' });
            const inner = await add(owner, `${root}/In/gnu b.txt`, {
                dept: 'Music',
            });
            const beside = await add(
                owner,
                `${owner.home}/Documents/gnu private.txt`,
                { dept: 'Secret' },
            );
            await add(reader, `${reader.home}/Documents/gnu mine.txt`);
            return {
                owner,
                reader,
                inner,
                beside,
                folder: await entryAt(root),
                masked: `${owner.home}/${(await entryAt(root)).uuid}/Press`,
            };
        };
        const everywhere = { query: 'gnu', where: {} };

        it('finds what is shared once, under its masked path', async () => {
            const { owner, reader, folder, inner, masked } = await scene();
            expect(await names(reader.token, everywhere)).toEqual([
                'gnu mine.txt',
            ]);

            await share(owner, folder, reader.username);
            await share(owner, inner, reader.username);
            const all = ['gnu a.txt', 'gnu b.txt', 'gnu mine.txt'];
            expect(await names(reader.token, everywhere)).toEqual(all);
            const paged: string[] = [];
            let cursor: string | undefined;
            do {
                const page: Answer = await search(reader.token, {
                    ...everywhere,
                    limit: 1,
                    cursor,
                });
                for (const item of page.items) paged.push(item.path);
                cursor = page.cursor;
            } while (cursor);
            expect(paged.sort()).toEqual(
                [
                    `${masked}/gnu a.txt`,
                    `${masked}/In/gnu b.txt`,
                    `${reader.home}/Documents/gnu mine.txt`,
                ].sort(),
            );
            // The shared folder is a result too.
            expect(
                await names(reader.token, { query: 'press', where: {} }),
            ).toEqual(['Press']);

            const inside = await search(reader.token, {
                path: masked,
                where: { isDir: false },
            });
            expect(inside.items.map((item) => item.path).sort()).toEqual([
                `${masked}/In/gnu b.txt`,
                `${masked}/gnu a.txt`,
            ]);
            expect(
                valuesOf(await counts(reader.token, { path: masked }), 'dept'),
            ).toEqual(['Law', 'Music']);
        });

        it('suggests only from what the reader can read', async () => {
            const { owner, reader, folder, masked } = await scene();
            const docs = `${owner.home}/Documents`;
            await add(owner, `${docs}/Press/gnu c.txt`, {
                shot_by: 'ana',
                dept: 'Sea',
            });
            for (const name of ['d', 'e'])
                await add(owner, `${docs}/gnu ${name}.txt`, {
                    shotBy: 'Ana',
                    shotWith: 'x',
                    dept: 'SEA',
                });
            await add(owner, `${owner.home}/Public/gnu f.txt`, {
                shotPublic: 'x',
            });
            const suggested = async (body: Record<string, unknown> = {}) => {
                const names = await counts(reader.token, {
                    ...body,
                    fieldPrefix: 'shot',
                });
                const values = await counts(reader.token, {
                    ...body,
                    fields: ['dept'],
                    valuePrefix: 'se',
                });
                return [
                    ...names.fields.map(({ name }) => name),
                    ...values.fields[0]!.values!,
                ];
            };
            expect(await suggested()).toEqual([]);

            const plan = vi
                .spyOn(env.server.services.metering, 'getActorSubscription')
                .mockResolvedValue({ id: 'paid' } as never);
            try {
                await share(owner, folder, { anyone: true });
            } finally {
                plan.mockRestore();
            }
            expect(await suggested()).toEqual([]);

            await share(owner, folder, reader.username);
            // Spelled as there, whatever is more common elsewhere.
            const inFolder = ['shot_by', { value: 'Sea', count: 1 }];
            expect(await suggested()).toEqual(inFolder);
            expect(await suggested({ path: masked })).toEqual(inFolder);

            await post('/share/revoke', owner.token, {
                recipients: [reader.username, { anyone: true }],
                items: [{ uid: folder.uuid }],
            });
            expect(await suggested()).toEqual([]);
            for (const body of [
                { fieldPrefix: 'shot' },
                { fields: ['dept'], valuePrefix: 'se' },
            ])
                expect(
                    (
                        await post('/fs/search/counts', reader.token, {
                            ...body,
                            path: masked,
                        })
                    ).status,
                ).toBe(404);
        });

        it('takes a file shared by itself, and nothing beside it', async () => {
            const { owner, reader, inner } = await scene();
            await share(owner, inner, reader.username);
            expect(await names(reader.token, everywhere)).toEqual([
                'gnu b.txt',
                'gnu mine.txt',
            ]);
        });

        it('counts only what is still there, whatever the index says', async () => {
            const { owner, reader, folder, masked } = await scene();
            const root = folder.path;
            const moved = await add(owner, `${root}/gnu moved.txt`, {
                dept: 'Moved',
            });
            const given = await add(owner, `${root}/gnu given.txt`, {
                dept: 'Given',
            });
            await share(owner, folder, reader.username);
            const { db } = env.server.clients;
            const { fsEntry } = env.server.stores;
            // As left by a server that stopped before indexing the change.
            await db.write(
                'UPDATE `fsentries` SET `path` = ?, `parent_uid` = ? WHERE `id` = ?',
                [
                    `${owner.home}/Documents/gnu moved.txt`,
                    (await entryAt(`${owner.home}/Documents`)).uuid,
                    moved.id,
                ],
            );
            await db.write(
                'UPDATE `fsentries` SET `user_id` = ? WHERE `id` = ?',
                [reader.id, given.id],
            );
            for (const { id } of [moved, given])
                await fsEntry.invalidateEntryCacheById(id);

            for (const place of [{ path: masked }, { where: {} }]) {
                const body = { query: 'gnu', ...place };
                const found = await search(reader.token, {
                    ...body,
                    includeTotal: true,
                });
                const listed = found.items.map((item) => item.name).sort();
                expect(listed).toEqual(
                    'path' in place
                        ? ['gnu a.txt', 'gnu b.txt']
                        : ['gnu a.txt', 'gnu b.txt', 'gnu mine.txt'],
                );
                expect(found.total).toBe(listed.length);
                const { limits } = FileSearchQueryStore;
                const { manyMatches } = limits;
                try {
                    // Either way of counting values.
                    for (const many of [manyMatches, 0]) {
                        limits.manyMatches = many;
                        const counted = await counts(reader.token, body);
                        expect(counted.total).toBe(listed.length);
                        expect(valuesOf(counted, 'dept')).toEqual([
                            'Law',
                            'Music',
                        ]);
                    }
                } finally {
                    limits.manyMatches = manyMatches;
                }
            }
        });

        it('stops with the share', async () => {
            const { owner, reader, folder, masked } = await scene();
            await share(owner, folder, reader.username);
            const { cursor } = await search(reader.token, {
                ...everywhere,
                limit: 1,
            });
            await post('/share/revoke', owner.token, {
                recipients: [reader.username],
                items: [{ uid: folder.uuid }],
            });
            expect(await names(reader.token, everywhere)).toEqual([
                'gnu mine.txt',
            ]);
            const rest = await search(reader.token, {
                ...everywhere,
                cursor,
            });
            expect(
                rest.items.every((item) => item.path.startsWith(reader.home)),
            ).toBe(true);
            const left = await counts(reader.token, everywhere);
            expect(left.total).toBe(1);
            expect(left.fields.map(({ name }) => name)).toEqual(['kind']);
            for (const route of ['/fs/search', '/fs/search/counts']) {
                const named = await post(route, reader.token, {
                    path: masked,
                    includeTotal: true,
                    fields: ['dept'],
                });
                expect(named.status).toBe(404);
                expect(JSON.stringify(named.json)).not.toMatch(/Law|gnu/);
            }
        });

        it('refuses an outsider the folder', async () => {
            const { reader, folder, masked } = await scene();
            for (const path of [
                folder.path,
                masked,
                `/${folder.path.split('/')[1]}`,
            ]) {
                for (const route of ['/fs/search', '/fs/search/counts']) {
                    const { status, json } = await post(route, reader.token, {
                        path,
                        includeTotal: true,
                    });
                    expect([403, 404]).toContain(status);
                    expect(json).not.toHaveProperty('total');
                }
            }
        });

        it('never brings up a link share, or a Public folder', async () => {
            const { owner, reader, folder, masked } = await scene();
            await add(owner, `${owner.home}/Public/gnu public.txt`);
            const plan = vi
                .spyOn(env.server.services.metering, 'getActorSubscription')
                .mockResolvedValue({ id: 'paid' } as never);
            try {
                await share(owner, folder, { anyone: true });
                expect(await names(reader.token, everywhere)).toEqual([
                    'gnu mine.txt',
                ]);
                // Someone holding the link may search what it opens.
                expect(
                    await names(reader.token, { query: 'gnu', path: masked }),
                ).toEqual(['gnu a.txt', 'gnu b.txt']);
            } finally {
                plan.mockRestore();
            }
        });

        it('has an owner indexed for those they shared with by name only', async () => {
            const [owner, reader] = [await makeUser(), await makeUser()];
            // Only then is their Public folder open.
            await env.server.stores.user.update(owner.id, {
                email_confirmed: 1,
            });
            const write = (path: string) =>
                env.server.services.fs.write(owner.id, {
                    fileMetadata: { path, size: 1, createMissingParents: true },
                    fileContent: 'x',
                });
            await write(`${owner.home}/Public/In/gnu public.txt`);
            await write(`${owner.home}/Documents/Press/gnu a.txt`);
            const hasLibrary = async () =>
                (
                    await env.server.stores.fileSearch.getLibraries(
                        [owner.id],
                        { primary: true },
                    )
                ).has(owner.id);
            const open = `${owner.home}/Public`;

            // The first one finds nothing, and isn't told to wait for it.
            const body = { query: 'gnu', path: open, includeTotal: true };
            expect(await search(reader.token, body)).toEqual({
                items: [],
                total: 0,
            });
            expect(await counts(reader.token, body)).toEqual({
                total: 0,
                fields: [],
            });
            expect(await hasLibrary()).toBe(false);

            const press = await entryAt(`${owner.home}/Documents/Press`);
            await share(owner, press, reader.username);
            const shared = {
                query: 'gnu',
                path: `${owner.home}/${press.uuid}/Press`,
            };
            expect((await search(reader.token, shared)).indexing).toBe(true);
            expect(await hasLibrary()).toBe(true);
            await settle();
            expect(await names(reader.token, shared)).toEqual(['gnu a.txt']);
            // Indexed by now, for someone else.
            expect(
                await names(reader.token, { query: 'gnu', path: open }),
            ).toEqual(['gnu public.txt']);
        });

        it('leaves room for everyone who shared something', async () => {
            const { owner, reader, folder } = await scene();
            const busy = await makeUser();
            const paths = Array.from(
                { length: 101 },
                (_, i) => `${busy.home}/${i}`,
            );
            for (const path of paths)
                await env.server.services.fs.mkdir(busy.id, { path });
            await add(busy, `${busy.home}/10/gnu busy.txt`);
            const folders =
                await env.server.stores.fsEntry.getEntriesByPaths(paths);
            const uids = [...folders.values()].map(({ uuid }) => uuid);
            for (let i = 0; i < uids.length; i += 50) {
                const { json } = await post('/share', busy.token, {
                    recipients: [reader.username],
                    items: uids.slice(i, i + 50).map((uid) => ({ uid })),
                    mode: 'read',
                });
                expect(json.status, JSON.stringify(json)).toBe('success');
            }
            await share(owner, folder, reader.username);

            // Which ones it looks in doesn't go by what is cached.
            await env.server.stores.fsEntry.invalidateEntryCacheByUuid(
                folders.get(`${busy.home}/10`)!.uuid,
            );
            const all = ['gnu a.txt', 'gnu b.txt', 'gnu busy.txt'];
            expect(await names(reader.token, everywhere)).toEqual([
                ...all,
                'gnu mine.txt',
            ]);
            const omits = async (body: unknown) => [
                (await search(reader.token, body)).sharesOmitted,
                (await counts(reader.token, body)).sharesOmitted,
            ];
            expect(await omits(everywhere)).toEqual([true, true]);
            const own = { query: 'gnu', path: reader.home };
            expect(await omits(own)).toEqual([undefined, undefined]);

            const blocked = await post('/share/blocks', reader.token, {
                username: busy.username,
            });
            expect(blocked.status).toBe(200);
            expect(await names(reader.token, everywhere)).toEqual([
                'gnu a.txt',
                'gnu b.txt',
                'gnu mine.txt',
            ]);
            expect(await omits(everywhere)).toEqual([undefined, undefined]);
        });

        it('forgets what its owner trashed', async () => {
            const { owner, reader, folder } = await scene();
            await share(owner, folder, reader.username);
            await post('/fs/move', owner.token, {
                source: { uid: folder.uuid },
                destination: { path: `${owner.home}/Trash` },
            });
            expect(await names(reader.token, everywhere)).toEqual([
                'gnu mine.txt',
            ]);
            expect(await names(owner.token, everywhere)).toEqual([
                'gnu private.txt',
            ]);
        });

        it('follows team membership', async () => {
            const { owner, reader, folder } = await scene();
            const uid = randomUUID();
            const { db } = env.server.clients;
            await db.write(
                'INSERT INTO `group` (`uid`, `owner_user_id`, `kind`, `name`, `extra`, `metadata`) VALUES (?, ?, ?, ?, ?, ?)',
                [uid, owner.id, 'team', 'Photos', '{}', '{}'],
            );
            const [row] = await db.read(
                'SELECT `id` FROM `group` WHERE `uid` = ?',
                [uid],
            );
            const team = {
                id: Number(row!.id),
                uid,
                owner_user_id: owner.id,
                kind: 'team',
                name: 'Photos',
                handle: `t-${uid.slice(0, 8)}`,
                deleted_at: null,
            } as TeamRow;
            const members = new Set([owner.id, reader.id]);
            for (const member of members)
                await db.write(
                    'INSERT INTO `jct_user_group` (`user_id`, `group_id`) VALUES (?, ?)',
                    [member, team.id],
                );
            const restore = installSeatStub(env.server as never, []);
            Object.assign(env.server.stores.team as TeamStoreContract, {
                getByUid: async (wanted: string) =>
                    wanted === uid ? team : null,
                getByIdIncludingDeleted: async () => team,
                getByIdsIncludingDeleted: async () =>
                    new Map([[team.id, team]]),
                isMember: async (_uid: string, id: number) => members.has(id),
                listGroupIdsForUser: async (id: number) =>
                    members.has(id) ? [team.id] : [],
                listMemberIdsByGroupId: async () => [...members],
                memberIdsAmong: async (_uid: string, ids: number[]) =>
                    ids.filter((id) => members.has(id)),
            } satisfies Partial<TeamStoreContract>);
            try {
                await share(owner, folder, { team: uid });
                expect(await names(reader.token, everywhere)).toEqual([
                    'gnu a.txt',
                    'gnu b.txt',
                    'gnu mine.txt',
                ]);
                expect(await names(owner.token, everywhere)).toEqual([
                    'gnu a.txt',
                    'gnu b.txt',
                    'gnu private.txt',
                ]);
                // What the team has isn't theirs to refuse.
                await post('/share/blocks', reader.token, {
                    username: owner.username,
                });
                expect(await names(reader.token, everywhere)).toHaveLength(3);
                // Out of the team, while a stale list still names it.
                await db.write(
                    'DELETE FROM `jct_user_group` WHERE `user_id` = ? AND `group_id` = ?',
                    [reader.id, team.id],
                );
                await env.server.services.permission.bumpPermissionCacheForUsernames(
                    [reader.username],
                );
                expect(await names(reader.token, everywhere)).toEqual([
                    'gnu mine.txt',
                ]);
                members.delete(reader.id);
                expect(await names(reader.token, everywhere)).toEqual([
                    'gnu mine.txt',
                ]);
            } finally {
                restore();
            }
        });
    });

    // -- Apps and tokens --------------------------------------------------

    describe('through an app or a token', () => {
        it('gives an app without a path the name search', async () => {
            const user = await makeUser();
            const app = await makeApp(user);
            const own = `${user.home}/AppData/${app.uid}`;
            await add(user, `${own}/emu own.txt`);
            await add(user, `${own}/plain.txt`, { note: 'emu inside' });
            await add(user, `${user.home}/Documents/emu kept.txt`);
            const { json: old } = await post('/fs/search', app.token, {
                query: 'emu',
            });
            expect(old).toEqual([
                expect.objectContaining({ name: 'emu own.txt' }),
            ]);
            for (const extra of [
                { cursor: null },
                { path: null, where: { note: 'x' }, includeTotal: true },
                { sortBy: 'nonsense', customMetadata: true },
            ])
                expect(
                    await post('/fs/search', app.token, {
                        query: 'emu',
                        ...extra,
                    }),
                ).toEqual({ status: 200, json: old });
            expect(
                await post('/fs/search', app.token, { where: { note: 'x' } }),
            ).toMatchObject({
                status: 400,
                json: { message: 'Missing `query`' },
            });

            // It has nothing to count by either.
            for (const body of [
                { query: 'emu' },
                { fieldPrefix: 'n' },
                { fields: ['note'], valuePrefix: 'e' },
            ])
                expect(
                    await post('/fs/search/counts', app.token, body),
                ).toMatchObject({ status: 400, json: { code: 'bad_request' } });

            // An app starts no library, and spends the name search's budget.
            const other = await makeUser();
            const { token } = await makeApp(other);
            await post('/fs/search', token, { query: 'emu', cursor: null });
            expect(
                (
                    await env.server.stores.fileSearch.getLibraries(
                        [other.id],
                        { primary: true },
                    )
                ).size,
            ).toBe(0);
        });

        it('keeps the cursor of one app from another', async () => {
            const user = await makeUser();
            const [one, two] = [await makeApp(user), await makeApp(user)];
            const docs = `${user.home}/Documents`;
            for (const name of ['a', 'b'])
                await add(user, `${docs}/Pin/emu ${name}.txt`);
            const pin = await entryAt(`${docs}/Pin`);
            for (const app of [one, two])
                await app.grant(`fs:${pin.uuid}:read`);
            const body = { query: 'emu', path: pin.path, limit: 1 };
            const { cursor } = await search(one.token, body);
            expect(
                (await search(one.token, { ...body, cursor })).items,
            ).toEqual([expect.objectContaining({ name: 'emu a.txt' })]);
            for (const token of [two.token, user.token])
                expect(
                    await post('/fs/search', token, { ...body, cursor }),
                ).toMatchObject({ status: 400, json: { code: 'bad_request' } });
        });

        it('gives an app the folder it was granted', async () => {
            const user = await makeUser();
            const app = await makeApp(user);
            const granted = await add(
                user,
                `${user.home}/Documents/Given/emu given.txt`,
            );
            await add(user, `${user.home}/Documents/emu kept.txt`);
            const given = await entryAt(`${user.home}/Documents/Given`);

            const attempt = (path: string) =>
                post('/fs/search', app.token, { query: 'emu', path });
            expect((await attempt(given.path)).status).toBe(404);
            await app.grant(`fs:${given.uuid}:read`);
            expect(
                await names(app.token, { query: 'emu', path: given.path }),
            ).toEqual([granted.name]);
            for (const path of [user.home, `${user.home}/Documents`])
                expect((await attempt(path)).status).toBe(404);
        });

        it('keeps other apps data out of a home an app can read', async () => {
            const user = await makeUser();
            const app = await makeApp(user);
            await add(user, `${user.home}/AppData/${app.uid}/emu own.txt`);
            await add(user, `${user.home}/AppData/app-other/emu other.txt`);
            await add(user, `${user.home}/Documents/emu doc.txt`);
            const home = await entryAt(user.home);
            await app.grant(`fs:${home.uuid}:read`);
            expect(
                await names(app.token, { query: 'emu', path: user.home }),
            ).toEqual(['emu doc.txt']);
            expect(
                await names(app.token, {
                    query: 'emu',
                    path: `${user.home}/AppData`,
                }),
            ).toEqual(['emu own.txt']);
        });

        it('holds a scoped token to the folder it was given', async () => {
            const user = await makeUser();
            await add(user, `${user.home}/Documents/Given/elk in.txt`);
            await add(user, `${user.home}/Documents/elk out.txt`);
            const given = await entryAt(`${user.home}/Documents/Given`);
            const minted = await post('/auth/create-access-token', user.token, {
                permissions: [`fs:${given.uuid}:read`],
            });
            const token = minted.json.token as string;
            expect(
                await names(token, { query: 'elk', path: given.path }),
            ).toEqual(['elk in.txt']);
            for (const [route, extra] of [
                ['/fs/search', {}],
                ['/fs/search/counts', {}],
                ['/fs/search/counts', { fieldPrefix: '' }],
            ] as const)
                expect(
                    await post(route, token, {
                        query: 'elk',
                        where: {},
                        ...extra,
                    }),
                ).toMatchObject({ status: 403, json: { code: 'forbidden' } });
            expect([403, 404]).toContain(
                (
                    await post('/fs/search', token, {
                        query: 'elk',
                        path: `${user.home}/Documents`,
                    })
                ).status,
            );
            // A full-access token has the account's own reach.
            expect(
                await names(user.apiToken, { query: 'elk', where: {} }),
            ).toEqual(['elk in.txt', 'elk out.txt']);
        });
    });
});

describe('POST /fs/search with the feature off', () => {
    let env: PuterTestEnv;

    beforeAll(async () => {
        env = await setupPuterTestEnv();
    }, 180_000);

    afterAll(async () => {
        await env?.shutdown();
    });

    it('knows only the name search', async () => {
        const send = async (body: unknown, route = '/fs/search') => {
            const res = await fetch(new URL(route, env.apiOrigin), {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    authorization: `Bearer ${env.users.user.token}`,
                },
                body: JSON.stringify(body),
            });
            return { status: res.status, json: await res.json() };
        };
        expect(await send({ query: 'nothing-named-so' })).toEqual({
            status: 200,
            json: [],
        });
        for (const answer of [
            await send({ query: 'a', cursor: null }),
            await send({ query: 'a' }, '/fs/search/counts'),
            await send({ fieldPrefix: 'a' }, '/fs/search/counts'),
        ])
            expect(answer).toMatchObject({
                status: 404,
                json: { code: 'not_enabled' },
            });
    });
});
