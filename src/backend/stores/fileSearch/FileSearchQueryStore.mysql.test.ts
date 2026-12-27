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

import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { afterAll, beforeAll, describe } from 'vitest';
import { describeFileSearchQueries } from '../../testFixtures/fileSearchQueryCases.js';
import { setupTestServer } from '../../testUtil.js';

const connection = {
    host: '127.0.0.1',
    port: Number(process.env.PUTER_TEST_MYSQL_PORT ?? 3307),
    user: 'root',
    password: 'puter',
};
const database = `file_search_${Date.now().toString(36)}`;
const migrationDir = fileURLToPath(
    new URL('../../clients/database/migrations/mysql', import.meta.url),
);

const runAdmin = async (sql: string) => {
    const admin = await mysql.createConnection(connection);
    try {
        await admin.query(sql);
    } finally {
        await admin.end();
    }
};

describe.skipIf(!process.env.PUTER_TEST_MYSQL_PORT)('on a new database', () => {
    beforeAll(() => runAdmin(`CREATE DATABASE \`${database}\``));
    afterAll(() => runAdmin(`DROP DATABASE IF EXISTS \`${database}\``));

    describeFileSearchQueries('mysql', () =>
        setupTestServer({
            database: {
                engine: 'mysql',
                ...connection,
                database,
                migrationPaths: [migrationDir],
            },
        } as never),
    );
});
