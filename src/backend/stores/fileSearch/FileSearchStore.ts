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
import { isTrashedPath } from '../../util/hostedAppBacking.js';
import { placeholders } from '../../util/sqlPlaceholders.js';
import { PuterStore } from '../types.js';
import type { SearchDoc, SearchLibrary, StoredDoc } from './types.js';

/** Rows of one multi-row insert into the terms table. */
const TERMS_PER_INSERT = 1000;
/** What one transaction writes, so none holds the primary for long. */
const TERMS_PER_TRANSACTION = 5000;
const TEXT_LENGTH_PER_TRANSACTION = 500_000;

const textLength = ({ words, terms }: SearchDoc): number =>
    terms.reduce((sum, { label }) => sum + (label?.length ?? 0), words.length);

/** An entry next to what the index holds for it. */
export interface IndexComparison {
    entryId: number;
    uuid: string;
    name: string;
    lacksPath: boolean;
    /** Of an entry that isn't indexed: in Trash, or deleted from it. */
    isTrashed: boolean;
    parentId: number | null;
    isDir: boolean;
    modified: number;
    size: number;
    bucket: string | null;
    bucketRegion: string | null;
    revision: number;
    /** ETag of the bytes its embedded metadata was read from. */
    contentKey: string | null;
    /** Null while the entry isn't indexed. */
    doc: {
        userId: number;
        nameKey: string;
        parentId: number | null;
        modified: number;
        size: number;
        revision: number;
        digest: string;
    } | null;
}

/**
 * Persistence for the search index: `fsentry_search_libraries` (whose files are
 * indexed), `fsentry_search_docs` and `fsentry_search_terms`.
 */
export class FileSearchStore extends PuterStore {
    /** Create the owner's library. False if it already existed. */
    async createLibrary(userId: number): Promise<boolean> {
        const { db } = this.clients;
        const result = await db.write(
            `${db.insertIgnoreInto('fsentry_search_libraries')} ` +
                '(`user_id`, `created_at`) VALUES (?, ?)' +
                db.insertIgnoreSuffix(),
            [userId, Date.now()],
        );
        return result.anyRowsAffected;
    }

    async getLibraries(
        userIds: number[],
        { primary = false }: { primary?: boolean } = {},
    ): Promise<Map<number, SearchLibrary>> {
        const ids = [...new Set(userIds)];
        if (ids.length === 0) return new Map();
        const query =
            'SELECT `user_id`, `checked_at` FROM `fsentry_search_libraries` ' +
            `WHERE \`user_id\` IN (${placeholders(ids)})`;
        const { db } = this.clients;
        const rows = primary
            ? await db.pread(query, ids)
            : await db.read(query, ids);
        return new Map(
            rows.map((row) => [
                Number(row.user_id),
                {
                    userId: Number(row.user_id),
                    checkedAt:
                        row.checked_at === null ? null : Number(row.checked_at),
                },
            ]),
        );
    }

    /**
     * The whole library was compared with the live files at `checkedAt`. Checks
     * can overlap, so one that began earlier may end last; it changes nothing.
     */
    async markLibraryChecked(userId: number, checkedAt: number): Promise<void> {
        await this.clients.db.write(
            'UPDATE `fsentry_search_libraries` SET `checked_at` = ? ' +
                'WHERE `user_id` = ? AND (`checked_at` IS NULL OR `checked_at` < ?)',
            [checkedAt, userId, checkedAt],
        );
    }

    /** What the primary holds for those of `entryIds` that are indexed. */
    async getDocs(entryIds: number[]): Promise<Map<number, StoredDoc>> {
        if (entryIds.length === 0) return new Map();
        const rows = await this.clients.db.pread(
            'SELECT `fsentry_id`, `user_id`, `modified`, `digest` FROM `fsentry_search_docs` ' +
                `WHERE \`fsentry_id\` IN (${placeholders(entryIds)})`,
            entryIds,
        );
        return new Map(
            rows.map((row) => [
                Number(row.fsentry_id),
                {
                    entryId: Number(row.fsentry_id),
                    userId: Number(row.user_id),
                    modified: Number(row.modified),
                    digest: String(row.digest),
                },
            ]),
        );
    }

