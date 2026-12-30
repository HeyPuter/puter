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

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IConfig } from '../../types';
import { ReadUnansweredError } from './DatabaseClient.js';
import { MySQLDatabaseClient } from './MySQLDatabaseClient.js';

interface FakeConnection {
    query: ReturnType<typeof vi.fn>;
    execute: ReturnType<typeof vi.fn>;
    beginTransaction: ReturnType<typeof vi.fn>;
    commit: ReturnType<typeof vi.fn>;
    rollback: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
}

interface FakePool {
    poolConfig: Record<string, unknown>;
    connectionHandlers: ((conn: unknown) => void)[];
    connections: FakeConnection[];
    calls: { sql: string; values?: unknown[] }[];
    ended: boolean;
    endError: unknown;
    endThrows: unknown;
    respond: (sql: string, values?: unknown[]) => unknown;
    on: (event: string, handler: (conn: unknown) => void) => FakePool;
    promise: () => { getConnection: () => Promise<FakeConnection> };
    end: (cb: (err?: unknown) => void) => void;
}

// mysql2 is the wire boundary: stub the driver's pool so we can assert on
// the exact SQL, parameters and connection choreography the adapter emits.
const { createPoolMock, createdPools } = vi.hoisted(() => {
    const createdPools: FakePool[] = [];

    const createPoolMock = vi.fn((poolConfig: Record<string, unknown>) => {
        const pool: FakePool = {
            poolConfig,
            connectionHandlers: [],
            connections: [],
            calls: [],
            ended: false,
            endError: null,
            endThrows: null,
            respond: () => [[], undefined],
            on(event, handler) {
                if (event === 'connection') {
                    pool.connectionHandlers.push(handler);
                }
                return pool;
            },
            promise() {
                return {
                    getConnection: async () => {
                        const run = async (sql: string, values?: unknown[]) => {
                            pool.calls.push({ sql, values });
                            return pool.respond(sql, values);
                        };
                        const conn: FakeConnection = {
                            query: vi.fn(run),
                            execute: vi.fn(run),
                            beginTransaction: vi.fn(async () => {}),
                            commit: vi.fn(async () => {}),
                            rollback: vi.fn(async () => {}),
                            release: vi.fn(),
                            destroy: vi.fn(),
                        };
                        pool.connections.push(conn);
                        return conn;
                    },
                };
            },
            end(cb) {
                if (pool.endThrows) throw pool.endThrows;
                pool.ended = true;
                cb(pool.endError ?? undefined);
            },
        };
        createdPools.push(pool);
        return pool;
    });

    return { createPoolMock, createdPools };
});

vi.mock('mysql2', () => ({ createPool: createPoolMock }));

// ── Replica read failover ───────────────────────────────────────────
//
// `read()` normally goes to the replica batcher; when the replica side is
// degraded (batcher load-shed or a transient connection error) and a real
// replica is configured, the read retries once on the primary read batcher.
// The write batcher is left unset, so a failover that reached it would throw.

type Batcher = { execute: ReturnType<typeof vi.fn> };

const makeClient = (opts: {
    replica: Batcher;
    primary: Batcher;
    multiNode?: boolean;
}) => {
    const client = new MySQLDatabaseClient({
        database: { engine: 'mysql' },
    } as IConfig);
    // Bypass onServerStart (which would connect to a real database) and
    // inject the batchers directly. Configuration enum: SINGLE=0, REPLICA=1.
    Object.assign(client as unknown as Record<string, unknown>, {
        dbReplica: opts.replica,
        dbPrimaryRead: opts.primary,
        configuration: opts.multiNode === false ? 0 : 1,
    });
    return client;
};

const codedError = (code: string) => {
    const err = new Error(code) as Error & { code: string };
    err.code = code;
    return err;
};

describe('MySQLDatabaseClient.read — replica failover', () => {
    it('fails over to the primary on batcher load-shed errors', async () => {
        const replica = {
            execute: vi.fn().mockRejectedValue(codedError('dbBatchFailed')),
        };
        const primary = { execute: vi.fn().mockResolvedValue([[{ ok: 1 }]]) };
        const client = makeClient({ replica, primary });

        await expect(client.read('SELECT 1')).resolves.toEqual([{ ok: 1 }]);
        expect(primary.execute).toHaveBeenCalledTimes(1);
    });

    it('fails over on transient connection errors', async () => {
        const replica = {
            execute: vi.fn().mockRejectedValue(codedError('ECONNRESET')),
        };
        const primary = { execute: vi.fn().mockResolvedValue([[{ ok: 1 }]]) };
        const client = makeClient({ replica, primary });

        await expect(client.read('SELECT 1')).resolves.toEqual([{ ok: 1 }]);
    });

    it('rethrows deterministic SQL errors without touching the primary', async () => {
        const replica = {
            execute: vi.fn().mockRejectedValue(codedError('ER_PARSE_ERROR')),
        };
        const primary = { execute: vi.fn() };
        const client = makeClient({ replica, primary });

        await expect(client.read('SELEC oops')).rejects.toMatchObject({
            code: 'ER_PARSE_ERROR',
        });
        expect(primary.execute).not.toHaveBeenCalled();
    });

    it('does not fail over in single-node configuration', async () => {
        const replica = {
            execute: vi.fn().mockRejectedValue(codedError('dbBatchFailed')),
        };
        const primary = { execute: vi.fn() };
        const client = makeClient({ replica, primary, multiNode: false });

        await expect(client.read('SELECT 1')).rejects.toMatchObject({
            code: 'dbBatchFailed',
        });
        expect(primary.execute).not.toHaveBeenCalled();
    });
});

// -- Driver-level behaviour (stubbed mysql2 pool) ---------------------

const mysqlConfig = (
    database: Partial<NonNullable<IConfig['database']>> = {},
): IConfig =>
    ({
        port: 0,
        extensions: [],
        database: { engine: 'mysql', ...database },
    }) as IConfig;

const startClient = async (
    database: Partial<NonNullable<IConfig['database']>> = {},
): Promise<MySQLDatabaseClient> => {
    const client = new MySQLDatabaseClient(mysqlConfig(database));
    await client.onServerStart();
    return client;
};

// The batcher coalesces a batch into `stmt1;stmt2; SELECT 1`, so the driver
// must answer with one row-set per statement plus one for the SELECT 1.
const rowSets = (...sets: unknown[][]) => [[...sets, [{ 1: 1 }]], undefined];

