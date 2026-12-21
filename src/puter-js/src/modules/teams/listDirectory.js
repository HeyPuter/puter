import { PuterJSError } from '../../lib/PuterJSError.js';
import { listRoute } from './lib/listRoute.js';
import { requireSegment } from './lib/req.js';
import { mapListResult, toDirectoryEntry } from './lib/shapes.js';

/** @typedef {import('./types.js').TeamDirectoryEntry} TeamDirectoryEntry */
/** @typedef {import('./types.js').TeamDirectoryPage} TeamDirectoryPage */
/** @typedef {import('./types.js').TeamDirectoryUnchanged} TeamDirectoryUnchanged */

/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamStreamOptions} options
 * @returns {AsyncIterableIterator<TeamDirectoryPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamListOptions & { ifVersion: number }} options
 * @returns {Promise<TeamDirectoryPage | TeamDirectoryUnchanged>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamListOptions} [options]
 * @returns {Promise<TeamDirectoryPage>}
 */
/**
 * The colleagues a member may be offered alongside — for suggesting invitees
 * and the like. Like `list()`, an app acting for the
 * member may call this once the team has opted in.
 *
 * An app's call rejects with `team_directory_closed` unless the team has
 * turned its directory on, which it has not by default. Suspended accounts and ones that
 * never took up their credential are left out.
 *
 * The membership tested is always the *person's*, so an app installed by a
 * member of one team can never read another's.
 *
 * A page carries the directory's `version` (see `TeamDirectoryPage`). With
 * `ifVersion`, the call resolves to `{ unchanged: true, version }` while the
 * directory is still at that version, and to a page otherwise.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {(import('./types.js').TeamListOptions & { ifVersion?: number }) | import('./types.js').TeamStreamOptions} [options]
 * @returns {Promise<TeamDirectoryPage> | Promise<TeamDirectoryPage | TeamDirectoryUnchanged> | AsyncIterableIterator<TeamDirectoryPage>}
 */
export function listDirectory (uid, options) {
    const segment = requireSegment(uid, 'uid');
    const route = `/teams/${segment}/directory`;
    const ifVersion = /** @type {{ ifVersion?: unknown } | undefined} */ (options)?.ifVersion;
    if ( ifVersion === undefined ) {
        return /** @type {Promise<TeamDirectoryPage>} */ (
            mapListResult(listRoute(this.puter, route, options, 'listDirectory'), toDirectoryEntry)
        );
    }

    if ( typeof ifVersion !== 'number' || ! Number.isSafeInteger(ifVersion) || ifVersion < 0 ) {
        throw new PuterJSError('`ifVersion` must be a non-negative integer', 'invalid_request');
    }
    const opts = /** @type {import('./types.js').TeamListOptions & { stream?: boolean }} */ (options);
    if ( opts.stream !== undefined ) {
        throw new PuterJSError('`ifVersion` can\'t be combined with `stream`', 'invalid_request');
    }
    const result = /** @type {Promise<import('../../lib/types.js').ListPage<unknown>>} */ (
        listRoute(this.puter, route, opts, 'listDirectory', { ifVersion })
    );
    return (async () => {
        const page = /** @type {Record<string, unknown>} */ (await result);
        if ( page?.unchanged === true ) {
            return { unchanged: /** @type {const} */ (true), version: /** @type {number} */ (page.version) };
        }
        return /** @type {TeamDirectoryPage} */ (await mapListResult(Promise.resolve(/** @type {{ items: unknown[] }} */ (page)), toDirectoryEntry));
    })();
}
