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

import { lookup as lookupMime } from 'mime-types';
import { posix as pathPosix } from 'node:path';

export type FileKind =
    | 'folder'
    | 'image'
    | 'video'
    | 'audio'
    | 'pdf'
    | 'document'
    | 'spreadsheet'
    | 'presentation'
    | 'text'
    | 'code'
    | 'archive'
    | 'other';

/** Extensions whose MIME type is missing or says something else. */
const EXTENSIONS: Partial<Record<FileKind, string>> = {
    image: 'arw cr2 cr3 dng nef orf raf rw2',
    pdf: 'pdf',
    document: 'doc docm docx dot dotx epub odt pages rtf',
    spreadsheet: 'csv numbers ods tsv xls xlsm xlsx',
    presentation: 'key odp pps ppsx ppt pptm pptx',
    code: 'c cc cpp cs css go h hpp htm html ipynb java js json jsx kt lua mjs php pl ps1 py r rb rs scss sh sql swift toml ts tsx vue xml yaml yml',
    archive: '7z bz2 gz rar tar tgz xz zip zst',
};

const KIND_BY_EXTENSION = new Map(
    Object.entries(EXTENSIONS).flatMap(([kind, list]) =>
        list
            .split(' ')
            .map((extension) => [extension, kind as FileKind] as const),
    ),
);

export const fileKind = (entry: { name: string; isDir: boolean }): FileKind => {
    if (entry.isDir) return 'folder';
    const extension = pathPosix.extname(entry.name).slice(1).toLowerCase();
    const known = KIND_BY_EXTENSION.get(extension);
    if (known) return known;
    const [family] = ((extension && lookupMime(extension)) || '').split('/');
    return family === 'image' ||
        family === 'video' ||
        family === 'audio' ||
        family === 'text'
        ? family
        : 'other';
};
