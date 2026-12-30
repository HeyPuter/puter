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
import { chunk } from '../../util/concurrency.js';
import { placeholders } from '../../util/sqlPlaceholders.js';
import { PuterStore } from '../types.js';
import { NOT_PURGED_PARAM, NOT_PURGED_SQL } from './FSEntryStore.js';

/** Accounts, or rows, one call to the database covers. */
const CHUNK_ROWS = 500;
/**
 * A version recorded this shortly before a file's versions were listed may have
 * been written after, going by another node's clock.
 */
const RECENTLY_MS = 60_000;

export interface StoredVersion {
    entryId: number;
    entryUuid: string;
    versionId: string;
    size: number;
    /** Who wrote it, null when that isn't known. */
    userId: number | null;
    /** Another version has replaced it. */
    isEarlier: boolean;
    /** Epoch ms, for one that is recorded later than it was written. */
    writtenAt?: number;
}

/** A file after some of its versions were deleted. */
export interface TrimmedFile {
    entryId: number;
    /** Those it has, the current one among them. */
    kept: string[];
    deleted: string[];
    /** When they were listed, in epoch ms. Unset if there are more. */
    listedAt?: number;
}

/**
 * Persistence for `file_versions`: who wrote each stored version of a file, and
 * what the replaced ones take up.
 */
