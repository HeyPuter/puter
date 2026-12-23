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

import { mkdirSync, readdirSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { createContext, runInContext } from 'vm';
import type { IConfig } from '../../types';
import { BoundedTtlMap } from '../../util/boundedTtlMap.js';
import { Span } from '../../util/span.js';
import { assertBindableParams } from './bindableParams.js';
import {
    AbstractDatabaseClient,
    type BatchWriteOptions,
    type WriteResult,
} from './DatabaseClient';
import {
    completesLegacyVersion,
    isLegacyMigration,
    legacySchemaVersion,
    legacyVersionOf,
} from './legacySqliteVersion.js';
import {
    BUNDLED_MIGRATIONS,
    readApplied,
    startStatements,
    type MigrationSession,
} from './migrationRunner.js';

const STATEMENT_CACHE_SIZE = 1000;
const BUNDLED_SQLITE = join(BUNDLED_MIGRATIONS, 'sqlite');
/** Better-sqlite3's default. */
const BUSY_TIMEOUT_MS = 5_000;
/** How long to wait for another process's migration. */
const MIGRATION_LOCK_WAIT_MS = 60_000;

type SqliteDatabase = InstanceType<typeof import('better-sqlite3')>;
type SqliteStatement = import('better-sqlite3').Statement<unknown[]>;

export class SqliteDatabaseClient extends AbstractDatabaseClient {
    override readonly engineName = 'sqlite';

    // better-sqlite3 instance — set during onServerStart
    private db!: SqliteDatabase;
    /** Prepared statements by query text; SQLite re-prepares on schema change. */
    private readonly statements = new BoundedTtlMap<string, SqliteStatement>({
        maxEntries: STATEMENT_CACHE_SIZE,
    });

    constructor(config: IConfig) {
        super(config);
    }

    // ------------------------------------------------------------------
    // Lifecycle
    // ------------------------------------------------------------------

    override async onServerStart(): Promise<void> {
        const Database = (await import('better-sqlite3')).default;

        const dbPath = this.config.database?.inMemory
            ? ':memory:'
            : (this.config.database?.path ?? ':memory:');

        if (dbPath !== ':memory:') {
            mkdirSync(dirname(dbPath), { recursive: true });
        }

        this.statements.clear();
        this.db = new Database(dbPath);

        await this.migrate(async () => this.#migrationSession());
    }

    override onServerShutdown(): void {
        this.statements.clear();
        if (this.db) {
            this.db.close();
        }
    }

    // ------------------------------------------------------------------
    // Query interface
    // ------------------------------------------------------------------

    @Span('db.read', (query: string) => ({ 'db.statement': query }))
    override async read(
        query: string,
        params: unknown[] = [],
    ): Promise<Record<string, unknown>[]> {
        return this.prepare(query).all(
            ...this.transformParams(query, params),
        ) as Record<string, unknown>[];
    }

    override async pread(
        query: string,
        params: unknown[] = [],
    ): Promise<Record<string, unknown>[]> {
        // SQLite is single-node — pread is identical to read
        return this.read(query, params);
    }

    @Span('db.write', (query: string) => ({ 'db.statement': query }))
    override async write(
        query: string,
        params: unknown[] = [],
    ): Promise<WriteResult> {
        return this.#writeResult(
            this.prepare(query).run(...this.transformParams(query, params)),
        );
    }

    #writeResult(info: {
        changes: number;
        lastInsertRowid: number | bigint;
    }): WriteResult {
        return {
            insertId: info.lastInsertRowid,
            affectedRows: info.changes,
            anyRowsAffected: info.changes > 0,
            // No warningStatus: SQLite raises none, but a new row can reuse a
            // deleted row's rowid that other tables still name, so a clean
            // insert doesn't prove the row is all the caller sent.
        };
    }

    @Span('db.batchWrite', (entries: unknown[]) => ({
        'db.batch_size': entries.length,
    }))
    override async batchWrite(
        entries: { statement: string; values: unknown[] }[],
        // One local transaction already: nothing to save.
        _options: BatchWriteOptions = {},
    ): Promise<WriteResult[]> {
        return this.db.transaction(() =>
            entries.map(({ statement, values }) =>
                this.#writeResult(
                    this.prepare(statement).run(
                        ...this.transformParams(statement, values),
                    ),
                ),
            ),
        )();
    }

    // ------------------------------------------------------------------
    // SQLite-specific transforms
    // ------------------------------------------------------------------

    private prepare(query: string): SqliteStatement {
        let statement = this.statements.get(query);
        if (!statement) {
            statement = this.db.prepare(this.transformQuery(query));
            this.statements.set(query, statement);
        }
        return statement;
    }

    private transformQuery(query: string): string {
        return query.replace(/now\(\)/gi, "datetime('now')");
    }

    private transformParams(query: string, params: unknown[]): unknown[] {
        assertBindableParams(query, params);
        return params.map((p) => {
            if (typeof p === 'boolean') return p ? 1 : 0;
            return p;
        });
    }

    // ------------------------------------------------------------------
    // Migration system
    // ------------------------------------------------------------------

    /**
     * Each step is one write transaction that first checks another process
     * didn't just do it, so an interrupted run leaves whole files only.
     */
    #migrationSession(): MigrationSession {
        const applied = () =>
            readApplied(
                async (sql) =>
                    this.db.prepare(sql).all() as Record<string, unknown>[],
            );
        // Waits in small steps: SQLite's own wait would block the process.
        const begin = async () => {
            const deadline = Date.now() + MIGRATION_LOCK_WAIT_MS;
            for (;;) {
                this.db.pragma('busy_timeout = 0');
                try {
                    this.db.exec('BEGIN IMMEDIATE');
                    return;
                } catch (err) {
                    if (
                        (err as { code?: string }).code !== 'SQLITE_BUSY' ||
                        Date.now() >= deadline
                    )
                        throw err;
                } finally {
                    this.db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
                }
                await new Promise((done) => setTimeout(done, 20));
            }
        };
        const transaction = async <T>(step: () => Promise<T>): Promise<T> => {
            await begin();
            try {
                const result = await step();
                this.db.exec('COMMIT');
                return result;
            } catch (err) {
                if (this.db.inTransaction) this.db.exec('ROLLBACK');
                throw err;
            }
        };
        return {
            applied,
            start: (names) =>
                transaction(async () => {
                    const existing = await applied();
                    if (existing) return existing;
                    for (const sql of startStatements(names)) this.db.exec(sql);
                    return new Set(names);
                }),
            apply: async (file, record) => {
                const contents = readFileSync(file.path, 'utf8');
                // Has no effect inside a transaction, so it is set around it.
                const foreignKeys =
                    !/^\s*PRAGMA\s+foreign_keys\s*[=(]\s*(OFF|0|NO|FALSE)\b/im.test(
                        contents,
                    );
                if (!foreignKeys) this.db.pragma('foreign_keys = OFF');
                try {
                    await transaction(async () => {
                        if ((await applied())?.has(file.name)) return;
                        if (file.name.endsWith('.js'))
                            await this.applyJsMigration(file.name, contents);
                        else this.applySqlMigration(file.name, contents);
                        if (!this.db.inTransaction)
                            throw new Error(
                                `[sqlite] ${file.name} ended the transaction it runs in`,
                            );
                        this.db.exec(record);
                        // Releases from before the record go by this count.
                        if (
                            dirname(file.path) === BUNDLED_SQLITE &&
                            completesLegacyVersion(file.name)
                        )
                            this.db.pragma(
                                `user_version = ${legacyVersionOf(file.name)}`,
                            );
                    });
                } finally {
                    if (!foreignKeys) this.db.pragma('foreign_keys = ON');
                }
            },
            close: async () => {},
        };
    }

    /** Databases from before the record counted schema versions instead. */
    protected override async adoptSchema(): Promise<string[]> {
        const version = legacySchemaVersion(this.db);
        return readdirSync(BUNDLED_SQLITE).filter(
            (name) =>
                isLegacyMigration(name) && legacyVersionOf(name) <= version,
        );
    }

    private applySqlMigration(name: string, contents: string): void {
        const statements = contents.split(/;\s*\n/);
        for (let i = 0; i < statements.length; i++) {
            const stmt = statements[i].trim();
            // The file already runs in a transaction; one brings its own.
            const code = stmt.replace(/^\s*--.*$/gm, '').trim();
            if (/^(BEGIN|COMMIT|)( TRANSACTION)?;?$/i.test(code)) continue;
            try {
                this.db.exec(`${stmt};`);
            } catch (e) {
                throw new Error(
                    `[sqlite] failed to apply ${name} at statement ${i}`,
                    { cause: e },
                );
            }
        }
    }

    private async applyJsMigration(
        name: string,
        contents: string,
    ): Promise<void> {
        const wrapped = `(async () => {${contents}})()`;
        const ctx = createContext({
            read: this.read.bind(this),
            write: this.write.bind(this),
            log: console,
            console,
        });
        try {
            await runInContext(wrapped, ctx);
        } catch (e) {
            throw new Error(`[sqlite] failed to apply ${name}`, { cause: e });
        }
    }
}
