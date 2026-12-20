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
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PuterServer } from '../../server.js';
import { setupTestServer } from '../../testUtil.js';
import type { IConfig } from '../../types.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';

// A copy writes its rows without parent_id and sets it with one UPDATE ...
// FROM. SQLite runs the same statement but declares no foreign key on
// parent_id, so only Postgres checks it. Runs against a real server with
// PUTER_TEST_POSTGRES_URL set, such as postgres://postgres:puter@127.0.0.1:5434/postgres.

const POSTGRES_URL = process.env.PUTER_TEST_POSTGRES_URL;
const POSTGRES_MIGRATIONS = fileURLToPath(
    new URL('../../clients/database/migrations/postgres', import.meta.url),
);

describe.skipIf(!POSTGRES_URL)('copying a tree in batches on Postgres', () => {
    let server: PuterServer;
    const database = `t_copy_${Date.now().toString(36)}`;
    const urlFor = (name: string) => {
        const url = new URL(POSTGRES_URL!);
        url.pathname = `/${name}`;
        return url.toString();
    };

    beforeAll(async () => {
        const admin = new Pool({ connectionString: POSTGRES_URL });
        await admin.query(`CREATE DATABASE ${database}`);
        await admin.end();
        server = await setupTestServer({
            database: {
                engine: 'postgres',
                connectionString: urlFor(database),
                migrationPaths: [POSTGRES_MIGRATIONS],
            },
        } as unknown as IConfig);
    }, 120_000);

    afterAll(async () => {
        await server?.shutdown();
        const cleanup = new Pool({ connectionString: POSTGRES_URL });
        await cleanup.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
        await cleanup.end();
    });

    const makeUser = async () => {
        const username = `cp_${Math.random().toString(36).slice(2, 10)}`;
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
        return { id: created.id, home: `/${username}` };
    };

    it('copies a deep tree with every row linked to its parent by id', async () => {
        const user = await makeUser();
        const fs = server.services.fs;
        const store = server.stores.fsEntry;
        const chain = Array.from({ length: 20 }, (_, i) => `d${i}`);
        for (let depth = 1; depth <= chain.length; depth++) {
            await fs.write(user.id, {
                fileMetadata: {
                    path: `${user.home}/Documents/${chain.slice(0, depth).join('/')}/f.txt`,
                    size: 1,
                    contentType: 'text/plain',
                    createMissingParents: true,
                },
                fileContent: 'f',
            });
        }

        await fs.copy(user.id, {
            source: (await store.getEntryByPath(`${user.home}/Documents/d0`))!,
            destinationParent: (await store.getEntryByPath(
                `${user.home}/Desktop`,
            ))!,
        });

        const rows = (await server.clients.db.pread(
            `SELECT c.parent_uid, p.uuid AS parent_by_id FROM fsentries c
                LEFT JOIN fsentries p ON p.id = c.parent_id
                WHERE c.user_id = ? AND c.path LIKE ?`,
            [user.id, `${user.home}/Desktop/d0/%`],
        )) as Array<{ parent_uid: string; parent_by_id: string | null }>;
        expect(rows).toHaveLength(39);
        for (const row of rows) expect(row.parent_by_id).toBe(row.parent_uid);
    });

    it('refuses the rows under a copied folder deleted mid-copy', async () => {
        const user = await makeUser();
        const fs = server.services.fs;
        const store = server.stores.fsEntry;
        await fs.mkdir(user.id, {
            path: `${user.home}/Documents/wide/deep/leaf`,
            createMissingParents: true,
        });
        const wide = (await store.getEntryByPath(
            `${user.home}/Documents/wide`,
        ))!;
        // Past one write's worth of entries, so a later level is written in a
        // second batch that names folders of the first by id.
        await store.createNonFileEntries(
            Array.from({ length: 1000 }, (_, i) => ({
                parent: wide,
                name: `wide-${i}`,
                kind: 'directory' as const,
            })),
        );
        const insert = store.createNonFileEntries.bind(store);
        const written = new Map<number, string>();
        let deleted: string | undefined;
        const spy = vi
            .spyOn(store, 'createNonFileEntries')
            .mockImplementation(async (...args: Parameters<typeof insert>) => {
                const named = args[0].find(
                    (input) => input.parent.id && written.has(input.parent.id),
                );
                if (named && !deleted) {
                    deleted = written.get(named.parent.id!);
                    await server.clients.db.write(
                        'DELETE FROM fsentries WHERE uuid = ?',
                        [deleted],
                    );
                }
                const created = await insert(...args);
                // A batch, not the copy's own root.
                if (args[0].length > 1) {
                    for (const entry of created) written.set(entry.id, entry.uuid);
                }
                return created;
            });
        try {
            await expect(
                fs.copy(user.id, {
                    source: wide,
                    destinationParent: (await store.getEntryByPath(
                        `${user.home}/Desktop`,
                    ))!,
                }),
            ).rejects.toMatchObject({ statusCode: 409 });
        } finally {
            spy.mockRestore();
        }
        expect(deleted).toBeDefined();
        expect(
            await server.clients.db.pread(
                'SELECT id FROM fsentries WHERE parent_uid = ?',
                [deleted],
            ),
        ).toEqual([]);
    });
});
