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
import { PuterStore } from '../types.js';

/** An upload through a link, until its object is settled. */
export interface LinkUpload {
    /** Null once the link is gone. */
    shareId: number | null;
    size: number;
    /** Of the request that finishes it; null while nobody does. */
    claim: string | null;
}

// First in each transaction: whoever holds the link's row changes its counts
// alone, and what the next statements read is what the last holder left.
const lockLink = (shareId: number | null): BatchEntry => ({
    statement:
        'UPDATE `share_uploads` SET `files` = `files` WHERE `share_id` = ?',
    values: [shareId],
});

/** The open uploads of a link, as of a time. */
const OPEN =
    'FROM `share_pending_uploads` WHERE `share_id` = ? AND ' +
    '`claim` IS NULL AND `deadline` > ?';
/** What they hold of its limits. */
const HELD = `SELECT COUNT(*) AS \`files\`, COALESCE(SUM(\`size\`), 0) AS \`bytes\` ${OPEN}`;

/**
 * The uploads underway through links that take files (`share_pending_uploads`),
 * and the counts in `share_uploads` that they end up in. `ShareStore` keeps the
 * links themselves. Always on the primary: every row is about to change.
 */
export class LinkUploadStore extends PuterStore {
    /**
     * Hold a place for an upload until `deadline`, if the link has room for it
     * beside what it has received and the other uploads underway, of which
     * there may be `maxOpen`.
     */
    async place({
        uploadId,
        shareId,
        size,
        deadline,
        maxOpen,
    }: {
        uploadId: string;
        shareId: number;
        size: number;
        deadline: number;
        maxOpen: number;
    }): Promise<boolean> {
        const [, placed] = await this.#write([
            lockLink(shareId),
            {
                statement:
                    'INSERT INTO `share_pending_uploads` ' +
                    '(`upload_id`, `share_id`, `size`, `deadline`) ' +
                    'SELECT ?, `link`.`share_id`, ?, ? ' +
                    'FROM `share_uploads` AS `link` ' +
                    `CROSS JOIN (${HELD}) AS \`held\` ` +
                    'WHERE `link`.`share_id` = ? AND `held`.`files` < ? AND ' +
                    '`link`.`files` + `held`.`files` < `link`.`max_files` AND ' +
                    '`link`.`bytes` + `held`.`bytes` + ? <= `link`.`max_total_size`',
                values: [
                    uploadId,
                    size,
                    deadline,
                    shareId,
                    Date.now(),
                    shareId,
                    maxOpen,
                    size,
                ],
            },
        ]);
        return placed!.anyRowsAffected;
    }

    /** What the uploads underway through a link hold of its limits. */
    async held(shareId: number): Promise<{ files: number; bytes: number }> {
        const [row] = await this.clients.db.pread(HELD, [shareId, Date.now()]);
        return { files: Number(row!.files), bytes: Number(row!.bytes) };
    }

    /** The uploads underway through a link that nobody is finishing. */
    async openIds(shareId: number): Promise<string[]> {
        const rows = await this.clients.db.pread(
            `SELECT \`upload_id\` ${OPEN}`,
            [shareId, Date.now()],
        );
        return rows.map((row) => String(row.upload_id));
    }

    async get(uploadId: string): Promise<LinkUpload | null> {
        const [row] = await this.clients.db.pread(
            'SELECT `share_id`, `size`, `claim` FROM `share_pending_uploads` ' +
                'WHERE `upload_id` = ?',
            [uploadId],
        );
        return row
            ? {
                  shareId: row.share_id === null ? null : Number(row.share_id),
                  size: Number(row.size),
                  claim: (row.claim as string | null) ?? null,
              }
            : null;
    }

    /**
     * Take an upload over to finish it and add it to the link's counts, if
     * nobody has, its time isn't up, and the link still stands at the address
     * with this nonce and has room.
     */
    async claim({
        uploadId,
        shareId,
        nonce,
        size,
        claim,
    }: {
        uploadId: string;
        shareId: number;
        nonce: string;
        size: number;
        claim: string;
    }): Promise<boolean> {
        const now = Date.now();
        const [, claimed] = await this.#write([
            lockLink(shareId),
            {
                statement:
                    'UPDATE `share_pending_uploads` SET `claim` = ? WHERE ' +
                    '`upload_id` = ? AND `claim` IS NULL AND `deadline` > ? ' +
                    'AND `share_id` = (SELECT `share_uploads`.`share_id` ' +
                    'FROM `share_uploads` JOIN `share` ON ' +
                    '`share`.`id` = `share_uploads`.`share_id` WHERE ' +
                    '`share`.`id` = ? AND `share`.`anyone` = 2 AND ' +
                    '`share`.`link_nonce` = ? AND `share`.`expires_at` > ? ' +
                    'AND `files` < `max_files` AND ' +
                    '`bytes` + ? <= `max_total_size` AND `max_file_size` >= ?)',
                values: [claim, uploadId, now, shareId, nonce, now, size, size],
            },
            {
                statement:
                    'UPDATE `share_uploads` SET `files` = `files` + 1, ' +
                    '`bytes` = `bytes` + ? WHERE `share_id` = ? AND EXISTS ' +
                    '(SELECT 1 FROM `share_pending_uploads` WHERE ' +
                    '`upload_id` = ? AND `claim` = ?)',
                values: [size, shareId, uploadId, claim],
            },
        ]);
        return claimed!.anyRowsAffected;
    }

    /** Take a claimed upload out of the counts and end it, if `claim` has it. */
    async giveBack(
        uploadId: string,
        { shareId, size, claim }: LinkUpload,
    ): Promise<void> {
        await this.#write([
            lockLink(shareId),
            {
                statement:
                    'UPDATE `share_uploads` SET `files` = `files` - 1, ' +
                    '`bytes` = `bytes` - ? WHERE `share_id` = ? AND EXISTS ' +
                    '(SELECT 1 FROM `share_pending_uploads` WHERE ' +
                    '`upload_id` = ? AND `claim` = ? AND `share_id` = ?)',
                values: [size, shareId, uploadId, claim, shareId],
            },
            {
                statement:
                    'DELETE FROM `share_pending_uploads` WHERE ' +
                    '`upload_id` = ? AND `claim` = ?',
                values: [uploadId, claim],
            },
        ]);
    }

    /** End an upload that nobody is finishing. False if somebody is, or did. */
    async drop(uploadId: string): Promise<boolean> {
        const dropped = await this.clients.db.write(
            'DELETE FROM `share_pending_uploads` WHERE `upload_id` = ? AND ' +
                '`claim` IS NULL',
            [uploadId],
        );
        return dropped.anyRowsAffected;
    }

    /** The file is in the folder: it stays counted, and the upload is over. */
    async settle(uploadId: string): Promise<void> {
        await this.clients.db.write(
            'DELETE FROM `share_pending_uploads` WHERE `upload_id` = ?',
            [uploadId],
        );
    }

    #write(entries: BatchEntry[]) {
        return this.clients.db.batchWrite(entries, {
            singleRoundTrip: true,
            retryLockConflicts: true,
            readCommitted: true,
        });
    }
}
