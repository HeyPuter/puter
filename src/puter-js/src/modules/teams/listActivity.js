import { PuterJSError } from '../../lib/PuterJSError.js';
import { checkActivityFilter } from './lib/activityFilter.js';
import { listRoute } from './lib/listRoute.js';
import { requireSegment } from './lib/req.js';

/** @typedef {import('./types.js').TeamActivityRecord} TeamActivityRecord */
/** @typedef {import('../../lib/types.js').ListPage<TeamActivityRecord>} TeamActivityPage */
/** @typedef {import('./types.js').TeamActivityFilter & { held?: boolean }} TeamActivityListFilter */

/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamStreamOptions & TeamActivityListFilter} options
 * @returns {AsyncIterableIterator<TeamActivityPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamListOptions & TeamActivityListFilter} [options]
 * @returns {Promise<TeamActivityPage>}
 */
/**
 * Returns a page of a team's activity log, newest first. The team's owner and
 * admins only, and still readable after the team is deleted. Narrow it with
 * the fields of `TeamActivityFilter`; `held` keeps only records on hold
 * (`true`) or not on hold (`false`).
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {(import('./types.js').TeamListOptions & { stream?: boolean }) & TeamActivityListFilter} [options]
 * @returns {Promise<TeamActivityPage> | AsyncIterableIterator<TeamActivityPage>}
 */
export function listActivity (uid, options) {
    const segment = requireSegment(uid, 'uid');
    const { limit, offset, cursor, includeTotal, stream, held, ...filter } = /** @type {Record<string, unknown>} */ (options ?? {});
    if ( held !== undefined && typeof held !== 'boolean' ) {
        throw new PuterJSError('`held` must be true or false', 'invalid_request');
    }
    const query = { ...checkActivityFilter(filter), ...(held === undefined ? {} : { held }) };
    const paging = /** @type {import('./types.js').TeamListOptions} */ ({ limit, offset, cursor, includeTotal, stream });
    return /** @type {Promise<TeamActivityPage>} */ (
        listRoute(this.puter, `/teams/${segment}/activity`, paging, 'listActivity', query)
    );
}
