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

const COLUMNS =
    '`custom`, `embedded`, `content_key`, `updated_by`, `updated_at`';

/** A new row, by uuid, and the id of the entry it is a copy of. */
export interface MetadataCopy {
    sourceId: number;
    copyUid: string;
}

/**
 * Give each copy the metadata of its source. For the batch that inserts the
 * copies' own rows, where their ids aren't known yet; one that wasn't inserted
 * gets nothing. Sources without metadata cost a key lookup each. A source is
 * taken to appear once.
 */
export const copyMetadataStatements = (
    copies: MetadataCopy[],
): BatchEntry[] => {
    if (copies.length === 0) return [];
    const copyUid = `CASE m.\`fsentry_id\` ${copies.map(() => 'WHEN ? THEN ?').join(' ')} END`;
    return [
        {
            statement:
                `INSERT INTO \`fsentry_metadata\` (\`fsentry_id\`, ${COLUMNS}) ` +
                `SELECT c.\`id\`, ${COLUMNS} FROM \`fsentry_metadata\` m ` +
                `INNER JOIN \`fsentries\` c ON c.\`uuid\` = ${copyUid} ` +
                `WHERE m.\`fsentry_id\` IN (${copies.map(() => '?').join(', ')})`,
            values: [
                ...copies.flatMap((copy) => [copy.sourceId, copy.copyUid]),
                ...copies.map((copy) => copy.sourceId),
            ],
        },
    ];
};
