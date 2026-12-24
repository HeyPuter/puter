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

/**
 * SQLite databases used to count their schema in `PRAGMA user_version` rather
 * than record each migration. This reads that count once, when such a database
 * starts its record, and the count is kept for the files it covered so an older
 * release can still open the database. Nothing here changes when a migration is
 * added.
 */

type SqliteDatabase = InstanceType<typeof import('better-sqlite3')>;

const LAST_LEGACY_MIGRATION = 108;

/** Whether the count covered this bundled migration. */
export const isLegacyMigration = (fileName: string): boolean =>
    Number.parseInt(fileName, 10) <= LAST_LEGACY_MIGRATION;

/** The version a database had once it had run this bundled migration. */
export const legacyVersionOf = (fileName: string): number => {
    const number = Number.parseInt(fileName, 10);
    // Three numbers were never used, and two files shared a version twice.
    if (number <= 2) return 0;
    if (number <= 36) return number - 2;
    if (number <= 54) return number - 3;
    return number - 4;
};

/** Whether this is the last, or only, file of a version. */
export const completesLegacyVersion = (fileName: string): boolean =>
    // 1 and 2 share a version, and so do 54 and 55.
    isLegacyMigration(fileName) &&
    ![1, 54].includes(Number.parseInt(fileName, 10));

/** The database's version, or -1 when it has no schema at all. */
export const legacySchemaVersion = (db: SqliteDatabase): number => {
    const { user_version: version } = db
        .prepare('PRAGMA user_version')
        .get() as { user_version: number };
    if (version !== 0) return version;

    const hasRow = (query: string, params: unknown[] = []): boolean => {
        try {
            return Boolean(db.prepare(query).get(...params));
        } catch {
            return false;
        }
    };
    const hasTable = (table: string) =>
        hasRow(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            [table],
        );
    const column = (table: string, name: string) =>
        db
            .prepare('SELECT * FROM pragma_table_info(?) WHERE name = ?')
            .get(table, name) as { notnull: number; type: string } | undefined;
    const hasColumn = (table: string, name: string) =>
        Boolean(column(table, name));
    const columnAllowsNull = (table: string, name: string) =>
        column(table, name)?.notnull === 0;
    const columnTypeIs = (table: string, name: string, type: string) =>
        column(table, name)?.type?.toUpperCase() === type.toUpperCase();

    if (!hasTable('apps') || !hasTable('user')) return -1;

    // Older still: no count either, so go by what the schema has.
    const markers: Array<{ version: number; check: () => boolean }> = [
        {
            version: 1,
            check: () =>
                hasTable('user_to_user_permissions') &&
                hasTable('audit_user_to_user_permissions'),
        },
        {
            version: 2,
            check: () => hasTable('sessions'),
        },
        {
            version: 3,
            check: () => hasColumn('apps', 'background'),
        },
        {
            version: 5,
            check: () =>
                hasColumn('sessions', 'created_at') &&
                hasColumn('sessions', 'last_activity'),
        },
        {
            version: 6,
            check: () =>
                hasColumn('user', 'otp_secret') &&
                hasColumn('user', 'otp_enabled') &&
                hasColumn('user', 'otp_recovery_codes'),
        },
        {
            version: 8,
            check: () =>
                hasRow('SELECT 1 FROM `apps` WHERE `uid` = ?', [
                    'app-e3ac5486-da8c-42ad-8377-8728086e0980',
                ]),
        },
        {
            version: 9,
            check: () => hasTable('notification'),
        },
        {
            version: 10,
            check: () => hasColumn('apps', 'metadata'),
        },
        {
            version: 11,
            check: () =>
                hasColumn('apps', 'protected') &&
                hasColumn('subdomains', 'protected'),
        },
        {
            version: 12,
            check: () => hasTable('share'),
        },
        {
            version: 13,
            check: () => hasTable('group') && hasTable('jct_user_group'),
        },
        {
            version: 14,
            check: () =>
                hasTable('user_to_group_permissions') &&
                hasTable('audit_user_to_group_permissions'),
        },
        {
            version: 15,
            check: () =>
                hasColumn('user', 'public_uuid') &&
                hasColumn('user', 'public_id'),
        },
        {
            version: 16,
            check: () =>
                columnAllowsNull(
                    'audit_user_to_user_permissions',
                    'issuer_user_id',
                ) &&
                columnAllowsNull(
                    'audit_user_to_user_permissions',
                    'holder_user_id',
                ),
        },
        {
            version: 17,
            check: () =>
                columnAllowsNull(
                    'audit_user_to_group_permissions',
                    'user_id',
                ) &&
                columnAllowsNull('audit_user_to_group_permissions', 'group_id'),
        },
        {
            version: 18,
            check: () =>
                hasRow('SELECT 1 FROM `apps` WHERE `uid` = ?', [
                    'app-0b37f054-07d4-4627-8765-11bd23e889d4',
                ]),
        },
        {
            version: 21,
            check: () => columnTypeIs('kv', 'value', 'JSON'),
        },
        {
            version: 22,
            check: () =>
                hasRow('SELECT 1 FROM `group` WHERE `uid` = ?', [
                    '26bfb1fb-421f-45bc-9aa4-d81ea569e7a5',
                ]),
        },
        {
            version: 23,
            check: () =>
                hasRow('SELECT 1 FROM `user` WHERE `uuid` = ?', [
                    '5d4adce0-a381-4982-9c02-6e2540026238',
                ]),
        },
        {
            version: 24,
            check: () =>
                hasRow('SELECT 1 FROM `group` WHERE `uid` = ?', [
                    'b7220104-7905-4985-b996-649fdcdb3c8f',
                ]),
        },
        {
            version: 26,
            check: () => hasColumn('user', 'clean_email'),
        },
        {
            version: 28,
            check: () => hasTable('user_comments'),
        },
        {
            version: 29,
            check: () => hasColumn('user', 'audit_metadata'),
        },
        {
            version: 30,
            check: () => hasColumn('user', 'signup_ip'),
        },
        {
            version: 31,
            check: () => hasTable('ai_usage'),
        },
        {
            version: 32,
            check: () => hasTable('old_app_names'),
        },
        {
            version: 33,
            check: () => hasTable('thread'),
        },
        {
            version: 34,
            check: () =>
                hasTable('dev_to_app_permissions') &&
                hasTable('audit_dev_to_app_permissions'),
        },
        {
            version: 35,
            check: () => hasColumn('subdomains', 'domain'),
        },
        {
            version: 36,
            check: () => hasColumn('kv', 'expireAt'),
        },
        {
            version: 37,
            check: () => hasColumn('user', 'metadata'),
        },
        {
            version: 39,
            check: () => hasColumn('subdomains', 'database_id'),
        },
        {
            version: 40,
            check: () => hasColumn('user_to_app_permissions', 'dt'),
        },
        {
            version: 42,
            check: () => hasTable('user_oidc_providers'),
        },
        {
            version: 43,
            check: () => hasColumn('apps', 'is_private'),
        },
        {
            version: 44,
            check: () =>
                hasRow(
                    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'old_app_names' AND sql LIKE '%UNIQUE%app_uid%name%'",
                ),
        },
    ];

    let inferred = 0;
    for (const marker of markers) if (marker.check()) inferred = marker.version;
    console.warn(
        `[sqlite] user_version=0; inferred legacy schema version ${inferred}`,
    );
    return inferred;
};
