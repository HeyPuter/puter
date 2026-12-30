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
const MAX_ITEMS_PER_CHANGE = 500;
/** Fields one request counts the values of. */
export const MAX_COUNTED_FIELDS = 10;
/** Searches, and counts, that one account gets at a time; the next are refused. */
const SEARCHES_AT_ONCE = 2;
const COUNTS_AT_ONCE = 2;

/**
 * Whether this deployment offers a part of the file library.
 *
 * @param {'metadata'|'versions'|'publicLinks'} part
 * @returns {boolean}
 */
export const libraryEnabled = (part) => window.gui_params?.file_library?.[part] === true;

/**
 * Lets requests out in order, at most `atOnce` at a time. One that isn't wanted
 * any more by its turn is not sent.
 *
 * @param {number} atOnce
 * @returns {<T>(send: () => Promise<T>, isWanted: () => boolean) => Promise<T|null>} Null for one not sent
 */
const createQueue = (atOnce) => {
    let open = 0;
    const waiting = [];
    return async (send, isWanted) => {
        if ( open >= atOnce ) await new Promise(resolve => waiting.push(resolve));
        else open++;
        try {
            return isWanted() ? await send() : null;
        } finally {
            // The next one takes this one's place.
            if ( waiting.length > 0 ) waiting.shift()();
            else open--;
        }
    };
};

const countInTurn = createQueue(COUNTS_AT_ONCE);
/** For every `puter.fs.search`. */
export const searchInTurn = createQueue(SEARCHES_AT_ONCE);

/**
 * How many files a search finds, and which values their fields have. Waits its
 * turn, as counting can take the server seconds.
 *
 * @param {Object} params - Options of `puter.fs.searchCounts`
 * @param {{ isWanted?: () => boolean }} [options] - Asked again once it is its turn
 * @returns {Promise<{ total?: number, fields: { name: string, type: string, values?: { value: string, count: number }[] }[] }|null>}
 *   Null when it wasn't wanted any more
 */
export const countMatches = (params, { isWanted = () => true } = {}) =>
    countInTurn(() => puter.fs.searchCounts(params), isWanted);

/** How long a change waits for earlier ones: a request can hang for minutes. */
export const MAX_TURN_MS = 10_000;
/** The last change under way to a file's details, by its uid. */
const changing = new Map();

/**
 * Sends a change to the details of files once the earlier ones to them have
 * been answered, so that an older one can't land last. Wherever they come from:
 * a dialog may have been closed since.
 *
 * @template T
 * @param {string[]} uids
 * @param {(isInTurn: (uid: string) => boolean) => Promise<T>} send - `isInTurn` is false
 *   once a later change to the file may have stopped waiting for this one
 * @returns {Promise<T>}
 */
export const changeInTurn = async (uids, send) => {
    const enteredAt = Date.now();
    const isInTurn = uid => changing.get(uid) === turn || Date.now() - enteredAt < MAX_TURN_MS;
    const earlier = uids.map(uid => changing.get(uid)).filter(Boolean);
    const turn = (earlier.length === 0 ? Promise.resolve() : Promise.race([
        Promise.allSettled(earlier),
        new Promise(resolve => setTimeout(resolve, MAX_TURN_MS)),
    ])).then(() => send(isInTurn));
    for ( const uid of uids ) changing.set(uid, turn);
    try {
        return await turn;
    } finally {
        for ( const uid of uids ) {
            if ( changing.get(uid) === turn ) changing.delete(uid);
        }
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
    const send = async (uids, isInTurn) => {
        try {
            const results = await puter.fs.setMetadata({ uids, changes });
            for ( const result of results ) {
                if ( result.error ) failed.push({ uid: result.uid, error: result.error });
                else done++;
            }
        } catch ( err ) {
            // Of files with a lot of details, one request takes fewer.
            if ( err?.code === 'metadata_too_large' && uids.length > 1 ) {
                const half = Math.ceil(uids.length / 2);
                for ( const part of [uids.slice(0, half), uids.slice(half)] ) {
                    const late = new Set(part.filter(uid => ! isInTurn(uid)));
                    unknown.push(...late);
                    if ( late.size < part.length ) await send(part.filter(uid => ! late.has(uid)), isInTurn);
                }
                return;
            }
            if ( isRefusal(err) ) failed.push(...uids.map(uid => ({ uid, error: err })));
            else unknown.push(...uids);
        }
        onProgress?.(done + failed.length + unknown.length);
    };
    for ( let at = 0; at < items.length; at += MAX_ITEMS_PER_CHANGE ) {
        const uids = items.slice(at, at + MAX_ITEMS_PER_CHANGE).map(({ uid }) => uid);
        await changeInTurn(uids, isInTurn => send(uids, isInTurn));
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

/** Answers by uid, the last ones, until the account's own setting changes. */
const versionsKept = new Map();
const MOST_ANSWERS_KEPT = 500;

/**
 * Whether a file's contents are kept as a version when they are replaced,
 * which depends on its owner and where it is stored.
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

const versionSettings = async (init) => {
    const response = await fetch(`${window.api_origin}/fs/versions/settings`, {
        ...init,
        headers: {
            'Authorization': `Bearer ${window.auth_token}`,
            ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        },
    });
    if ( ! response.ok ) throw { status: response.status };
    return await response.json();
};

/**
 * How many earlier versions of each file the account keeps, and may keep: null
 * for all. `keptUntil` is set while there are more, in seconds.
 *
 * @returns {Promise<{ keep: number|null, maxKeep: number|null, keptUntil?: number }>}
 */
export const getVersionSettings = () => versionSettings();

/**
 * @param {number|null} keep - 0 for none, null for all
 * @returns {ReturnType<typeof getVersionSettings>}
 */
export const setVersionsKept = async (keep) => {
    try {
        return await versionSettings({ method: 'POST', body: JSON.stringify({ keep }) });
    } finally {
        versionsKept.clear();
    }
};