// Writes go out one statement at a time, so the driver answers with just the
// result header.
const writeHeader = (header: Record<string, unknown>) => [header, undefined];

beforeEach(() => {
    createdPools.length = 0;
    createPoolMock.mockClear();
});

describe('MySQLDatabaseClient.readAlone', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    const within = (ms: number) => ({ deadline: Date.now() + ms });
    const replicated = async () => {
        const client = await startClient({ replica: { host: 'replica' } });
        const [primary, replica] = createdPools;
        primary!.respond = replica!.respond = () => [
            [{ from: 'alone' }],
            undefined,
        ];
        return { client, primary: primary!, replica: replica! };
    };
    /** Has `pool` hand out its connections only after `ms`. */
    const makeWait = (pool: FakePool, ms: number) => {
        const { getConnection } = pool.promise();
        pool.promise = () => ({
            getConnection: async () => {
                await new Promise((resolve) => setTimeout(resolve, ms));
                return getConnection();
            },
        });
    };

    it('sends each statement by itself, limited in the server', async () => {
        const { client, primary, replica } = await replicated();
        const reads = Promise.all([
            client.readAlone('SELECT ? AS a', [1], within(1500)),
            client.readAlone('\n  select ? AS b', [2], within(1)),
        ]);
        await vi.advanceTimersByTimeAsync(0);
        expect(await reads).toEqual(Array(2).fill([{ from: 'alone' }]));
        expect(replica.calls).toEqual([
            {
                sql: 'SELECT /*+ MAX_EXECUTION_TIME(1500) */ ? AS a',
                values: [1],
            },
            { sql: 'SELECT /*+ MAX_EXECUTION_TIME(1) */ ? AS b', values: [2] },
        ]);
        for (const { release } of replica.connections)
            expect(release).toHaveBeenCalledTimes(1);
        expect(primary.calls).toEqual([]);
    });

    it('takes the wait for a connection off the limit', async () => {
        const { client, replica } = await replicated();
        makeWait(replica, 300);
        const read = client.readAlone('SELECT 2', [], within(1000));
        await vi.advanceTimersByTimeAsync(300);
        await read;
        expect(replica.calls.map(({ sql }) => sql)).toEqual([
            'SELECT /*+ MAX_EXECUTION_TIME(700) */ 2',
        ]);
    });

    it('never sends a statement whose time is up', async () => {
        const { client, replica } = await replicated();
        await expect(
            client.readAlone('SELECT 2', [], within(0)),
        ).rejects.toThrow(ReadUnansweredError);
        expect(replica.connections).toHaveLength(0);

        // Still going while it waits, so that whoever counts it knows.
        makeWait(replica, 20_000);
        const settled = vi.fn();
        const read = expect(
            client.readAlone('SELECT 2', [], within(50)).finally(settled),
        ).rejects.toThrow(ReadUnansweredError);
        await vi.advanceTimersByTimeAsync(19_000);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_000);
        await read;
        expect(replica.calls).toEqual([]);
        expect(replica.connections).toHaveLength(1);
        expect(replica.connections[0]!.release).toHaveBeenCalledTimes(1);
    });

    it('goes on for as long as its statement does', async () => {
        const { client, replica } = await replicated();
        replica.respond = () =>
            new Promise((resolve) => {
                setTimeout(() => resolve([[{ n: 1 }], undefined]), 10_000);
            });
        const settled = vi.fn();
        const read = client
            .readAlone('SELECT 2', [], within(50))
            .finally(settled);
        await vi.advanceTimersByTimeAsync(9_000);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(await read).toEqual([{ n: 1 }]);
    });

    it('drops the connection of a server that never answers', async () => {
        const { client, replica } = await replicated();
        replica.respond = () => new Promise(() => {});
        const read = expect(
            client.readAlone('SELECT 2', [], within(50)),
        ).rejects.toThrow(ReadUnansweredError);
        await vi.advanceTimersByTimeAsync(60_000);
        await read;
        expect(replica.connections[0]!.destroy).toHaveBeenCalledTimes(1);
    });

    it('gives up a limited read, once, when it is stopped or has no replica', async () => {
        for (const code of ['ER_QUERY_TIMEOUT', 'ECONNRESET']) {
            createdPools.length = 0;
            const { client, primary, replica } = await replicated();
            replica.respond = () => {
                throw codedError(code);
            };
            await expect(
                client.readAlone('SELECT 2', [], within(50)),
            ).rejects.toThrow(ReadUnansweredError);
            expect(replica.calls).toHaveLength(1);
            expect(replica.connections[0]!.release).toHaveBeenCalledTimes(1);
            expect(primary.calls).toEqual([]);
        }
    });

    it('fails over only without a limit, and says when a query is wrong', async () => {
        const { client, primary, replica } = await replicated();
        primary.respond = () => rowSets([{ from: 'batch' }]);
        replica.respond = () => {
            throw codedError('ECONNRESET');
        };
        const read = client.readAlone('SELECT 2');
        await vi.runAllTimersAsync();
        expect(await read).toEqual([{ from: 'batch' }]);
        expect(primary.calls).toHaveLength(1);
        replica.respond = () => {
            throw codedError('ER_PARSE_ERROR');
        };
        await expect(
            client.readAlone('SELEC', [], within(50)),
        ).rejects.toMatchObject({ code: 'ER_PARSE_ERROR' });
    });
});

