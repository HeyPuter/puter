import { req, requireSegment } from './lib/req.js';

/**
 * @overload
 * @param {string} uid
 * @param {string} userUuid
 * @returns {Promise<import('./types.js').ResolvedTeamPolicy>}
 */
/**
 * What one account may do, and which setting each value comes from. The team's
 * owner and admins only. An account reads its own from `puter.auth.getUser()`.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} userUuid
 * @returns {Promise<import('./types.js').ResolvedTeamPolicy>}
 */
export async function getMemberPolicy (uid, userUuid) {
    const teamSegment = requireSegment(uid, 'uid');
    const userSegment = requireSegment(userUuid, 'userUuid');
    return /** @type {import('./types.js').ResolvedTeamPolicy} */ (
        await req(this.puter, 'GET', `/teams/${teamSegment}/members/${userSegment}/policy`, {
            operation: 'getMemberPolicy',
        })
    );
}
