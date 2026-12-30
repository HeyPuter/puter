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

import { createQueue } from './libraryClient.js';

/** The most one request answers. */
const MOST_AT_ONCE = 200;
/** Searches one account gets at a time; the next are refused. */
const SEARCHES_AT_ONCE = 2;

const IDLE = { loading: false, searching: false, paused: false, indexing: false, sharesOmitted: false, more: false, error: null };

/**
 * Loads search results a page at a time. Starting another search drops the
 * one before it, whatever is still on its way. A page can come back empty with
 * more to look through: that goes on by itself until something turns up.
 *
 * @param {Object} opts
 * @param {(params: Object) => Promise<{ items: Object[], cursor?: string, indexing?: boolean, sharesOmitted?: boolean }>} opts.search
 * @param {(item: Object) => boolean} [opts.accepts] - Items to show
 * @param {(items: Object[], page: { first: boolean, isCurrent: () => boolean }) => Promise<void>|void} opts.onItems
 * @param {(state: { loading: boolean, searching: boolean, paused: boolean, indexing: boolean, sharesOmitted: boolean, more: boolean, error: Object|null }) => void} opts.onState - `searching`
 *   while pages come back empty, `paused` once that was stopped
 * @param {number} [opts.pageSize]
 */
export const createResultsLoader = ({ search, accepts = () => true, onItems, onState, pageSize = 50 }) => {
    let run = 0;
    let params = null;
    let cursor = null;
    let started = false;
    /** Items were found and are being shown. */
    let showing = false;
    let seen = new Set();
    /** Results that aren't shown yet, and how many there have to be for that. */
    let found = [];
    let wanted = 1;
    let state = IDLE;
    const inTurn = createQueue(SEARCHES_AT_ONCE);

    const update = (changes) => {
        state = { ...state, ...changes };
        onState(state);
    };

    const loadPages = async () => {
        const current = run;
        const isCurrent = () => current === run;
        showing = false;
        // After a stop it goes on looking, not to a page that is there.
        update({ loading: true, searching: state.paused, paused: false, error: null });
        try {
            for ( ;; ) {
                const page = await inTurn(() => search({
                    ...params,
                    limit: Math.min(MOST_AT_ONCE, Math.max(pageSize, wanted - found.length)),
                    ...(cursor ? { cursor } : {}),
                }), isCurrent);
                if ( ! isCurrent() ) return;
                // Files can move between pages while more are being loaded.
                const items = page.items.filter(item => ! seen.has(item.uid) && accepts(item));
                for ( const item of items ) seen.add(item.uid);
                const missing = { indexing: !! page.indexing, sharesOmitted: !! page.sharesOmitted };
                // A cursor that doesn't move would never end.
                const next = page.cursor && page.cursor !== cursor ? page.cursor : null;
                cursor = next;
                found.push(...items);
                if ( found.length >= wanted || ! next || (found.length > 0 && items.length === 0) ) {
                    const first = ! started;
                    started = true;
                    showing = true;
                    wanted = 1;
                    await onItems(found.splice(0), { first, isCurrent });
                    if ( isCurrent() ) update({ loading: false, searching: false, ...missing, more: !! next });
                    return;
                }
                // Nothing yet, but there is more to look through.
                if ( found.length === 0 ) update({ searching: true, ...missing });
            }
        } catch ( error ) {
            if ( isCurrent() ) update({ loading: false, searching: false, error: error ?? {} });
        }
    };

    return {
        /**
         * Starts a new search.
         *
         * @param {Object} nextParams
         * @param {{ atLeast?: number }} [options] - Results to wait for before any are shown, if there are as many
         */
        start (nextParams, { atLeast = 1 } = {}) {
            run++;
            params = nextParams;
            cursor = null;
            started = false;
            seen = new Set();
            found = [];
            wanted = Math.max(1, atLeast);
            state = IDLE;
            return loadPages();
        },
        /** Loads the next page, or tries the one that failed again. */
        async more () {
            if ( ! params || state.loading || (! state.more && ! state.error) ) return;
            await loadPages();
        },
        /** Stops looking through more; `more()` goes on from there. */
        pause () {
            if ( ! state.loading || showing ) return;
            run++;
            update({ loading: false, searching: false, paused: true, more: true });
        },
        /** Takes a search that has found nothing yet as done: it is known that nothing matches. */
        async finish () {
            if ( started || ! (state.searching || state.paused) ) return;
            const current = ++run;
            const isCurrent = () => current === run;
            started = true;
            await onItems([], { first: true, isCurrent });
            if ( isCurrent() ) update({ ...IDLE, indexing: state.indexing, sharesOmitted: state.sharesOmitted });
        },
        /** Drops the search and anything still on its way. */
        stop () {
            run++;
            params = null;
            state = IDLE;
        },
        get state () {
            return state;
        },
    };
};
