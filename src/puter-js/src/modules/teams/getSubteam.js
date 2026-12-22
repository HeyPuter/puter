import { req } from './lib/req.js';
import { toSubteam } from './lib/shapes.js';
import { subteamRoute } from './lib/subteams.js';

/**
 * @overload
 * @param {string} uid
 * @param {string} subteamUid
 * @returns {Promise<import('./types.js').TeamSubteam>}
 */
/**
 * One subteam of a team. Rejects with `subteam_not_found` for one that doesn't
 * exist, and for one the caller can't see: anyone other than the team's owner
 * and admins sees only the subteams they are in. An app sees the same once
 * the team's directory is open to apps, without `externalId`.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} subteamUid
 * @returns {Promise<import('./types.js').TeamSubteam>}
 */
export async function getSubteam (uid, subteamUid) {
    const route = subteamRoute(uid, subteamUid);
    return toSubteam(/** @type {Record<string, unknown>} */ (
        await req(this.puter, 'GET', route, { operation: 'getSubteam' })
    ));
}