describe('MySQLDatabaseClient — pool construction', () => {
    it('builds the primary pool from config with multi-statement support', async () => {
        await startClient({
            host: 'db.internal',
            port: 3307,
            user: 'puter',
            password: 'hunter2',
            database: 'puterdb',
        });

        expect(createPoolMock).toHaveBeenCalledTimes(1);
        expect(createdPools[0].poolConfig).toEqual({
            maxPreparedStatements: 900,
            connectionLimit: 30,
            maxIdle: 29,
            idleTimeout: 60_000,
            gracefulEnd: true,
            enableKeepAlive: true,
            host: 'db.internal',
            port: 3307,
            user: 'puter',
            password: 'hunter2',
            database: 'puterdb',
            multipleStatements: true,
        });
    });

    // mysql2 skips its idle reaper unless maxIdle < connectionLimit, and an
    // unreaped connection is closed by the server under the pool's feet.
    it('keeps the idle reaper on when a pool sets its own connection limit', async () => {
        await startClient({
            replica: { host: 'replica.internal', connectionLimit: 10 },
        });

        expect(createdPools[1].poolConfig).toMatchObject({
            connectionLimit: 10,
            maxIdle: 9,
            idleTimeout: 60_000,
        });
    });

    // mysql2 reads 0 as unlimited; a maxIdle of -1 would crash its reaper.
    it('leaves maxIdle to mysql2 for an unlimited pool', async () => {
        await startClient({
            replica: { host: 'replica.internal', connectionLimit: 0 },
        });

        expect(createdPools[1].poolConfig).toMatchObject({
            connectionLimit: 0,
        });
        expect(createdPools[1].poolConfig).not.toHaveProperty('maxIdle');
    });

    it('falls back to loopback defaults when the endpoint is unspecified', async () => {
        await startClient();

        expect(createdPools[0].poolConfig).toMatchObject({
            host: '127.0.0.1',
            port: 3306,
            user: 'root',
            password: '',
            database: 'puter',
        });
    });

    it('arms a server-side statement timeout on every new connection', async () => {
        await startClient({ selectTimeoutMs: 12_000 });

        const pool = createdPools[0];
        expect(pool.connectionHandlers).toHaveLength(1);

        const conn = { query: vi.fn() };
        pool.connectionHandlers[0](conn);
        expect(conn.query).toHaveBeenCalledWith(
            'SET SESSION max_execution_time = 12000',
            expect.any(Function),
        );
    });

    it('omits the statement timeout when configured to 0', async () => {
        await startClient({ selectTimeoutMs: 0 });
        expect(createdPools[0].connectionHandlers).toHaveLength(0);
    });

    it('creates a second pool when a read-replica is configured', async () => {
        await startClient({
            replica: { host: 'replica.internal', port: 3306 },
        });

        expect(createPoolMock).toHaveBeenCalledTimes(2);
        expect(createdPools[1].poolConfig).toMatchObject({
            host: 'replica.internal',
            multipleStatements: true,
        });
    });
});

describe('MySQLDatabaseClient — query interface', () => {
    it('sends the query and its parameters through to the driver', async () => {
        const client = await startClient();
        const pool = createdPools[0];
        pool.respond = () => rowSets([{ id: 1, username: 'ada' }]);

        await expect(
            client.read('SELECT * FROM `user` WHERE `id` = ?', [1]),
        ).resolves.toEqual([{ id: 1, username: 'ada' }]);

        expect(pool.calls).toEqual([
            {
                sql: 'SELECT * FROM `user` WHERE `id` = ?; SELECT 1',
                values: [1],
            },
        ]);
    });

    it('returns an empty array when the driver yields no row-set', async () => {
        const client = await startClient();
        createdPools[0].respond = () => [[], undefined];

        await expect(client.read('SELECT 1')).resolves.toEqual([]);
        await expect(client.pread('SELECT 1')).resolves.toEqual([]);
    });

    it('reads from the replica pool and primary-reads from the primary', async () => {
        const client = await startClient({ replica: { host: 'replica' } });
        const [primary, replica] = createdPools;
        primary.respond = () => rowSets([{ from: 'primary' }]);
        replica.respond = () => rowSets([{ from: 'replica' }]);

        await expect(client.read('SELECT 1')).resolves.toEqual([
            { from: 'replica' },
        ]);
        await expect(client.pread('SELECT 1')).resolves.toEqual([
            { from: 'primary' },
        ]);
    });

    it.each([
        { method: 'pread', poolIndex: 0, maxTimeInQueue: 30 },
        { method: 'read', poolIndex: 1, maxTimeInQueue: 10 },
    ] as const)(
        '$method: flushes lone reads at once until 8 are in flight, then waits $maxTimeInQueue ms and coalesces',
        async ({ method, poolIndex, maxTimeInQueue }) => {
            const client = await startClient({ replica: { host: 'replica' } });
            const pool = createdPools[poolIndex];
            const held: Array<() => void> = [];
            pool.respond = (sql) =>
                new Promise((resolve) => {
                    const sets = sql
                        .split(';')
                        .slice(0, -1)
                        .map((stmt) => [{ stmt }]);
                    held.push(() => resolve(rowSets(...sets)));
                });
            vi.useFakeTimers({
                toFake: [
                    'setTimeout',
                    'clearTimeout',
                    'setImmediate',
                    'clearImmediate',
                ],
            });
            try {
                const reads: Promise<unknown>[] = [];
                for (let i = 0; i < 8; i++) {
                    reads.push(client[method](`SELECT ${i}`));
                    await vi.advanceTimersByTimeAsync(0);
                }
                expect(pool.calls).toHaveLength(8);

                reads.push(client[method]('SELECT 8'));
                await vi.advanceTimersByTimeAsync(maxTimeInQueue - 1);
                reads.push(client[method]('SELECT 9'));
                expect(pool.calls).toHaveLength(8);
                await vi.advanceTimersByTimeAsync(1);
                expect(pool.calls.map((c) => c.sql).at(-1)).toBe(
                    'SELECT 8;SELECT 9; SELECT 1',
                );

                for (const release of held.splice(0)) release();
                const rows = await Promise.all(reads);
                expect(rows.at(-2)).toEqual([{ stmt: 'SELECT 8' }]);
                expect(rows.at(-1)).toEqual([{ stmt: 'SELECT 9' }]);
            } finally {
                vi.useRealTimers();
            }
        },
    );

    it.each([
        { setup: 'single node', replica: undefined, waits: true },
        { setup: 'replica', replica: { host: 'replica' }, waits: false },
    ])(
        '$setup: 8 primary reads in flight hold back a lone read: $waits',
        async ({ replica, waits }) => {
            const client = await startClient(replica ? { replica } : {});
            const held: Array<() => void> = [];
            for (const pool of createdPools) {
                pool.respond = (sql) =>
                    new Promise((resolve) => {
                        const sets = sql
                            .split(';')
                            .slice(0, -1)
                            .map((stmt) => [{ stmt }]);
                        held.push(() => resolve(rowSets(...sets)));
                    });
            }
            const sent = () => createdPools.flatMap((pool) => pool.calls);
            vi.useFakeTimers({
                toFake: [
                    'setTimeout',
                    'clearTimeout',
                    'setImmediate',
                    'clearImmediate',
                ],
            });
            try {
                const reads: Promise<unknown>[] = [];
                for (let i = 0; i < 8; i++) {
                    reads.push(client.pread(`SELECT ${i}`));
                    await vi.advanceTimersByTimeAsync(0);
                }
                reads.push(client.read('SELECT 8'));
                await vi.advanceTimersByTimeAsync(0);
                expect(sent()).toHaveLength(waits ? 8 : 9);
                await vi.advanceTimersByTimeAsync(10);
                expect(sent()).toHaveLength(9);

                for (const release of held.splice(0)) release();
                await Promise.all(reads);
            } finally {
                vi.useRealTimers();
            }
        },
    );

    it('sends a write on its own, outside a transaction', async () => {
        const client = await startClient();
        const pool = createdPools[0];
        pool.respond = () => writeHeader({ affectedRows: 1 });

        await client.write('UPDATE `user` SET `username` = ? WHERE `id` = ?', [
            'ada',
            1,
        ]);

        expect(pool.calls).toEqual([
            {
                sql: 'UPDATE `user` SET `username` = ? WHERE `id` = ?',
                values: ['ada', 1],
            },
        ]);
        expect(pool.connections[0].beginTransaction).not.toHaveBeenCalled();
        expect(pool.connections[0].commit).not.toHaveBeenCalled();
    });

    it('maps the mysql result header onto the shared write result', async () => {
        const client = await startClient();
        createdPools[0].respond = () =>
            writeHeader({ insertId: 42, affectedRows: 2 });

        await expect(
            client.write('UPDATE `user` SET `username` = ? WHERE `id` = ?', [
                'ada',
                1,
            ]),
        ).resolves.toEqual({
            insertId: 42,
            affectedRows: 2,
            anyRowsAffected: true,
        });
    });

    it('passes the warning count through, so callers can tell a clean write', async () => {
        const client = await startClient();
        createdPools[0].respond = () =>
            writeHeader({ insertId: 9, affectedRows: 1, warningStatus: 1 });

        await expect(
            client.write('INSERT IGNORE INTO `user` (`username`) VALUES (?)', [
                'ada',
            ]),
        ).resolves.toEqual({
            insertId: 9,
            affectedRows: 1,
            anyRowsAffected: true,
            warningStatus: 1,
        });
    });

    it('reports no rows affected when the header omits the counters', async () => {
        const client = await startClient();
        createdPools[0].respond = () => writeHeader({});

        await expect(client.write('DELETE FROM `user`')).resolves.toEqual({
            insertId: 0,
            affectedRows: 0,
            anyRowsAffected: false,
        });
    });

    it('builds an INSERT with quoted identifiers and positional params', async () => {
        const client = await startClient();
        const pool = createdPools[0];
        pool.respond = () => writeHeader({ insertId: 7, affectedRows: 1 });

        await expect(
            client.insert('user', { username: 'ada', email: null }),
        ).resolves.toMatchObject({ insertId: 7 });

        expect(pool.calls[0]).toEqual({
            sql: 'INSERT INTO `user` (`username`, `email`) VALUES (?, ?)',
            values: ['ada', null],
        });
    });
});

