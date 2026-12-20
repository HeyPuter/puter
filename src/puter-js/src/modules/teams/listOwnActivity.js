import { listRoute } from './lib/listRoute.js';
import { requireSegment } from './lib/req.js';

/** @typedef {import('./types.js').TeamOwnActivityRecord} TeamOwnActivityRecord */
/** @typedef {import('../../lib/types.js').ListPage<TeamOwnActivityRecord>} TeamActivityPage */

/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamStreamOptions} options
 * @returns {AsyncIterableIterator<TeamActivityPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamListOptions} [options]
 * @returns {Promise<TeamActivityPage>}
 */
/**
 * Returns the caller's own records in a team's activity log, newest first:
 * what they did and what was done to their account, in the `team` and `auth`
 * categories, without `ref` and `held`. Any member may call it.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {import('./types.js').TeamListOptions | import('./types.js').TeamStreamOptions} [options]
 * @returns {Promise<TeamActivityPage> | AsyncIterableIterator<TeamActivityPage>}
 */
export function listOwnActivity (uid, options) {
    const segment = requireSegment(uid, 'uid');
    return /** @type {Promise<TeamActivityPage>} */ (
        listRoute(this.puter, `/teams/${segment}/activity/me`, options, 'listOwnActivity')
    );
}
