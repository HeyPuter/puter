import { PuterJSError } from '../../lib/PuterJSError.js';
import { listRoute } from './lib/listRoute.js';
import { requireSegment } from './lib/req.js';
import { mapListResult, toAppGrant } from './lib/shapes.js';

/** @typedef {import('../../lib/types.js').ListPage<import('./types.js').TeamAppGrant>} TeamAppGrantPage */

/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamStreamOptions & { all?: boolean }} options
 * @returns {AsyncIterableIterator<TeamAppGrantPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamListOptions & { all?: boolean }} [options]
 * @returns {Promise<TeamAppGrantPage>}
 */
/**
 * Returns the apps the caller allowed to manage a team's members, for the
 * team's owner or an admin in their own session. With `all: true` the owner
 * gets every manager's grants, paged, each with `userUuid` and `username`;
 * anyone else gets `not_the_team_owner`. Without it the answer is one page.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {(import('./types.js').TeamListOptions | import('./types.js').TeamStreamOptions) & { all?: boolean }} [options]
 * @returns {Promise<TeamAppGrantPage> | AsyncIterableIterator<TeamAppGrantPage>}
 */
export function listAppGrants (uid, options) {
    const segment = requireSegment(uid, 'uid');
    const all = options?.all;
    if ( all !== undefined && typeof all !== 'boolean' ) {
        throw new PuterJSError('`all` must be true or false', 'invalid_request');
    }
    return /** @type {Promise<TeamAppGrantPage>} */ (mapListResult(
        listRoute(this.puter, `/teams/${segment}/app-grants`, options, 'listAppGrants', all ? { all: true } : {}),
        toAppGrant,
    ));
}
