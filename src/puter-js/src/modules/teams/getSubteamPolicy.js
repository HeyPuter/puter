import { req } from './lib/req.js';
import { subteamRoute } from './lib/subteams.js';

/**
 * The settings made for a subteam, and the apps they name. The team's owner
 * and admins only. Set and clear them with `setPolicy()` and `clearPolicy()`
 * and `{ subteamUid }`.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} subteamUid
 * @returns {Promise<import('./types.js').TeamSubteamPolicy>}
 */
export async function getSubteamPolicy (uid, subteamUid) {
    const route = `${subteamRoute(uid, subteamUid)}/policies`;
    return /** @type {import('./types.js').TeamSubteamPolicy} */ (
        await req(this.puter, 'GET', route, { operation: 'getSubteamPolicy' })
    );
}