describe('MySQLDatabaseClient — non-scalar parameters', () => {
    // The driver formats in the client: an array becomes a value list and an
    // object becomes `col = val` pairs, so neither may reach it.
    it.each([
        ['an array', ['a', 'b']],
        ['an object', { username: 1 }],
        ['a function', () => 1],
    ])('refuses %s with a 400 before any query is sent', async (_, value) => {
        const client = await startClient({ replica: { host: 'replica' } });
        const sql = 'SELECT * FROM `user` WHERE `username` = ?';
        for (const call of [
            () => client.read(sql, [value]),
            () => client.pread(sql, [value]),
            () => client.tryHardRead(sql, [value]),
            () => client.write('DELETE FROM `user` WHERE `uuid` = ?', [value]),
            () =>
                client.batchWrite([
                    { statement: 'UPDATE `user` SET `x` = ?', values: [1] },
                    {
                        statement: 'DELETE FROM `user` WHERE `uuid` = ?',
                        values: [value],
                    },
                ]),
        ]) {
            await expect(call()).rejects.toMatchObject({ statusCode: 400 });
        }
        for (const pool of createdPools) {
            expect(pool.calls).toEqual([]);
            expect(pool.connections).toEqual([]);
        }
    });

    it('binds scalars, null, dates and buffers', async () => {
        const client = await startClient();
        const pool = createdPools[0];
        pool.respond = () => rowSets([]);
        const values = [
            'a',
            1,
            10n,
            true,
            null,
            undefined,
            new Date(0),
            Buffer.from('x'),
        ];

        await client.read(
            `SELECT 1 WHERE ${values.map(() => '?').join(' AND ')}`,
            values,
        );
        expect(pool.calls[0].values).toEqual(values);
    });
});