export class FileVersionStore extends PuterStore {
    /**
     * Adds what is known to what is recorded, so neither the order nor a second
     * time matters. The owner is the file's, held until this is done so that a
     * move goes before or after; a file that is gone records nothing.
     */
    async record(versions: StoredVersion[]): Promise<void> {
        const { db } = this.clients;
        const given = (column: string) =>
            db.case({
                mysql: `VALUES(\`${column}\`)`,
                otherwise: `excluded.\`${column}\``,
            });
        const statement =
            'INSERT INTO `file_versions` (`fsentry_id`, `version_id`, `user_id`, ' +
            '`owner_id`, `size`, `is_earlier`, `created_at`) ' +
            'SELECT `id`, ?, ?, `user_id`, ?, ?, ? FROM `fsentries` ' +
            'WHERE `id` = ? AND `uuid` = ? ' +
            // SQLite has one writer at a time.
            db.case({
                mysql: 'LOCK IN SHARE MODE ',
                postgres: 'FOR SHARE ',
                otherwise: '',
            }) +
            db.case({
                mysql: 'ON DUPLICATE KEY UPDATE ',
                otherwise:
                    'ON CONFLICT(`fsentry_id`, `version_id`) DO UPDATE SET ',
            }) +
            `\`user_id\` = COALESCE(\`file_versions\`.\`user_id\`, ${given('user_id')}), ` +
            `\`owner_id\` = ${given('owner_id')}, ` +
            // The object store's word on a replaced one, over the writer's.
            `\`size\` = CASE WHEN ${given('is_earlier')} THEN ${given('size')} ELSE \`file_versions\`.\`size\` END, ` +
            `\`is_earlier\` = (\`file_versions\`.\`is_earlier\` OR ${given('is_earlier')})`;
        const now = Date.now();
        // Always in one order, so that two calls can't lock each other out.
        const ordered = [...versions].sort(
            (a, b) =>
                a.entryId - b.entryId ||
                Number(a.versionId > b.versionId) -
                    Number(a.versionId < b.versionId),
        );
        for (const rows of chunk(ordered, CHUNK_ROWS)) {
            await db.batchWrite(
                rows.map((row) => ({
                    statement,
                    values: [
                        row.versionId,
                        row.userId,
                        row.size,
                        db.booleanValue(row.isEarlier),
                        // Always older than what replaced it.
                        row.isEarlier
                            ? Math.min(row.writtenAt ?? now, now - 1)
                            : now,
                        row.entryId,
                        row.entryUuid,
                    ],
                })),
                {
                    singleRoundTrip: true,
                    retryLockConflicts: true,
                    readCommitted: true,
                },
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
                `WHERE \`owner_id\` IN (${placeholders(batch)}) AND \`is_earlier\` = ${db.booleanLiteral(true)} ` +
                'GROUP BY `owner_id`, `fsentry_id`) AS `held` ' +
                'JOIN `fsentries` ON `fsentries`.`id` = `held`.`fsentry_id` ' +
                'AND `fsentries`.`user_id` = `held`.`owner_id` ' +
                `WHERE ${NOT_PURGED_SQL} GROUP BY \`held\`.\`owner_id\``;
            const params = [...batch, NOT_PURGED_PARAM];
            const rows = primary
                ? await db.pread(query, params)
                : await db.readAlone(query, params);
            for (const row of rows) {
                bytes.set(Number(row.owner_id), Number(row.bytes));
            }
        }
        return bytes;
    }

    /**
     * What goes from each file's history when one more version comes to it, of
     * which only `keep` stay, in bytes. Files that lose none are left out.
     */
    async getSurplusBytes(
        entryIds: number[],
        keep: number,
    ): Promise<Map<number, number>> {
        const { db } = this.clients;
        const bytes = new Map<number, number>();
        for (const batch of chunk(entryIds, CHUNK_ROWS)) {
            const rows = await db.read(
                'SELECT `fsentry_id`, SUM(`size`) AS `bytes` FROM (' +
                    'SELECT `fsentry_id`, `size`, ROW_NUMBER() OVER (' +
                    'PARTITION BY `fsentry_id` ORDER BY `created_at` DESC, `id` DESC) AS `nth` ' +
                    `FROM \`file_versions\` WHERE \`fsentry_id\` IN (${placeholders(batch)}) ` +
                    `AND \`is_earlier\` = ${db.booleanLiteral(true)}) AS \`earlier\` ` +
                    'WHERE `nth` >= ? GROUP BY `fsentry_id`',
                [...batch, keep],
            );
            for (const row of rows) {
                bytes.set(Number(row.fsentry_id), Number(row.bytes));
            }
        }
        return bytes;
    }

    /** Whether an earlier version of any of the account's files is recorded. */
    async hasEarlier(ownerId: number): Promise<boolean> {
        const { db } = this.clients;
        const rows = await db.tryHardRead(
            'SELECT 1 AS `found` FROM `file_versions` ' +
                `WHERE \`owner_id\` = ? AND \`is_earlier\` = ${db.booleanLiteral(true)} LIMIT 1`,
            [ownerId],
        );
        return rows.length > 0;
    }

    /**
     * Files of the account with more than `count` earlier versions recorded, by
     * id, from after `after` on.
     */
    async filesWithMoreThan(
        count: number,
        ownerId: number,
        { after, limit }: { after: number; limit: number },
    ): Promise<number[]> {
        const { db } = this.clients;
        const rows = await db.readAlone(
            'SELECT `fsentry_id` FROM `file_versions` ' +
                `WHERE \`owner_id\` = ? AND \`is_earlier\` = ${db.booleanLiteral(true)} ` +
                'AND `fsentry_id` > ? GROUP BY `fsentry_id` ' +
                'HAVING COUNT(*) > ? ORDER BY `fsentry_id` LIMIT ?',
            [ownerId, after, count, limit],
        );
        return rows.map((row) => Number(row.fsentry_id));
    }

    /**
     * Forgets deleted versions, and earlier ones that weren't there any more
     * when the file's versions were listed.
     */
    async forgetAllBut(files: TrimmedFile[]): Promise<void> {
        const { db } = this.clients;
        const ordered = [...files].sort((a, b) => a.entryId - b.entryId);
        for (const batch of chunk(ordered, CHUNK_ROWS)) {
            await db.batchWrite(
                batch.map(({ entryId, kept, deleted, listedAt = 0 }) => ({
                    statement:
                        'DELETE FROM `file_versions` WHERE `fsentry_id` = ? ' +
                        `AND \`version_id\` NOT IN (${placeholders(kept)}) ` +
                        `AND ((\`is_earlier\` = ${db.booleanLiteral(true)} AND \`created_at\` < ?)` +
                        (deleted.length > 0
                            ? ` OR \`version_id\` IN (${placeholders(deleted)}))`
                            : ')'),
                    values: [
                        entryId,
                        ...kept,
                        listedAt - RECENTLY_MS,
                        ...deleted,
                    ],
                })),
                {
                    singleRoundTrip: true,
                    retryLockConflicts: true,
                    readCommitted: true,
                },
            );
        }
    }

    /**
     * Count the versions of files that are no longer `ownerId`'s towards
     * whoever has them now, wherever they went since.
     */
    async releaseMoved(ownerId: number, signal: AbortSignal): Promise<void> {
        const { db } = this.clients;
        for (;;) {
            signal.throwIfAborted();
            const rows = await db.pread(
                'SELECT DISTINCT v.`fsentry_id` FROM `file_versions` v ' +
                    'JOIN `fsentries` e ON e.`id` = v.`fsentry_id` ' +
                    'WHERE v.`owner_id` = ? AND e.`user_id` <> v.`owner_id` LIMIT ?',
                [ownerId, CHUNK_ROWS],
            );
            if (rows.length === 0) return;
            await db.write(
                'UPDATE `file_versions` SET `owner_id` = (SELECT e.`user_id` ' +
                    'FROM `fsentries` e WHERE e.`id` = `file_versions`.`fsentry_id`) ' +
                    `WHERE \`fsentry_id\` IN (${placeholders(rows)})`,
                rows.map((row) => row.fsentry_id),
            );
        }
    }

    /**
     * Which of `versionIds` are recorded for the file, each with its author's
     * id, or null where that isn't known.
     */
    async getRecorded(
        entryId: number,
        versionIds: string[],
        { primary = false }: { primary?: boolean } = {},
    ): Promise<Map<string, number | null>> {
        if (versionIds.length === 0) return new Map();
        const { db } = this.clients;
        const query =
            'SELECT `version_id`, `user_id` FROM `file_versions` ' +
            `WHERE \`fsentry_id\` = ? AND \`version_id\` IN (${placeholders(versionIds)})`;
        const params = [entryId, ...versionIds];
        const rows = primary
            ? await db.pread(query, params)
            : await db.read(query, params);
        return new Map(
            rows.map((row) => [
                String(row.version_id),
                row.user_id === null ? null : Number(row.user_id),
            ]),
        );
    }
}
