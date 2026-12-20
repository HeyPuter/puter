import { req, requireSegment } from './lib/req.js';
import { toMember } from './lib/shapes.js';

/**
 * @overload
 * @param {string} uid
 * @param {string} userUuid
 * @returns {Promise<import('./types.js').TeamMember>}
 */
/**
 * Returns one account of a team. The team's owner and admins only, and an
 * app Puter allows to manage teams acting for one of them. Rejects with
 * `not_a_team_member` when the account isn't in the team.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} userUuid
 * @returns {Promise<import('./types.js').TeamMember>}
 */
export async function getMember (uid, userUuid) {
    const teamSegment = requireSegment(uid, 'uid');
    const userSegment = requireSegment(userUuid, 'userUuid');
    return toMember(/** @type {Record<string, unknown>} */ (
        await req(this.puter, 'GET', `/teams/${teamSegment}/members/${userSegment}`, { operation: 'getMember' })
    ));
}
