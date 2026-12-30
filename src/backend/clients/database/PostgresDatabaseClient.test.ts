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

import type { FieldDef, QueryResult } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IConfig } from '../../types';
import { ReadUnansweredError } from './DatabaseClient.js';
import { DatabaseClientFactory } from './index.js';
import {
    mapPostgresWriteResult,
    PostgresDatabaseClient,
    type PostgresPool,
    type PostgresPoolClient,
} from './PostgresDatabaseClient.js';

// Pass-through spy: the rewrite is pure, so its call count shows the memo.
const { rewriteSpy } = vi.hoisted(() => ({ rewriteSpy: vi.fn() }));
vi.mock('./preparePostgresSql.js', async (importOriginal) => {
    const actual =
        await importOriginal<typeof import('./preparePostgresSql.js')>();
    return {
        ...actual,
        preparePostgresSql: (sql: string) => {
            rewriteSpy(sql);
            return actual.preparePostgresSql(sql);
        },
    };
});

type QueryCall = {
    text: string;
    values?: unknown[];
};

const postgresConfig = (): IConfig => ({
    port: 0,
    extensions: [],
    database: {
        engine: 'postgres',
        migrationPaths: [],
    },
});

const postgresReplicaConfig = (): IConfig => ({
    port: 0,
    extensions: [],
    database: {
        engine: 'postgres',
        migrationPaths: [],
        replica: {},
    },
});

const field = (name: string, dataTypeID: number): FieldDef => ({
    name,
    tableID: 0,
    columnID: 0,
    dataTypeID,
    dataTypeSize: -1,
    dataTypeModifier: -1,
    format: 'text',
});

const int8Field = (name: string): FieldDef => field(name, 20);
const textField = (name: string): FieldDef => field(name, 25);

const queryResult = (
    rows: Record<string, unknown>[] = [],
    rowCount = rows.length,
    fields: FieldDef[] = [],
): QueryResult<Record<string, unknown>> => ({
    command: '',
    fields,
    oid: 0,
    rowCount,
    rows,
});

class RecordingPoolClient implements PostgresPoolClient {
    readonly calls: QueryCall[] = [];
    released = false;

    constructor(private readonly failOnText?: string) {}

    async query(
        text: string,
        values?: unknown[],
    ): Promise<QueryResult<Record<string, unknown>>> {
        this.calls.push({ text, values });
        if (this.failOnText && text.includes(this.failOnText)) {
            throw new Error(`forced query failure: ${text}`);
        }
        return queryResult([], text === 'ROLLBACK' ? 0 : 1);
    }

    release(): void {
        this.released = true;
    }
}

class RecordingPool implements PostgresPool {
    readonly calls: QueryCall[] = [];

    constructor(
        private readonly client: RecordingPoolClient = new RecordingPoolClient(),
        private readonly nextResult: QueryResult<
            Record<string, unknown>
        > = queryResult(),
    ) {}

    async query(
        text: string,
        values?: unknown[],
    ): Promise<QueryResult<Record<string, unknown>>> {
        this.calls.push({ text, values });
        if (text === 'SELECT 1') return queryResult([{ ok: 1 }], 1);
        return this.nextResult;
    }

    async connect(): Promise<PostgresPoolClient> {
        return this.client;
    }

    async end(): Promise<void> {}
}

