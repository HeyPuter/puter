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
import { PuterStore } from '../types.js';

/** Rows one insert carries. */
const INSERT_CHUNK_ROWS = 500;

export interface VersionAuthor {
    entryId: number;
    entryUuid: string;
    versionId: string;
    userId: number;
}

/** Persistence for `fsentry_versions`: who wrote each stored version of a file. */
export class FileVersionStore extends PuterStore {
    /** A version already recorded keeps the author it has. */
    async recordAuthors(authors: VersionAuthor[]): Promise<void> {
        const { db } = this.clients;
        const now = Math.floor(Date.now() / 1000);
        for (const rows of chunk(authors, INSERT_CHUNK_ROWS)) {
            await db.write(
                `${db.insertIgnoreInto('fsentry_versions')} ` +
                    '(`fsentry_id`, `fsentry_uuid`, `version_id`, `user_id`, `ts_epoch`) ' +
                    `VALUES ${rows.map(() => '(?, ?, ?, ?, ?)').join(', ')}` +
                    db.insertIgnoreSuffix(),
                rows.flatMap((row) => [
                    row.entryId,
                    row.entryUuid,
                    row.versionId,
                    row.userId,
                    now,
                ]),
            );
        }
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