describe('MySQLDatabaseClient — batchWrite transactions', () => {
    it('runs every statement on one connection inside a transaction', async () => {
        const client = await startClient();
        const pool = createdPools[0];
        pool.respond = (sql) => [
            { affectedRows: sql.startsWith('UPDATE') ? 2 : 0, insertId: 0 },
            undefined,
        ];

        const results = await client.batchWrite([
            { statement: 'UPDATE `user` SET `x` = ?', values: [1] },
            {
                statement: 'DELETE FROM `sessions` WHERE `uuid` = ?',
                values: ['s'],
            },
        ]);

        expect(pool.connections).toHaveLength(1);
        const conn = pool.connections[0];
        expect(conn.beginTransaction).toHaveBeenCalledTimes(1);
        expect(conn.execute.mock.calls).toEqual([
            ['UPDATE `user` SET `x` = ?', [1]],
            ['DELETE FROM `sessions` WHERE `uuid` = ?', ['s']],
        ]);
        expect(conn.commit).toHaveBeenCalledTimes(1);
        expect(conn.rollback).not.toHaveBeenCalled();
        expect(conn.release).toHaveBeenCalledTimes(1);
        expect(
            results.map(({ affectedRows, anyRowsAffected }) => ({
                affectedRows,
                anyRowsAffected,
            })),
        ).toEqual([
            { affectedRows: 2, anyRowsAffected: true },
            { affectedRows: 0, anyRowsAffected: false },
        ]);
    });

    it('rolls back and releases the connection when a statement fails', async () => {
        const client = await startClient();
        const pool = createdPools[0];
        pool.respond = (sql) => {
            if (sql.startsWith('DELETE')) throw new Error('constraint blew up');
            return [[], undefined];
        };

        await expect(
            client.batchWrite([
                { statement: 'UPDATE `user` SET `x` = ?', values: [1] },
                { statement: 'DELETE FROM `user`', values: [] },
            ]),
        ).rejects.toThrow('constraint blew up');

        const conn = pool.connections[0];
        expect(conn.commit).not.toHaveBeenCalled();
        expect(conn.rollback).toHaveBeenCalledTimes(1);
        expect(conn.release).toHaveBeenCalledTimes(1);
    });

    it('still rethrows the original failure when the rollback also fails', async () => {
        const client = await startClient();
        const pool = createdPools[0];
        pool.respond = () => {
            throw new Error('statement blew up');
        };

        const original = client.batchWrite([
            { statement: 'UPDATE `user` SET `x` = ?', values: [1] },
        ]);
        // The rollback is attached after the connection is handed out, so
        // patch it once the adapter has acquired one.
        await Promise.resolve();
        pool.connections[0]?.rollback.mockRejectedValue(
            new Error('rollback blew up'),
        );

        await expect(original).rejects.toThrow('statement blew up');
        expect(pool.connections[0].release).toHaveBeenCalledTimes(1);
    });

    it('sends a batch again on a lock conflict when asked to, up to three tries', async () => {
        const entry = { statement: 'UPDATE `user` SET `x` = ?', values: [1] };
        const client = await startClient();
        const pool = createdPools[0];
        let failures = 1;
        pool.respond = () => {
            if (failures-- > 0) throw codedError('ER_LOCK_DEADLOCK');
            return [{ affectedRows: 1, insertId: 0 }, undefined];
        };
        await expect(
            client.batchWrite([entry], { retryLockConflicts: true }),
        ).resolves.toHaveLength(1);
        expect(pool.connections).toHaveLength(2);
        expect(pool.connections[0].rollback).toHaveBeenCalledTimes(1);
        expect(pool.connections[1].commit).toHaveBeenCalledTimes(1);

        failures = 5;
        await expect(
            client.batchWrite([entry], { retryLockConflicts: true }),
        ).rejects.toMatchObject({ code: 'ER_LOCK_DEADLOCK' });
        expect(pool.connections).toHaveLength(5);

        failures = 1;
        await expect(client.batchWrite([entry])).rejects.toMatchObject({
            code: 'ER_LOCK_DEADLOCK',
        });
        expect(pool.connections).toHaveLength(6);
    });

    it('never acquires a connection for an empty batch', async () => {
        const client = await startClient();
        await client.batchWrite([]);
        expect(createdPools[0].connections).toHaveLength(0);
    });
});

