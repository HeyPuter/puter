import { PuterJSError } from '../../lib/PuterJSError.js';
import { listRoute } from './lib/listRoute.js';
import { req, requireSegment } from './lib/req.js';
import { mapListResult, toDirectoryEntry } from './lib/shapes.js';

/** @typedef {import('./types.js').TeamDirectoryEntry} TeamDirectoryEntry */
/** @typedef {import('./types.js').TeamDirectoryPage} TeamDirectoryPage */
/** @typedef {import('./types.js').TeamDirectoryUnchanged} TeamDirectoryUnchanged */
/** @typedef {Omit<import('../../lib/types.js').ListPaginationOptions, 'offset'>} TeamListOptions */

/**
 * @overload
 * @param {string} uid
 * @param {import('../../lib/types.js').ListStreamOptions} options
 * @returns {AsyncIterableIterator<TeamDirectoryPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {TeamListOptions & { ifVersion: number }} options
 * @returns {Promise<TeamDirectoryPage | TeamDirectoryUnchanged>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {TeamListOptions & ({ cursor: string | null } | { includeTotal: true })} options
 * @returns {Promise<TeamDirectoryPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {{ limit?: number }} [options]
 * @returns {Promise<TeamDirectoryEntry[]>}
 */
/**
 * The colleagues a member may be offered alongside — for suggesting invitees
 * and the like. Like `list()` and `listMembers()`, an app acting for the
 * member may call this once the team has opted in.
 *
 * It rejects with `team_not_found` unless the team has turned its
 * directory on, which it has not by default. Suspended accounts and ones that
 * never took up their credential are left out.
 *
 * The membership tested is always the *person's*, so an app installed by a
 * member of one team can never read another's.
 *
 * Every page carries the directory's `version`. With `ifVersion`, the call
 * resolves to `{ unchanged: true, version }` while the directory is still at
 * that version, and to a page otherwise.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {(TeamListOptions & { ifVersion?: number }) | import('../../lib/types.js').ListStreamOptions} [options]
 * @returns {Promise<TeamDirectoryEntry[]> | Promise<TeamDirectoryPage> | Promise<TeamDirectoryPage | TeamDirectoryUnchanged> | AsyncIterableIterator<TeamDirectoryPage>}
 */
export function listDirectory (uid, options) {
    const segment = requireSegment(uid, 'uid');
    const route = `/teams/${segment}/directory`;
    const ifVersion = /** @type {{ ifVersion?: unknown } | undefined} */ (options)?.ifVersion;
    if ( ifVersion === undefined ) {
        return /** @type {Promise<TeamDirectoryEntry[]>} */ (
            mapListResult(listRoute(this.puter, route, options, 'listDirectory'), toDirectoryEntry)
        );
    }

    if ( typeof ifVersion !== 'number' || ! Number.isSafeInteger(ifVersion) || ifVersion < 0 ) {
        throw new PuterJSError('`ifVersion` must be a non-negative integer', 'invalid_request');
    }
    const { limit, cursor, includeTotal, stream, offset } =
        /** @type {TeamListOptions & { stream?: boolean, offset?: number }} */ (options);
    if ( stream !== undefined || offset !== undefined ) {
        throw new PuterJSError('`ifVersion` can\'t be combined with `stream` or `offset`', 'invalid_request');
    }
    return (async () => {
        const page = /** @type {Record<string, unknown>} */ (await req(this.puter, 'GET', route, {
            query: { limit, cursor, includeTotal, ifVersion },
            operation: 'listDirectory',
        }));
        if ( page?.unchanged === true ) {
            return { unchanged: /** @type {const} */ (true), version: /** @type {number} */ (page.version) };
        }
        const items = /** @type {Record<string, unknown>[]} */ (page?.items ?? []);
        return /** @type {TeamDirectoryPage} */ ({ ...page, items: items.map(toDirectoryEntry) });
    })();
}
