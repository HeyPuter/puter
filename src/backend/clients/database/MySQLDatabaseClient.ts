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

import { readFileSync } from 'node:fs';
import { metrics } from '@opentelemetry/api';
import { createPool, ExecuteValues, type Pool } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { withTimeout } from '../../util/concurrency.js';
import { Span } from '../../util/span.js';
import { assertBindableParams } from './bindableParams.js';
import {
    AbstractDatabaseClient,
    type BatchEntry,
    type BatchWriteOptions,
    type ReadAloneOptions,
    type ReadOptions,
    ReadUnansweredError,
    type WriteResult,
} from './DatabaseClient';
import {
    readApplied,
    startStatements,
    type MigrationSession,
} from './migrationRunner.js';
import { SQLBatcher } from './SQLBatcher.js';
import { isRetriableError, retryLockConflicts } from './retriableErrors.js';
import { splitMysqlStatements } from './splitMysqlStatements.js';
import { fitsTextBatch } from './textBatch.js';
import type { IConfig } from '../../types';

const DEFAULT_SELECT_TIMEOUT_MS = 30_000;
const DEFAULT_CONNECTION_LIMIT = 30;
const IDLE_TIMEOUT_MS = 60_000;
const MIGRATION_LOCK_WAIT_S = 5;
/** How long past its limit a statement can go on before its server is gone. */
const SERVER_GONE_MS = 30_000;
const MIGRATION_LOCK_TRIES = 20;

const replicaFailoverCounter = metrics
    .getMeter('puter-backend')
    .createCounter('db.read.replica_failover', {
        description:
            'Reads that failed on the replica batcher and were retried on the primary',
    });

type PoolConfig = Parameters<typeof createPool>[0];

enum Configuration {
    SINGLE,
    REPLICA,
}

const mapMysqlWriteResult = (header: unknown): WriteResult => {
    const {
        insertId,
        affectedRows = 0,
        warningStatus,
    } = header as {
        insertId?: number;
        affectedRows?: number;
        warningStatus?: number;
    };
    return {
        insertId: insertId ?? 0,
        affectedRows,
        anyRowsAffected: affectedRows > 0,
        warningStatus,
    };
};

/** Applies to the next transaction on the connection, and only that one. */
const NEXT_READ_COMMITTED = 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED';

/** Modes that change how the driver's escaped text is read. */
const TEXT_BATCH_UNSAFE_MODES = ['NO_BACKSLASH_ESCAPES', 'ANSI_QUOTES'];

export class MySQLDatabaseClient extends AbstractDatabaseClient {
    override readonly engineName = 'mysql';

    private primaryPool!: Pool;
    private replicaPool!: Pool;
    private db!: SQLBatcher;
    private dbReplica!: SQLBatcher;
    /** Primary pool, SELECT-only: same rows as `db`, coalesced like the replica. */
    private dbPrimaryRead!: SQLBatcher;
    /** The replica's pool, one statement per flush. */
    private dbReplicaAlone!: SQLBatcher;
    private configuration = Configuration.SINGLE;
    /** Whether text batches are safe on this pool's sessions; see below. */
    #textBatchSafe: boolean | undefined;
    #textBatchProbe: Promise<boolean> | null = null;

    constructor(config: IConfig) {
        super(config);
    }

    // ------------------------------------------------------------------
    // Lifecycle
    // ------------------------------------------------------------------

