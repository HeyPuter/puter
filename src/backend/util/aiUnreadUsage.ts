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

import { BoundedTtlMap } from './boundedTtlMap.js';

/**
 * `${provider}\u0000${fieldPath}` pairs already warned about. Vendors name the
 * fields, an open set behind aggregators, so past 1,000 pairs the least
 * recently seen is forgotten and can warn once more.
 */
export const UNREAD_WARNINGS_REMEMBERED = 1000;
const warnedUnread = new BoundedTtlMap<string, true>({
    maxEntries: UNREAD_WARNINGS_REMEMBERED,
});

/** Depth, entries visited and warnings per call: vendor usage is shallow. */
const MAX_DEPTH = 6;
const MAX_VISITS = 1000;
const MAX_ARRAY_ITEMS = 32;
const MAX_WARNINGS = 20;

/**
 * Warns, once per process for each provider (the metering key's prefix) and
 * field path, that a vendor's raw usage carries a count its metering doesn't
 * read: usage the catalog has no rate for yet. `read` holds dotted paths, with
 * `[]` for an array's elements (`iterations[].input_tokens`); a listed path
 * covers everything under it. The walk is iterative, bounded and guarded, so no
 * payload can throw or flood the log.
 */
export const warnUnreadUsageFields = (
    meteringKey: string,
    usage: unknown,
    read: ReadonlySet<string>,
): void => {
    try {
        const provider = meteringKey.split(':', 1)[0];
        const isObject = (value: unknown): value is object =>
            typeof value === 'object' && value !== null;
        const childLevel = (value: unknown, path: string) => {
            if (Array.isArray(value)) {
                const items = value.slice(0, MAX_ARRAY_ITEMS).filter(isObject);
                return {
                    entries: items
                        .map((item): [string, unknown] => ['[]', item])
                        .values(),
                    prefix: path,
                };
            }
            return isObject(value)
                ? {
                      entries: Object.entries(value).values(),
                      prefix: `${path}.`,
                  }
                : undefined;
        };
        if (!isObject(usage) || Array.isArray(usage)) return;
        // One entry iterator per level, so fields come out in the vendor's order.
        const levels = [
            { entries: Object.entries(usage).values(), prefix: '' },
        ];
        let visits = 0;
        let warnings = 0;
        for (let level = levels.at(-1); level; level = levels.at(-1)) {
            const next = level.entries.next();
            if (next.done) {
                levels.pop();
                continue;
            }
            if (++visits > MAX_VISITS) return;
            const [key, value] = next.value;
            const path = level.prefix + key;
            if (read.has(path)) continue;
            if (typeof value === 'number') {
                if (!Number.isFinite(value) || value === 0) continue;
                const pair = `${provider}\u0000${path}`;
                if (!warnedUnread.shouldEmit(pair)) continue;
                console.warn(
                    `[ai-chat] usage field ${path} on ${meteringKey} is not read by metering`,
                );
                if (++warnings >= MAX_WARNINGS) return;
                continue;
            }
            const child =
                levels.length < MAX_DEPTH ? childLevel(value, path) : undefined;
            if (child) levels.push(child);
        }
    } catch {
        // A diagnostic: it never fails a completion whose usage is recorded.
    }
};
