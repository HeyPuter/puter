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

// What takes more than one call to puter.js, or has none there.

import { isRefusal } from './errors.js';

/** Items one metadata request takes. */
export const MAX_ITEMS_PER_CHANGE = 500;
/** Fields one request counts the values of. */
export const MAX_COUNTED_FIELDS = 10;
/** Counts one account gets at a time; the next are refused. */
const COUNTS_AT_ONCE = 2;

/**
 * Whether this deployment offers a part of the file library.
 *
 * @param {'metadata'|'versions'|'publicLinks'} part
 * @returns {boolean}
 */
export const libraryEnabled = (part) => window.gui_params?.file_library?.[part] === true;

let counting = 0;
const waitingToCount = [];

/**
 * How many files a search finds, and which values their fields have. Waits its
 * turn, as counting can take the server seconds.
 *
 * @param {Object} params - Options of `puter.fs.searchCounts`
 * @param {{ isWanted?: () => boolean }} [options] - Asked again once it is its turn
 * @returns {Promise<{ total?: number, fields: { name: string, type: string, values?: { value: string, count: number }[] }[] }|null>}
 *   Null when it wasn't wanted any more
 */
export const countMatches = async (params, { isWanted = () => true } = {}) => {
    if ( counting >= COUNTS_AT_ONCE ) await new Promise(resolve => waitingToCount.push(resolve));
    else counting++;
    try {
        return isWanted() ? await puter.fs.searchCounts(params) : null;
    } finally {
        // The next one takes this one's place.
        if ( waitingToCount.length > 0 ) waitingToCount.shift()();
        else counting--;
    }
};

/**
 * Applies the same changes to any number of items. When a request fails the
 * rest still go out, and its own items are `unknown` unless it was refused.
 *
 * @param {{ uid: string }[]} items
 * @param {Object} changes
 * @param {{ onProgress?: (done: number) => void }} [options]
 * @returns {Promise<{ done: number, failed: { uid: string, error: { code?: string, message?: string } }[], unknown: string[] }>}
 */
export const setDetailsOnMany = async (items, changes, { onProgress } = {}) => {
    const failed = [];
    const unknown = [];
    let done = 0;
    for ( let at = 0; at < items.length; at += MAX_ITEMS_PER_CHANGE ) {
        const batch = items.slice(at, at + MAX_ITEMS_PER_CHANGE);
        try {
            const results = await puter.fs.setMetadata({ uids: batch.map(item => item.uid), changes });
            for ( const result of results ) {
                if ( result.error ) failed.push({ uid: result.uid, error: result.error });
                else done++;
            }
        } catch ( err ) {
            const uids = batch.map(({ uid }) => uid);
            if ( isRefusal(err) ) failed.push(...uids.map(uid => ({ uid, error: err })));
            else unknown.push(...uids);
        }
        onProgress?.(at + batch.length);
    }
    return { done, failed, unknown };
};

/**
 * An image's 1024 px preview, which puter.js has no method for.
 *
 * @returns {Promise<Blob>}
 */
export const loadPreview = async (uid, signal) => {
    const response = await fetch(`${window.api_origin}/fs/preview?${new URLSearchParams({ uid })}`, {
        headers: { 'Authorization': `Bearer ${window.auth_token}` },
        signal,
    });
    if ( ! response.ok ) throw { status: response.status };
    return await response.blob();
};

/**
 * A file's versions, refused with `versions_unavailable` when none are kept.
 *
 * @returns {Promise<{ items: Object[], cursor?: string }>}
 */
export const listVersions = async (uid, { cursor, limit = 50 } = {}) => {
    try {
        return await puter.fs.listVersions({ uid, limit, ...(cursor ? { cursor } : {}) });
    } catch ( err ) {
        // Its owner doesn't have versions, which comes to the same.
        throw err?.code === 'not_enabled' ? { code: 'versions_unavailable' } : err;
    }
};

/** Answers by uid, the last ones; where a file is stored doesn't change. */
const versionsKept = new Map();
const MOST_ANSWERS_KEPT = 500;

/**
 * Whether a file's contents are kept as a version when they are replaced,
 * which depends on where it is stored.
 *
 * @param {string} uid
 * @returns {Promise<boolean>}
 */
export const keepsVersions = async (uid) => {
    if ( ! versionsKept.has(uid) ) {
        let kept = true;
        try {
            await listVersions(uid, { limit: 1 });
        } catch ( err ) {
            if ( err?.code !== 'versions_unavailable' ) throw err;
            kept = false;
        }
        if ( versionsKept.size >= MOST_ANSWERS_KEPT ) versionsKept.delete(versionsKept.keys().next().value);
        versionsKept.set(uid, kept);
    }
    return versionsKept.get(uid);
};
