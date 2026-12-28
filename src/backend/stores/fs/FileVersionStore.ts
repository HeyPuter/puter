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
import type { BatchEntry } from '../../clients/database/DatabaseClient.js';
import { chunk } from '../../util/concurrency.js';
import { PuterStore } from '../types.js';
import { NOT_PURGED_PARAM, NOT_PURGED_SQL } from './FSEntryStore.js';

/** Rows one statement covers. */
const CHUNK_ROWS = 500;

export interface StoredVersion {
    entryId: number;
    versionId: string;
    /** Whose storage it takes up once another version has replaced it. */
    ownerId: number;
    size: number;
    /** Who wrote it, null when that isn't known. */
    userId: number | null;
    /** Went over another one, which counts from then on. */
    isOverwrite: boolean;
}

export type RecordedVersion = Omit<StoredVersion, 'userId'> & {
    isCurrent: boolean;
};

/**
 * Persistence for `file_versions`: who wrote each stored version of a file, and
 * what the ones that aren't current take up.
 */
export class FileVersionStore extends PuterStore {
    /** A version already recorded stays as it is, but for a missing author. */
    async record(
        versions: StoredVersion[],
        { isCurrent }: { isCurrent: boolean },
    ): Promise<void> {
        for (const rows of chunk(versions, CHUNK_ROWS)) {
            const { statement, values } = this.#insert(rows, isCurrent);
            const { affectedRows } = await this.clients.db.write(
                statement,
                values,
            );
            if (affectedRows < rows.length) await this.#addAuthors(rows);
        }
    }

    /**
     * Records versions that went over what their files held, at most one per
     * file, and makes the files' others earlier ones. Whether each file had one
     * recorded as current, which it then replaced.
     */
    async replace(versions: StoredVersion[]): Promise<boolean> {
        const { db } = this.clients;
        let known = true;
        for (const rows of chunk(versions, CHUNK_ROWS)) {
            const marks = rows.map(() => '?').join(', ');
            const [replaced, inserted] = await db.batchWrite(
                [
                    {
                        statement:
                            `UPDATE \`file_versions\` SET \`is_current\` = ${db.booleanLiteral(false)} ` +
                            `WHERE \`fsentry_id\` IN (${marks}) AND \`version_id\` NOT IN (${marks}) ` +
                            `AND \`is_current\` = ${db.booleanLiteral(true)}`,
                        values: [
                            ...rows.map(({ entryId }) => entryId),
                            ...rows.map(({ versionId }) => versionId),
                        ],
                    },
                    this.#insert(rows, true),
                ],
                {
                    singleRoundTrip: true,
                    retryLockConflicts: true,
                    readCommitted: true,
                },
            );
            if (inserted!.affectedRows < rows.length) {
                await this.#addAuthors(rows);
            }
            if (replaced!.affectedRows < rows.length) known = false;
        }
        return known;
    }

    /** Those of a file's `versionIds` that are recorded. */
    async getRecorded(
        entryId: number,
        versionIds: string[],
    ): Promise<RecordedVersion[]> {
        if (versionIds.length === 0) return [];
        const rows = await this.clients.db.pread(
            'SELECT `version_id`, `owner_id`, `size`, `is_current`, `is_overwrite` ' +
                'FROM `file_versions` WHERE `fsentry_id` = ? ' +
                `AND \`version_id\` IN (${versionIds.map(() => '?').join(', ')})`,
            [entryId, ...versionIds],
        );
        return rows.map((row) => ({
            entryId,
            versionId: String(row.version_id),
            ownerId: Number(row.owner_id),
            size: Number(row.size),
            isCurrent: Boolean(row.is_current),
            isOverwrite: Boolean(row.is_overwrite),
        }));
    }

    /** Sets the owner, the size and whether it is current. */
    async correct({
        entryId,
        versionId,
        ownerId,
        size,
        isCurrent,
    }: Omit<RecordedVersion, 'isOverwrite'>): Promise<void> {
        const { db } = this.clients;
        await db.write(
            'UPDATE `file_versions` SET `owner_id` = ?, `size` = ?, ' +
                `\`is_current\` = ${db.booleanLiteral(isCurrent)} ` +
                'WHERE `fsentry_id` = ? AND `version_id` = ?',
            [ownerId, size, entryId, versionId],
        );
    }