    override async onServerStart(): Promise<void> {
        const dbConf = this.config.database!;

        this.#textBatchSafe = undefined;
        this.#textBatchProbe = null;
        this.primaryPool = this.createPool({
            host: dbConf.host ?? '127.0.0.1',
            port: dbConf.port ?? 3306,
            user: dbConf.user ?? 'root',
            password: dbConf.password ?? '',
            database: dbConf.database ?? 'puter',
        });
        console.log('[mysql] connected to primary');

        // Read batchers on one pool share the cap on immediate flushes.
        const primaryReadFlushes = { count: 0 };
        this.db = this.createPrimaryBatcher(this.primaryPool);
        this.dbPrimaryRead = this.createPrimaryReadBatcher(
            this.primaryPool,
            primaryReadFlushes,
        );

        if (dbConf.replica) {
            this.replicaPool = this.createPool(dbConf.replica);
            this.configuration = Configuration.REPLICA;
            console.log('[mysql] connected to read-replica');
        } else {
            this.replicaPool = this.primaryPool;
            this.configuration = Configuration.SINGLE;
        }

        this.dbReplica = this.createReplicaBatcher(
            this.replicaPool,
            this.configuration === Configuration.SINGLE
                ? primaryReadFlushes
                : { count: 0 },
        );

        // Not `readOnly`, which would run a statement that was stopped again.
        this.dbReplicaAlone = new SQLBatcher(this.replicaPool, {
            maxBatchSize: 1,
            poolLabel: 'replica',
            acquireTimeoutMs: this.config.database?.acquireTimeoutMs,
        });

        await this.migrate(() => this.#openMigrationSession());
    }

    /**
     * Holds a named lock, so one process migrates a database at a time. DDL
     * can't roll back here: a file that fails partway runs again from its
     * start.
     */
    async #openMigrationSession(): Promise<MigrationSession> {
        const conn = await this.primaryPool.promise().getConnection();
        const query = async (sql: string) =>
            (await conn.query(sql))[0] as Record<string, unknown>[];
        try {
            try {
                await query('SET SESSION max_execution_time = 0');
            } catch (err) {
                // MariaDB has no such setting, and no limit by default.
                if (
                    (err as { code?: string }).code !==
                    'ER_UNKNOWN_SYSTEM_VARIABLE'
                )
                    throw err;
            }
            // DDL waiting for a table blocks everything queued behind it, so
            // give up quickly and try again instead.
            await query(
                `SET SESSION lock_wait_timeout = ${MIGRATION_LOCK_WAIT_S}, innodb_lock_wait_timeout = ${MIGRATION_LOCK_WAIT_S}`,
            );
            const lock = "CONCAT('puter_migrations_', MD5(DATABASE()))";
            for (;;) {
                const [row] = await query(
                    `SELECT GET_LOCK(${lock}, 30) AS locked`,
                );
                if (Number(row?.locked) === 1) break;
                console.log('[mysql] another process is migrating, waiting');
            }
        } catch (err) {
            conn.destroy();
            throw err;
        }

        const run = async (sql: string) => {
            for (let attempt = 1; ; attempt++) {
                try {
                    return await query(sql);
                } catch (err) {
                    if (
                        attempt >= MIGRATION_LOCK_TRIES ||
                        (err as { code?: string }).code !==
                            'ER_LOCK_WAIT_TIMEOUT'
                    )
                        throw err;
                    await new Promise((done) => setTimeout(done, 1_000));
                }
            }
        };
        return {
            applied: () => readApplied(query),
            start: async (names) => {
                for (const sql of startStatements(names)) await query(sql);
                return new Set(names);
            },
            apply: async (file, record) => {
                const statements = splitMysqlStatements(
                    readFileSync(file.path, 'utf8'),
                );
                for (const [i, statement] of statements.entries()) {
                    try {
                        await run(statement);
                    } catch (cause) {
                        throw new Error(
                            `[mysql] failed to apply ${file.name} at statement ${i}`,
                            { cause },
                        );
                    }
                }
                await query(record);
            },
            // Ends the session, and with it the lock and the settings above.
            close: async () => conn.destroy(),
        };
    }

    // Pools stay open through prepare-shutdown; this closes them after the
    // layers above have drained.
    override async onServerShutdown(): Promise<void> {
        await this.closeCurrentPools();
    }

    // ------------------------------------------------------------------
    // Query interface
    // ------------------------------------------------------------------

    // The db.* spans measure the logical query, including time queued in
    // the SQLBatcher — the mysql2 auto-instrumentation only sees the
    // coalesced multi-statement flush, so per-query latency lives here.
    @Span('db.read', (query: string) => ({ 'db.statement': query }))
    override async read(
        query: string,
        params: unknown[] = [],
        { onSent }: ReadOptions = {},
    ): Promise<Record<string, unknown>[]> {
        assertBindableParams(query, params);
        return this.#readWithFailover(this.dbReplica, query, params, onSent);
    }

