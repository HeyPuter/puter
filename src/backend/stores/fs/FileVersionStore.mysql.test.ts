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
import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PuterServer } from '../../server.js';
import { setupTestServer } from '../../testUtil.js';
import type { IConfig } from '../../types.js';

// SQLite has one writer at a time, so a move can't come in between there. Runs
// with PUTER_TEST_MYSQL_PORT set.

const MYSQL_PORT = process.env.PUTER_TEST_MYSQL_PORT;
const MYSQL = {
    host: '127.0.0.1',
    port: Number(MYSQL_PORT ?? 3307),
    user: 'root',
    password: 'puter',
};
const MYSQL_MIGRATIONS = fileURLToPath(
    new URL('../../clients/database/migrations/mysql', import.meta.url),
);

describe.skipIf(!MYSQL_PORT)('recording versions on MySQL', () => {
    let server: PuterServer;
    const database = `t_versions_${Date.now().toString(36)}`;

    beforeAll(async () => {
        const admin = await mysql.createConnection(MYSQL);
        await admin.query(`CREATE DATABASE \`${database}\``);
        await admin.end();
        server = await setupTestServer({
            database: {
                engine: 'mysql',
                ...MYSQL,
                database,
                migrationPaths: [MYSQL_MIGRATIONS],
            },
        } as unknown as IConfig);
    }, 120_000);

    afterAll(async () => {
        await server?.shutdown();
        const cleanup = await mysql.createConnection(MYSQL);
        await cleanup.query(`DROP DATABASE IF EXISTS \`${database}\``);
        await cleanup.end();
    });

    it('gives a version to the owner a move under way leaves the file with', async () => {
        const { db } = server.clients;
        const makeUser = async () => {
            const username = `v_${Math.random().toString(36).slice(2, 10)}`;
            const { id } = await server.stores.user.create({
                username,
                uuid: uuidv4(),
                password: null,
                email: `${username}@test.local`,
                requires_email_confirmation: false,
            });
            return id;
        };
        const [from, to] = [await makeUser(), await makeUser()];
        const entryUuid = uuidv4();
        const { insertId } = await db.write(
            'INSERT INTO `fsentries` (`uuid`, `user_id`, `name`, `path`, `size`, `modified`) VALUES (?, ?, ?, ?, 1, 0)',
            [entryUuid, from, 'a', `/${entryUuid}`],
        );
        const entryId = Number(insertId);
        const version = {
            entryId,
            entryUuid,
            versionId: 'v1',
            size: 500,
            userId: null,
            isEarlier: true,
        };
        const move = await mysql.createConnection({ ...MYSQL, database });
        try {
            await move.beginTransaction();
            await move.query(
                'UPDATE `fsentries` SET `user_id` = ? WHERE `id` = ?',
                [to, entryId],
            );
            const recorded = server.stores.fileVersion.record([version]);
            // Long enough for the insert to reach the row the move holds.
            await new Promise((resolve) => setTimeout(resolve, 200));
            await move.commit();
            await recorded;
        } finally {
            await move.end();
        }

        const bytes = await server.stores.fileVersion.getEarlierBytes([
            from,
            to,
        ]);
        expect(bytes).toEqual(new Map([[to, 500]]));
    });
});
