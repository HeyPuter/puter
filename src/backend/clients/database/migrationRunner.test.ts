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

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IConfig } from '../../types';
import {
    BUNDLED_MIGRATIONS,
    findMigrations,
    waitForMigrations,
} from './migrationRunner.js';
import { SqliteDatabaseClient } from './SqliteDatabaseClient.js';

let dir: string;

const put = (path: string, contents = 'SELECT 1;') => {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, contents);
};
const config = (...migrationPaths: string[]) =>
    ({ database: { inMemory: true, migrationPaths } }) as unknown as IConfig;
const names = (engine: string, ...paths: string[]) =>
    findMigrations(engine, config(...paths.map((p) => join(dir, p)))).map(
        ({ name }) => name,
    );

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'puter-migrations-'));
});
afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
});

describe('findMigrations', () => {
    it("takes the engine's folder, in name order with numbers as numbers", () => {
        put('a/mysql/mig_10.sql');
        put('a/mysql/mig_2.sql');
        put('a/mysql/0001_first.sql');
        put('a/mysql/notes.md');
        put('a/postgres/other.sql');
        expect(names('mysql', 'a')).toEqual([
            '0001_first.sql',
            'mig_2.sql',
            'mig_10.sql',
        ]);
    });

    it('goes directory by directory, those from the environment last', () => {
        put('a/mysql/9_a.sql');
        put('b/mysql/1_b.sql');
        put('c/mysql/0_c.sql');
        vi.stubEnv(
            'PUTER_MIGRATION_PATHS',
            [join(dir, 'c'), join(dir, 'a')].join(delimiter),
        );
        expect(names('mysql', 'a', 'b')).toEqual([
            '9_a.sql',
            '1_b.sql',
            '0_c.sql',
        ]);
    });

    it('runs a file present twice once, and refuses two different ones', () => {
        put('src/mysql/1.sql', 'SELECT 1;');
        put('dist/mysql/1.sql', 'SELECT 1;');
        expect(names('mysql', 'src', 'dist')).toEqual(['1.sql']);
        put('dist/mysql/1.sql', 'SELECT 2;');
        expect(() => names('mysql', 'src', 'dist')).toThrow(
            'two different migrations are named 1.sql',
        );
    });

    it('bundles every engine, and only SQLite without being asked', () => {
        expect(findMigrations('mysql', config())).toEqual([]);
        expect(findMigrations('sqlite', config()).length).toBeGreaterThan(100);
        for (const engine of ['mysql', 'postgres'])
            expect(
                findMigrations(engine, config(BUNDLED_MIGRATIONS)).length,
            ).toBeGreaterThan(50);
    });
});

describe('waitForMigrations', () => {
    const files = [{ name: '1.sql', path: '' }];

    it('returns once every file is recorded', async () => {
        const read = vi
            .fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(new Set())
            .mockResolvedValueOnce(new Set(['1.sql']));
        await waitForMigrations('mysql', files, read, { pollMs: 1 });
        expect(read).toHaveBeenCalledTimes(3);
    });

    it('names what is missing when it gives up', async () => {
        await expect(
            waitForMigrations('mysql', files, async () => new Set(), {
                timeoutMs: 5,
                pollMs: 1,
            }),
        ).rejects.toThrow('migrations still missing after 5 ms: 1.sql');
    });
});

it('adds the files of a configured directory to the bundled ones', async () => {
    put('more/sqlite/0001_extra.sql', 'CREATE TABLE extra (id INTEGER);');
    const client = new SqliteDatabaseClient(config(join(dir, 'more')));
    await client.onServerStart();
    await expect(client.read('SELECT * FROM extra')).resolves.toEqual([]);
    client.onServerShutdown();
});
