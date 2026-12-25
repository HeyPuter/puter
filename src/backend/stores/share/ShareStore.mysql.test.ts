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
import type { UserRow } from '../user/UserStore.js';

const connection = {
    host: '127.0.0.1',
    port: Number(process.env.PUTER_TEST_MYSQL_PORT ?? 3307),
    user: 'root',
    password: 'puter',
};
const database = `share_store_${Date.now().toString(36)}`;
const migrationDir = fileURLToPath(
    new URL('../../clients/database/migrations/mysql', import.meta.url),
);

describe.skipIf(!process.env.PUTER_TEST_MYSQL_PORT)(
    'link shares (MySQL)',
    () => {
        let server: PuterServer;
        let conn: mysql.Connection;
        let owner: UserRow;
        let newOwner: UserRow;

        const makeUser = () =>
            server.stores.user.create({
                username: `ss-${uuidv4().slice(0, 8)}`,
                uuid: uuidv4(),
                password: null,
                email: null,
            });
        const makeEntry = async (): Promise<number> => {
            const uuid = uuidv4();
            const [result] = await conn.query<mysql.ResultSetHeader>(
                'INSERT INTO `fsentries` (`uuid`, `name`, `path`, `user_id`, `is_dir`, `modified`) VALUES (?, ?, ?, ?, 0, 1)',
                [uuid, uuid, `/${owner.username}/${uuid}`, owner.id],
            );
            return result.insertId;
        };
        const link = (fsentryId: number, issuerUserId: number, mode: string) =>
            server.stores.share.upsertAnyone({
                issuerUserId,
                fsentryId,
                mode,
            });

        beforeAll(async () => {
            const admin = await mysql.createConnection(connection);
            await admin.query(`CREATE DATABASE \`${database}\``);
            await admin.end();
            server = await setupTestServer({
                database: {
                    engine: 'mysql',
                    ...connection,
                    database,
                    migrationPaths: [migrationDir],
                },
            } as never);
            conn = await mysql.createConnection({ ...connection, database });
            [owner, newOwner] = [await makeUser(), await makeUser()];
        }, 240_000);

        afterAll(async () => {
            await conn?.end();
            await server?.shutdown();
            const admin = await mysql.createConnection(connection);
            await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
            await admin.end();
        });

        it('records and re-modes a link only while the issuer owns the node', async () => {
            const entry = await makeEntry();
            expect(await link(entry, newOwner.id, 'read')).toBeNull();
            const row = await link(entry, owner.id, 'read');
            expect(row).toMatchObject({
                mode: 'read',
                entry_owner_user_id: owner.id,
            });
            // The second is an update that changes nothing.
            for (const mode of ['write', 'write']) {
                expect(await link(entry, owner.id, mode)).toMatchObject({
                    uid: row!.uid,
                    mode: 'write',
                });
            }
        });

        it('waits for a change of owner underway, then refuses', async () => {
            const entry = await makeEntry();
            await conn.beginTransaction();
            await conn.query(
                'UPDATE `fsentries` SET `user_id` = ? WHERE `id` = ?',
                [newOwner.id, entry],
            );
            let settled = false;
            const linking = (async () => {
                const row = await link(entry, owner.id, 'read');
                settled = true;
                return row;
            })();
            await new Promise((resolve) => setTimeout(resolve, 200));
            expect(settled).toBe(false);
            await conn.commit();

            expect(await linking).toBeNull();
            const [rows] = await conn.query(
                'SELECT `id` FROM `share` WHERE `fsentry_id` = ?',
                [entry],
            );
            expect(rows).toEqual([]);
        });
    },
);
