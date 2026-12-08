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

import { randomBytes } from 'node:crypto';
import {
    createConnection,
    type Connection,
    type RowDataPacket,
} from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IConfig } from '../../types';
import { MySQLDatabaseClient } from './MySQLDatabaseClient.js';

const mysqlUrl = process.env.PUTER_TEST_MYSQL_URL;
const migrationsPath = 'src/backend/clients/database/migrations/mysql';
const migrationTimeoutMs = 180_000;

describe.skipIf(!mysqlUrl)('MySQLDatabaseClient on a real server', () => {
    const url = new URL(mysqlUrl ?? 'mysql://localhost');
    const server = {
        host: url.hostname,
        port: Number(url.port || 3306),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
    };
    const database = `puter_migrations_${randomBytes(8).toString('hex')}`;
    let admin: Connection;

    const withClient = async (
        options: Partial<NonNullable<IConfig['database']>>,
        use: (client: MySQLDatabaseClient) => Promise<void>,
    ) => {
        const client = new MySQLDatabaseClient({
            port: 0,
            extensions: [],
            database: { engine: 'mysql', ...server, database, ...options },
        });
        try {
            await client.onServerStart();
            await use(client);
        } finally {
            await client.onServerShutdown();
        }
    };

    const migrate = () =>
        withClient({ migrationPaths: [migrationsPath] }, async () => {});

    const schemaSnapshot = async () => {
        const [columns] = await admin.query(
            `SELECT TABLE_NAME, COLUMN_NAME, ORDINAL_POSITION, COLUMN_TYPE,
                    IS_NULLABLE, COLUMN_DEFAULT, EXTRA
             FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ?
             ORDER BY TABLE_NAME, ORDINAL_POSITION`,
            [database],
        );
        const [indexes] = await admin.query(
            `SELECT TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX, COLUMN_NAME, NON_UNIQUE
             FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = ?
             ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
            [database],
        );
        const [routines] = await admin.query(
            `SELECT ROUTINE_NAME FROM INFORMATION_SCHEMA.ROUTINES
             WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_NAME`,
            [database],
        );
        const [tables] = await admin.query<
            (RowDataPacket & { TABLE_NAME: string })[]
        >(
            `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
             WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'
             ORDER BY TABLE_NAME`,
            [database],
        );
        const rowCounts: Record<string, number> = {};
        for (const { TABLE_NAME } of tables) {
            const [[{ n }]] = await admin.query<
                (RowDataPacket & { n: number })[]
            >(`SELECT COUNT(*) AS n FROM \`${database}\`.\`${TABLE_NAME}\``);
            rowCounts[TABLE_NAME] = Number(n);
        }
        return { columns, indexes, routines, rowCounts };
    };

    beforeAll(async () => {
        admin = await createConnection(server);
        await admin.query(`CREATE DATABASE \`${database}\``);
    });

    afterAll(async () => {
        if (!admin) return;
        await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
        await admin.end();
    });

    it(
        'applies every migration to an empty database',
        async () => {
            await migrate();
            const { rowCounts } = await schemaSnapshot();
            expect(Object.keys(rowCounts)).toContain('user');
        },
        migrationTimeoutMs,
    );

    it(
        'replays every migration without changing the schema or rows',
        async () => {
            const before = await schemaSnapshot();
            await migrate();
            expect(await schemaSnapshot()).toEqual(before);
        },
        migrationTimeoutMs,
    );

    it('cuts off a read that runs past the select timeout', async () => {
        await withClient({ selectTimeoutMs: 500 }, async (client) => {
            await expect(
                client.read(
                    `SELECT COUNT(*) FROM information_schema.COLLATIONS a,
                        information_schema.COLLATIONS b,
                        information_schema.COLLATIONS c,
                        information_schema.COLLATIONS d`,
                ),
            ).rejects.toThrow(
                /max_statement_time|maximum statement execution time/,
            );
        });
    }, 60_000);
});
