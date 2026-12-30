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

import type {
    FileMetadataRow,
    MetadataValue,
} from '../../stores/fileMetadata/types.js';

/**
 * What an entry's fields read as: a person's value first (null hides the
 * field), then the file's own. `embedded` lists the fields the file supplied.
 */
export const effectiveMetadata = (
    row: Pick<FileMetadataRow, 'custom' | 'embedded'> | null | undefined,
): { values: Record<string, MetadataValue>; embedded: string[] } => {
    const custom = row?.custom ?? {};
    const set = Object.entries(custom).filter(
        (field): field is [string, MetadataValue] => field[1] !== null,
    );
    const found = Object.entries(row?.embedded?.fields ?? {}).filter(
        ([name]) => !Object.hasOwn(custom, name),
    );
    return {
        values: Object.fromEntries([...set, ...found]),
        embedded: found.map(([name]) => name),
    };
};
