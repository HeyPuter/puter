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
import { join } from 'node:path';
import mysql from 'mysql2/promise';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IConfig } from '../../types';
import { BUNDLED_MIGRATIONS } from './migrationRunner.js';
import { MySQLDatabaseClient } from './MySQLDatabaseClient.js';

/**
 * Skipped unless `PUTER_TEST_MYSQL_PORT` points at a MySQL 8 (root / `puter`).
 */
const MYSQL = {
    host: '127.0.0.1',
    port: Number(process.env.PUTER_TEST_MYSQL_PORT ?? 3307),
    user: 'root',
    password: 'puter',
};

describe.skipIf(!process.env.PUTER_TEST_MYSQL_PORT)('migrations (MySQL)', () => {
    let database: string;
    let dir: string;
    const clients: MySQLDatabaseClient[] = [];

    const boot = async (options: IConfig['database'] = {}) => {
        const client = new MySQLDatabaseClient({
            database: {
                engine: 'mysql',
                ...MYSQL,
                database,
                migrationPaths: [dir],
                ...options,
            },
        } as IConfig);
        clients.push(client);
        await client.onServerStart();
        return client;
    };
    const admin = async (sql: string) => {
        const conn = await mysql.createConnection(MYSQL);
        try {
            await conn.query(sql);
        } finally {
            await conn.end();
        }
    };
    const put = (name: string, sql: string) =>
        writeFileSync(join(dir, 'mysql', name), sql);
    const schemaOf = (client: MySQLDatabaseClient) =>
        client.pread(
            'SELECT table_name, column_name, column_type, is_nullable, column_default ' +
                'FROM information_schema.columns WHERE table_schema = DATABASE() ' +
                'ORDER BY table_name, ordinal_position',
        );

    beforeEach(async () => {
        database = `migrations_${process.pid}_${Date.now().toString(36)}`;
        dir = mkdtempSync(join(tmpdir(), 'puter-mysql-migrations-'));
        mkdirSync(join(dir, 'mysql'));
        await admin(`CREATE DATABASE \`${database}\``);
    });
    afterEach(async () => {
        for (const client of clients.splice(0)) await client.onServerShutdown();
        await admin(`DROP DATABASE \`${database}\``);
        rmSync(dir, { recursive: true, force: true });
    });

    it('runs each file once when several servers start together', async () => {
        put('1.sql', 'CREATE TABLE runs (id INT); DO SLEEP(0.3);');
        put('2.sql', 'INSERT INTO runs VALUES (1);');
        const [client] = await Promise.all([boot(), boot(), boot()]);
        await expect(client.pread('SELECT id FROM runs')).resolves.toEqual([
            { id: 1 },
        ]);
    });

    it('holds a waiting server until another has run them', async () => {
        put('1.sql', 'CREATE TABLE t (id INT);');
        let started = false;
        const waiting = (async () => {
            await boot({ migrations: 'wait' });
            started = true;
        })();
        await new Promise((done) => setTimeout(done, 300));
        expect(started).toBe(false);
        await boot();
        await waiting;
    });

    it('picks up after a file that failed', async () => {
        put('1.sql', 'CREATE TABLE a (id INT);');
        put('2.sql', 'CREATE TABLE b (id INT); NOT SQL;');
        await expect(boot()).rejects.toThrow('failed to apply 2.sql');
        put('2.sql', 'CREATE TABLE IF NOT EXISTS b (id INT);');
        const client = await boot();
        await expect(
            client.pread('SELECT name FROM schema_migrations ORDER BY name'),
        ).resolves.toEqual([{ name: '1.sql' }, { name: '2.sql' }]);
    });

    it('waits out a transaction holding the table', async () => {
        put('1.sql', 'CREATE TABLE busy (id INT);');
        await boot();
        put('2.sql', 'ALTER TABLE busy ADD COLUMN extra INT;');
        const holder = await mysql.createConnection({ ...MYSQL, database });
        await holder.query('START TRANSACTION');
        await holder.query('SELECT * FROM busy');
        const migrating = boot();
        await new Promise((done) => setTimeout(done, 6_000));
        await holder.query('COMMIT');
        await holder.end();
        const client = await migrating;
        await client.pread('SELECT extra FROM busy');
    }, 30_000);

    it('refuses an unrecorded schema when told to', async () => {
        put('1.sql', 'CREATE TABLE IF NOT EXISTS t (id INT);');
        await boot({ adoptExistingSchema: false });
        for (const lose of ['DELETE FROM', 'DROP TABLE']) {
            await admin(`${lose} \`${database}\`.schema_migrations`);
            await expect(boot({ adoptExistingSchema: false })).rejects.toThrow(
                'tables but no record of its migrations',
            );
        }
        await boot();
    });

    it('builds the bundled schema from nothing, and again over itself', async () => {
        const client = await boot({ migrationPaths: [BUNDLED_MIGRATIONS] });
        const schema = await schemaOf(client);
        await client.write('DELETE FROM schema_migrations');
        const again = await boot({ migrationPaths: [BUNDLED_MIGRATIONS] });
        expect(await schemaOf(again)).toEqual(schema);
    }, 120_000);
});
