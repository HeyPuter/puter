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

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, delimiter, join, resolve } from 'node:path';
import type { IConfig } from '../../types';

/** One row per migration file that has run on this database. */
export const MIGRATIONS_TABLE = 'schema_migrations';

/** The folder holding Puter's own migrations, one subfolder per engine. */
export const BUNDLED_MIGRATIONS = join(__dirname, 'migrations');

/** How long a server in `wait` mode holds its start for missing migrations. */
const WAIT_TIMEOUT_MS = 270_000;
const WAIT_POLL_MS = 1_000;

export interface MigrationFile {
    /** The file name, which is also what the database records. */
    name: string;
    path: string;
}

/** One migration run on an engine, alone on its database. */
export interface MigrationSession {
    /** Names already recorded, or null when nothing was ever recorded. */
    applied(): Promise<Set<string> | null>;
    /** Creates the record holding these names, and returns what it holds. */
    start(names: string[]): Promise<Set<string>>;
    /** Runs the file, then the statement recording it. */
    apply(file: MigrationFile, record: string): Promise<void>;
    close(): Promise<void>;
}

const byName = new Intl.Collator('en', { numeric: true }).compare;

/**
 * The engine's files in one configured directory: everything in its `<engine>/`
 * subfolder, everything in the directory if that is its name, or else the files
 * named `<engine>*` in it.
 */
const filesIn = (dir: string, engine: string): MigrationFile[] => {
    const folder = join(dir, engine);
    const from = existsSync(folder) ? folder : dir;
    const takesAll = basename(from) === engine;
    let names: string[];
    try {
        names = readdirSync(from);
    } catch (e) {
        throw new Error(`[${engine}] migration path is unreadable: ${from}`, {
            cause: e,
        });
    }
    return names
        .filter((name) => /\.(sql|js)$/.test(name))
        .filter((name) => takesAll || name.startsWith(engine))
        .sort(byName)
        .map((name) => ({ name, path: join(from, name) }));
};

/**
 * Every migration for the engine, in the order they run: directory by
 * directory, and by file name within one (`2` before `10`). Directories come
 * from `database.migrationPaths`, then `PUTER_MIGRATION_PATHS`; SQLite always
 * gets the bundled ones first.
 */
export const findMigrations = (
    engine: string,
    config: IConfig,
): MigrationFile[] => {
    const dirs = [
        ...(engine === 'sqlite' ? [BUNDLED_MIGRATIONS] : []),
        ...(config.database?.migrationPaths ?? []),
        ...(process.env.PUTER_MIGRATION_PATHS ?? '')
            .split(delimiter)
            .filter(Boolean),
    ].map((dir) => resolve(dir));

    const files = new Map<string, MigrationFile>();
    for (const dir of new Set(dirs)) {
        for (const file of filesIn(dir, engine)) {
            const known = files.get(file.name);
            if (!known) {
                files.set(file.name, file);
                continue;
            }
            // Two copies of one directory (source and build) are fine. Two
            // different files under one name would leave the second unrun.
            if (
                readFileSync(known.path, 'utf8') !==
                readFileSync(file.path, 'utf8')
            ) {
                throw new Error(
                    `[${engine}] two different migrations are named ${file.name}: ${known.path} and ${file.path}`,
                );
            }
        }
    }
    return [...files.values()];
};

/** Whether an error says the table being read isn't there. */
export const isMissingTable = (err: unknown): boolean => {
    const { code, message } = (err ?? {}) as {
        code?: unknown;
        message?: unknown;
    };
    return (
        code === 'ER_NO_SUCH_TABLE' ||
        code === '42P01' ||
        /no such table/i.test(String(message))
    );
};

/** Creates the record, empty, and adds these names to it. */
export const startStatements = (names: string[]): string[] => [
    `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (` +
        'name VARCHAR(191) NOT NULL PRIMARY KEY, ' +
        'applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)',
    ...names.map(recordStatement),
];

const recordStatement = (name: string): string =>
    `INSERT INTO ${MIGRATIONS_TABLE} (name) VALUES ('${name.replaceAll("'", "''")}')`;

export const readApplied = async (
    query: (sql: string) => Promise<Record<string, unknown>[]>,
): Promise<Set<string> | null> => {
    try {
        const rows = await query(`SELECT name FROM ${MIGRATIONS_TABLE}`);
        return new Set(rows.map((row) => String(row.name)));
    } catch (err) {
        if (isMissingTable(err)) return null;
        throw err;
    }
};

export const pendingOf = (
    files: MigrationFile[],
    applied: Set<string> | null,
): MigrationFile[] => files.filter(({ name }) => !applied?.has(name));

/**
 * Run what is missing. It is read again here, under the session's lock: another
 * process may have just run it.
 *
 * `adopt` answers for a database with no record yet: the files its schema
 * already includes.
 */
export const runMigrations = async (
    engine: string,
    files: MigrationFile[],
    session: MigrationSession,
    adopt: () => Promise<string[]>,
): Promise<void> => {
    let applied = await session.applied();
    // An empty record says no more than a missing one.
    if (!applied?.size) applied = await session.start(await adopt());
    const pending = pendingOf(files, applied);
    if (pending.length === 0) return;
    console.log(`[${engine}] running ${pending.length} migration(s)`);
    for (const file of pending) {
        const startedAt = Date.now();
        await session.apply(file, recordStatement(file.name));
        console.log(
            `[${engine}] applied ${file.name} in ${Date.now() - startedAt} ms`,
        );
    }
};

/** Hold until `read` shows every file as run, or throw. */
export const waitForMigrations = async (
    engine: string,
    files: MigrationFile[],
    read: () => Promise<Set<string> | null>,
    { timeoutMs = WAIT_TIMEOUT_MS, pollMs = WAIT_POLL_MS } = {},
): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    let announced = false;
    for (;;) {
        const pending = pendingOf(files, await read());
        if (pending.length === 0) return;
        const names =
            pending
                .slice(0, 5)
                .map(({ name }) => name)
                .join(', ') + (pending.length > 5 ? ', …' : '');
        if (Date.now() >= deadline) {
            throw new Error(
                `[${engine}] migrations still missing after ${timeoutMs} ms: ${names}`,
            );
        }
        if (!announced) {
            console.log(
                `[${engine}] waiting for ${pending.length} migration(s): ${names}`,
            );
            announced = true;
        }
        await new Promise((done) => setTimeout(done, pollMs));
    }
};