    @Span('db.readAlone', (query: string) => ({ 'db.statement': query }))
    override async readAlone(
        query: string,
        params: unknown[] = [],
        { deadline, onSent }: ReadAloneOptions = {},
    ): Promise<Record<string, unknown>[]> {
        assertBindableParams(query, params);
        if (deadline === undefined)
            return this.#readWithFailover(
                this.dbReplicaAlone,
                query,
                params,
                onSent,
            );
        try {
            return await this.#readUntil(deadline, query, params, onSent);
        } catch (cause) {
            if (
                (cause as { code?: string })?.code === 'ER_QUERY_TIMEOUT' ||
                MySQLDatabaseClient.isFailoverWorthy(cause)
            )
                throw new ReadUnansweredError({ cause });
            throw cause;
        }
    }

    /** Straight from the pool: a batcher retries, and sends what is overdue. */
    async #readUntil(
        deadline: number,
        query: string,
        params: unknown[],
        onSent?: () => void,
    ): Promise<Record<string, unknown>[]> {
        this.timeLeft(deadline);
        const conn = await this.replicaPool.promise().getConnection();
        try {
            const ms = this.timeLeft(deadline);
            const limited = query.replace(
                /^\s*SELECT\b/iu,
                `SELECT /*+ MAX_EXECUTION_TIME(${ms}) */`,
            );
            onSent?.();
            // MariaDB reads the hint as a comment and runs to the end, so this
            // waits well past the limit before it takes the server for gone.
            const [rows] = await withTimeout(
                conn.query(limited, params),
                ms + SERVER_GONE_MS,
                () => {
                    conn.destroy();
                    return new ReadUnansweredError();
                },
            );
            return rows as Record<string, unknown>[];
        } finally {
            conn.release();
        }
    }

    async #readWithFailover(
        replica: SQLBatcher,
        query: string,
        params: unknown[],
        onSent?: () => void,
    ): Promise<Record<string, unknown>[]> {
        let result;
        try {
            result = await replica.execute(query, params, onSent);
        } catch (error) {
            // Replica-side degradation (batcher load-shed or a transient
            // connection failure) shouldn't fail reads while the primary is
            // healthy. Deterministic errors (bad SQL) are rethrown — they
            // would fail identically on the primary.
            if (
                this.configuration !== Configuration.REPLICA ||
                !MySQLDatabaseClient.isFailoverWorthy(error)
            ) {
                throw error;
            }
            replicaFailoverCounter.add(1);
            result = await this.dbPrimaryRead.execute(query, params, onSent);
        }
        if (!result) return [];
        return (result[0] as Record<string, unknown>[]) ?? [];
    }

    @Span('db.pread', (query: string) => ({ 'db.statement': query }))
    override async pread(
        query: string,
        params: unknown[] = [],
    ): Promise<Record<string, unknown>[]> {
        assertBindableParams(query, params);
        const result = await this.dbPrimaryRead.execute(query, params);
        if (!result) return [];
        return (result[0] as Record<string, unknown>[]) ?? [];
    }

    @Span('db.write', (query: string) => ({ 'db.statement': query }))
    override async write(
        query: string,
        params: unknown[] = [],
    ): Promise<WriteResult> {
        assertBindableParams(query, params);
        const result = await this.db.execute(query, params);
        return mapMysqlWriteResult(result[0]);
    }

    /**
     * With `singleRoundTrip` and a batch that qualifies (see
     * `BatchWriteOptions`), the transaction goes out as one multi-statement
     * query, values escaped by the driver as `write()`'s are. Any other batch
     * runs each entry as a prepared statement of its own.
     */
    @Span('db.batchWrite', (entries: unknown[]) => ({
        'db.batch_size': entries.length,
    }))
    override async batchWrite(
        entries: BatchEntry[],
        {
            singleRoundTrip = false,
            retryLockConflicts: retry = false,
            readCommitted = false,
        }: BatchWriteOptions = {},
    ): Promise<WriteResult[]> {
        if (entries.length === 0) return [];
        const once = () =>
            this.#batchWriteOnce(entries, singleRoundTrip, readCommitted);
        return retry ? retryLockConflicts(once) : once();
    }

    async #batchWriteOnce(
        entries: BatchEntry[],
        singleRoundTrip: boolean,
        readCommitted: boolean,
    ): Promise<WriteResult[]> {
        for (const { statement, values } of entries)
            assertBindableParams(statement, values);
        const asText = singleRoundTrip && fitsTextBatch(entries);
        // Bypass the SQLBatcher: it coalesces queries from unrelated callers
        // into a single multi-statement string, which is incompatible with
        // wrapping a transaction around just *our* statements. Acquire a
        // dedicated connection so BEGIN/COMMIT/ROLLBACK only scope `entries`.
        const conn = await this.primaryPool.promise().getConnection();
        if (asText && (await this.#escapesAsDriverAssumes(conn))) {
            return this.#batchWriteAsText(conn, entries, readCommitted);
        }
        try {
            if (readCommitted) await conn.query(NEXT_READ_COMMITTED);
            await conn.beginTransaction();
            try {
                const results: WriteResult[] = [];
                for (const { statement, values } of entries) {
                    const [header] = await conn.execute(
                        statement,
                        values as ExecuteValues,
                    );
                    results.push(mapMysqlWriteResult(header));
                }
                await conn.commit();
                return results;
            } catch (err) {
                await conn.rollback().catch(() => {});
                throw err;
            }
        } finally {
            conn.release();
        }
    }

    /**
     * Whether the session's sql_mode leaves backslash escapes and quoting as
     * the driver's escaper assumes. Cached once known; unknown means no.
     */
    async #escapesAsDriverAssumes(conn: PoolConnection): Promise<boolean> {
        if (this.#textBatchSafe !== undefined) return this.#textBatchSafe;
        // Concurrent first batches share one probe.
        this.#textBatchProbe ??= this.#probeSqlMode(conn);
        return this.#textBatchProbe;
    }

    async #probeSqlMode(conn: PoolConnection): Promise<boolean> {
        try {
            const [rows] = await conn.query(
                'SELECT @@SESSION.sql_mode AS mode',
            );
            const mode = (rows as { mode?: unknown }[])[0]?.mode;
            if (typeof mode !== 'string') return false;
            const modes = new Set(mode.toUpperCase().split(','));
            this.#textBatchSafe = !TEXT_BATCH_UNSAFE_MODES.some((m) =>
                modes.has(m),
            );
            return this.#textBatchSafe;
        } catch {
            return false;
        } finally {
            this.#textBatchProbe = null;
        }
    }

    async #batchWriteAsText(
        conn: PoolConnection,
        entries: BatchEntry[],
        readCommitted: boolean,
    ): Promise<WriteResult[]> {
        const before = [
            ...(readCommitted ? [NEXT_READ_COMMITTED] : []),
            'START TRANSACTION',
        ];
        // Newlines between statements, so nothing an entry ends with can
        // swallow the next one.
        const sql = [
            ...before,
            ...entries.map(({ statement }) =>
                statement.trim().replace(/[;\s]+$/u, ''),
            ),
            'COMMIT',
        ].join(';\n');
        let destroyed = false;
        const discard = () => {
            conn.destroy();
            destroyed = true;
        };
        try {
            let results: unknown;
            try {
                [results] = await conn.query(
                    sql,
                    entries.flatMap(({ values }) => values),
                );
            } catch (err) {
                // The server stops at the failing statement with the
                // transaction open; a connection we can't roll back never goes
                // back to the pool.
                try {
                    await conn.rollback();
                } catch {
                    discard();
                }
                throw err;
            }
            // One header per statement, COMMIT's last. Anything else means we
            // can't tell what ran, so the connection doesn't go back either.
            const headers = Array.isArray(results) ? results : [];
            if (
                headers.length !== before.length + entries.length + 1 ||
                headers.some(
                    (h) => !h || typeof h !== 'object' || Array.isArray(h),
                )
            ) {
                try {
                    await conn.rollback();
                } catch {
                    // Destroyed below either way.
                }
                discard();
                throw new Error(
                    'batchWrite: unexpected results from a single-round-trip batch; rolled back',
                );
            }
            return entries.map((_, i) =>
                mapMysqlWriteResult(headers[before.length + i]),
            );
        } finally {
            if (!destroyed) conn.release();
        }
    }

    protected override hasReadReplica(): boolean {
        return this.configuration === Configuration.REPLICA;
    }

    // No failover: `tryHardRead` falls back to the primary on an empty result
    // or error (raced alongside by default, after the replica with `race: false`).
    protected override async replicaRead(
        query: string,
        params: unknown[],
    ): Promise<Record<string, unknown>[]> {
        assertBindableParams(query, params);
        const result = await this.dbReplica.execute(query, params);
        if (!result) return [];
        return (result[0] as Record<string, unknown>[]) ?? [];
    }

    // ------------------------------------------------------------------
    // Pool management
    // ------------------------------------------------------------------

    private createPool(poolConfig: PoolConfig): Pool {
        const connectionLimit =
            poolConfig.connectionLimit ?? DEFAULT_CONNECTION_LIMIT;
        const pool = createPool({
            maxPreparedStatements: 900,
            connectionLimit,
            // mysql2 only reaps idle connections when maxIdle < connectionLimit.
            // Unreaped, they sit until the server's wait_timeout closes them,
            // and the next statement sent on one fails. 0 means unlimited,
            // and a negative maxIdle would crash the reaper.
            ...(connectionLimit > 1 && { maxIdle: connectionLimit - 1 }),
            idleTimeout: IDLE_TIMEOUT_MS,
            // Reaped connections say goodbye instead of dropping the socket.
            gracefulEnd: true,
            enableKeepAlive: true,
            ...poolConfig,
            multipleStatements: true,
        } as PoolConfig);

        // Server-side kill switch for runaway reads: MySQL applies
        // max_execution_time to SELECT statements only, so this is
        // write-safe. Without it, a stalled database turns reads into
        // indefinite hangs that no client-side timeout ever converts
        // into a failure. 0 disables.
        const selectTimeoutMs = Math.floor(
            Number(
                this.config.database?.selectTimeoutMs ??
                    DEFAULT_SELECT_TIMEOUT_MS,
            ),
        );
        if (selectTimeoutMs > 0) {
            pool.on('connection', (conn) => {
                conn.query(
                    `SET SESSION max_execution_time = ${selectTimeoutMs}`,
                    // MariaDB has no such setting. Unhandled, the error would
                    // end the connection.
                    (err) => {
                        if (err)
                            console.warn(
                                '[mysql] no read timeout set:',
                                err.message,
                            );
                    },
                );
            });
        }

        return pool;
    }

    /**
     * One write per flush. Coalesced writes share a transaction, so unrelated
     * callers hold each other's row locks until COMMIT and deadlock; a lone
     * statement needs no BEGIN/COMMIT round trips.
     */
    private createPrimaryBatcher(pool: Pool): SQLBatcher {
        return new SQLBatcher(pool, {
            maxBatchSize: 1,
            poolLabel: 'primary',
            acquireTimeoutMs: this.config.database?.acquireTimeoutMs,
        });
    }

    /** Reads that must see the primary, still coalesced. */
    private createPrimaryReadBatcher(
        pool: Pool,
        inFlight: { count: number },
    ): SQLBatcher {
        return new SQLBatcher(pool, {
            maxTimeInQueue: 30,
            maxInFlightImmediate: 8,
            inFlight,
            maxBatchSize: 5,
            poolLabel: 'primary',
            readOnly: true,
            acquireTimeoutMs: this.config.database?.acquireTimeoutMs,
        });
    }

    private createReplicaBatcher(
        pool: Pool,
        inFlight: { count: number },
    ): SQLBatcher {
        return new SQLBatcher(pool, {
            maxTimeInQueue: 10,
            maxInFlightImmediate: 8,
            inFlight,
            maxBatchSize: 5,
            poolLabel: 'replica',
            readOnly: true,
            acquireTimeoutMs: this.config.database?.acquireTimeoutMs,
        });
    }

    /**
     * Replica failures worth retrying on the primary: batcher load-shed or
     * transient connection errors — never deterministic SQL errors.
     */
    private static isFailoverWorthy(error: unknown): boolean {
        const code = (error as { code?: string })?.code;
        return code === 'dbBatchFailed' || isRetriableError(error);
    }

    // ------------------------------------------------------------------
    // Internal pool lifecycle
    // ------------------------------------------------------------------

    private closePool(pool: Pool): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            pool.end((err) => (err ? reject(err) : resolve()));
        });
    }

    private async closeCurrentPools(): Promise<void> {
        const pools = [this.primaryPool];
        if (this.replicaPool !== this.primaryPool) pools.push(this.replicaPool);
        await Promise.all(
            pools.filter(Boolean).map((pool) => this.closePool(pool)),
        );
    }
}
