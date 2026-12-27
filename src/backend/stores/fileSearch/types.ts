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

export type SearchLibraryState = 'building' | 'ready';

export interface SearchLibrary {
    userId: number;
    state: SearchLibraryState;
    /** When the index was last compared with the live files, in ms. */
    checkedAt: number | null;
}

/** A value of one of an entry's fields. */
export interface SearchTerm {
    field: string;
    value: string;
    /** The value as written, where that differs from `value`. */
    label: string | null;
}

/** The indexed form of one entry. */
export interface SearchDoc {
    entryId: number;
    userId: number;
    parentId: number;
    isDir: boolean;
    kind: string;
    modified: number;
    size: number;
    nameKey: string;
    /** Each word between spaces, so `LIKE '% w%'` finds a word start. */
    words: string;
    /** The metadata revision this was made from; 0 for none. */
    revision: number;
    /** Hash of the doc and its terms, all but `modified`. */
    digest: string;
    terms: SearchTerm[];
}

/** The part of a stored doc that says whether it is out of date. */
export type StoredDoc = Pick<
    SearchDoc,
    'entryId' | 'userId' | 'modified' | 'digest'
>;
