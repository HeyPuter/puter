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

import { MAX_COUNTED_FIELDS } from './libraryClient.js';

/**
 * Counts what a search finds: the total on its own, then the values to filter
 * by. What the server left out as too slow is asked for once more, by itself.
 * Starting again drops whatever is still on its way.
 *
 * @param {Object} opts
 * @param {(params: Object, options: { isWanted: () => boolean }) => Promise<Object|null>} opts.count
 * @param {(total: number|null) => void} opts.onTotal - Null when it couldn't be counted
 * @param {(fields: { name: string, type: string, values?: { value: string, count: number }[] }[]) => void} opts.onFields
 * @param {(names: string[], error: Object|null) => void} opts.onUncounted - `error` when there was no answer at all
 */
export const createCountsLoader = ({ count, onTotal, onFields, onUncounted }) => {
    let run = 0;

    const countTotal = async (params, isWanted) => {
        let total = null;
        try {
            total = (await count({ ...params, fields: [] }, { isWanted }))?.total ?? null;
        } catch { /* not known, then */ }
        if ( isWanted() ) onTotal(total);
    };

    const countFields = async (params, expected, isWanted) => {
        const waiting = new Set(expected);
        const ask = async (fields) => {
            const answer = await count({ ...params, ...(fields ? { fields } : {}) }, { isWanted });
            if ( ! isWanted() ) return;
            for ( const { name } of answer.fields ) waiting.delete(name);
            onFields(answer.fields);
        };
        let error = null;
        try {
            await ask();
            const missing = [...waiting];
            for ( let at = 0; at < missing.length && isWanted(); at += MAX_COUNTED_FIELDS ) {
                await ask(missing.slice(at, at + MAX_COUNTED_FIELDS));
            }
        } catch ( err ) {
            error = err ?? {};
        }
        if ( isWanted() ) onUncounted([...waiting], error);
    };

    return {
        /**
         * @param {Object} params
         * @param {{ total: boolean, fields: string[]|null }} wanted - `fields`: those that need an answer, besides the
         *   ones worth filtering by; null for no fields at all
         */
        async start (params, { total, fields }) {
            const current = ++run;
            const isWanted = () => current === run;
            await Promise.all([
                total ? countTotal(params, isWanted) : null,
                fields ? countFields(params, fields, isWanted) : null,
            ]);
        },
        stop () {
            run++;
        },
    };
};
