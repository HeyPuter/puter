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

import { describe, expect, it } from 'vitest';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import {
    appDataFolderPages,
    appDataOwnerOf,
    appDataRootPath,
    appDataScopeForActor,
    closedAppDataOwners,
} from './appDataScopes.js';

describe('appDataRootPath', () => {
    it("names the app's folder under the user's AppData", () => {
        expect(appDataRootPath('alice', 'app-1')).toBe('/alice/AppData/app-1');
    });
});

describe('appDataOwnerOf', () => {
    const uid = 'app-0a1b2c3d-ffff-4aaa-8bbb-0123456789ff';

    it.each([
        ['the exact name', uid],
        ['another case', uid.toUpperCase()],
        // Path lookups take the ligature and `ff` for the same name.
        ['a ligature that folds to `ff`', uid.replaceAll('ff', '\uFB00')],
    ])('names the app for %s', (_label, folder) => {
        expect(appDataOwnerOf(`/alice/AppData/${folder}/file.txt`)).toBe(uid);
    });

    it.each([
        ['outside AppData', `/alice/Documents/${uid}`],
        ['the AppData folder itself', '/alice/AppData'],
        ['a folder that is no app uid', '/alice/AppData/app-notes'],
    ])('names no app for %s', (_label, path) => {
        expect(appDataOwnerOf(path)).toBeNull();
    });

    it('finds a closed app however its folder is spelled', async () => {
        const app = { uid, metadata: { share_app_data: false } };
        const apps = {
            getByUids: async (uids: string[]) =>
                new Map(uids.includes(uid) ? [[uid, app]] : []),
        };
        const folder = uid.replaceAll('ff', '\uFB00');
        expect(
            await closedAppDataOwners(
                apps,
                [`/alice/AppData/${folder}`],
                'app-other',
            ),
        ).toEqual(new Set([uid]));
    });

    it('counts an app that no longer exists as closed to all but itself', async () => {
        const gone = `app-${'b'.repeat(8)}-bbbb-4bbb-8bbb-${'b'.repeat(12)}`;
        const apps = { getByUids: async () => new Map([[uid, { uid }]]) };
        const paths = [`/alice/AppData/${gone}/a.txt`, `/alice/AppData/${uid}`];
        expect(await closedAppDataOwners(apps, paths, 'app-other')).toEqual(
            new Set([gone]),
        );
        expect(await closedAppDataOwners(apps, paths, gone)).toEqual(new Set());
    });
});

describe('appDataScopeForActor', () => {
    it("confines an app-scoped actor to its app's AppData root", () => {
        expect(
            appDataScopeForActor({
                effectiveApp: { uid: 'app-1' },
                user: { username: 'alice' },
            }),
        ).toBe('/alice/AppData/app-1');
    });

    it('leaves an actor no app scopes, or one with no username, unscoped', () => {
        expect(
            appDataScopeForActor({
                effectiveApp: null,
                user: { username: 'alice' },
            }),
        ).toBeUndefined();
        expect(
            appDataScopeForActor({
                effectiveApp: { uid: 'app-1' },
                user: { username: '' },
            }),
        ).toBeUndefined();
    });
});

describe('appDataFolderPages', () => {
    const entry = (path: string, isDir = true) =>
        ({ path, isDir, uuid: path }) as unknown as FSEntry;

    /** A tree with `count` folders in alice's AppData; records every read. */
    const tree = (count: number) => {
        const reads: string[] = [];
        const appData = entry('/alice/AppData');
        const children = Array.from({ length: count }, (_, i) =>
            entry(`/alice/AppData/app-${i}`),
        );
        const fsEntry = {
            getEntryByPath: async (path: string) => {
                reads.push(`path ${path}`);
                return path === appData.path ? appData : null;
            },
            listChildrenOfParents: async (
                _parents: FSEntry[],
                { limit, after }: { limit: number; after?: FSEntry | null },
            ) => {
                reads.push(`list after ${after?.path ?? '-'}`);
                const start = after ? children.indexOf(after) + 1 : 0;
                return children.slice(start, start + limit);
            },
        };
        return { fsEntry, reads, appData };
    };

    const collect = async (
        pages: AsyncGenerator<FSEntry[]>,
    ): Promise<number[]> => {
        const sizes: number[] = [];
        for await (const page of pages) sizes.push(page.length);
        return sizes;
    };

    it("pages through a home's AppData folder", async () => {
        const { fsEntry, reads } = tree(1001);
        const sizes = await collect(
            appDataFolderPages(fsEntry as never, entry('/alice')),
        );
        expect(sizes).toEqual([1000, 1]);
        expect(reads).toEqual([
            'path /alice/AppData',
            'list after -',
            'list after /alice/AppData/app-999',
        ]);
    });

    it('lists an AppData folder without looking it up again', async () => {
        const { fsEntry, reads, appData } = tree(2);
        expect(
            await collect(appDataFolderPages(fsEntry as never, appData)),
        ).toEqual([2]);
        expect(reads).toEqual(['list after -']);
    });

    it('reads nothing for any other folder or a file', async () => {
        const { fsEntry, reads } = tree(2);
        for (const folder of [
            entry('/alice/Documents'),
            entry('/alice/AppData/app-0'),
            entry('/alice', false),
        ]) {
            expect(
                await collect(appDataFolderPages(fsEntry as never, folder)),
            ).toEqual([]);
        }
        expect(reads).toEqual([]);
    });
});
