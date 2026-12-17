import { listRoute } from './lib/listRoute.js';
import { requireSegment } from './lib/req.js';

/** @typedef {import('./types.js').TeamPolicyLayer} TeamPolicyLayer */
/** @typedef {import('./types.js').TeamPolicyPage} TeamPolicyPage */
/** @typedef {Omit<import('../../lib/types.js').ListPaginationOptions, 'offset'>} TeamListOptions */

/**
 * @overload
 * @param {string} uid
 * @param {import('../../lib/types.js').ListStreamOptions} options
 * @returns {AsyncIterableIterator<TeamPolicyPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {TeamListOptions & ({ cursor: string | null } | { includeTotal: true })} options
 * @returns {Promise<TeamPolicyPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {{ limit?: number }} [options]
 * @returns {Promise<TeamPolicyLayer[]>}
 */
/**
 * Returns the settings a team made for everyone, for a role, and for single
 * accounts. The team's owner and admins only.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {TeamListOptions | import('../../lib/types.js').ListStreamOptions} [options]
 * @returns {Promise<TeamPolicyLayer[]> | Promise<TeamPolicyPage> | AsyncIterableIterator<TeamPolicyPage>}
 */
export function listPolicies (uid, options) {
    const segment = requireSegment(uid, 'uid');
    return /** @type {Promise<TeamPolicyLayer[]>} */ (
        listRoute(this.puter, `/teams/${segment}/policies`, options, 'listPolicies')
    );
}
