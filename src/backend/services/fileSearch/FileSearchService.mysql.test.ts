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
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import {
    afterAll,
    afterEach,
    beforeAll,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import type { PuterServer } from '../../server.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import { setupTestServer } from '../../testUtil.js';
import type { IConfig } from '../../types.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';

// SQLite runs one write at a time, so only MySQL shows index runs in each
// other's way. Runs with PUTER_TEST_MYSQL_PORT set.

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
const RUNS = 12;

describe.skipIf(!MYSQL_PORT)('indexing from many nodes on MySQL', () => {
    let server: PuterServer;
    /** The Documents folders of two owners with a library. */
    let folders: FSEntry[];
    const database = `t_index_${Date.now().toString(36)}`;

    beforeAll(async () => {
        const admin = await mysql.createConnection(MYSQL);
        await admin.query(`CREATE DATABASE \`${database}\``);
        await admin.end();
        server = await setupTestServer({
            fileLibrary: { metadata: true },
            database: {
                engine: 'mysql',
                ...MYSQL,
                database,
                migrationPaths: [MYSQL_MIGRATIONS],
            },
        } as unknown as IConfig);
        const [row] = await server.clients.db.read(
            'SELECT VERSION() AS version',
        );
        expect(String(row?.version)).toMatch(/^8\.4/);

        folders = [await makeOwner(), await makeOwner()];
    }, 120_000);

    afterAll(async () => {
        await server?.shutdown();
        const cleanup = await mysql.createConnection(MYSQL);
        await cleanup.query(`DROP DATABASE IF EXISTS \`${database}\``);
        await cleanup.end();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    const makeOwner = async (): Promise<FSEntry> => {
        const username = `idx-${randomUUID().slice(0, 8)}`;
        const user = await server.stores.user.create({
            username,
            uuid: randomUUID(),
            password: null,
            email: null,
        });
        await generateDefaultFsentries(
            server.clients.db,
            server.stores.user,
            user,
        );
        await server.services.fileSearch.ensureLibrary(user.id);
        await server.services.backgroundTasks.sweep();
        return (await server.stores.fsEntry.getEntryByPath(
            `/${username}/Documents`,
        ))!;
    };

    type Added = { id: number; uuid: string };

    const addFiles = async (count: number): Promise<Added[]> => {
        const { db } = server.clients;
        const [documents] = folders as [FSEntry];
        const tag = randomUUID().slice(0, 8);
        const rows = Array.from({ length: count }, (_, i) => {
            const name = `${tag} photo ${i}.jpg`;
            const path = `${documents.path}/${name}`;
            const { userId, id, uuid } = documents;
            return [randomUUID(), userId, id, uuid, name, path, 1];
        });
        await db.write(
            'INSERT INTO `fsentries` (`uuid`, `user_id`, `parent_id`, `parent_uid`, `name`, `path`, `modified`) ' +
                `VALUES ${rows.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
            rows.flat(),
        );
        const added = await db.pread(
            'SELECT `id`, `uuid` FROM `fsentries` WHERE `name` LIKE ? ORDER BY `id`',
            [`${tag} %`],
        );
        return added.map((row) => ({
            id: Number(row.id),
            uuid: String(row.uuid),
        }));
    };

    const describeFiles = (files: Added[], title: string) =>
        server.stores.fileMetadata.writeRows(
            files.map(({ id, uuid }) => ({
                entryId: id,
                entryUuid: uuid,
                revision: null,
                custom: { title },
                embedded: null,
                contentKey: null,
            })),
        );

    /** Checks that each file is indexed once, as its rows are now. */
    const expectCurrent = async (ids: number[]) => {
        const { db } = server.clients;
        const marks = ids.map(() => '?').join(', ');
        const docs = await db.pread(
            'SELECT d.`fsentry_id`, d.`user_id`, d.`parent_id`, d.`revision`, d.`words` ' +
                `FROM \`fsentry_search_docs\` d WHERE d.\`fsentry_id\` IN (${marks}) ORDER BY d.\`fsentry_id\``,
            ids,
        );
        const terms = await db.pread(
            'SELECT `fsentry_id`, `user_id`, `value` FROM `fsentry_search_terms` ' +
                `WHERE \`field\` = 'title' AND \`fsentry_id\` IN (${marks}) ORDER BY \`fsentry_id\``,
            ids,
        );
        const live = await db.pread(
            'SELECT e.`id` AS `fsentry_id`, e.`user_id`, e.`parent_id`, m.`revision`, m.`custom` ' +
                'FROM `fsentries` e INNER JOIN `fsentry_metadata` m ON m.`fsentry_id` = e.`id` ' +
                `WHERE e.\`id\` IN (${marks}) ORDER BY e.\`id\``,
            ids,
        );
        const titleOf = (row: Record<string, unknown>) =>
            JSON.parse(String(row.custom)).title as string;
        expect(docs.map(({ words: _words, ...doc }) => doc)).toEqual(
            live.map(({ custom: _custom, ...row }) => row),
        );
        expect(terms).toEqual(
            live.map((row) => ({
                fsentry_id: row.fsentry_id,
                user_id: row.user_id,
                value: titleOf(row),
            })),
        );
        docs.forEach((doc, i) => {
            expect(String(doc.words)).toContain(` ${titleOf(live[i]!)} `);
        });
    };

    /** Has a run that read first often write last. */
    const writeAtDifferentSpeeds = () => {
        const { fileSearch } = server.stores;
        const replaceDocs = fileSearch.replaceDocs.bind(fileSearch);
        vi.spyOn(fileSearch, 'replaceDocs').mockImplementation(
            async (...args) => {
                await delay(Math.random() * 20);
                await replaceDocs(...args);
            },
        );
    };

    it('reads a page of what is indexed straight off an index', async () => {
        const { db } = server.clients;
        const files = await addFiles(3000);
        const ids = files.map(({ id }) => id);
        await server.services.fileSearch.reindex(ids);
        await db.write('ANALYZE TABLE `fsentry_search_docs`');
        const read = vi.spyOn(db, 'read');
        const { userId } = folders[0]!;
        const page = await server.stores.fileSearch.listIndexed(userId, {
            afterId: ids[99]!,
            limit: 1000,
        });
        expect(page).toEqual(
            ids
                .slice(100, 1100)
                .map((entryId) => ({ entryId, isDisowned: false })),
        );
        const [sql, params] = read.mock.calls[0]!;
        const plan = await db.pread(`EXPLAIN ${sql}`, params);
        const docs = plan.find((row) => row.table === 'fsentry_search_docs')!;
        expect(String(docs.Extra)).not.toContain('filesort');
    }, 60_000);

    it('lets runs index neighbouring files at the same time', async () => {
        const { fileSearch } = server.services;
        for (let round = 0; round < 4; round++) {
            const files = await addFiles(RUNS * 100);
            const ids = files.map(({ id }) => id);
            const indexAll = () =>
                Promise.all(
                    Array.from({ length: RUNS }, async (_, run) => {
                        const own = ids.filter((_id, i) => i % RUNS === run);
                        for (let i = 0; i < own.length; i += 20) {
                            await fileSearch.reindex(own.slice(i, i + 20));
                        }
                    }),
                );
            await indexAll();
            await describeFiles(files, 'harbour at dusk');
            await indexAll();
            const docs = await server.stores.fileSearch.getDocs(ids);
            expect(docs.size).toBe(ids.length);
        }
    }, 60_000);

    it('leaves each file the terms of the run that ended last', async () => {
        const { db } = server.clients;
        const files = await addFiles(20);
        const ids = files.map(({ id }) => id);
        await describeFiles(files, 'start');
        writeAtDifferentSpeeds();
        for (let round = 0; round < 15; round++) {
            await Promise.all(
                Array.from({ length: RUNS }, async (_, run) => {
                    const own = ids.filter((id) => (id + run) % 3 > 0);
                    await delay(Math.random() * 20);
                    await db.write(
                        'UPDATE `fsentry_metadata` SET `custom` = ?, `revision` = `revision` + 1 ' +
                            `WHERE \`fsentry_id\` IN (${own.map(() => '?').join(', ')})`,
                        [
                            JSON.stringify({ title: `w${round} x${run}` }),
                            ...own,
                        ],
                    );
                    await server.services.fileSearch.reindex(own.reverse());
                }),
            );
            await expectCurrent(ids);
        }
    }, 60_000);

    it('keeps one doc for each file that moves between owners', async () => {
        const { db } = server.clients;
        const files = await addFiles(20);
        const ids = files.map(({ id }) => id);
        await describeFiles(files, 'moving');
        await server.services.fileSearch.reindex(ids);
        const move = (own: number[], { userId, id, uuid }: FSEntry) =>
            db.write(
                'UPDATE `fsentries` SET `user_id` = ?, `parent_id` = ?, `parent_uid` = ? ' +
                    `WHERE \`id\` IN (${own.map(() => '?').join(', ')})`,
                [userId, id, uuid, ...own],
            );
        await move(ids, folders[1]!);
        await server.services.fileSearch.reindex(ids);
        await expectCurrent(ids);
        writeAtDifferentSpeeds();
        for (let round = 0; round < 15; round++) {
            await Promise.all(
                Array.from({ length: RUNS }, async (_, run) => {
                    const own = ids.filter((id) => (id + run) % 3 > 0);
                    await delay(Math.random() * 20);
                    await move(own, folders[(round + run) % 2]!);
                    await server.services.fileSearch.reindex(own.reverse());
                }),
            );
            await expectCurrent(ids);
        }
    }, 60_000);
});