    /**
     * Makes `versionId` the current one, unless one that isn't among `listed`
     * is: that was written after they were listed.
     */
    async makeCurrent(
        entryId: number,
        versionId: string,
        listed: string[],
    ): Promise<void> {
        const { db } = this.clients;
        const current = db.booleanLiteral(true);
        await db.write(
            `UPDATE \`file_versions\` SET \`is_current\` = ${current} ` +
                'WHERE `fsentry_id` = ? AND `version_id` = ? AND 0 = (' +
                // MySQL reads the updated table only through a derived one.
                'SELECT `newer`.`n` FROM (SELECT COUNT(*) AS `n` FROM `file_versions` ' +
                `WHERE \`fsentry_id\` = ? AND \`is_current\` = ${current} ` +
                `AND \`version_id\` NOT IN (${listed.map(() => '?').join(', ')})) AS \`newer\`)`,
            [entryId, versionId, entryId, ...listed],
        );
    }

    #insert(rows: StoredVersion[], isCurrent: boolean): BatchEntry {
        const { db } = this.clients;
        const now = Date.now();
        return {
            statement:
                `${db.insertIgnoreInto('file_versions')} ` +
                '(`fsentry_id`, `version_id`, `user_id`, `created_at`, `owner_id`, `size`, `is_current`, `is_overwrite`) ' +
                `VALUES ${rows.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}` +
                db.insertIgnoreSuffix(),
            values: rows.flatMap((row) => [
                row.entryId,
                row.versionId,
                row.userId,
                now,
                row.ownerId,
                row.size,
                db.booleanValue(isCurrent),
                db.booleanValue(row.isOverwrite),
            ]),
        };
    }

    /** For versions someone who replaced them recorded first. */
    async #addAuthors(rows: StoredVersion[]): Promise<void> {
        const byAuthor = new Map<number, StoredVersion[]>();
        for (const row of rows) {
            if (row.userId === null) continue;
            const written = byAuthor.get(row.userId) ?? [];
            written.push(row);
            byAuthor.set(row.userId, written);
        }
        for (const [userId, written] of byAuthor) {
            const marks = written.map(() => '?').join(', ');
            await this.clients.db.write(
                'UPDATE `file_versions` SET `user_id` = ? WHERE `user_id` IS NULL ' +
                    `AND \`fsentry_id\` IN (${marks}) AND \`version_id\` IN (${marks})`,
                [
                    userId,
                    ...written.map(({ entryId }) => entryId),
                    ...written.map(({ versionId }) => versionId),
                ],
            );
        }
    }

    /** What the earlier versions of each account's files take up, in bytes. */
    async getEarlierBytes(
        ownerIds: number[],
        { primary = false }: { primary?: boolean } = {},
    ): Promise<Map<number, number>> {
        const { db } = this.clients;
        const bytes = new Map<number, number>();
        for (const batch of chunk(ownerIds, CHUNK_ROWS)) {
            // Added up per file first, which the index has in order.
            const query =
                'SELECT `held`.`owner_id`, SUM(`held`.`bytes`) AS `bytes` FROM (' +
                'SELECT `owner_id`, `fsentry_id`, SUM(`size`) AS `bytes` FROM `file_versions` ' +
                `WHERE \`owner_id\` IN (${batch.map(() => '?').join(', ')}) AND \`is_current\` = ${db.booleanLiteral(false)} ` +
                'GROUP BY `owner_id`, `fsentry_id`) AS `held` ' +
                'JOIN `fsentries` ON `fsentries`.`id` = `held`.`fsentry_id` ' +
                'AND `fsentries`.`user_id` = `held`.`owner_id` ' +
                `WHERE ${NOT_PURGED_SQL} GROUP BY \`held\`.\`owner_id\``;
            const params = [...batch, NOT_PURGED_PARAM];
            const rows = primary
                ? await db.pread(query, params)
                : await db.read(query, params);
            for (const row of rows) {
                bytes.set(Number(row.owner_id), Number(row.bytes));
            }
        }
        return bytes;
    }

    /** Author ids by version id; a version without a known author is absent. */
    async getAuthors(
        entryId: number,
        versionIds: string[],
        { primary = false }: { primary?: boolean } = {},
    ): Promise<Map<string, number>> {
        if (versionIds.length === 0) return new Map();
        const { db } = this.clients;
        const query =
            'SELECT `version_id`, `user_id` FROM `file_versions` ' +
            'WHERE `fsentry_id` = ? AND `user_id` IS NOT NULL ' +
            `AND \`version_id\` IN (${versionIds.map(() => '?').join(', ')})`;
        const params = [entryId, ...versionIds];
        const rows = primary
            ? await db.pread(query, params)
            : await db.read(query, params);
        return new Map(
            rows.map((row) => [String(row.version_id), Number(row.user_id)]),
        );
    }
}
