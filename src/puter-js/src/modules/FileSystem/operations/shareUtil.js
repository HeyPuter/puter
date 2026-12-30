// Shared helpers for the sharing operations.

import path from 'path-browserify';
import getAbsolutePathForApp from '../utils/getAbsolutePathForApp.js';

/** @typedef {import('../types.js').Share} Share */
/** @typedef {import('../types.js').ShareRecipient} ShareRecipient */

/**
 * Normalizes recipients into the wire form. A bare string is read as an email
 * when it contains `@`, and as a username otherwise. Teams and "anyone with
 * the link" have no string form: those spellings already mean a person.
 *
 * @param {unknown} value
 * @returns {Array<{ email?: string, username?: string, team?: string, teamHandle?: string, anyone?: true, requireAccount?: boolean }>}
 */
export const toShareRecipients = (value) => {
    const list = Array.isArray(value) ? value : [value];
    return list
        .filter((entry) => entry !== undefined && entry !== null)
        .map((entry) => {
            if ( typeof entry === 'string' ) {
                const trimmed = entry.trim();
                return trimmed.includes('@')
                    ? { email: trimmed }
                    : { username: trimmed };
            }
            const record = /** @type {Record<string, unknown>} */ (entry);
            // Object form only: a bare-string spelling would reinterpret
            // strings that already mean something. The literal `true`, so a
            // truthy stray field can't open an item to everyone.
            if ( record.anyone === true ) {
                return {
                    anyone: true,
                    ...(typeof record.requireAccount === 'boolean'
                        ? { requireAccount: record.requireAccount }
                        : {}),
                };
            }
            return {
                ...(record.email ? { email: String(record.email) } : {}),
                ...(record.username ? { username: String(record.username) } : {}),
                ...(record.team ? { team: String(record.team) } : {}),
                ...(record.teamHandle
                    ? { teamHandle: String(record.teamHandle) }
                    : {}),
            };
        });
};

/**
 * Collects whichever of `path`, `paths` or `uid` the caller supplied into the
 * wire form. Paths are made absolute; UIDs are passed through.
 *
 * @param {Record<string, unknown>} options
 * @param {(path: string) => string} [resolvePath]
 * @returns {Array<{ path?: string, uid?: string }>}
 */
export const toShareItems = (options, resolvePath = getAbsolutePathForApp) => {
    if ( options.uid !== undefined ) {
        const uids = Array.isArray(options.uid) ? options.uid : [options.uid];
        return uids.map((uid) => ({ uid: String(uid) }));
    }
    const raw = options.paths !== undefined ? options.paths : options.path;
    const paths = Array.isArray(raw) ? raw : [raw];
    return paths
        .filter((path) => path !== undefined && path !== null)
        .map((path) => ({ path: resolvePath(String(path)) }));
};

/**
 * Turns one wire share into the shape the SDK publishes.
 *
 * @param {Record<string, unknown>} row
 * @returns {Share}
 */
export const toShare = (row) => ({
    uid: /** @type {string} */ (row.uid),
    mode: /** @type {Share['mode']} */ (row.mode),
    path: /** @type {string} */ (row.path),
    entryUid: /** @type {string} */ (row.uid_entry ?? row.entryUid),
    isDir: Boolean(row.is_dir ?? row.isDir),
    // A share listing has no fsentry behind it to stat, so the row carries
    // what a file browser needs to render the item. Absent elsewhere.
    name: /** @type {string | null} */ (row.name ?? null),
    type: /** @type {string | null} */ (row.type ?? null),
    thumbnail: /** @type {string | null} */ (row.thumbnail ?? null),
    owner: /** @type {string | null} */ (row.owner ?? null),
    issuer: /** @type {string | null} */ (row.issuer ?? null),
    holder: /** @type {string | null} */ (row.holder ?? null),
    // `holder` is null for a team share; this names who it reached.
    ...(row.holder_team || row.holderTeam
        ? {
            holderTeam: /** @type {{ uid: string, name: string | null, handle: string | null }} */ (
                row.holder_team ?? row.holderTeam
            ),
        }
        : {}),
    inheritedFrom: /** @type {string | null} */ (row.inherited_from ?? null),
    issuedByApp: /** @type {string | null} */ (row.issued_by_app ?? null),
    // No holder of any kind: every signed-in account with the link.
    ...(row.anyone === true ? { anyone: true } : {}),
    // Only a link that needs no account carries these.
    ...(row.requireAccount === undefined
        ? {}
        : {
            requireAccount: Boolean(row.requireAccount),
            expiresAt: /** @type {string | null} */ (row.expiresAt ?? null),
        }),
    ...(row.url ? { url: /** @type {string} */ (row.url) } : {}),
    // Only a link that adds files carries these.
    ...(row.received
        ? {
            title: /** @type {string | null} */ (row.title ?? null),
            maxFileSize: /** @type {number} */ (row.maxFileSize),
            maxFiles: /** @type {number} */ (row.maxFiles),
            maxTotalSize: /** @type {number} */ (row.maxTotalSize),
            received: /** @type {{ files: number, bytes: number }} */ (row.received),
            ...(row.pausedBecause
                ? { pausedBecause: /** @type {Share['pausedBecause']} */ (row.pausedBecause) }
                : {}),
        }
        : {}),
    ...(row.status === 'pending' || row.pending === true
        ? {
            pending: true,
            recipientEmail: /** @type {string | null} */ (
                row.recipient_email ?? row.recipientEmail ?? row.recipient ?? null
            ),
        }
        : {}),
    modified: /** @type {number} */ (row.modified ?? 0),
    size: /** @type {number | null} */ (row.size ?? null),
    // Only a share call reports this; a listing leaves it undefined.
    ...(row.is_new === undefined ? {} : { isNew: Boolean(row.is_new) }),
});

/**
 * Forget cached entries for items whose sharing just changed — `is_shared`
 * rides in the cached entry, and nothing else invalidates it. Items addressed
 * by uid have no key to drop, so those flush the cache instead.
 *
 * @param {Array<{ path?: string, uid?: string }>} items
 */
export const invalidateShareCache = (items) => {
    if ( ! puter?._cache ) return;
    for ( const item of items ) {
        if ( ! item.path ) {
            puter._cache.flushall();
            return;
        }
        puter._cache.del(puter.fsCacheKey('item', item.path));
        puter._cache.del(puter.fsCacheKey('readdir', path.dirname(item.path)));
    }
};
