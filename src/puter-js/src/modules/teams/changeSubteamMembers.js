import { req } from './lib/req.js';
import { toSubteamMemberResult } from './lib/shapes.js';
import { subteamMemberChange, subteamRoute } from './lib/subteams.js';

/**
 * @overload
 * @param {string} uid
 * @param {string} subteamUid
 * @param {import('./types.js').TeamSubteamMemberChange} change
 * @returns {Promise<import('./types.js').TeamSubteamMemberResult[]>} One per account, in the order sent.
 */
/**
 * Adds and removes up to 100 accounts of a subteam in one call, each on its
 * own: an account that can't be added is `refused` with a `code` and the rest
 * still change. The team's owner and admins only. Rejects with
 * `subteam_managed_by_directory` for a subteam the team's directory manages.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} subteamUid
 * @param {import('./types.js').TeamSubteamMemberChange} change
 * @returns {Promise<import('./types.js').TeamSubteamMemberResult[]>} One per account, in the order sent.
 */
export async function changeSubteamMembers (uid, subteamUid, change) {
    const route = `${subteamRoute(uid, subteamUid)}/members/batch`;
    const body = subteamMemberChange(change);
    const result = /** @type {{ results?: Record<string, unknown>[] }} */ (
        await req(this.puter, 'POST', route, { body, operation: 'changeSubteamMembers' })
    );
    return (result?.results ?? []).map(toSubteamMemberResult);
}
