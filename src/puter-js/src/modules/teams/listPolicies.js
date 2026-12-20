import { listRoute } from './lib/listRoute.js';
import { requireSegment } from './lib/req.js';

/** @typedef {import('./types.js').TeamPolicyPage} TeamPolicyPage */

/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamStreamOptions} options
 * @returns {AsyncIterableIterator<TeamPolicyPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamListOptions} [options]
 * @returns {Promise<TeamPolicyPage>}
 */
/**
 * Returns a page of the settings a team made for everyone, for a role, and
 * for single accounts, with the apps they name. The team's owner and admins
 * only.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {import('./types.js').TeamListOptions | import('./types.js').TeamStreamOptions} [options]
 * @returns {Promise<TeamPolicyPage> | AsyncIterableIterator<TeamPolicyPage>}
 */
export function listPolicies (uid, options) {
    const segment = requireSegment(uid, 'uid');
    return /** @type {Promise<TeamPolicyPage>} */ (
        listRoute(this.puter, `/teams/${segment}/policies`, options, 'listPolicies')
    );
}
