import { req, requireSegment } from './lib/req.js';
import { toSubteamMemberResult } from './lib/shapes.js';
import { subteamRoute } from './lib/subteams.js';

/**
 * @overload
 * @param {string} uid
 * @param {string} subteamUid
 * @param {string} userUuid
 * @returns {Promise<import('./types.js').TeamSubteamMemberResult>} `status` is `added` or `already_member`.
 */
/**
 * Adds one of the team's accounts to a subteam. The team's owner and admins
 * only. Rejects with `not_a_team_member` for an account outside the team,
 * `subteam_limit_reached` for one already in 100 of the team's subteams, and
 * `subteam_managed_by_directory` for a subteam the team's directory manages.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} subteamUid
 * @param {string} userUuid
 * @returns {Promise<import('./types.js').TeamSubteamMemberResult>} `status` is `added` or `already_member`.
 */
export async function addSubteamMember (uid, subteamUid, userUuid) {
    const route = `${subteamRoute(uid, subteamUid)}/members/${requireSegment(userUuid, 'userUuid')}`;
    return toSubteamMemberResult(/** @type {Record<string, unknown>} */ (
        await req(this.puter, 'PUT', route, { operation: 'addSubteamMember' })
    ));
}
