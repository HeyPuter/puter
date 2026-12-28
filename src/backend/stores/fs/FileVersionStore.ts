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
import { escapeLike } from '../../util/sqlLike.js';
import { PuterStore } from '../types.js';
import { NOT_PURGED_PARAM, NOT_PURGED_SQL } from './FSEntryStore.js';

/** Rows one statement covers. */
const CHUNK_ROWS = 500;

export interface StoredVersion {
    entryId: number;
    entryUuid: string;
    versionId: string;
    /** Whose storage it takes up once another version has replaced it. */
    ownerId: number;
    size: number;
    /** Who wrote it, null when that isn't known. */
    userId: number | null;
}

/**
 * Persistence for `fsentry_versions`: who wrote each stored version of a file,
 * and what the ones that aren't current take up.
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
     * file, and makes the files' others earlier ones. Returns those that are
     * the first recorded of their file: what they replaced isn't known.
     */
    async replace(versions: StoredVersion[]): Promise<StoredVersion[]> {
        const { db } = this.clients;
        const current = db.booleanLiteral(true);
        const earlier = db.booleanLiteral(false);
        const unknown: StoredVersion[] = [];
        for (const rows of chunk(versions, CHUNK_ROWS)) {
            const marks = rows.map(() => '?').join(', ');
            const entryIds = rows.map(({ entryId }) => entryId);
            const [replaced, inserted] = await db.batchWrite(
                [
                    {
                        statement:
                            `UPDATE \`fsentry_versions\` SET \`is_current\` = ${earlier} ` +
                            `WHERE \`fsentry_id\` IN (${marks}) AND \`version_id\` NOT IN (${marks}) ` +
                            `AND \`is_current\` = ${current}`,
                        values: [
                            ...entryIds,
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
            if (replaced!.affectedRows >= rows.length) continue;
            const first = await db.pread(
                'SELECT `fsentry_id`, `version_id` FROM (' +
                    'SELECT MIN(`id`) AS `first_id` FROM `fsentry_versions` ' +
                    `WHERE \`fsentry_id\` IN (${marks}) GROUP BY \`fsentry_id\`) AS \`first\` ` +
                    'JOIN `fsentry_versions` ON `id` = `first_id`',
                entryIds,
            );
            const firstOf = new Map(
                first.map((row) => [
                    Number(row.fsentry_id),
                    String(row.version_id),
                ]),
            );
            unknown.push(
                ...rows.filter(
                    ({ entryId, versionId }) =>
                        firstOf.get(entryId) === versionId,
                ),
            );
        }
        return unknown;
    }

    /**
     * Whether `live`, what the object store serves for a file, is the one
     * version recorded as current, at its size.
     */
    async isCurrent({
        entryId,
        versionId,
        size,
    }: Pick<
        StoredVersion,
        'entryId' | 'versionId' | 'size'
    >): Promise<boolean> {
        const rows = await this.clients.db.pread(
            'SELECT `version_id`, `size` FROM `fsentry_versions` ' +
                `WHERE \`fsentry_id\` = ? AND \`is_current\` = ${this.clients.db.booleanLiteral(true)}`,
            [entryId],
        );
        return (
            rows.length === 1 &&
            String(rows[0]!.version_id) === versionId &&
            Number(rows[0]!.size) === size
        );
    }

    /** For a version recorded as an earlier one, or with another size. */
    async makeCurrent({
        entryId,
        versionId,
        size,
    }: Pick<StoredVersion, 'entryId' | 'versionId' | 'size'>): Promise<void> {
        await this.clients.db.write(
            `UPDATE \`fsentry_versions\` SET \`is_current\` = ${this.clients.db.booleanLiteral(true)}, \`size\` = ? ` +
                'WHERE `fsentry_id` = ? AND `version_id` = ?',
            [size, entryId, versionId],
        );
    }

    #insert(rows: StoredVersion[], isCurrent: boolean): BatchEntry {
        const { db } = this.clients;
        const now = Math.floor(Date.now() / 1000);
        return {
            statement:
                `${db.insertIgnoreInto('fsentry_versions')} ` +
                '(`fsentry_id`, `fsentry_uuid`, `version_id`, `user_id`, `ts_epoch`, `owner_id`, `size`, `is_current`) ' +
                `VALUES ${rows.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}` +
                db.insertIgnoreSuffix(),
            values: rows.flatMap((row) => [
                row.entryId,
                row.entryUuid,
                row.versionId,
                row.userId,
                now,
                row.ownerId,
                row.size,
                db.booleanValue(isCurrent),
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
                'UPDATE `fsentry_versions` SET `user_id` = ? WHERE `user_id` IS NULL ' +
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
                'SELECT `owner_id`, `fsentry_id`, SUM(`size`) AS `bytes` FROM `fsentry_versions` ' +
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

    /** After everything at and under `path` became `ownerId`'s. */
    async reassignOwnerUnder(ownerId: number, path: string): Promise<void> {
        await this.clients.db.write(
            'UPDATE `fsentry_versions` SET `owner_id` = ? WHERE `fsentry_id` IN (' +
                'SELECT `id` FROM `fsentries` WHERE `user_id` = ? ' +
                "AND (`path` = ? OR `path` LIKE ? ESCAPE '!'))",
            [ownerId, ownerId, path, `${escapeLike(path)}/%`],
        );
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
            'SELECT `version_id`, `user_id` FROM `fsentry_versions` ' +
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
