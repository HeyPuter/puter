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
    afterEach,
    beforeAll,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import { ReadUnansweredError } from '../clients/database/DatabaseClient.js';
import type { PuterServer } from '../server.js';
import { parseFileSearchRequest } from '../services/fileSearch/searchRequest.js';
import {
    nameKey,
    splitWords,
    termLabel,
    termStart,
    termValue,
} from '../services/fileSearch/normalise.js';
import {
    FileSearchQueryStore,
    type SearchCondition,
    type SearchPosition,
    type SearchScope,
    type SearchSortBy,
    type SearchSortOrder,
} from '../stores/fileSearch/FileSearchQueryStore.js';

interface Folder {
    id: number;
    path: string;
}
interface File extends Folder {
    owner: number;
    folder: string;
    name: string;
    modified: number;
    size: number;
    isDir: boolean;
    words: string[];
    values: Record<string, Array<string | number>>;
}

const { limits } = FileSearchQueryStore;
const LIMITS = { ...limits };

/** Repeatable pseudo-random numbers in [0, 1). */
const randomFrom = (seed: number) => () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
};

/** What `condition` says of `file`, worked out without the database. */
const holds = (
    condition: SearchCondition,
    file: File,
    nameOf: (file: File) => string,
): boolean => {
    const column = (name: string) =>
        ({
            modified: file.modified,
            size: file.size,
            name_key: nameOf(file),
            is_dir: file.isDir ? 1 : 0,
        })[name]!;
    const terms = (field: string) =>
        (file.values[field] ?? []).map((value) => termValue(value));
    switch (condition.type) {
        case 'word':
            return file.words.some((word) =>
                condition.inside
                    ? word.includes(condition.word)
                    : word.startsWith(condition.word),
            );
        case 'anyOf':
            return terms(condition.field).some((value) =>
                condition.values.includes(value),
            );
        case 'allOf':
            return condition.values.every((value) =>
                terms(condition.field).includes(value),
            );
        case 'range':
            return terms(condition.field).some(
                (value) =>
                    value >= (condition.from ?? '') &&
                    (condition.to === undefined || value <= condition.to),
            );
        case 'columnIs':
            return column(condition.column) === condition.value;
        case 'columnIn':
            return condition.values.includes(column(condition.column));
        case 'columnRange': {
            const value = column(condition.column) as number;
            return (
                value >= (condition.from ?? -Infinity) &&
                value <= (condition.to ?? Infinity)
            );
        }
    }
};

const covers = (scopes: SearchScope[], file: File): boolean =>
    scopes.some(
        (scope) =>
            scope.ownerId === file.owner &&
            (scope.entryIds.includes(file.id) ||
                scope.folders.some((path) =>
                    `${file.folder}/`.startsWith(`${path}/`),
                )) &&
            !scope.excluded.some(
                ({ id, path }) =>
                    file.id === id || `${file.folder}/`.startsWith(`${path}/`),
            ),
    );

/**
 * The query store against a random library of two owners, checked against the
 * same search done in memory. Runs once per database engine.
 */
