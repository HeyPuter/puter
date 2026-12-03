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
import { generateDefaultFsentries } from '../../util/userProvisioning.js';

// MySQL follows a cascading delete at most 15 levels down and then refuses the
// statement, so a deep folder chain could not be removed by deleting its top
// row, or the account's row. SQLite declares no foreign keys on `fsentries`,
// so only MySQL shows it. Runs with PUTER_TEST_MYSQL_PORT set.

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
/** One more level than a cascade can follow, below the home and Documents. */
const DEPTH = 20;

describe.skipIf(!MYSQL_PORT)('account teardown of a deep tree on MySQL', () => {
    let server: PuterServer;
    const database = `t_deep_${Date.now().toString(36)}`;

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
        const [row] = (await server.clients.db.read(
            'SELECT VERSION() AS version',
        )) as Array<{ version: string }>;
        expect(row?.version.startsWith('8.4')).toBe(true);
    }, 120_000);

    afterAll(async () => {
        await server?.shutdown();
        const cleanup = await mysql.createConnection(MYSQL);
        await cleanup.query(`DROP DATABASE IF EXISTS \`${database}\``);
        await cleanup.end();
    });

    const deepUser = async () => {
        const username = `deep_${Math.random().toString(36).slice(2, 10)}`;
        const created = await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
            free_storage: 100 * 1024 * 1024,
            requires_email_confirmation: false,
        });
        await generateDefaultFsentries(
            server.clients.db,
            server.stores.user,
            created,
        );
        const chain = Array.from({ length: DEPTH }, (_, i) => `d${i}`);
        await server.services.fs.write(created.id, {
            fileMetadata: {
                path: `/${username}/Documents/${chain.join('/')}/leaf.txt`,
                size: 4,
                contentType: 'text/plain',
                createMissingParents: true,
            },
            fileContent: 'leaf',
        });
        return created;
    };
    const entriesOf = async (userId: number) =>
        Number(
            (
                await server.clients.db.pread(
                    'SELECT COUNT(*) AS c FROM fsentries WHERE user_id = ?',
                    [userId],
                )
            )[0]?.c,
        );

    it('cannot delete the tree, or the account, in one cascading statement', async () => {
        const user = await deepUser();

        await expect(
            server.clients.db.write('DELETE FROM fsentries WHERE user_id = ?', [
                user.id,
            ]),
        ).rejects.toMatchObject({ errno: 3008 });
        await expect(
            server.clients.db.write('DELETE FROM `user` WHERE id = ?', [
                user.id,
            ]),
        ).rejects.toMatchObject({ errno: 3008 });
        expect(await entriesOf(user.id)).toBeGreaterThan(DEPTH);
    });

    it('removes every entry of the tree, leaves first', async () => {
        const user = await deepUser();

        await server.services.fs.removeAllForUser(user.id);

        expect(await entriesOf(user.id)).toBe(0);
    });

    it('deletes the account in the background and announces it', async () => {
        const user = await deepUser();
        const announced: number[] = [];
        const listener = (_key: string, data: { user_id: number }) => {
            announced.push(data.user_id);
        };
        server.clients.event.on('user.delete', listener);

        await server.services.userAccount.requestDelete(user.id);
        await server.services.backgroundTasks.sweep();
        server.clients.event.off('user.delete', listener);

        expect(
            await server.stores.user.getById(user.id, { force: true }),
        ).toBeNull();
        expect(await entriesOf(user.id)).toBe(0);
        expect(announced).toEqual([user.id]);
        expect(
            await server.clients.db.pread(
                'SELECT `subject` FROM `background_tasks` WHERE `subject` = ?',
                [String(user.id)],
            ),
        ).toEqual([]);
    });

    it('empties a deep Trash at once and purges it in the background', async () => {
        const user = await deepUser();
        const fs = server.services.fs;
        const home = `/${user.username}`;
        const top = (await server.stores.fsEntry.getEntryByPath(
            `${home}/Documents/d0`,
        ))!;
        const trash = (await server.stores.fsEntry.getEntryByPath(
            `${home}/Trash`,
        ))!;
        await fs.move(user.id, { source: top, destinationParent: trash });

        await fs.remove(user.id, {
            entry: trash,
            recursive: true,
            descendantsOnly: true,
        });
        expect(await server.stores.fsEntry.hasChildren(trash)).toBe(false);
        const waiting = await entriesOf(user.id);

        await server.services.backgroundTasks.sweep();

        // The chain, its file and the purge root.
        expect(waiting - (await entriesOf(user.id))).toBe(DEPTH + 2);
        expect(
            await server.clients.db.pread(
                "SELECT id FROM fsentries WHERE user_id = ? AND name LIKE '.purge-%'",
                [user.id],
            ),
        ).toEqual([]);
    });
});
