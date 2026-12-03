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

import querystring from 'node:querystring';
import type { Request } from 'express';

// The HTTP request line bounds the input. Repeats past querystring's default
// key limit must still be seen by both the parser and the rejection checks.
const parseRawQuery = (raw: string) =>
    querystring.parse(raw, '&', '=', { maxKeys: 0 });

/**
 * The app's `query parser`: express's default parser minus repeated keys, so
 * every `req.query` value is a single string.
 */
export const parseQueryString = (
    raw: string | null | undefined,
): Record<string, string> => {
    const query = parseRawQuery(raw ?? '');
    for (const key of Object.keys(query)) {
        if (Array.isArray(query[key])) delete query[key];
    }
    return query as Record<string, string>;
};

const rawQuery = (req: Request): querystring.ParsedUrlQuery | null => {
    const url = req.originalUrl ?? req.url ?? '';
    const at = url.indexOf('?');
    return at === -1 ? null : parseRawQuery(url.slice(at + 1));
};

/** Whether the request's query string names `key` more than once. */
export const isQueryKeyRepeated = (req: Request, key: string): boolean =>
    Array.isArray(rawQuery(req)?.[key]);

/** Whether the request's query string names any key more than once. */
export const hasRepeatedQueryKey = (req: Request): boolean =>
    Object.values(rawQuery(req) ?? {}).some(Array.isArray);
