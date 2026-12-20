import { req, requireSegment } from './lib/req.js';
import { toSubteamMemberResult } from './lib/shapes.js';
import { subteamRoute } from './lib/subteams.js';

/**
 * @overload
 * @param {string} uid
 * @param {string} subteamUid
 * @param {string} userUuid
 * @returns {Promise<import('./types.js').TeamSubteamMemberResult>} `status` is `removed` or `not_member`.
 */
/**
 * Takes an account out of a subteam; it stays in the team. The team's owner
 * and admins only. Rejects with `subteam_managed_by_directory` for a subteam
 * the team's directory manages.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} subteamUid
 * @param {string} userUuid
 * @returns {Promise<import('./types.js').TeamSubteamMemberResult>} `status` is `removed` or `not_member`.
 */
export async function removeSubteamMember (uid, subteamUid, userUuid) {
    const route = `${subteamRoute(uid, subteamUid)}/members/${requireSegment(userUuid, 'userUuid')}`;
    return toSubteamMemberResult(/** @type {Record<string, unknown>} */ (
        await req(this.puter, 'DELETE', route, { operation: 'removeSubteamMember' })
    ));
}