describe('MySQLDatabaseClient — batchWrite in a single round trip', () => {
    const header = (affectedRows: number, insertId = 0) => ({
        affectedRows,
        insertId,
    });
    const MODE_SQL = 'SELECT @@SESSION.sql_mode AS mode';
    const DEFAULT_MODE =
        'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,' +
        'NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
    const isBatch = (sql: string) => sql.includes('START TRANSACTION');

    /**
     * A client whose pool answers the sql_mode probe with `mode`, a text batch
     * with one header per statement (or `batchAnswer`), and anything else with
     * one header.
     */
    const start = async (
        opts: { mode?: string; batchAnswer?: (sql: string) => unknown } = {},
    ) => {
        const client = await startClient();
        const pool = createdPools[0]!;
        pool.respond = (sql) => {
            if (sql === MODE_SQL) {
                return [[{ mode: opts.mode ?? DEFAULT_MODE }], undefined];
            }
            if (isBatch(sql)) {
                if (opts.batchAnswer) return opts.batchAnswer(sql);
                const count = sql.split(';\n').length;
                return [
                    Array.from({ length: count }, (_, i) =>
                        header(i === 0 || i === count - 1 ? 0 : i),
                    ),
                    undefined,
                ];
            }
            return [header(1), undefined];
        };
        return { client, pool };
    };
    const batchQueries = (pool: FakePool) =>
        pool.connections.flatMap((c) =>
            c.query.mock.calls.filter(([sql]) => isBatch(sql as string)),
        );

    it('sends the transaction as one query and answers each entry', async () => {
        const { client, pool } = await start({
            batchAnswer: () => [
                [header(0), header(1), header(2, 9), header(0)],
                undefined,
            ],
        });

        const results = await client.batchWrite(
            [
                { statement: 'UPDATE `group` SET `v` = `v` + 1', values: [] },
                {
                    statement: 'INSERT INTO `t` (`a`) VALUES (?);',
                    values: [1],
                },
            ],
            { singleRoundTrip: true },
        );

        const conn = pool.connections[0]!;
        expect(conn.query.mock.calls).toEqual([
            [MODE_SQL],
            [
                'START TRANSACTION;\nUPDATE `group` SET `v` = `v` + 1;\n' +
                    'INSERT INTO `t` (`a`) VALUES (?);\nCOMMIT',
                [1],
            ],
        ]);
        expect(conn.execute).not.toHaveBeenCalled();
        expect(conn.beginTransaction).not.toHaveBeenCalled();
        expect(conn.release).toHaveBeenCalledTimes(1);
        expect(results).toEqual([
            {
                insertId: 0,
                affectedRows: 1,
                anyRowsAffected: true,
                warningStatus: undefined,
            },
            {
                insertId: 9,
                affectedRows: 2,
                anyRowsAffected: true,
                warningStatus: undefined,
            },
        ]);
    });

    it('lowers the isolation of that one transaction when asked', async () => {
        const isolation = 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED';
        const entry = {
            statement: 'DELETE FROM `x` WHERE `a` = ?',
            values: [1],
        };
        const { client, pool } = await start({
            batchAnswer: () => [
                [header(0), header(0), header(3), header(0)],
                undefined,
            ],
        });
        const [result] = await client.batchWrite([entry], {
            singleRoundTrip: true,
            readCommitted: true,
        });
        expect(result!.affectedRows).toBe(3);
        expect(batchQueries(pool)).toEqual([
            [
                `${isolation};\nSTART TRANSACTION;\n${entry.statement};\nCOMMIT`,
                [1],
            ],
        ]);

        createdPools.length = 0;
        const prepared = await start();
        await prepared.client.batchWrite([entry], { readCommitted: true });
        const conn = prepared.pool.connections[0]!;
        expect(conn.query.mock.calls).toEqual([[isolation]]);
        expect(conn.query.mock.invocationCallOrder[0]).toBeLessThan(
            conn.beginTransaction.mock.invocationCallOrder[0]!,
        );
    });

    it('reads the sql_mode once per pool', async () => {
        const { client, pool } = await start();
        for (let i = 0; i < 3; i++) {
            await client.batchWrite(
                [{ statement: 'UPDATE `x` SET `a` = ?', values: [i] }],
                { singleRoundTrip: true },
            );
        }
        const probes = pool.calls.filter(({ sql }) => sql === MODE_SQL);
        expect(probes).toHaveLength(1);
        expect(batchQueries(pool)).toHaveLength(3);
    });

    it.each([
        ['NO_BACKSLASH_ESCAPES', `${DEFAULT_MODE},NO_BACKSLASH_ESCAPES`],
        [
            'ANSI_QUOTES',
            `REAL_AS_FLOAT,PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE`,
        ],
    ])('uses prepared statements when the sql_mode has %s', async (_, mode) => {
        const { client, pool } = await start({ mode });
        const results = await client.batchWrite(
            [{ statement: 'UPDATE `x` SET `a` = ?', values: [1] }],
            { singleRoundTrip: true },
        );
        expect(batchQueries(pool)).toEqual([]);
        expect(pool.connections[0]!.execute).toHaveBeenCalledTimes(1);
        expect(pool.connections[0]!.commit).toHaveBeenCalledTimes(1);
        expect(results.map((r) => r.affectedRows)).toEqual([1]);
    });

    it('uses prepared statements while the sql_mode is unknown', async () => {
        const { client, pool } = await start();
        const respond = pool.respond;
        let failProbe = true;
        pool.respond = (sql, values) => {
            if (sql === MODE_SQL && failProbe) {
                failProbe = false;
                throw new Error('connection reset');
            }
            return respond(sql, values);
        };
        const entry = { statement: 'UPDATE `x` SET `a` = ?', values: [1] };
        await client.batchWrite([entry], { singleRoundTrip: true });
        expect(batchQueries(pool)).toEqual([]);
        // Not cached: the next batch looks again.
        await client.batchWrite([entry], { singleRoundTrip: true });
        expect(batchQueries(pool)).toHaveLength(1);
    });

    it('rolls back, rethrows the driver error and releases on a failure', async () => {
        const duplicate = Object.assign(new Error('Duplicate entry'), {
            code: 'ER_DUP_ENTRY',
            errno: 1062,
        });
        const { client, pool } = await start({
            batchAnswer: () => {
                throw duplicate;
            },
        });

        await expect(
            client.batchWrite(
                [
                    { statement: 'UPDATE `x` SET `a` = 1', values: [] },
                    { statement: 'INSERT INTO `y` VALUES (?)', values: [1] },
                ],
                { singleRoundTrip: true },
            ),
        ).rejects.toBe(duplicate);

        const conn = pool.connections[0]!;
        expect(conn.rollback).toHaveBeenCalledTimes(1);
        expect(conn.commit).not.toHaveBeenCalled();
        expect(conn.release).toHaveBeenCalledTimes(1);
        expect(conn.destroy).not.toHaveBeenCalled();
    });

    it('destroys the connection instead of pooling it when the rollback fails', async () => {
        const { client, pool } = await start({
            batchAnswer: () => {
                throw new Error('statement blew up');
            },
        });

        const original = client.batchWrite(
            [{ statement: 'UPDATE `x` SET `a` = 1', values: [] }],
            { singleRoundTrip: true },
        );
        await Promise.resolve();
        pool.connections[0]?.rollback.mockRejectedValue(
            new Error('rollback blew up'),
        );

        await expect(original).rejects.toThrow('statement blew up');
        expect(pool.connections[0]!.destroy).toHaveBeenCalledTimes(1);
        expect(pool.connections[0]!.release).not.toHaveBeenCalled();
    });

    it.each([
        [
            'one result short (no COMMIT)',
            () => [[header(0), header(1)], undefined],
        ],
        [
            'one result too many',
            () => [[header(0), header(1), header(0), header(0)], undefined],
        ],
        [
            'a row set in place of a header',
            () => [[header(0), [], header(0)], undefined],
        ],
        ['no result array', () => [header(0), undefined]],
    ])(
        'rolls back, destroys the connection and throws on %s',
        async (_, batchAnswer) => {
            const { client, pool } = await start({ batchAnswer });
            await expect(
                client.batchWrite(
                    [{ statement: 'UPDATE `x` SET `a` = 1', values: [] }],
                    { singleRoundTrip: true },
                ),
            ).rejects.toThrow(/unexpected results/);
            const conn = pool.connections[0]!;
            expect(conn.rollback).toHaveBeenCalledTimes(1);
            expect(conn.destroy).toHaveBeenCalledTimes(1);
            expect(conn.release).not.toHaveBeenCalled();
        },
    );

    it('refuses an entry holding several statements before connecting', async () => {
        const { client, pool } = await start();
        for (const statement of [
            'UPDATE `x` SET `a` = 1; DELETE FROM `y`',
            'UPDATE `x` SET `a` = 1;; UPDATE `x` SET `a` = 2',
            "UPDATE `x` SET `a` = 'a'; SELECT 1",
        ]) {
            await expect(
                client.batchWrite([{ statement, values: [] }], {
                    singleRoundTrip: true,
                }),
            ).rejects.toThrow(/one statement per entry/);
        }
        expect(pool.connections).toHaveLength(0);
        // A semicolon inside a literal, or trailing ones, are not a second
        // statement.
        await client.batchWrite(
            [
                { statement: "UPDATE `x` SET `a` = 'a;b'", values: [] },
                { statement: 'DELETE FROM `x`;; ', values: [] },
            ],
            { singleRoundTrip: true },
        );
        expect(batchQueries(pool)).toHaveLength(1);
    });

    // Each falls back to exactly what the call does without the option.
    it.each([
        [
            'a trailing -- comment',
            { statement: 'UPDATE `x` SET `a` = ? -- note', values: [1] },
        ],
        [
            'a trailing # comment',
            { statement: 'UPDATE `x` SET `a` = ? # note', values: [1] },
        ],
        [
            'a block comment',
            { statement: 'UPDATE /* x */ `x` SET `a` = ?', values: [1] },
        ],
        [
            'more values than placeholders',
            { statement: 'UPDATE `x` SET `a` = ?', values: [1, 2] },
        ],
        [
            'fewer values than placeholders',
            { statement: 'UPDATE `x` SET `a` = ?, `b` = ?', values: [1] },
        ],
        [
            'an undefined value',
            { statement: 'UPDATE `x` SET `a` = ?', values: [undefined] },
        ],
        [
            'a double-quoted literal',
            {
                statement: 'UPDATE `x` SET `a` = "b" WHERE `c` = ?',
                values: [1],
            },
        ],
        [
            'a ? inside a quoted literal',
            {
                statement: "UPDATE `x` SET `a` = 'why?' WHERE `c` = ?",
                values: [1],
            },
        ],
        [
            'a ? inside backticks',
            { statement: 'UPDATE `x?` SET `a` = ?', values: [1] },
        ],
        [
            'an identifier placeholder',
            { statement: 'UPDATE ?? SET `a` = ?', values: ['x', 1] },
        ],
        ['a CALL', { statement: 'CALL `p`(?)', values: [1] }],
        ['a SELECT', { statement: 'SELECT ? FROM `x`', values: [1] }],
        [
            'an unclosed quote',
            { statement: "UPDATE `x` SET `a` = 'b WHERE `c` = ?", values: [1] },
        ],
    ])('falls back to prepared statements for %s', async (_, entry) => {
        const ok = { statement: 'UPDATE `y` SET `z` = ?', values: [2] };
        const run = async (opts?: { singleRoundTrip: boolean }) => {
            createdPools.length = 0;
            const { client, pool } = await start();
            const results = await client.batchWrite([ok, entry], opts);
            const conn = pool.connections[0]!;
            return {
                results,
                execute: conn.execute.mock.calls,
                begin: conn.beginTransaction.mock.calls.length,
                commit: conn.commit.mock.calls.length,
                release: conn.release.mock.calls.length,
                batches: batchQueries(pool).length,
            };
        };
        const withOption = await run({ singleRoundTrip: true });
        expect(withOption.batches).toBe(0);
        expect(withOption).toEqual(await run());
    });

    it('fails a falling-back batch exactly as without the option', async () => {
        const run = async (opts?: { singleRoundTrip: boolean }) => {
            createdPools.length = 0;
            const { client, pool } = await start();
            const respond = pool.respond;
            pool.respond = (sql, values) => {
                if (sql.startsWith('CALL')) throw new Error('procedure failed');
                return respond(sql, values);
            };
            let error: unknown;
            try {
                await client.batchWrite(
                    [
                        { statement: 'UPDATE `y` SET `z` = ?', values: [2] },
                        { statement: 'CALL `p`(?)', values: [1] },
                    ],
                    opts,
                );
            } catch (e) {
                error = e;
            }
            const conn = pool.connections[0]!;
            return {
                message: (error as Error | undefined)?.message,
                rollback: conn.rollback.mock.calls.length,
                commit: conn.commit.mock.calls.length,
                release: conn.release.mock.calls.length,
            };
        };
        const withOption = await run({ singleRoundTrip: true });
        expect(withOption.message).toBe('procedure failed');
        expect(withOption).toEqual(await run());
    });

    it('hands the driver the same values as write(), escaped the same way', async () => {
        const { client, pool } = await start();
        const values = [
            "it's",
            'back\\slash',
            null,
            Buffer.from([0, 39, 92]),
            new Date(Date.UTC(2026, 0, 2, 3, 4, 5)),
        ];
        const statement = `INSERT INTO \`t\` VALUES (${values.map(() => '?').join(', ')})`;

        await client.write(statement, values);
        const viaWrite = pool.calls.find(({ sql }) => sql.includes('INSERT'))!;

        await client.batchWrite([{ statement, values }], {
            singleRoundTrip: true,
        });
        const [[sql, sent]] = batchQueries(pool) as [[string, unknown[]]];
        expect(sent).toEqual(values);
        expect(viaWrite.values).toEqual(values);

        const { format } =
            await vi.importActual<typeof import('mysql2')>('mysql2');
        const one = format(statement, values);
        expect(format(sql, sent)).toBe(`START TRANSACTION;\n${one};\nCOMMIT`);
        expect(format(viaWrite.sql, viaWrite.values)).toContain(one);
    });

    it('is off by default: existing callers keep prepared statements', async () => {
        const { client, pool } = await start();
        await client.batchWrite([
            { statement: 'UPDATE `x` SET `a` = ?', values: [1] },
        ]);
        const conn = pool.connections[0]!;
        expect(conn.execute).toHaveBeenCalledTimes(1);
        expect(conn.query).not.toHaveBeenCalled();
    });
});

