import { listRoute } from './lib/listRoute.js';
import { requireSegment } from './lib/req.js';
import { mapListResult, toMember } from './lib/shapes.js';

/** @typedef {import('./types.js').TeamMember} TeamMember */
/** @typedef {import('../../lib/types.js').ListPage<TeamMember>} TeamMemberPage */
/** @typedef {Omit<import('../../lib/types.js').ListPaginationOptions, 'offset'> & { search?: string }} TeamListOptions */

/**
 * @overload
 * @param {string} uid
 * @param {import('../../lib/types.js').ListStreamOptions & { search?: string }} options
 * @returns {AsyncIterableIterator<TeamMemberPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {TeamListOptions & ({ cursor: string | null } | { includeTotal: true })} options
 * @returns {Promise<TeamMemberPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {{ limit?: number, search?: string }} [options]
 * @returns {Promise<TeamMember[]>}
 */
/**
 * Returns the accounts belonging to a team. Any member may call it. From an
 * app it needs the team's directory open (else `team_not_found`), lists
 * active accounts only, and never carries `uuid`, unless the app is one Puter
 * allows to manage teams, the team's owner turned `appsManageEnabled` on, and
 * the user is the owner or an admin: then it gets what their own session gets. The response carries no
 * email or usage, and only the team's owner and admins get `disabled`,
 * `passwordPending` and `twoFactor`. `search` keeps the usernames that contain it.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {TeamListOptions | (import('../../lib/types.js').ListStreamOptions & { search?: string })} [options]
 * @returns {Promise<TeamMember[]> | Promise<TeamMemberPage> | AsyncIterableIterator<TeamMemberPage>}
 */
export function listMembers (uid, options) {
    const segment = requireSegment(uid, 'uid');
    return /** @type {Promise<TeamMember[]>} */ (
        mapListResult(listRoute(this.puter, `/teams/${segment}/members`, options, 'listMembers'), toMember)
    );
}