export const describeFileSearchQueries = (
    engine: string,
    boot: () => Promise<PuterServer>,
): void => {
    describe(`file search queries (${engine})`, () => {
        let server: PuterServer;
        const owners: Array<{ id: number; home: string }> = [];
        const folders = new Map<string, Folder>();
        const files: File[] = [];
        // MySQL takes no notice of trailing spaces.
        const nameOf = (file: File): string =>
            engine === 'mysql'
                ? nameKey(file.name).trimEnd()
                : nameKey(file.name);

        const insert = async (
            owner: number,
            path: string,
            { isDir = false, modified = 0, size = 0 } = {},
        ): Promise<number> => {
            const uuid = randomUUID();
            const { db } = server.clients;
            await db.write(
                'INSERT INTO `fsentries` (`uuid`, `name`, `path`, `user_id`, `is_dir`, `modified`, `size`) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [
                    uuid,
                    path.slice(path.lastIndexOf('/') + 1),
                    path,
                    owner,
                    db.booleanValue(isDir),
                    modified,
                    size,
                ],
            );
            const [row] = await db.pread(
                'SELECT `id` FROM `fsentries` WHERE `uuid` = ?',
                [uuid],
            );
            return Number(row!.id);
        };

        const add = async (
            owner: number,
            folder: string,
            name: string,
            {
                modified = 1000,
                size = 1,
                isDir = false,
                values = {},
            }: Partial<
                Pick<File, 'modified' | 'size' | 'isDir' | 'values'>
            > = {},
        ): Promise<File> => {
            const path = `${folder}/${name}`;
            const file: File = {
                id: await insert(owner, path, { isDir, modified, size }),
                path,
                owner,
                folder,
                name,
                modified,
                size,
                isDir,
                words: splitWords(name),
                values,
            };
            if (isDir) folders.set(path, file);
            await server.stores.fileSearch.replaceDocs(
                [
                    {
                        entryId: file.id,
                        userId: owner,
                        parentId: folders.get(folder)!.id,
                        isDir,
                        modified,
                        size,
                        nameKey: nameKey(name),
                        words: ` ${file.words.join(' ')} `,
                        revision: 0,
                        digest: '',
                        terms: Object.entries(values).flatMap(([field, list]) =>
                            list.map((value) => ({
                                field,
                                value: termValue(value),
                                label: termLabel(value),
                            })),
                        ),
                    },
                ],
                [],
            );
            files.push(file);
            return file;
        };

        const remove = async (file: File) => {
            files.splice(files.indexOf(file), 1);
            await server.clients.db.write(
                'DELETE FROM `fsentries` WHERE `id` = ?',
                [file.id],
            );
        };

        const scopeOf = (
            owner: number,
            paths: string[],
            rest: Partial<SearchScope> = {},
        ): SearchScope => ({
            ownerId: owners[owner]!.id,
            folders: paths.map((path) => owners[owner]!.home + path),
            entryIds: [],
            excluded: [],
            ...rest,
        });
        const everything = () => [
            scopeOf(0, [''], { wholeHome: true }),
            scopeOf(1, [''], { wholeHome: true }),
        ];

        const expected = (
            scopes: SearchScope[],
            conditions: SearchCondition[],
        ) =>
            files.filter(
                (file) =>
                    covers(scopes, file) &&
                    conditions.every((condition) =>
                        holds(condition, file, nameOf),
                    ),
            );

        /** Every page to the end. */
        const readAll = async (
            scopes: SearchScope[],
            conditions: SearchCondition[],
            sortBy: SearchSortBy = 'modified',
            sortOrder: SearchSortOrder = 'desc',
            limit = 13,
        ) => {
            const pages: number[][] = [];
            let after: SearchPosition | undefined;
            do {
                const page = await server.stores.fileSearchQuery.page(
                    scopes,
                    conditions,
                    { sortBy, sortOrder, after, limit },
                );
                pages.push(page.rows.map((row) => row.id));
                after = page.next;
                if (pages.length > 2000) throw new Error('no end of pages');
            } while (after);
            return pages;
        };

        const sorted = (
            list: File[],
            sortBy: SearchSortBy,
            sortOrder: SearchSortOrder,
        ): number[] => {
            const value = (file: File) =>
                sortBy === 'name' ? nameOf(file) : file[sortBy];
            const ordered = [...list].sort((a, b) => {
                const [x, y] = [value(a), value(b)];
                return x < y ? -1 : x > y ? 1 : a.id - b.id;
            });
            if (sortOrder === 'desc') ordered.reverse();
            return ordered.map((file) => file.id);
        };

        const word = (value: string): SearchCondition => ({
            type: 'word',
            word: value,
        });
        const inside = (value: string): SearchCondition => ({
            type: 'word',
            word: value,
            inside: true,
        });
        const is = (
            field: string,
            ...values: Array<string | number>
        ): SearchCondition => ({
            type: 'anyOf',
            field,
            values: values.map((value) => termValue(value)),
        });

        /** The values of `field` that start with `start`, spelled one way. */
        const valuesIn = (matches: File[], field: string, start: string) => {
            const counts = new Map<string, { label: string; count: number }>();
            for (const file of matches)
                for (const value of file.values[field] ?? []) {
                    const label = String(value);
                    if (!label.toLowerCase().startsWith(start)) continue;
                    const term = termValue(value);
                    const count = counts.get(term)?.count ?? 0;
                    counts.set(term, { label, count: count + 1 });
                }
            return [...counts]
                .map(([term, found]) => ({ term, ...found }))
                .sort(
                    (a, b) => b.count - a.count || (a.term < b.term ? -1 : 1),
                );
        };

        beforeAll(async () => {
            server = await boot();
            const random = randomFrom(7);
            const pick = <T>(list: readonly T[]): T =>
                list[Math.floor(random() * list.length)]!;
            for (let i = 0; i < 2; i++) {
                const username = `q${i}${randomUUID().slice(0, 8)}`;
                const user = await server.stores.user.create({
                    username,
                    uuid: randomUUID(),
                    password: null,
                    email: null,
                });
                const home = `/${username}`;
                owners.push({ id: user.id, home });
                folders.set(home, {
                    id: await insert(user.id, home, { isDir: true }),
                    path: home,
                });
                const paths = ['/Lib', '/Lib/Sub', '/Lib/Sub/Deep', '/Library'];
                for (const path of paths) {
                    const at = path.lastIndexOf('/');
                    await add(
                        user.id,
                        home + path.slice(0, at),
                        path.slice(at + 1),
                        { isDir: true, modified: 1003 },
                    );
                }
                for (let n = 0; n < 90; n++) {
                    await add(
                        user.id,
                        home + pick(['', ...paths]),
                        `${pick(['red', 'reed', 'blue', 'Été'])} ${pick(['fox', 'dog'])}${pick(['', ' b', ' '])}`,
                        {
                            modified: 1000 + Math.floor(random() * 6),
                            size: Math.floor(random() * 4),
                            values: {
                                dept: [pick(['Arts', 'Law'])],
                                year: [pick([2016, 2017, 2018])],
                                tags: [pick(['a', 'b']), pick(['c', 'd'])],
                            },
                        },
                    );
                }
            }
        }, 240_000);

        afterAll(async () => {
            await server?.shutdown();
        });

        afterEach(() => {
            Object.assign(limits, LIMITS);
        });

        const searches: Array<[string, SearchCondition[]]> = [
            ['nothing asked', []],
            ['a word prefix', [word('re')]],
            ['two words', [word('red'), word('fox')]],
            ['the inside of a word', [inside('ee')]],
            [
                'insides, a start and a value',
                [inside('ed'), inside('ox'), word('r'), is('dept', 'law')],
            ],
            ['a value', [is('dept', 'arts')]],
            [
                'words and values',
                [word('r'), is('year', 2016, 2018), is('tags', 'a')],
            ],
            ['both of two tags', [is('tags', 'a'), is('tags', 'c')]],
            [
                'all of two tags at once',
                [{ ...is('tags', 'a', 'c'), type: 'allOf' } as SearchCondition],
            ],
            ['any of two tags of a file', [is('tags', 'a', 'c')]],
            [
                'a range of numbers',
                [
                    {
                        type: 'range',
                        field: 'year',
                        from: termValue(2017),
                        to: termValue(2018),
                    },
                ],
            ],
            [
                'columns',
                [
                    { type: 'columnRange', column: 'modified', from: 1002 },
                    { type: 'columnIn', column: 'size', values: [1, 2] },
                    { type: 'columnIs', column: 'is_dir', value: 0 },
                ],
            ],
            [
                'a name',
                [
                    {
                        type: 'columnIn',
                        column: 'name_key',
                        values: [nameKey('Red Fox')],
                    },
                ],
            ],
            ['folders', [{ type: 'columnIs', column: 'is_dir', value: 1 }]],
            ['no match', [word('zebra')]],
        ];

        // Each start of a query, and walks of a few files at a time.
        const plans: Array<[string, Partial<typeof LIMITS>]> = [
            ['the rarest condition', {}],
            [
                'a small scope',
                { pageMatches: 0, totalMatches: 0, firstMatches: 1 },
            ],
            [
                'a walk',
                {
                    pageMatches: 0,
                    pageScope: 0,
                    totalScope: 0,
                    walk: 30,
                    firstWalk: 5,
                    firstMatches: 1,
                },
            ],
        ];

        describe.each(plans)('starting from %s', (_plan, lowered) => {
            it.each(searches)(
                'pages, counts, orders and starts: %s',
                async (_name, conditions) => {
                    Object.assign(limits, lowered);
                    // Each scope in another order: engines emulated in tests
                    // are too slow for all of them.
                    for (const [scopes, by, order] of [
                        [everything(), 'modified', 'desc'],
                        [[scopeOf(0, ['/Lib'])], 'name', 'asc'],
                        [
                            [
                                scopeOf(0, ['/Lib/Sub']),
                                scopeOf(1, ['/Library']),
                            ],
                            'size',
                            'desc',
                        ],
                    ] as const) {
                        const matches = expected([...scopes], conditions);
                        const pages = await readAll(
                            [...scopes],
                            conditions,
                            by,
                            order,
                        );
                        expect(pages.flat()).toEqual(
                            sorted(matches, by, order),
                        );
                        expect(
                            await server.stores.fileSearchQuery.count(
                                [...scopes],
                                conditions,
                            ),
                        ).toBe(matches.length);

                        const store = server.stores.fileSearchQuery;
                        const uses = await store.fieldsStartingWith(
                            [...scopes],
                            conditions,
                            '',
                        );
                        expect(uses.map(({ field }) => field)).toEqual(
                            ['dept', 'tags', 'year'].filter((field) =>
                                matches.some((file) => file.values[field]),
                            ),
                        );
                        for (const [field, start] of [
                            ['dept', 'a'],
                            ['tags', ''],
                        ] as const)
                            expect(
                                await store.valuesStartingWith(
                                    [...scopes],
                                    conditions,
                                    field,
                                    termStart(start),
                                ),
                            ).toEqual(valuesIn(matches, field, start));
                    }
                },
                60_000,
            );
        });

        it('returns short pages while it walks', async () => {
            Object.assign(limits, plans[2]![1]);
            const pages = await readAll(everything(), [
                word('blue'),
                is('dept', 'arts'),
                is('year', 2016),
            ]);
            expect(pages.some((page) => page.length === 0)).toBe(true);
            expect(pages.every((page) => page.length <= 13)).toBe(true);
        });

        it('fills pages when it does not have to walk', async () => {
            const pages = await readAll(everything(), [is('dept', 'arts')]);
            expect(pages.slice(0, -1).every((page) => page.length === 13)).toBe(
                true,
            );
        });

        // Counted from the matches, or from everything less the rest.
        const ways: Array<[string, { atLeast?: number }]> = [
            ['the matches', {}],
            ['everything else', { atLeast: 1_000_000 }],
        ];

        it.each(ways)(
            'counts values, most common first, from %s',
            async (_name, options) => {
                limits.manyMatches = 0;
                for (const [scopes, conditions] of [
                    [[everything()[0]!], []],
                    [[everything()[0]!], [word('red')]],
                    [[everything()[0]!], [is('tags', 'a'), is('year', 2016)]],
                    [
                        [scopeOf(1, ['/Lib', '/Library'], { checkLive: true })],
                        [is('dept', 'law')],
                    ],
                    [everything(), [word('red')]],
                ] as Array<[SearchScope[], SearchCondition[]]>) {
                    const found =
                        await server.stores.fileSearchQuery.fieldValues(
                            scopes,
                            conditions,
                            ['dept', 'year', 'tags', 'none'],
                            options,
                        );
                    expect([...found.keys()]).toEqual([
                        'dept',
                        'year',
                        'tags',
                        'none',
                    ]);
                    for (const [field, values] of found) {
                        const counts = new Map<string, number>();
                        for (const file of expected(scopes, conditions))
                            for (const value of file.values[field] ?? [])
                                counts.set(
                                    String(value),
                                    (counts.get(String(value)) ?? 0) + 1,
                                );
                        expect(values).toEqual(
                            [...counts]
                                .map(([label, count]) => {
                                    const asked = field === 'year';
                                    return {
                                        term: termValue(
                                            asked ? Number(label) : label,
                                        ),
                                        label,
                                        count,
                                    };
                                })
                                .sort(
                                    (a, b) =>
                                        b.count - a.count ||
                                        (a.term < b.term ? -1 : 1),
                                ),
                        );
                    }
                }
            },
        );

        it.each(ways)(
            'spells a value as a match does, from %s',
            async (_name, options) => {
                limits.manyMatches = 0;
                const { id, home } = owners[0]!;
                const added = [
                    await add(id, home, 'ibex one', {
                        values: { place: ['HIDDEN Lake'] },
                    }),
                    await add(id, `${home}/Lib`, 'ibex two', {
                        values: { place: ['Hidden lake'] },
                    }),
                ];
                const found = await server.stores.fileSearchQuery.fieldValues(
                    [scopeOf(0, ['/Lib'])],
                    [],
                    ['place'],
                    options,
                );
                expect(found.get('place')).toEqual([
                    { term: 'hidden lake', label: 'Hidden lake', count: 1 },
                ]);
                for (const file of added) await remove(file);
            },
        );

        it('finds the fields in use, the most used first', async () => {
            const conditions = [word('red')];
            const use = async (field?: string) =>
                server.stores.fileSearchQuery.fieldsInUse(
                    everything(),
                    conditions,
                    undefined,
                    field,
                );
            const matches = expected(everything(), conditions);
            const values = (field: string) =>
                matches
                    .flatMap((file) => file.values[field] ?? [])
                    .map((value) => termValue(value))
                    .sort();
            expect(await use()).toEqual(
                ['dept', 'tags', 'year'].map((field) => ({
                    field,
                    files: matches.length,
                    values: values(field).length,
                    different: new Set(values(field)).size,
                    first: values(field)[0],
                    last: values(field).at(-1),
                })),
            );
            expect(await use('tags')).toEqual(
                (await use()).filter(({ field }) => field === 'tags'),
            );
            limits.fieldSample = 10;
            for (const { files } of await use()) expect(files).toBe(10);
        });

        describe('by how they start', () => {
            const store = () => server.stores.fileSearchQuery;
            const fieldsWith = async (
                start: string,
                scopes = everything(),
                conditions: SearchCondition[] = [],
            ) =>
                (
                    await store().fieldsStartingWith(scopes, conditions, start)
                ).map(({ field }) => field);
            const withFiles = async (
                values: Array<[string, File['values'], owner?: number]>,
                run: () => Promise<void>,
            ) => {
                const added: File[] = [];
                for (const [folder, value, owner = 0] of values) {
                    const { id, home } = owners[owner]!;
                    added.push(
                        await add(id, home + folder, 'lynx', { values: value }),
                    );
                }
                try {
                    for (const [, lowered] of plans) {
                        Object.assign(limits, LIMITS, lowered);
                        await run();
                    }
                } finally {
                    for (const file of added) await remove(file);
                }
            };

            it('takes the spellings of a name for one, the most common', async () => {
                await withFiles(
                    [
                        ['/Lib', { Shelf_No: [1], room: ['A'] }],
                        ['/Lib', { Shelf_No: [2] }],
                        ['/Library', { shelfNo: [1], shelfNote: ['x'] }],
                        ['/Library', { SHELFNO: [1] }],
                    ],
                    async () => {
                        expect(await fieldsWith('shelf')).toEqual([
                            'Shelf_No',
                            'shelfNote',
                        ]);
                        limits.spellingFiles = 1;
                        expect(await fieldsWith('shelfno')).toEqual([
                            'Shelf_No',
                            'shelfNote',
                        ]);
                        // As spelled where it is looked for.
                        expect(
                            await fieldsWith(
                                'shelfn',
                                [scopeOf(0, ['/Library'])],
                                [word('lynx')],
                            ),
                        ).toEqual(['SHELFNO', 'shelfNote']);
                        expect(
                            await fieldsWith('room', [
                                scopeOf(0, ['/Library']),
                                scopeOf(1, ['']),
                            ]),
                        ).toEqual([]);
                    },
                );
            });

            it('goes by the files of all owners for the most common', async () => {
                const spelled = (name: string, files: number, owner = 0) =>
                    Array.from(
                        { length: files },
                        (): [string, File['values'], number] => [
                            '',
                            { [name]: ['x'] },
                            owner,
                        ],
                    );
                await withFiles(
                    [
                        ...spelled('plotNo', 5),
                        ...spelled('plot_no', 2),
                        ...spelled('plot_no', 2, 1),
                    ],
                    async () => {
                        limits.spellingFiles = 3;
                        expect(await fieldsWith('plot')).toEqual(['plotNo']);
                    },
                );
            });

            it('says what each field holds', async () => {
                await withFiles(
                    [
                        ['', { crew: ['Ana', 'Bo'], mixed: [5], seen: [1] }],
                        ['', { crew: ['Ana'], mixed: ['five'] }],
                    ],
                    async () => {
                        const uses = await store().usesOf(
                            everything(),
                            [],
                            ['crew', 'mixed', 'seen', 'none'],
                        );
                        expect(Object.fromEntries(uses)).toEqual({
                            crew: {
                                field: 'crew',
                                files: 2,
                                values: 3,
                                different: 2,
                                first: 'ana',
                                last: 'bo',
                            },
                            mixed: {
                                field: 'mixed',
                                files: 2,
                                values: 2,
                                different: 2,
                                first: termValue(5),
                                last: 'five',
                            },
                            seen: {
                                field: 'seen',
                                files: 1,
                                values: 1,
                                different: 1,
                                first: termValue(1),
                                last: termValue(1),
                            },
                        });
                    },
                );
            });

            it('spells a value as most files do', async () => {
                await withFiles(
                    [
                        [
                            '/Lib',
                            { place: ['SÃO Paulo', '2017', '2018-04-01'] },
                        ],
                        ['/Lib', { place: ['São Paulo', 'sao tome', '20%'] }],
                        ['/Lib', { place: ['São Paulo', '2017', '1920'] }],
                        ['/Library', { place: ['sao paulo', '20th'] }],
                    ],
                    async () => {
                        const found = async (start: string, path = '') =>
                            (
                                await store().valuesStartingWith(
                                    [scopeOf(0, [path])],
                                    [],
                                    'place',
                                    termStart(start),
                                )
                            ).map(({ label, count }) => [label, count]);
                        expect(await found('Sâo')).toEqual([
                            ['São Paulo', 4],
                            ['sao tome', 1],
                        ]);
                        expect(await found('sao p', '/Library')).toEqual([
                            ['sao paulo', 1],
                        ]);
                        // Text, numbers and dates alike.
                        expect(await found('20')).toEqual(
                            expect.arrayContaining([
                                ['2017', 2],
                                ['2018-04-01', 1],
                                ['20%', 1],
                                ['20th', 1],
                            ]),
                        );
                        expect(await found('20')).toHaveLength(4);
                        expect(await found('20%')).toEqual([['20%', 1]]);
                        expect(await found('paulo')).toEqual([]);
                    },
                );
            });

            it('finds a value by more of it than its term keeps', async () => {
                // Three characters each once folded.
                const long = '각'.repeat(50);
                await withFiles([['', { place: [long, '각'] }]], async () => {
                    for (const length of [35, 38, 50])
                        expect(
                            (
                                await store().valuesStartingWith(
                                    everything(),
                                    [],
                                    'place',
                                    termStart(long.slice(0, length)),
                                )
                            ).map(({ label }) => label),
                        ).toEqual([long]);
                });
            });
        });

        it('takes a folder path literally', async () => {
            const { id, home } = owners[0]!;
            const lib = folders.get(`${home}/Lib`)!;
            const odd = [`${home}/L%`, `${home}/L_b`, `${home}/LÌB`];
            const inside: File[] = [];
            for (const path of odd) {
                folders.set(path, {
                    id: await insert(id, path, { isDir: true }),
                    path,
                });
                inside.push(await add(id, path, 'odd one'));
            }
            const search = (path: string) =>
                readAll(
                    [{ ...scopeOf(0, []), folders: [path] }],
                    [word('odd')],
                );
            for (const [, lowered] of plans) {
                Object.assign(limits, LIMITS, lowered);
                for (const [index, path] of odd.entries())
                    expect((await search(path)).flat()).toEqual([
                        inside[index]!.id,
                    ]);
                expect((await search(lib.path)).flat()).toEqual([]);
            }
        });

        it('goes by where a file is now when asked to', async () => {
            const { db } = server.clients;
            const { home } = owners[0]!;
            const okapi = (folder: string, name: string) =>
                add(owners[0]!.id, folder, `okapi ${name}`, {
                    values: { place: [name] },
                });
            const inside = await okapi(`${home}/Lib`, 'one');
            const moved = await okapi(`${home}/Lib`, 'two');
            const given = await okapi(`${home}/Lib`, 'three');
            const single = await okapi(home, 'four');
            // Changed since they were indexed.
            await db.write('UPDATE `fsentries` SET `path` = ? WHERE `id` = ?', [
                `${home}/Library/okapi two`,
                moved.id,
            ]);
            await db.write(
                'UPDATE `fsentries` SET `user_id` = ? WHERE `id` IN (?, ?)',
                [owners[1]!.id, given.id, single.id],
            );
            const scopes = [
                scopeOf(0, ['/Lib'], {
                    entryIds: [single.id],
                    checkLive: true,
                }),
            ];
            for (const [, lowered] of plans) {
                Object.assign(limits, LIMITS, lowered);
                for (const conditions of [
                    [word('okapi')],
                    [
                        {
                            type: 'columnIn',
                            column: 'name_key',
                            values: [inside, moved, given, single].map(nameOf),
                        } as const,
                    ],
                ]) {
                    expect((await readAll(scopes, conditions)).flat()).toEqual([
                        inside.id,
                    ]);
                    expect(
                        await server.stores.fileSearchQuery.count(
                            scopes,
                            conditions,
                        ),
                    ).toBe(1);
                    for (const [, options] of ways) {
                        limits.manyMatches = 0;
                        const found =
                            await server.stores.fileSearchQuery.fieldValues(
                                scopes,
                                conditions,
                                ['place'],
                                options,
                            );
                        expect(
                            found.get('place')!.map(({ term }) => term),
                        ).toEqual(['one']);
                    }
                }
            }
            for (const file of [inside, moved, given, single])
                await remove(file);
        });

        it('runs the largest searches there are', async () => {
            const fields = Array.from({ length: 20 }, (_, i) => `field${i}`);
            const words = fields.map((_, i) => `${i}`.padStart(3, 'x'));
            const values = Object.fromEntries(
                fields.map((field) => [
                    field,
                    Array.from({ length: 10 }, (_, i) =>
                        `${field} ${i} `.padEnd(140, 'é'),
                    ),
                ]),
            );
            const file = await add(
                owners[0]!.id,
                `${owners[0]!.home}/Lib`,
                words.join(' '),
                { values },
            );
            const store = server.stores.fileSearchQuery;
            // An account's own files, and as many shares as a search takes.
            const scopes = Array.from({ length: 101 }, (_, i) =>
                scopeOf(i === 0 ? 0 : 1, ['/Lib'], {
                    checkLive: i > 0,
                    entryIds: i > 0 ? [folders.get(owners[1]!.home)!.id] : [],
                }),
            );
            try {
                for (const asked of ['any', 'all']) {
                    const search = parseFileSearchRequest({
                        query: words.join(' '),
                        where: Object.fromEntries(
                            fields.map((field) => [
                                field,
                                asked === 'all'
                                    ? { all: values[field] }
                                    : values[field],
                            ]),
                        ),
                    });
                    const conditions = [
                        ...search.words.map(inside),
                        ...search.filters.flatMap(
                            (filter) => filter.conditions,
                        ),
                    ];
                    for (const [, lowered] of plans) {
                        Object.assign(limits, LIMITS, lowered, {
                            walk: LIMITS.walk,
                            countMs: 60_000,
                        });
                        const { rows } = await store.page(scopes, conditions, {
                            sortBy: 'modified',
                            sortOrder: 'desc',
                            limit: 200,
                        });
                        expect(rows.map(({ id }) => id)).toEqual([file.id]);
                        expect(await store.count(scopes, conditions)).toBe(1);
                        expect(
                            await store.fieldsInUse(scopes, conditions),
                        ).toHaveLength(fields.length);
                        const counted = await store.fieldValues(
                            scopes,
                            conditions,
                            fields.slice(0, 10),
                        );
                        expect(counted.get('field9')).toHaveLength(10);
                        expect(
                            await store.fieldsStartingWith(
                                scopes,
                                conditions,
                                'field',
                            ),
                        ).toHaveLength(fields.length);
                        expect(
                            await store.valuesStartingWith(
                                scopes,
                                conditions,
                                'field9',
                                termStart('FIELD9 7'),
                            ),
                        ).toHaveLength(1);
                    }
                }
            } finally {
                await remove(file);
            }
        }, 120_000);

        it('keeps the longest value whole', async () => {
            const longest = 'É'.repeat(2000);
            const file = await add(
                owners[0]!.id,
                `${owners[0]!.home}/Lib`,
                'long',
                { values: { note: [longest] } },
            );
            try {
                const found = await server.stores.fileSearchQuery.fieldValues(
                    everything(),
                    [is('note', longest)],
                    ['note'],
                );
                expect(found.get('note')).toEqual([
                    { term: termValue(longest), label: longest, count: 1 },
                ]);
            } finally {
                await remove(file);
            }
        });

        it('shares one walk between however many owners', async () => {
            Object.assign(limits, plans[2]![1], { walk: 40, probes: 600 });
            const read = vi.spyOn(server.clients.db, 'read');
            const total = (
                { mock }: { mock: { calls: Array<[string, ...unknown[]]> } },
                pattern: RegExp,
            ) =>
                mock.calls
                    .flatMap(([sql]) => [...sql.matchAll(pattern)])
                    .reduce((sum, [, n]) => sum + Number(n), 0);
            try {
                // No file has both, and neither is rare enough to start from.
                await server.stores.fileSearchQuery.page(
                    Array.from({ length: 20 }, (_, i) => scopeOf(i % 2, [''])),
                    [is('year', 2016), is('year', 2017)],
                    { sortBy: 'modified', sortOrder: 'desc', limit: 5 },
                );
                const walked = total(read, / LIMIT 1 OFFSET (\d+)/gu) + 20;
                expect(walked).toBeGreaterThan(20);
                expect(walked).toBeLessThanOrEqual(40);

                const probes = vi.spyOn(server.clients.db, 'readAlone');
                limits.pageMatches = LIMITS.pageMatches;
                limits.pageScope = LIMITS.pageScope;
                await server.stores.fileSearchQuery.page(
                    Array.from({ length: 20 }, (_, i) => scopeOf(i % 2, [''])),
                    [is('year', 2016), is('year', 2017)],
                    { sortBy: 'modified', sortOrder: 'desc', limit: 5 },
                );
                // 40 conditions and 20 folders looked at, each one row past
                // its share.
                const probed = total(probes, / LIMIT (\d+)\)/gu);
                probes.mockRestore();
                expect(probed).toBeGreaterThan(0);
                expect(probed).toBeLessThanOrEqual(660);
            } finally {
                read.mockRestore();
            }
        });

        it('reads whole only what many owners may read together', async () => {
            const scopes = Array.from({ length: 10 }, (_, i) =>
                scopeOf(i % 2, [''], { wholeHome: true }),
            );
            const conditions = [is('dept', 'arts', 'law')];
            Object.assign(limits, { walk: 300, pageMatches: 200 });
            const matches = vi.spyOn(server.clients.db, 'read');
            try {
                await server.stores.fileSearchQuery.page(scopes, conditions, {
                    sortBy: 'modified',
                    sortOrder: 'desc',
                    limit: 5,
                });
                // 90 matches an owner: two of them fit in the 200, and the
                // others walk.
                const walkers = matches.mock.calls.filter(([sql]) =>
                    / LIMIT 1 OFFSET /u.test(sql),
                );
                expect(walkers.length).toBeGreaterThanOrEqual(8);
            } finally {
                matches.mockRestore();
            }
        });

        describe('counting', () => {
            const count = (deadline?: number) =>
                server.stores.fileSearchQuery.count(
                    everything(),
                    [word('red')],
                    deadline,
                );

            it('runs a few statements at a time, apart from other reads', async () => {
                const { db } = server.clients;
                let [active, most] = [0, 0];
                const alone = vi
                    .spyOn(db, 'readAlone')
                    .mockImplementation(async (_sql, _params, options) => {
                        expect(options!.deadline).toBeGreaterThan(Date.now());
                        most = Math.max(most, ++active);
                        await new Promise((resolve) => setTimeout(resolve, 5));
                        active--;
                        return [{ i: 0, n: 1 }];
                    });
                const read = vi.spyOn(db, 'read');
                try {
                    await Promise.all(
                        Array.from({ length: 12 }, () => count()),
                    );
                    await server.stores.fileSearchQuery.fieldsInUse(
                        everything(),
                        [word('red')],
                    );
                    await server.stores.fileSearchQuery.fieldValues(
                        [everything()[0]!],
                        [],
                        ['dept'],
                        { atLeast: 1_000_000 },
                    );
                    expect(read).not.toHaveBeenCalled();
                    expect(most).toBe(4);
                } finally {
                    alone.mockRestore();
                    read.mockRestore();
                }
            });

            it('answers at its deadline, and starts no more until reads end', async () => {
                const { db } = server.clients;
                const ends: Array<() => void> = [];
                const alone = vi
                    .spyOn(db, 'readAlone')
                    .mockImplementation(async () => {
                        await new Promise<void>((end) => ends.push(end));
                        return [{ i: 0, n: 1 }];
                    });
                try {
                    // Three rounds of requests whose reads outlast them.
                    for (let round = 0; round < 3; round++) {
                        const began = Date.now();
                        const asked = await Promise.allSettled(
                            Array.from({ length: 5 }, () => count(began + 40)),
                        );
                        expect(Date.now() - began).toBeLessThan(1_000);
                        for (const { status } of asked)
                            expect(status).toBe('rejected');
                        expect(alone).toHaveBeenCalledTimes(4);
                    }
                    // Each read that ends makes room for one.
                    ends[0]!();
                    const next = count();
                    await vi.waitFor(() =>
                        expect(alone).toHaveBeenCalledTimes(5),
                    );
                    alone.mockResolvedValue([{ i: 0, n: 1 }]);
                    for (const end of ends) end();
                    expect(await next).toBe(1);
                } finally {
                    for (const end of ends) end();
                    alone.mockRestore();
                }
            }, 10_000);

            it('gives up at its deadline, waiting its turn included', async () => {
                const { db } = server.clients;
                let release = () => {};
                const held = new Promise<void>((resolve) => {
                    release = resolve;
                });
                const alone = vi
                    .spyOn(db, 'readAlone')
                    .mockImplementation(async () => {
                        await held;
                        return [{ i: 0, n: 1 }];
                    });
                try {
                    const running = Array.from({ length: 4 }, () => count());
                    await expect(count(Date.now() + 20)).rejects.toThrow(
                        ReadUnansweredError,
                    );
                    expect(alone).toHaveBeenCalledTimes(4);
                    release();
                    await Promise.all(running);
                } finally {
                    alone.mockRestore();
                }
                await expect(count(Date.now() - 1)).rejects.toThrow(
                    ReadUnansweredError,
                );
                expect(await count()).toBe(
                    expected(everything(), [word('red')]).length,
                );
            });
        });

        it('leaves out excluded folders, and takes single entries', async () => {
            const { id, home } = owners[1]!;
            const sub = folders.get(`${home}/Lib/Sub`)!;
            const inSub = files.find(
                (file) => file.owner === id && file.folder === sub.path,
            )!;
            const elsewhere = files.find((file) => file.folder === home)!;
            for (const scopes of [
                [
                    scopeOf(1, ['/Lib'], {
                        excluded: [{ id: sub.id, path: sub.path }],
                    }),
                ],
                [scopeOf(1, [], { entryIds: [inSub.id] })],
                [
                    scopeOf(1, ['/Library'], {
                        entryIds: [inSub.id, sub.id, elsewhere.id],
                    }),
                ],
            ]) {
                for (const [, lowered] of plans) {
                    Object.assign(limits, LIMITS, lowered);
                    const matches = expected(scopes, []);
                    const pages = await readAll(scopes, []);
                    expect(pages.flat()).toEqual(
                        sorted(matches, 'modified', 'desc'),
                    );
                    expect(
                        await server.stores.fileSearchQuery.count(scopes, []),
                    ).toBe(matches.length);
                }
            }
        });
    });
};
