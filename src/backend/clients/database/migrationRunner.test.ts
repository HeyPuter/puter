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
import { isLegacyMigration } from './legacySqliteVersion.js';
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

    it('takes everything in a directory named after the engine', () => {
        put('a/mysql/0063_add.sql');
        put('a/mysql/mysql_mig_62.sql');
        expect(names('mysql', 'a/mysql')).toEqual(names('mysql', 'a'));
        put('flat/mysql_1.sql');
        put('flat/other.sql');
        expect(names('mysql', 'flat')).toEqual(['mysql_1.sql']);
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

describe('on a SQLite file', () => {
    const open = (path: string) =>
        new SqliteDatabaseClient({
            database: {
                path: join(dir, 'db.sqlite'),
                migrationPaths: [join(dir, path)],
            },
        } as unknown as IConfig);
    const start = async (path = 'more') => {
        const client = open(path);
        try {
            await client.onServerStart();
            return {
                recorded: (
                    await client.read('SELECT name FROM schema_migrations')
                ).map(({ name }) => String(name)),
                version: (await client.read('PRAGMA user_version'))[0]
                    .user_version,
            };
        } finally {
            client.onServerShutdown();
        }
    };

    it('leaves nothing of a file that fails partway', async () => {
        put('more/sqlite/9001_two.sql', 'CREATE TABLE a (id INTEGER);\nBAD;\n');
        await expect(start()).rejects.toThrow(
            '[sqlite] failed to apply 9001_two.sql at statement 1',
        );
        put(
            'more/sqlite/9001_two.sql',
            'CREATE TABLE a (id INTEGER);\nCREATE TABLE b (id INTEGER);\n',
        );
        expect((await start()).recorded).toContain('9001_two.sql');
    });

    it('keeps the rows of a table whose parent is rebuilt with foreign keys off', async () => {
        put(
            'more/sqlite/9001_a.sql',
            'CREATE TABLE p (id INTEGER PRIMARY KEY);\n' +
                'CREATE TABLE c (p INTEGER REFERENCES p(id) ON DELETE CASCADE);\n' +
                'INSERT INTO p VALUES (1);\nINSERT INTO c VALUES (1);\n',
        );
        put(
            'more/sqlite/9002_b.sql',
            'PRAGMA foreign_keys = 0;\nBEGIN TRANSACTION;\n' +
                'CREATE TABLE p2 (id INTEGER PRIMARY KEY);\nINSERT INTO p2 SELECT id FROM p;\n' +
                'DROP TABLE p;\nALTER TABLE p2 RENAME TO p;\nCOMMIT;',
        );
        await start();
        const client = open('more');
        await client.onServerStart();
        expect(await client.read('SELECT * FROM c')).toHaveLength(1);
        expect(await client.read('PRAGMA foreign_keys')).toEqual([
            { foreign_keys: 1 },
        ]);
        client.onServerShutdown();
    });

    it('refuses a file that ends its transaction', async () => {
        put('more/sqlite/9001_a.js', "await write('COMMIT');");
        await expect(start()).rejects.toThrow(
            '9001_a.js ended the transaction',
        );
    });

    it('keeps the count older releases go by, for the files it covered', async () => {
        put('more/sqlite/9001_a.sql');
        expect((await start()).version).toBe(104);
    });

    it('adopts an older database whole or not at all', async () => {
        put('more/sqlite/9001_a.sql');
        const Database = (await import('better-sqlite3')).default;
        // Bundled files the older release didn't have, held back for now.
        const seed = new Database(join(dir, 'db.sqlite'));
        seed.exec(
            'CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)',
        );
        for (const { name } of findMigrations('sqlite', config()))
            if (!isLegacyMigration(name))
                seed.prepare(
                    'INSERT INTO schema_migrations (name) VALUES (?)',
                ).run(name);
        seed.close();
        const { recorded } = await start();
        const db = new Database(join(dir, 'db.sqlite'));
        db.exec(
            "DROP TABLE schema_migrations; INSERT INTO user (uuid, username) VALUES ('u', 'kept')",
        );
        db.close();

        const client = open('more');
        const exec = Database.prototype.exec;
        const spy = vi
            .spyOn(Database.prototype, 'exec')
            .mockImplementation(function (this: never, sql: string) {
                if (sql.startsWith('INSERT INTO schema_migrations'))
                    throw new Error('stopped');
                return exec.call(this, sql);
            });
        await expect(client.onServerStart()).rejects.toThrow('stopped');
        client.onServerShutdown();
        spy.mockRestore();

        expect((await start()).recorded.sort()).toEqual(recorded.sort());
        const after = new Database(join(dir, 'db.sqlite'));
        expect(
            after.prepare("SELECT 1 FROM user WHERE username = 'kept'").all(),
        ).toHaveLength(1);
        after.close();
    });

    it('runs a file once when another process ran it meanwhile', async () => {
        put('empty/sqlite/notes.md', '');
        await start('empty');
        put(
            'more/sqlite/9001_a.js',
            "await write('CREATE TABLE a (id INTEGER)');",
        );
        await Promise.all([start(), start(), start()]);
        expect((await start()).recorded).toContain('9001_a.js');
    });
});

describe('with a replica', () => {
    class ReplicaClient extends SqliteDatabaseClient {
        onReplica = vi.fn();
        protected override hasReadReplica() {
            return true;
        }
        protected override replicaRead() {
            return this.onReplica();
        }
    }
    const boot = async (migrations: 'run' | 'wait', replica: () => unknown) => {
        put('more/sqlite/9001_a.sql');
        const client = new ReplicaClient({
            database: {
                inMemory: true,
                migrations,
                migrationPaths: [join(dir, 'more')],
            },
        } as unknown as IConfig);
        client.onReplica.mockImplementation(async () => replica());
        await client.onServerStart();
        client.onServerShutdown();
        return client.onReplica.mock.calls.length;
    };
    const all = () =>
        findMigrations('sqlite', config(join(dir, 'more'))).map(({ name }) => ({
            name,
        }));

    it('starts once the replica has the migrations, run here or not', async () => {
        for (const mode of ['run', 'wait'] as const) {
            let reads = 0;
            expect(await boot(mode, () => (++reads === 1 ? [] : all()))).toBe(
                2,
            );
        }
    });

    it('goes by the primary when the replica stays unreachable', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
        try {
            let reads = 0;
            const booted = boot('run', () => {
                throw new Error('connection lost');
            }).then((count) => {
                reads = count;
            });
            while (reads === 0) {
                await vi.advanceTimersByTimeAsync(1_000);
                await new Promise((done) => setImmediate(done));
            }
            await booted;
            expect(reads).toBeGreaterThan(20);
        } finally {
            vi.useRealTimers();
        }
    });
});
