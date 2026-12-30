import { listRoute } from './lib/listRoute.js';
import { requireSegment } from './lib/req.js';
import { mapListResult, toMember } from './lib/shapes.js';

/** @typedef {import('./types.js').TeamMember} TeamMember */
/** @typedef {import('../../lib/types.js').ListPage<TeamMember>} TeamMemberPage */

/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamStreamOptions & { search?: string }} options
 * @returns {AsyncIterableIterator<TeamMemberPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamListOptions & { search?: string }} [options]
 * @returns {Promise<TeamMemberPage>}
 */
/**
 * Returns a page of a team's accounts, with their role and state. The team's
 * owner and admins only, and an app Puter allows to manage teams acting for
 * one of them once the owner turns `appsManageEnabled` on. Other members and
 * apps list colleagues with `listDirectory()`. `search` keeps the usernames
 * that contain it, and in the person's own session names and emails too.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {(import('./types.js').TeamListOptions | import('./types.js').TeamStreamOptions) & { search?: string }} [options]
 * @returns {Promise<TeamMemberPage> | AsyncIterableIterator<TeamMemberPage>}
 */
export function listMembers (uid, options) {
    const segment = requireSegment(uid, 'uid');
    return /** @type {Promise<TeamMemberPage>} */ (
        mapListResult(listRoute(this.puter, `/teams/${segment}/members`, options, 'listMembers'), toMember)
    );
}