describe('PostgresDatabaseClient', () => {
    it('is selected by the database factory', () => {
        const client = new DatabaseClientFactory(postgresConfig());
        expect(client).toBeInstanceOf(PostgresDatabaseClient);
    });

    it('maps pg write results to the shared WriteResult shape', () => {
        expect(mapPostgresWriteResult(queryResult([{ id: '42' }], 1))).toEqual({
            insertId: 42,
            affectedRows: 1,
            anyRowsAffected: true,
        });

        expect(mapPostgresWriteResult(queryResult([], 0))).toEqual({
            insertId: 0,
            affectedRows: 0,
            anyRowsAffected: false,
        });
    });

    it('prepares write SQL at the pg boundary', async () => {
        const pool = new RecordingPool(
            new RecordingPoolClient(),
            queryResult([{ id: '7' }], 1),
        );
        const client = new PostgresDatabaseClient(postgresConfig(), () => pool);
        await client.onServerStart();

        const result = await client.write(
            'INSERT INTO `apps` (`name`) VALUES (?) RETURNING id',
            ['editor'],
        );

        expect(result.insertId).toBe(7);
        expect(pool.calls.at(-1)).toEqual({
            text: 'INSERT INTO "apps" ("name") VALUES ($1) RETURNING id',
            values: ['editor'],
        });
    });

    it('rewrites a repeated query once', async () => {
        const pool = new RecordingPool();
        const client = new PostgresDatabaseClient(postgresConfig(), () => pool);
        await client.onServerStart();
        const query = 'SELECT `name` FROM `apps` WHERE `id` = ?';
        rewriteSpy.mockClear();

        await client.read(query, [1]);
        await client.pread(query, [2]);
        await client.write(query, [3]);

        expect(rewriteSpy).toHaveBeenCalledTimes(1);
        expect(pool.calls.slice(-3).map((c) => c.text)).toEqual(
            Array(3).fill('SELECT "name" FROM "apps" WHERE "id" = $1'),
        );
    });

    it('normalizes int8 fields on read and primary read rows', async () => {
        const pool = new RecordingPool(
            new RecordingPoolClient(),
            queryResult(
                [
                    {
                        uuid: 'session-1',
                        created_at: '1710000000',
                        last_activity: '1710000001',
                        expires_at: '1710000002',
                        revoked_at: null,
                    },
                ],
                1,
                [
                    textField('uuid'),
                    int8Field('created_at'),
                    int8Field('last_activity'),
                    int8Field('expires_at'),
                    int8Field('revoked_at'),
                ],
            ),
        );
        const client = new PostgresDatabaseClient(postgresConfig(), () => pool);
        await client.onServerStart();

        await expect(client.read('SELECT * FROM `sessions`')).resolves.toEqual([
            {
                uuid: 'session-1',
                created_at: 1710000000,
                last_activity: 1710000001,
                expires_at: 1710000002,
                revoked_at: null,
            },
        ]);
        await expect(client.pread('SELECT * FROM `sessions`')).resolves.toEqual(
            [
                {
                    uuid: 'session-1',
                    created_at: 1710000000,
                    last_activity: 1710000001,
                    expires_at: 1710000002,
                    revoked_at: null,
                },
            ],
        );
    });

    it('rejects unsafe int8 values instead of losing precision', async () => {
        const pool = new RecordingPool(
            new RecordingPoolClient(),
            queryResult([{ id: '9007199254740992' }], 1, [int8Field('id')]),
        );
        const client = new PostgresDatabaseClient(postgresConfig(), () => pool);
        await client.onServerStart();

        await expect(
            client.read('SELECT `id` FROM `sessions`'),
        ).rejects.toThrow('safe integer');
    });

    it('normalizes tryHardRead rows returned by a replica', async () => {
        const primaryPool = new RecordingPool(
            new RecordingPoolClient(),
            queryResult([{ created_at: '1' }], 1, [int8Field('created_at')]),
        );
        const replicaPool = new RecordingPool(
            new RecordingPoolClient(),
            queryResult([{ created_at: '2' }], 1, [int8Field('created_at')]),
        );
        const pools = [primaryPool, replicaPool];
        let nextPoolIndex = 0;
        const client = new PostgresDatabaseClient(
            postgresReplicaConfig(),
            () => {
                const pool = pools[nextPoolIndex];
                nextPoolIndex += 1;
                if (!pool) throw new Error('unexpected pool factory call');
                return pool;
            },
        );
        await client.onServerStart();

        await expect(
            client.tryHardRead('SELECT `created_at` FROM `sessions`'),
        ).resolves.toEqual([{ created_at: 2 }]);
    });

    it('normalizes tryHardRead rows returned by primary fallback', async () => {
        const primaryPool = new RecordingPool(
            new RecordingPoolClient(),
            queryResult([{ created_at: '3' }], 1, [int8Field('created_at')]),
        );
        const replicaPool = new RecordingPool(
            new RecordingPoolClient(),
            queryResult([], 0, [int8Field('created_at')]),
        );
        const pools = [primaryPool, replicaPool];
        let nextPoolIndex = 0;
        const client = new PostgresDatabaseClient(
            postgresReplicaConfig(),
            () => {
                const pool = pools[nextPoolIndex];
                nextPoolIndex += 1;
                if (!pool) throw new Error('unexpected pool factory call');
                return pool;
            },
        );
        await client.onServerStart();

        await expect(
            client.tryHardRead('SELECT `created_at` FROM `sessions`'),
        ).resolves.toEqual([{ created_at: 3 }]);
    });

    it('refuses an array or object parameter with a 400', async () => {
        const pool = new RecordingPool();
        const client = new PostgresDatabaseClient(postgresConfig(), () => pool);
        await client.onServerStart();
        const before = pool.calls.length;
        const query = 'SELECT `name` FROM `apps` WHERE `uid` = ?';

        for (const value of [['a', 'b'], { uid: 'a' }]) {
            await expect(client.read(query, [value])).rejects.toMatchObject({
                statusCode: 400,
            });
            await expect(client.write(query, [value])).rejects.toMatchObject({
                statusCode: 400,
            });
        }
        expect(pool.calls.length).toBe(before);
    });

    it('runs batch writes in order and commits', async () => {
        const conn = new RecordingPoolClient();
        const client = new PostgresDatabaseClient(
            postgresConfig(),
            () => new RecordingPool(conn),
        );
        await client.onServerStart();

        const results = await client.batchWrite([
            {
                statement: 'UPDATE `user` SET `username` = ? WHERE `id` = ?',
                values: ['ada', 1],
            },
            {
                statement: 'DELETE FROM `sessions` WHERE `uuid` = ?',
                values: ['session-1'],
            },
        ]);

        expect(conn.calls).toEqual([
            { text: 'BEGIN', values: undefined },
            {
                text: 'UPDATE "user" SET "username" = $1 WHERE "id" = $2',
                values: ['ada', 1],
            },
            {
                text: 'DELETE FROM "sessions" WHERE "uuid" = $1',
                values: ['session-1'],
            },
            { text: 'COMMIT', values: undefined },
        ]);
        expect(conn.released).toBe(true);
        expect(results.map((r) => r.affectedRows)).toEqual([1, 1]);
    });

    it('answers a multi-command batch entry with its last command', async () => {
        const conn = new RecordingPoolClient();
        const answers = new Map<string, unknown>([
            [
                'DELETE FROM "a"; DELETE FROM "b"',
                [queryResult([], 3), queryResult([], 2)],
            ],
        ]);
        const query = conn.query.bind(conn);
        conn.query = (async (text: string, values?: unknown[]) => {
            await query(text, values);
            return answers.get(text) ?? queryResult([], 1);
        }) as typeof conn.query;
        const client = new PostgresDatabaseClient(
            postgresConfig(),
            () => new RecordingPool(conn),
        );
        await client.onServerStart();

        const results = await client.batchWrite([
            { statement: 'DELETE FROM `a`; DELETE FROM `b`', values: [] },
            { statement: 'DELETE FROM `c` WHERE `id` = ?', values: [1] },
        ]);

        expect(results.map((r) => r.affectedRows)).toEqual([2, 1]);
        expect(conn.calls.at(-1)?.text).toBe('COMMIT');
    });

    it('rolls back and releases the pg connection when a batch write fails', async () => {
        const conn = new RecordingPoolClient('UPDATE "user"');
        const client = new PostgresDatabaseClient(
            postgresConfig(),
            () => new RecordingPool(conn),
        );
        await client.onServerStart();

        await expect(
            client.batchWrite([
                {
                    statement:
                        'UPDATE `user` SET `username` = ? WHERE `id` = ?',
                    values: ['ada', 1],
                },
            ]),
        ).rejects.toThrow('forced query failure');

        expect(conn.calls).toEqual([
            { text: 'BEGIN', values: undefined },
            {
                text: 'UPDATE "user" SET "username" = $1 WHERE "id" = $2',
                values: ['ada', 1],
            },
            { text: 'ROLLBACK', values: undefined },
        ]);
        expect(conn.released).toBe(true);
    });

    it('sends a batch again after a deadlock only when asked to', async () => {
        const entry = {
            statement: 'UPDATE `user` SET `username` = ? WHERE `id` = ?',
            values: ['ada', 1],
        };
        for (const retryLockConflicts of [false, true]) {
            const conn = new RecordingPoolClient();
            const query = conn.query.bind(conn);
            let failed = false;
            vi.spyOn(conn, 'query').mockImplementation(async (text, values) => {
                if (!failed && text.startsWith('UPDATE')) {
                    failed = true;
                    await query(text, values);
                    throw Object.assign(new Error('deadlock detected'), {
                        code: '40P01',
                    });
                }
                return query(text, values);
            });
            const client = new PostgresDatabaseClient(
                postgresConfig(),
                () => new RecordingPool(conn),
            );
            await client.onServerStart();
            const run = client.batchWrite([entry], { retryLockConflicts });
            if (!retryLockConflicts) {
                await expect(run).rejects.toMatchObject({ code: '40P01' });
                continue;
            }
            await expect(run).resolves.toHaveLength(1);
            expect(conn.calls.map(({ text }) => text.split(' ')[0])).toEqual([
                'BEGIN',
                'UPDATE',
                'ROLLBACK',
                'BEGIN',
                'UPDATE',
                'COMMIT',
            ]);
        }
    });

    describe('readAlone', () => {
        beforeEach(() => vi.useFakeTimers());
        afterEach(() => vi.useRealTimers());

        const within = (ms: number) => ({ deadline: Date.now() + ms });
        /** A client whose connections come after `waitMs`. */
        const startWith = async (conn: RecordingPoolClient, waitMs = 0) => {
            const pool = new RecordingPool(conn);
            const client = new PostgresDatabaseClient(
                postgresConfig(),
                () => pool,
            );
            await client.onServerStart();
            pool.connect = async () => {
                if (waitMs > 0)
                    await new Promise((resolve) => setTimeout(resolve, waitMs));
                return conn;
            };
            return client;
        };

        it('limits a read to what is left of its time', async () => {
            const conn = new RecordingPoolClient();
            const client = await startWith(conn, 300);
            const read = client.readAlone(
                'SELECT `id` FROM `apps` WHERE `id` = ?',
                [7],
                within(1000),
            );
            await vi.advanceTimersByTimeAsync(300);
            await read;
            expect(conn.calls.map(({ text }) => text)).toEqual([
                'BEGIN READ ONLY; SET LOCAL statement_timeout = 700',
                'SELECT "id" FROM "apps" WHERE "id" = $1',
                'COMMIT',
            ]);
            expect(conn.released).toBe(true);
        });

        it('never sends a statement whose time is up', async () => {
            const conn = new RecordingPoolClient();
            const client = await startWith(conn, 20_000);
            const settled = vi.fn();
            const read = expect(
                client.readAlone('SELECT 2', [], within(50)).finally(settled),
            ).rejects.toThrow(ReadUnansweredError);
            // Still going while it waits, so that whoever counts it knows.
            await vi.advanceTimersByTimeAsync(19_000);
            expect(settled).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1_000);
            await read;
            expect(conn.calls).toEqual([]);
            expect(conn.released).toBe(true);
        });

        it('sends no query when opening the transaction took too long', async () => {
            const conn = new RecordingPoolClient();
            const query = conn.query.bind(conn);
            conn.query = async (text, values) => {
                if (text.startsWith('BEGIN'))
                    await new Promise((resolve) => setTimeout(resolve, 80));
                return query(text, values);
            };
            const client = await startWith(conn);
            const read = expect(
                client.readAlone('SELECT 2', [], within(50)),
            ).rejects.toThrow(ReadUnansweredError);
            await vi.advanceTimersByTimeAsync(80);
            await read;
            expect(conn.calls.map(({ text }) => text)).toEqual([
                'BEGIN READ ONLY; SET LOCAL statement_timeout = 50',
                'COMMIT',
            ]);
            expect(conn.released).toBe(true);
        });

        it('drops the connection of a server that never answers', async () => {
            const conn = new RecordingPoolClient();
            const release = vi.spyOn(conn, 'release');
            conn.query = () => new Promise(() => {});
            const client = await startWith(conn);
            const read = expect(
                client.readAlone('SELECT 2', [], within(50)),
            ).rejects.toThrow(ReadUnansweredError);
            await vi.advanceTimersByTimeAsync(60_000);
            await read;
            expect(release.mock.calls).toEqual([[true]]);
        });

        it('says when a read was stopped', async () => {
            for (const [code, stopped] of [
                ['57014', true],
                ['ECONNRESET', true],
                ['42601', false],
            ] as const) {
                const conn = new RecordingPoolClient();
                const query = conn.query.bind(conn);
                conn.query = async (text, values) => {
                    const result = await query(text, values);
                    if (text.startsWith('SELECT'))
                        throw Object.assign(new Error('stopped'), { code });
                    return result;
                };
                const client = await startWith(conn);
                const read = client.readAlone('SELECT 2', [], within(50));
                await (stopped
                    ? expect(read).rejects.toThrow(ReadUnansweredError)
                    : expect(read).rejects.toMatchObject({ code }));
                expect(conn.calls.at(-1)!.text).toBe('COMMIT');
                expect(conn.released).toBe(true);
            }
        });
    });

    it('leaves the pool open through prepare-shutdown; only onServerShutdown closes it', async () => {
        vi.useFakeTimers();
        try {
            const pool = new RecordingPool();
            let ended = false;
            pool.end = async () => {
                ended = true;
            };
            const client = new PostgresDatabaseClient(
                postgresConfig(),
                () => pool,
            );
            await client.onServerStart();

            await client.onServerPrepareShutdown();
            expect(ended).toBe(false);

            // No timer closes the pool on its own — the layers above are
            // still draining through it for as long as the process drains.
            await vi.advanceTimersByTimeAsync(60_000);
            expect(ended).toBe(false);

            await client.onServerShutdown();
            expect(ended).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });
});
