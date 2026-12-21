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

import type { BatchEntry } from './DatabaseClient';

/**
 * Counts `?` placeholders outside literals and identifiers, and whether more
 * than one statement follows. Null for anything a text batch doesn't take:
 * comments, double quotes, `??`, a `?` inside quotes, or an unclosed quote.
 */
const scanTextBatchEntry = (
    sql: string,
): { placeholders: number; multiple: boolean } | null => {
    let placeholders = 0;
    let multiple = false;
    let ended = false;
    let quote: string | null = null;
    for (let i = 0; i < sql.length; i++) {
        const c = sql[i]!;
        if (quote) {
            if (c === '?') return null;
            if (quote === "'" && c === '\\') {
                i++;
            } else if (c === quote) {
                if (sql[i + 1] === quote) i++;
                else quote = null;
            }
            continue;
        }
        if (/\s/u.test(c)) continue;
        if (c === ';') {
            ended = true;
            continue;
        }
        if (ended) multiple = true;
        if (c === "'" || c === '`') quote = c;
        else if (c === '"' || c === '#') return null;
        else if (c === '-' && sql[i + 1] === '-') return null;
        else if (c === '/' && sql[i + 1] === '*') return null;
        else if (c === '?') {
            if (sql[i + 1] === '?') return null;
            placeholders++;
        }
    }
    return quote ? null : { placeholders, multiple };
};

/**
 * Whether every entry qualifies for a single-round-trip batch. An entry holding
 * several statements is refused outright: its results would shift every result
 * after it.
 */
export const fitsTextBatch = (entries: BatchEntry[]): boolean => {
    let fits = true;
    for (const { statement, values } of entries) {
        const shape = scanTextBatchEntry(statement);
        if (shape?.multiple) {
            throw new Error(
                'batchWrite with singleRoundTrip takes one statement per entry',
            );
        }
        if (
            !shape ||
            !/^\s*(INSERT|UPDATE|DELETE)\b/iu.test(statement) ||
            shape.placeholders !== values.length ||
            values.some((value) => value === undefined)
        ) {
            fits = false;
        }
    }
    return fits;
};
