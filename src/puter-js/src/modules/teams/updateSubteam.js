import { req } from './lib/req.js';
import { toSubteam } from './lib/shapes.js';
import { subteamFields, subteamRoute } from './lib/subteams.js';

/**
 * @overload
 * @param {string} uid
 * @param {string} subteamUid
 * @param {import('./types.js').UpdateSubteamAttributes} attributes
 * @returns {Promise<import('./types.js').TeamSubteam>}
 */
/**
 * Renames a subteam or changes its description; `description: null` clears
 * it. The team's owner and admins only. A subteam the team's directory manages
 * (`managedBy: 'directory'`) can't be renamed here:
 * `subteam_managed_by_directory`.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} subteamUid
 * @param {import('./types.js').UpdateSubteamAttributes} attributes
 * @returns {Promise<import('./types.js').TeamSubteam>}
 */
export async function updateSubteam (uid, subteamUid, attributes) {
    const route = subteamRoute(uid, subteamUid);
    const body = subteamFields(attributes, { requireName: false });
    return toSubteam(/** @type {Record<string, unknown>} */ (
        await req(this.puter, 'PATCH', route, { body, operation: 'updateSubteam' })
    ));
}