describe('MySQLDatabaseClient — tryHardRead', () => {
    it('issues exactly one query in single-node configuration', async () => {
        const client = await startClient();
        const pool = createdPools[0];
        pool.respond = () => rowSets([{ id: 1 }]);

        await expect(client.tryHardRead('SELECT 1')).resolves.toEqual([
            { id: 1 },
        ]);
        expect(pool.calls).toHaveLength(1);
    });

    it('prefers replica rows when the replica has them', async () => {
        const client = await startClient({ replica: { host: 'replica' } });
        const [primary, replica] = createdPools;
        primary.respond = () => rowSets([{ from: 'primary' }]);
        replica.respond = () => rowSets([{ from: 'replica' }]);

        await expect(client.tryHardRead('SELECT 1')).resolves.toEqual([
            { from: 'replica' },
        ]);
    });

    it('falls back to the primary when the replica is behind', async () => {
        const client = await startClient({ replica: { host: 'replica' } });
        const [primary, replica] = createdPools;
        primary.respond = () => rowSets([{ from: 'primary' }]);
        replica.respond = () => rowSets([]);

        await expect(client.tryHardRead('SELECT 1')).resolves.toEqual([
            { from: 'primary' },
        ]);
    });

    it('falls back to the primary when the replica query throws', async () => {
        const client = await startClient({ replica: { host: 'replica' } });
        const [primary, replica] = createdPools;
        primary.respond = () => rowSets([{ from: 'primary' }]);
        replica.respond = () => {
            throw new Error('replica down');
        };

        await expect(client.tryHardRead('SELECT 1')).resolves.toEqual([
            { from: 'primary' },
        ]);
    });

    it('reads the primary once when the replica fails in a way read() fails over on', async () => {
        const replica = {
            execute: vi.fn().mockRejectedValue(codedError('dbBatchFailed')),
        };
        const primary = {
            execute: vi.fn().mockResolvedValue([[{ from: 'primary' }]]),
        };
        const client = makeClient({ replica, primary });

        await expect(client.tryHardRead('SELECT 1')).resolves.toEqual([
            { from: 'primary' },
        ]);
        expect(primary.execute).toHaveBeenCalledTimes(1);
    });
});

