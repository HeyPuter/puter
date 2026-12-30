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

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { IConfig } from '../../types';
import { ReadUnansweredError } from './DatabaseClient.js';
import { MySQLDatabaseClient } from './MySQLDatabaseClient.js';

/** Counts for minutes unless it is stopped. */
const ENDLESS = `WITH RECURSIVE n (i) AS (
    SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000
) SELECT COUNT(*) AS n FROM n a, n b, n c, n d`;
const endless = `SELECT * FROM (${ENDLESS}) x`;

const within = (ms: number) => ({ deadline: Date.now() + ms });

/** Skipped unless `PUTER_TEST_MYSQL_PORT` points at a MySQL 8 (root / `puter`). */
describe.skipIf(!process.env.PUTER_TEST_MYSQL_PORT)('readAlone (MySQL)', () => {
    let client: MySQLDatabaseClient;

    beforeAll(async () => {
        client = new MySQLDatabaseClient({
            database: {
                engine: 'mysql',
                host: '127.0.0.1',
                port: Number(process.env.PUTER_TEST_MYSQL_PORT ?? 3307),
                user: 'root',
                password: 'puter',
                database: 'information_schema',
                migrationPaths: [],
            },
        } as IConfig);
        await client.onServerStart();
    });
    afterAll(() => client?.onServerShutdown());

    it('is stopped by the server at its limit', async () => {
        const began = Date.now();
        await expect(
            client.readAlone(endless, [], within(200)),
        ).rejects.toMatchObject({
            constructor: ReadUnansweredError,
            cause: { code: 'ER_QUERY_TIMEOUT' },
        });
        expect(Date.now() - began).toBeLessThan(700);
    });

    it('says when a read is sent, unless it never is', async () => {
        const onSent = vi.fn();
        await client.read('SELECT 1', [], { onSent });
        await client.readAlone('SELECT 1', [], { onSent });
        await client.readAlone('SELECT 1', [], { ...within(1_000), onSent });
        expect(onSent).toHaveBeenCalledTimes(3);

        await expect(
            client.readAlone('SELECT 1', [], { ...within(-1), onSent }),
        ).rejects.toThrow(ReadUnansweredError);
        expect(onSent).toHaveBeenCalledTimes(3);
    });

    it('holds up no other read, however many there are', async () => {
        const slow = expect(
            client.readAlone(endless, [], within(1_500)),
        ).rejects.toThrow(ReadUnansweredError);
        const began = Date.now();
        // Enough at once for the client to send several as one batch.
        const rows = await Promise.all(
            Array.from({ length: 60 }, (_, i) =>
                client.read('SELECT ? AS i', [i]),
            ),
        );
        expect(Date.now() - began).toBeLessThan(1_000);
        expect(rows.map(([row]) => Number(row!.i))).toEqual(
            Array.from({ length: 60 }, (_, i) => i),
        );
        await slow;
    });
});
