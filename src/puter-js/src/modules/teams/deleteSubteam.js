import { req } from './lib/req.js';
import { subteamRoute } from './lib/subteams.js';

/**
 * @overload
 * @param {string} uid
 * @param {string} subteamUid
 * @returns {Promise<void>}
 */
/**
 * Deletes a subteam, with its members and its settings. The accounts stay in
 * the team. The team's owner and admins only; a subteam the team's directory
 * manages rejects with `subteam_managed_by_directory`.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} subteamUid
 * @returns {Promise<void>}
 */
export async function deleteSubteam (uid, subteamUid) {
    const route = subteamRoute(uid, subteamUid);
    await req(this.puter, 'DELETE', route, { operation: 'deleteSubteam' });
}
