import { PuterJSError } from '../../lib/PuterJSError.js';
import { checkActivityFilter } from './lib/activityFilter.js';
import { listRoute } from './lib/listRoute.js';
import { requireSegment } from './lib/req.js';

/** @typedef {import('./types.js').TeamActivityRecord} TeamActivityRecord */
/** @typedef {import('../../lib/types.js').ListPage<TeamActivityRecord>} TeamActivityPage */
/** @typedef {Omit<import('../../lib/types.js').ListPaginationOptions, 'offset'> & import('./types.js').TeamActivityFilter & { held?: boolean }} TeamActivityListOptions */

/**
 * @overload
 * @param {string} uid
 * @param {Omit<import('../../lib/types.js').ListStreamOptions, 'offset'> & import('./types.js').TeamActivityFilter & { held?: boolean }} options
 * @returns {AsyncIterableIterator<TeamActivityPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {TeamActivityListOptions & ({ cursor: string | null } | { includeTotal: true })} options
 * @returns {Promise<TeamActivityPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamActivityFilter & { limit?: number, held?: boolean }} [options]
 * @returns {Promise<TeamActivityRecord[]>}
 */
/**
 * Returns a team's activity log, newest first. The team's owner and admins
 * only, and still readable after the team is deleted. Narrow it with the
 * fields of `TeamActivityFilter`; `held` keeps only records on hold (`true`)
 * or not on hold (`false`).
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {TeamActivityListOptions | (import('../../lib/types.js').ListStreamOptions & import('./types.js').TeamActivityFilter & { held?: boolean })} [options]
 * @returns {Promise<TeamActivityRecord[]> | Promise<TeamActivityPage> | AsyncIterableIterator<TeamActivityPage>}
 */
export function listActivityLog (uid, options) {
    const segment = requireSegment(uid, 'uid');
    const { limit, offset, cursor, includeTotal, stream, held, ...filter } = /** @type {Record<string, unknown>} */ (options ?? {});
    if ( held !== undefined && typeof held !== 'boolean' ) {
        throw new PuterJSError('`held` must be true or false', 'invalid_request');
    }
    const query = { ...checkActivityFilter(filter), ...(held === undefined ? {} : { held }) };
    const paging = { limit, offset, includeTotal, stream, ...(Object.prototype.hasOwnProperty.call(options ?? {}, 'cursor') ? { cursor } : {}) };
    return /** @type {Promise<TeamActivityRecord[]>} */ (
        listRoute(this.puter, `/teams/${segment}/audit/log`, /** @type {never} */ (paging), 'listActivityLog', query)
    );
}
