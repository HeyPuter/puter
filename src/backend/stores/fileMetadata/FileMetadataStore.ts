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
import { runWithConcurrencyLimit } from '../../util/concurrency.js';
import { PuterStore } from '../types.js';
import type {
    CustomMetadata,
    EmbeddedMetadata,
    FileMetadataRow,
    LineageNode,
    MetadataWrite,
} from './types.js';

const CHUNK_SIZE = 500;
const CHUNK_CONCURRENCY = 4;
/** Deepest ancestor walk; a chain that doesn't end by then counts as broken. */
const LINEAGE_MAX_DEPTH = 512;

const COLUMNS =
    'm.`fsentry_id`, m.`custom`, m.`embedded`, m.`content_key`, m.`revision`';

type Row = Record<string, unknown>;

const toRow = (row: Row): FileMetadataRow => ({
    custom: row.custom
        ? (JSON.parse(String(row.custom)) as CustomMetadata)
        : {},
    embedded: row.embedded
        ? (JSON.parse(String(row.embedded)) as EmbeddedMetadata)
        : null,
    contentKey: row.content_key === null ? null : String(row.content_key),
    revision: Number(row.revision),
});

const placeholders = (values: readonly unknown[]): string =>
    values.map(() => '?').join(', ');

/** Persistence for `fsentry_metadata`: the values of a file or folder. */
export class FileMetadataStore extends PuterStore {
    /** The metadata of those of `entryIds` that have any. */
    async getRows(
        entryIds: number[],
        { primary = false }: { primary?: boolean } = {},
    ): Promise<Map<number, FileMetadataRow>> {
        const rows = await this.#readChunked(
            entryIds,
            (ids) =>
                `SELECT ${COLUMNS} FROM \`fsentry_metadata\` m ` +
                `WHERE m.\`fsentry_id\` IN (${placeholders(ids)})`,
            primary,
        );
        return new Map(rows.map((row) => [Number(row.fsentry_id), toRow(row)]));
    }

    /** How long the stored metadata is of those of `entryIds` that have any. */
    async getLengths(entryIds: number[]): Promise<Map<number, number>> {
        const rows = await this.#readChunked(
            entryIds,
            (ids) =>
                'SELECT `fsentry_id`, COALESCE(LENGTH(`custom`), 0) + COALESCE(LENGTH(`embedded`), 0) AS len ' +
                `FROM \`fsentry_metadata\` WHERE \`fsentry_id\` IN (${placeholders(ids)})`,
            false,
        );
        return new Map(
            rows.map((row) => [Number(row.fsentry_id), Number(row.len)]),
        );
    }

    /**
     * What the primary holds for those of `entries` that still exist, by id;
     * null for one without metadata. The uuid tells a deleted entry from one
     * that was given its id since.
     */
    async getLiveRows(
        entries: Array<{ id: number; uuid: string }>,
    ): Promise<Map<number, FileMetadataRow | null>> {
        const uuids = new Map(entries.map(({ id, uuid }) => [id, uuid]));
        const rows = await this.#readChunked(
            [...uuids.keys()],
            (ids) =>
                `SELECT e.\`id\`, e.\`uuid\`, ${COLUMNS} FROM \`fsentries\` e ` +
                'LEFT JOIN `fsentry_metadata` m ON m.`fsentry_id` = e.`id` ' +
                `WHERE e.\`id\` IN (${placeholders(ids)})`,
            true,
        );
        return new Map(
            rows
                .filter((row) => uuids.get(Number(row.id)) === row.uuid)
                .map((row) => [
                    Number(row.id),
                    row.fsentry_id === null ? null : toRow(row),
                ]),
        );
    }

    /**
     * Apply each write whose entry still exists and whose revision is still the
     * stored one, all in one transaction. Which ones took, in order.
     */
    async writeRows(writes: MetadataWrite[]): Promise<boolean[]> {
        if (writes.length === 0) return [];
        const { db } = this.clients;
        const now = Date.now();
        const entries = writes.map((write): BatchEntry => {
            const values = [
                JSON.stringify(write.custom),
                write.embedded ? JSON.stringify(write.embedded) : null,
                write.contentKey,
            ];
            if (write.revision === null) {
                return {
                    statement:
                        `${db.insertIgnoreInto('fsentry_metadata')} ` +
                        '(`fsentry_id`, `custom`, `embedded`, `content_key`, `revision`, `updated_by`, `updated_at`) ' +
                        'SELECT `id`, ?, ?, ?, 1, ?, ? FROM `fsentries` ' +
                        `WHERE \`id\` = ? AND \`uuid\` = ?${db.insertIgnoreSuffix()}`,
                    values: [
                        ...values,
                        write.updatedBy ?? null,
                        now,
                        write.entryId,
                        write.entryUuid,
                    ],
                };
            }
            const by =
                write.updatedBy === undefined ? '' : '`updated_by` = ?, ';
            return {
                statement:
                    'UPDATE `fsentry_metadata` SET `custom` = ?, `embedded` = ?, `content_key` = ?, ' +
                    `\`revision\` = \`revision\` + 1, ${by}\`updated_at\` = ? ` +
                    'WHERE `fsentry_id` = (SELECT `id` FROM `fsentries` WHERE `id` = ? AND `uuid` = ?) ' +
                    'AND `revision` = ?',
                values: [
                    ...values,
                    ...(write.updatedBy === undefined ? [] : [write.updatedBy]),
                    now,
                    write.entryId,
                    write.entryUuid,
                    write.revision,
                ],
            };
        });
        const results = await db.batchWrite(entries, {
            singleRoundTrip: true,
            retryLockConflicts: true,
        });
        return results.map((result) => result.anyRowsAffected);
    }

    /**
     * Those of `entryIds` and every folder above them as the primary has them,
     * by uuid. Follows `parent_uid`, which every row carries.
     */
    async getLineage(entryIds: number[]): Promise<Map<string, LineageNode>> {
        const rows = await this.#readChunked(
            entryIds,
            (ids) => `
            WITH RECURSIVE up(id, parent_uid, depth) AS (
                SELECT id, parent_uid, 0 FROM fsentries
                WHERE id IN (${placeholders(ids)})
                UNION
                SELECT p.id, p.parent_uid, up.depth + 1
                FROM fsentries p INNER JOIN up ON p.uuid = up.parent_uid
                WHERE up.depth < ${LINEAGE_MAX_DEPTH}
            )
            SELECT e.id, e.uuid, e.parent_uid, e.user_id, e.name, e.is_dir,
                   e.modified, e.size
            FROM (SELECT DISTINCT id FROM up) seen
            INNER JOIN fsentries e ON e.id = seen.id`,
            true,
        );
        return new Map(
            rows.map((row) => [
                String(row.uuid),
                {
                    id: Number(row.id),
                    uuid: String(row.uuid),
                    parentUid:
                        row.parent_uid === null ? null : String(row.parent_uid),
                    userId: Number(row.user_id),
                    name: String(row.name),
                    isDir: Boolean(row.is_dir),
                    modified: Number(row.modified),
                    size: Number(row.size ?? 0),
                },
            ]),
        );
    }

    /** Whether any of the entries has metadata; having been read is none. */
    async holdsAny(entryIds: number[]): Promise<boolean> {
        const held = await runWithConcurrencyLimit(
            this.#chunks(entryIds),
            CHUNK_CONCURRENCY,
            (ids) =>
                this.clients.db.pread(
                    'SELECT `fsentry_id` FROM `fsentry_metadata` ' +
                        `WHERE \`fsentry_id\` IN (${placeholders(ids)}) ` +
                        "AND (`custom` <> '{}' OR `embedded` IS NOT NULL) LIMIT 1",
                    ids,
                ),
        );
        return held.some((rows) => rows.length > 0);
    }

    #chunks<T>(values: readonly T[]): T[][] {
        const chunks: T[][] = [];
        for (let i = 0; i < values.length; i += CHUNK_SIZE) {
            chunks.push(values.slice(i, i + CHUNK_SIZE));
        }
        return chunks;
    }

    async #readChunked(
        entryIds: number[],
        query: (ids: number[]) => string,
        primary: boolean,
    ): Promise<Row[]> {
        const { db } = this.clients;
        const pages = await runWithConcurrencyLimit(
            this.#chunks([...new Set(entryIds)]),
            CHUNK_CONCURRENCY,
            (ids) =>
                primary ? db.pread(query(ids), ids) : db.read(query(ids), ids),
        );
        return pages.flat();
    }
}
