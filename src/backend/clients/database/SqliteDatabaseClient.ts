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

import { existsSync, mkdirSync, readFileSync } from 'fs';
import { basename, dirname, extname, join, resolve } from 'path';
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

const MIGRATIONS_DIR = resolve(__dirname, './migrations/sqlite');
const STATEMENT_CACHE_SIZE = 1000;

type SqliteDatabase = InstanceType<typeof import('better-sqlite3')>;
type SqliteStatement = import('better-sqlite3').Statement<unknown[]>;

/**
 * Ordered list of [threshold_version, files[]] pairs. A database whose
 * `user_version` is <= threshold_version will have the corresponding files
 * applied.
 */
const AVAILABLE_MIGRATIONS: [number, string[]][] = [
    [-1, ['0001_create-tables.sql', '0002_add-default-apps.sql']],
    [0, ['0003_user-permissions.sql']],
    [1, ['0004_sessions.sql']],
    [2, ['0005_background-apps.sql']],
    [3, ['0006_update-apps.sql']],
    [4, ['0007_sessions.sql']],
    [5, ['0008_otp.sql']],
    [6, ['0009_app-prefix-fix.sql']],
    [7, ['0010_add-git-app.sql']],
    [8, ['0011_notification.sql']],
    [9, ['0012_appmetadata.sql']],
    [10, ['0013_protected-apps.sql']],
    [11, ['0014_share.sql']],
    [12, ['0015_group.sql']],
    [13, ['0016_group-permissions.sql']],
    [14, ['0017_publicdirs.sql']],
    [15, ['0018_fix-0003.sql']],
    [16, ['0019_fix-0016.sql']],
    [17, ['0020_dev-center.sql']],
    [18, ['0021_app-owner-id.sql']],
    [19, ['0022_dev-center-max.sql']],
    [20, ['0023_fix-kv.sql']],
    [21, ['0024_default-groups.sql']],
    [22, ['0025_system-user.dbmig.js']],
    [23, ['0026_user-groups.dbmig.js']],
    // 24 is skipped (0027 only registered in some branches)
    [25, ['0028_clean-email.sql']],
    // 26 skipped
    [27, ['0030_comments.sql']],
    [28, ['0031_audit-meta.sql']],
    [29, ['0032_signup_metadata.sql']],
    [30, ['0033_ai-usage.sql']],
    [31, ['0034_app-redirect.sql']],
    [32, ['0035_threads.sql']],
    [33, ['0036_dev-to-app.sql']],
    [34, ['0038_custom-domains.sql']],
    [35, ['0039_add-expireAt-to-kv-store.sql']],
    [36, ['0040_add_user_metadata.sql']],
    [37, ['0041_add_unique_constraint_user_uuid.sql']],
    [38, ['0042_add_cloudflare_d1.sql']],
    [39, ['0043_add_dt.sql']],
    [40, ['0044_dev-center-godmode.sql']],
    [41, ['0045_user_oidc_providers.sql']],
    [42, ['0046_is-private-apps.sql']],
    [43, ['0047_app-url-updates.sql']],
    [44, ['0048_old-app-names-unique-tuple.sql']],
    [45, ['0049_music-player-pdf-player-updates.sql']],
    [46, ['0050_add_preamble_version.sql']],
    [47, ['0051_sessions_v2.sql']],
    [48, ['0052_sessions_v2_lookups.sql']],
    [49, ['0053_sessions_access_token_uid.sql']],
    [50, ['0054_sessions_workers.sql']],
    [50, ['0055_username_nocase_unique.sql']],
    [51, ['0056_sessions_kind_worker.sql']],
    [52, ['0057_add_user_reputation.sql']],
    [53, ['0058_add_phone_verification.sql']],
    [54, ['0059_add_card_verification.sql']],
    [55, ['0060_add_card_fingerprint.sql']],
    [56, ['0061_add_suspended_at.sql']],
    [57, ['0062_blocked-app-origins.sql']],
    [58, ['0063_add_suspended_reason.sql']],
    [59, ['0064_abuse-moderation-events.sql']],
    [60, ['0065_app-feedback.sql']],
    [61, ['0066_owned-email-unique.sql']],
    [62, ['0067_share_entries.sql']],
    [63, ['0068_referral-code-unique.sql']],
    [64, ['0069_user-block.sql']],
    [65, ['0070_drop-orphaned-default-groups.sql']],
    [66, ['0071_share_issuer_index.sql']],
    [67, ['0072_notification-scope.sql']],
    [68, ['0073_notification-created-at.sql']],
    [69, ['0074_add_user_home.sql']],
    [70, ['0075_event-subscriptions.sql']],
    [71, ['0076_event-handlers.sql']],
    [72, ['0077_teams.sql']],
    [73, ['0078_jct-user-group-pair-unique.sql']],
    [74, ['0079_team-audit-and-group-shares.sql']],
    [75, ['0080_kv-share-handles.sql']],
    [76, ['0081_event-subscriptions-indexes.sql']],
    [77, ['0082_temp-password-expiry.sql']],
    [78, ['0083_team-directory.sql']],
    [79, ['0084_share-anyone-with-link.sql']],
    [80, ['0085_event-subscriptions-include-value.sql']],
    [81, ['0086_subdomains-app-owner-cascade.sql']],
    [82, ['0087_feedback-attachments.sql']],
    [83, ['0088_apps-index-url.sql']],
    [84, ['0089_team-require-2fa.sql']],
    [85, ['0090_user-app-permission-index.sql']],
    [86, ['0091_icloud-dot-significance.sql']],
    [87, ['0092_share-entry-owner.sql']],
    [88, ['0093_fsentries-parent-uid-index.sql']],
    [89, ['0094_deleted-apps.sql']],
    [90, ['0095_kv-share-handle-levels.sql']],
    [91, ['0096_kv-share-handle-quota-indexes.sql']],
    [92, ['0097_user-to-user-holder-permission-index.sql']],
    [93, ['0098_notification-groups.sql']],
    [94, ['0099_kv-share-handle-notify.sql']],
    [95, ['0100_notification-send-key.sql']],
    [96, ['0101_user-scoped-handlers.sql']],
    [97, ['0102_notification-scope-id-index.sql']],
    [98, ['0103_share-entry-owner-backfill.sql']],
    [99, ['0104_signup-tls-fingerprint.sql']],
    [100, ['0105_sessions_kind_debug_app.sql']],
    [101, ['0106_background_tasks.sql']],
    [102, ['0107_team-roles-and-seat-cap.sql']],
    [103, ['0108_team-directory-version.sql']],
    [104, ['0109_team-membership-audit-app.sql']],
];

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
        const isNew = dbPath === ':memory:' || !existsSync(dbPath);

        if (dbPath !== ':memory:') {
            mkdirSync(dirname(dbPath), { recursive: true });
        }

        this.statements.clear();
        this.db = new Database(dbPath);

        await this.runMigrations(isNew);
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

    private async runMigrations(isNew: boolean): Promise<void> {
        const highestVersion =
            AVAILABLE_MIGRATIONS[AVAILABLE_MIGRATIONS.length - 1][0] + 1;
        const targetVersion =
            this.config.database?.targetVersion ?? highestVersion;

        const userVersion = isNew ? -1 : this.getEffectiveUserVersion();

        console.log(`[sqlite] database version: ${userVersion}`);

        const toApply: string[] = [];
        for (const [threshold, files] of AVAILABLE_MIGRATIONS) {
            if (
                threshold + 1 >= targetVersion &&
                targetVersion !== highestVersion
            ) {
                console.warn(
                    `[sqlite] early exit: target version set to ${targetVersion}`,
                );
                break;
            }
            if (userVersion <= threshold) {
                toApply.push(...files);
            }
        }

        if (toApply.length === 0) return;

        console.log(
            `[sqlite] upgrading database: ${userVersion} -> ${targetVersion} (${toApply.length} migration files)`,
        );

        for (const file of toApply) {
            const filePath = join(MIGRATIONS_DIR, file);
            const contents = readFileSync(filePath, 'utf8');
            const ext = extname(file);
            const name = basename(file);

            switch (ext) {
                case '.sql':
                    this.applySqlMigration(name, contents);
                    break;
                case '.js':
                    await this.applyJsMigration(name, contents);
                    break;
                default:
                    throw new Error(
                        `[sqlite] unrecognised migration type: ${file}`,
                    );
            }
        }

        this.db.exec(`PRAGMA user_version = ${targetVersion};`);
        console.log(`[sqlite] database upgraded to version ${targetVersion}`);
    }

    private getEffectiveUserVersion(): number {
        const userVersion = (
            this.db.prepare('PRAGMA user_version').get() as {
                user_version: number;
            }
        ).user_version;
        if (userVersion !== 0) return userVersion;

        const hasAppsTable = this.hasTable('apps');
        const hasUserTable = this.hasTable('user');

        if (!hasAppsTable || !hasUserTable) {
            console.warn(
                '[sqlite] user_version=0 but bootstrap tables are missing; treating database as uninitialized',
            );
            return -1;
        }

        const inferredUserVersion = this.inferLegacyUserVersion();
        if (inferredUserVersion !== 0) {
            console.warn(
                `[sqlite] user_version=0; inferred legacy schema version ${inferredUserVersion}`,
            );
        }

        return inferredUserVersion;
    }

    private inferLegacyUserVersion(): number {
        const markers: Array<{ version: number; check: () => boolean }> = [
            {
                version: 1,
                check: () =>
                    this.hasTable('user_to_user_permissions') &&
                    this.hasTable('audit_user_to_user_permissions'),
            },
            {
                version: 2,
                check: () => this.hasTable('sessions'),
            },
            {
                version: 3,
                check: () => this.hasColumn('apps', 'background'),
            },
            {
                version: 5,
                check: () =>
                    this.hasColumn('sessions', 'created_at') &&
                    this.hasColumn('sessions', 'last_activity'),
            },
            {
                version: 6,
                check: () =>
                    this.hasColumn('user', 'otp_secret') &&
                    this.hasColumn('user', 'otp_enabled') &&
                    this.hasColumn('user', 'otp_recovery_codes'),
            },
            {
                version: 8,
                check: () =>
                    this.hasRow('SELECT 1 FROM `apps` WHERE `uid` = ?', [
                        'app-e3ac5486-da8c-42ad-8377-8728086e0980',
                    ]),
            },
            {
                version: 9,
                check: () => this.hasTable('notification'),
            },
            {
                version: 10,
                check: () => this.hasColumn('apps', 'metadata'),
            },
            {
                version: 11,
                check: () =>
                    this.hasColumn('apps', 'protected') &&
                    this.hasColumn('subdomains', 'protected'),
            },
            {
                version: 12,
                check: () => this.hasTable('share'),
            },
            {
                version: 13,
                check: () =>
                    this.hasTable('group') && this.hasTable('jct_user_group'),
            },
            {
                version: 14,
                check: () =>
                    this.hasTable('user_to_group_permissions') &&
                    this.hasTable('audit_user_to_group_permissions'),
            },
            {
                version: 15,
                check: () =>
                    this.hasColumn('user', 'public_uuid') &&
                    this.hasColumn('user', 'public_id'),
            },
            {
                version: 16,
                check: () =>
                    this.columnAllowsNull(
                        'audit_user_to_user_permissions',
                        'issuer_user_id',
                    ) &&
                    this.columnAllowsNull(
                        'audit_user_to_user_permissions',
                        'holder_user_id',
                    ),
            },
            {
                version: 17,
                check: () =>
                    this.columnAllowsNull(
                        'audit_user_to_group_permissions',
                        'user_id',
                    ) &&
                    this.columnAllowsNull(
                        'audit_user_to_group_permissions',
                        'group_id',
                    ),
            },
            {
                version: 18,
                check: () =>
                    this.hasRow('SELECT 1 FROM `apps` WHERE `uid` = ?', [
                        'app-0b37f054-07d4-4627-8765-11bd23e889d4',
                    ]),
            },
            {
                version: 21,
                check: () => this.columnTypeIs('kv', 'value', 'JSON'),
            },
            {
                version: 22,
                check: () =>
                    this.hasRow('SELECT 1 FROM `group` WHERE `uid` = ?', [
                        '26bfb1fb-421f-45bc-9aa4-d81ea569e7a5',
                    ]),
            },
            {
                version: 23,
                check: () =>
                    this.hasRow('SELECT 1 FROM `user` WHERE `uuid` = ?', [
                        '5d4adce0-a381-4982-9c02-6e2540026238',
                    ]),
            },
            {
                version: 24,
                check: () =>
                    this.hasRow('SELECT 1 FROM `group` WHERE `uid` = ?', [
                        'b7220104-7905-4985-b996-649fdcdb3c8f',
                    ]),
            },
            {
                version: 26,
                check: () => this.hasColumn('user', 'clean_email'),
            },
            {
                version: 28,
                check: () => this.hasTable('user_comments'),
            },
            {
                version: 29,
                check: () => this.hasColumn('user', 'audit_metadata'),
            },
            {
                version: 30,
                check: () => this.hasColumn('user', 'signup_ip'),
            },
            {
                version: 31,
                check: () => this.hasTable('ai_usage'),
            },
            {
                version: 32,
                check: () => this.hasTable('old_app_names'),
            },
            {
                version: 33,
                check: () => this.hasTable('thread'),
            },
            {
                version: 34,
                check: () =>
                    this.hasTable('dev_to_app_permissions') &&
                    this.hasTable('audit_dev_to_app_permissions'),
            },
            {
                version: 35,
                check: () => this.hasColumn('subdomains', 'domain'),
            },
            {
                version: 36,
                check: () => this.hasColumn('kv', 'expireAt'),
            },
            {
                version: 37,
                check: () => this.hasColumn('user', 'metadata'),
            },
            {
                version: 39,
                check: () => this.hasColumn('subdomains', 'database_id'),
            },
            {
                version: 40,
                check: () => this.hasColumn('user_to_app_permissions', 'dt'),
            },
            {
                version: 42,
                check: () => this.hasTable('user_oidc_providers'),
            },
            {
                version: 43,
                check: () => this.hasColumn('apps', 'is_private'),
            },
            {
                version: 44,
                check: () =>
                    this.hasRow(
                        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'old_app_names' AND sql LIKE '%UNIQUE%app_uid%name%'",
                    ),
            },
        ];

        let inferredUserVersion = 0;

        for (const marker of markers) {
            if (marker.check()) {
                inferredUserVersion = marker.version;
            }
        }

        return inferredUserVersion;
    }

    private hasTable(table: string): boolean {
        return Boolean(
            this.db
                .prepare(
                    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
                )
                .get(table),
        );
    }

    private hasColumn(table: string, column: string): boolean {
        return Boolean(
            this.db
                .prepare(
                    `SELECT 1 FROM pragma_table_info(${this.sqlStringLiteral(table)}) WHERE name = ?`,
                )
                .get(column),
        );
    }

    private columnAllowsNull(table: string, column: string): boolean {
        const info = this.db
            .prepare(
                `SELECT * FROM pragma_table_info(${this.sqlStringLiteral(table)}) WHERE name = ?`,
            )
            .get(column) as { notnull: number } | undefined;

        return info?.notnull === 0;
    }

    private columnTypeIs(table: string, column: string, type: string): boolean {
        const info = this.db
            .prepare(
                `SELECT type FROM pragma_table_info(${this.sqlStringLiteral(table)}) WHERE name = ?`,
            )
            .get(column) as { type: string } | undefined;

        return info?.type?.toUpperCase() === type.toUpperCase();
    }

    private hasRow(query: string, params: unknown[] = []): boolean {
        try {
            return Boolean(this.db.prepare(query).get(...params));
        } catch {
            return false;
        }
    }

    private applySqlMigration(name: string, contents: string): void {
        const statements = contents.split(/;\s*\n/);
        for (let i = 0; i < statements.length; i++) {
            const stmt = statements[i].trim();
            if (stmt === '') continue;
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
