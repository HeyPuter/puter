import { PuterJSError } from '../../lib/PuterJSError.js';
import { req, requireSegment } from './lib/req.js';
import { subteamRoute } from './lib/subteams.js';

/**
 * @overload
 * @param {string} uid
 * @param {string} subteamUid
 * @param {string} userUuid
 * @param {'admin' | null} role `null` for an ordinary member.
 * @returns {Promise<import('./types.js').TeamSubteamMemberRoleResult>}
 */
/**
 * Makes a subteam's member its admin, or an ordinary member again. The team's
 * owner and admins only, directory subteams included. A subteam admin adds and
 * removes accounts of its subteam and may narrow its settings. Rejects with
 * `not_a_subteam_member` for an account that isn't in the subteam and
 * `subteams_unavailable` while subteam roles can't be set. The role ends when
 * the account leaves the subteam or the team.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} subteamUid
 * @param {string} userUuid
 * @param {'admin' | null} role `null` for an ordinary member.
 * @returns {Promise<import('./types.js').TeamSubteamMemberRoleResult>}
 */
export async function setSubteamMemberRole (uid, subteamUid, userUuid, role) {
    const route = `${subteamRoute(uid, subteamUid)}/members/${requireSegment(userUuid, 'userUuid')}`;
    if ( role !== 'admin' && role !== null ) {
        throw new PuterJSError('`role` must be \'admin\' or null', 'invalid_request');
    }
    const result = /** @type {Record<string, unknown>} */ (
        await req(this.puter, 'PATCH', route, { body: { role }, operation: 'setSubteamMemberRole' })
    );
    return {
        userUuid: /** @type {string} */ (result.userUuid),
        role: /** @type {'admin' | null} */ (result.role ?? null),
    };
}