describe('MySQLDatabaseClient — migrations', () => {
    let dir: string;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'puter-mysql-mig-'));
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    /** Answers the runner's own statements; `handle` gets the files'. */
    const answerMigrations = (handle: (sql: string) => void = () => {}) => {
        createPoolMock.mockImplementationOnce((poolConfig) => {
            const pool = createPoolMock.getMockImplementation()!(poolConfig);
            pool.respond = (sql: string) => {
                if (sql.startsWith('SELECT name FROM schema_migrations'))
                    throw codedError('ER_NO_SUCH_TABLE');
                if (sql.startsWith('SELECT GET_LOCK')) return [[{ locked: 1 }]];
                handle(sql);
                return [[], undefined];
            };
            return pool;
        });
    };
    const fromFiles = (pool: (typeof createdPools)[number]) =>
        pool.calls
            .map((c) => c.sql)
            .filter((sql) =>
                /^(CREATE TABLE \w+ \(id|INSERT INTO schema_)/.test(sql),
            );

    it('applies files in name order, recording each, on a session it then ends', async () => {
        writeFileSync(
            join(dir, 'mysql_mig_2.sql'),
            'CREATE TABLE b (id INT);\nCREATE TABLE c (id INT);\n',
        );
        writeFileSync(
            join(dir, 'mysql_mig_10.sql'),
            'CREATE TABLE d (id INT);',
        );
        // Other engines' files and non-SQL noise must be ignored.
        writeFileSync(join(dir, 'postgres_mig_1.sql'), 'CREATE TABLE nope ();');
        writeFileSync(join(dir, 'mysql_notes.txt'), 'not sql');

        answerMigrations();
        await startClient({ migrationPaths: [dir] });

        const pool = createdPools[0];
        expect(fromFiles(pool)).toEqual([
            'CREATE TABLE b (id INT)',
            'CREATE TABLE c (id INT)',
            "INSERT INTO schema_migrations (name) VALUES ('mysql_mig_2.sql')",
            'CREATE TABLE d (id INT)',
            "INSERT INTO schema_migrations (name) VALUES ('mysql_mig_10.sql')",
        ]);
        expect(pool.connections.at(-1)!.destroy).toHaveBeenCalledTimes(1);
    });

    it('reports which file and statement index failed, and records nothing', async () => {
        writeFileSync(
            join(dir, 'mysql_mig_1.sql'),
            'CREATE TABLE ok (id INT);\nCREATE TABLE bad (id INT);',
        );
        answerMigrations((sql) => {
            if (sql.includes('bad')) throw new Error('ER_PARSE_ERROR');
        });

        await expect(startClient({ migrationPaths: [dir] })).rejects.toThrow(
            '[mysql] failed to apply mysql_mig_1.sql at statement 1',
        );
        expect(fromFiles(createdPools[0]).join()).not.toContain('INSERT');
        expect(createdPools[0].connections.at(-1)!.destroy).toHaveBeenCalled();
    });

    it('tries a statement again when a busy table times it out', async () => {
        writeFileSync(join(dir, 'mysql_mig_1.sql'), 'CREATE TABLE t (id INT);');
        let tries = 0;
        answerMigrations((sql) => {
            if (sql.startsWith('CREATE TABLE t') && ++tries === 1)
                throw codedError('ER_LOCK_WAIT_TIMEOUT');
        });

        await startClient({ migrationPaths: [dir] });
        expect(tries).toBe(2);
    });

    it('fails loudly when a configured migration path is unreadable', async () => {
        await expect(
            startClient({ migrationPaths: [join(dir, 'does-not-exist')] }),
        ).rejects.toThrow('[mysql] migration path is unreadable');
    });

    it('runs nothing without migrations, or with `migrations` off', async () => {
        await startClient();
        await startClient({ migrationPaths: [dir] });
        writeFileSync(join(dir, 'mysql_mig_1.sql'), 'CREATE TABLE t (id INT);');
        await startClient({ migrationPaths: [dir], migrations: 'off' });
        expect(createdPools.flatMap((pool) => pool.calls)).toEqual([]);
    });
});

describe('MySQLDatabaseClient — pool lifecycle', () => {
    it('closes both pools on shutdown when a replica is configured', async () => {
        const client = await startClient({ replica: { host: 'replica' } });
        await client.onServerShutdown();

        expect(createdPools[0].ended).toBe(true);
        expect(createdPools[1].ended).toBe(true);
    });

    it('leaves the pools open through prepare-shutdown; only onServerShutdown closes them', async () => {
        vi.useFakeTimers();
        try {
            const client = await startClient();
            await client.onServerPrepareShutdown();
            expect(createdPools[0].ended).toBe(false);

            // No timer closes the pools on its own — the layers above are
            // still draining through them for as long as the process drains.
            await vi.advanceTimersByTimeAsync(60_000);
            expect(createdPools[0].ended).toBe(false);

            await client.onServerShutdown();
            expect(createdPools[0].ended).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('surfaces a driver error raised while closing the pool', async () => {
        const client = await startClient();
        createdPools[0].endError = new Error('pool refused to close');

        await expect(client.onServerShutdown()).rejects.toThrow(
            'pool refused to close',
        );
    });

    it('surfaces a driver error thrown synchronously by end()', async () => {
        const client = await startClient();
        createdPools[0].endThrows = new Error('end exploded');

        await expect(client.onServerShutdown()).rejects.toThrow('end exploded');
    });
});