    /**
     * Replace the indexed form of each of `docs`, and drop that of `removed`
     * entries. Each doc changes together with its terms.
     */
    async replaceDocs(docs: SearchDoc[], removed: number[]): Promise<void> {
        let batch: SearchDoc[] = [];
        let terms = 0;
        let text = 0;
        let gone = removed;
        const flush = async () => {
            if (batch.length === 0 && gone.length === 0) return;
            await this.clients.db.batchWrite(
                this.#replaceEntries(batch, gone),
                {
                    singleRoundTrip: true,
                    retryLockConflicts: true,
                    readCommitted: true,
                },
            );
            batch = [];
            terms = 0;
            text = 0;
            gone = [];
        };
        for (const doc of docs) {
            if (
                batch.length > 0 &&
                (terms + doc.terms.length > TERMS_PER_TRANSACTION ||
                    text + textLength(doc) > TEXT_LENGTH_PER_TRANSACTION)
            ) {
                await flush();
            }
            batch.push(doc);
            terms += doc.terms.length;
            text += textLength(doc);
        }
        await flush();
    }

    /** Take over `modified` from the entries, where nothing else changed. */
    async touchDocs(entryIds: number[]): Promise<void> {
        if (entryIds.length === 0) return;
        await this.clients.db.batchWrite(
            [
                {
                    statement:
                        'UPDATE `fsentry_search_docs` SET `modified` = ' +
                        '(SELECT e.`modified` FROM `fsentries` e WHERE e.`id` = `fsentry_search_docs`.`fsentry_id`) ' +
                        `WHERE \`fsentry_id\` IN (${placeholders(entryIds)})`,
                    values: entryIds,
                },
            ],
            {
                singleRoundTrip: true,
                retryLockConflicts: true,
                readCommitted: true,
            },
        );
    }

    #replaceEntries(docs: SearchDoc[], removed: number[]): BatchEntry[] {
        const { db } = this.clients;
        const ids = [...removed, ...docs.map((doc) => doc.entryId)].sort(
            (a, b) => a - b,
        );
        // Docs first: their row locks keep two runs off one entry's terms.
        const entries: BatchEntry[] = [
            'fsentry_search_docs',
            'fsentry_search_terms',
        ].map((table) => ({
            statement: `DELETE FROM \`${table}\` WHERE \`fsentry_id\` IN (${placeholders(ids)})`,
            values: ids,
        }));
        // On Postgres a delete that waited passes over a row put in meanwhile,
        // so there runs wait for each other before it.
        if (db.engineName === 'postgres') {
            entries.unshift({
                statement:
                    `SELECT 1 FROM \`fsentries\` WHERE \`id\` IN (${placeholders(ids)}) ` +
                    'ORDER BY `id` FOR NO KEY UPDATE',
                values: ids,
            });
        }
        if (docs.length === 0) return entries;
        entries.push({
            statement:
                'INSERT INTO `fsentry_search_docs` ' +
                '(`fsentry_id`, `user_id`, `parent_id`, `is_dir`, `modified`, `size`, `name_key`, `words`, `revision`, `digest`) ' +
                `VALUES ${docs.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
            values: docs.flatMap((doc) => [
                doc.entryId,
                doc.userId,
                doc.parentId,
                db.booleanValue(doc.isDir),
                doc.modified,
                doc.size,
                doc.nameKey,
                doc.words,
                doc.revision,
                doc.digest,
            ]),
        });
        const terms = docs.flatMap((doc) =>
            doc.terms.map((term) => [
                doc.userId,
                term.field,
                term.value,
                doc.entryId,
                term.label,
            ]),
        );
        for (let i = 0; i < terms.length; i += TERMS_PER_INSERT) {
            const chunk = terms.slice(i, i + TERMS_PER_INSERT);
            entries.push({
                statement:
                    'INSERT INTO `fsentry_search_terms` ' +
                    '(`user_id`, `field`, `value`, `fsentry_id`, `label`) ' +
                    `VALUES ${chunk.map(() => '(?, ?, ?, ?, ?)').join(', ')}`,
                values: chunk.flat(),
            });
        }
        return entries;
    }

    /**
     * A page of everything the owner has below their home, by id, next to what
     * the index holds for it. From the replica: a difference it shows is only a
     * reason to look again. The page is picked by id alone first, which MySQL
     * reads straight off an index; with every column in one select it sorts all
     * the owner has left on each page.
     */
    async compareOwned(
        userId: number,
        { afterId, limit }: { afterId: number; limit: number },
    ): Promise<IndexComparison[]> {
        const rows = await this.clients.db.read(
            'SELECT e.`id`, e.`uuid`, e.`name`, e.`path` IS NULL AS lacks_path, ' +
                'CASE WHEN d.`fsentry_id` IS NULL THEN e.`path` END AS unindexed_path, ' +
                'p.`id` AS live_parent_id, e.`is_dir`, e.`modified`, e.`size`, ' +
                'e.`bucket`, e.`bucket_region`, m.`content_key`, ' +
                'm.`revision` AS live_revision, d.`user_id` AS doc_user_id, d.`name_key`, ' +
                'd.`parent_id` AS doc_parent_id, d.`modified` AS doc_modified, ' +
                'd.`size` AS doc_size, d.`revision` AS doc_revision, d.`digest` ' +
                'FROM (SELECT `id` FROM `fsentries` WHERE `user_id` = ? AND `id` > ? ORDER BY `id` LIMIT ?) page ' +
                'INNER JOIN `fsentries` e ON e.`id` = page.`id` ' +
                'LEFT JOIN `fsentries` p ON p.`uuid` = e.`parent_uid` ' +
                'LEFT JOIN `fsentry_metadata` m ON m.`fsentry_id` = e.`id` ' +
                'LEFT JOIN `fsentry_search_docs` d ON d.`fsentry_id` = e.`id` ' +
                'ORDER BY e.`id`',
            [userId, afterId, limit],
        );
        const idOf = (value: unknown) =>
            value === null ? null : Number(value);
        const textOf = (value: unknown) =>
            value === null ? null : String(value);
        return rows.map((row) => ({
            entryId: Number(row.id),
            uuid: String(row.uuid),
            name: String(row.name),
            lacksPath: Boolean(row.lacks_path),
            isTrashed: isTrashedPath(textOf(row.unindexed_path) ?? ''),
            parentId: idOf(row.live_parent_id),
            isDir: Boolean(row.is_dir),
            modified: Number(row.modified),
            size: Number(row.size ?? 0),
            bucket: textOf(row.bucket),
            bucketRegion: textOf(row.bucket_region),
            revision: Number(row.live_revision ?? 0),
            contentKey: textOf(row.content_key),
            doc:
                row.doc_user_id === null
                    ? null
                    : {
                          userId: Number(row.doc_user_id),
                          nameKey: String(row.name_key),
                          parentId: idOf(row.doc_parent_id),
                          modified: Number(row.doc_modified),
                          size: Number(row.doc_size),
                          revision: Number(row.doc_revision),
                          digest: String(row.digest),
                      },
        }));
    }

    /**
     * A page of what is indexed as `userId`'s, by id, and whether it now
     * belongs to someone else. From the replica, as `compareOwned`.
     */
    async listIndexed(
        userId: number,
        { afterId, limit }: { afterId: number; limit: number },
    ): Promise<Array<{ entryId: number; isDisowned: boolean }>> {
        const rows = await this.clients.db.read(
            'SELECT page.`fsentry_id`, e.`user_id` ' +
                'FROM (SELECT `fsentry_id` FROM `fsentry_search_docs` ' +
                'WHERE `user_id` = ? AND `fsentry_id` > ? ORDER BY `fsentry_id` LIMIT ?) page ' +
                'LEFT JOIN `fsentries` e ON e.`id` = page.`fsentry_id` ' +
                'ORDER BY page.`fsentry_id`',
            [userId, afterId, limit],
        );
        return rows.map((row) => ({
            entryId: Number(row.fsentry_id),
            isDisowned: row.user_id !== null && Number(row.user_id) !== userId,
        }));
    }
}
