import { req } from './lib/req.js';
import { toSubteam } from './lib/shapes.js';
import { subteamFields, subteamsRoute } from './lib/subteams.js';

/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').CreateSubteamOptions} options
 * @returns {Promise<import('./types.js').TeamSubteam>}
 */
/**
 * Makes a subteam, a named group of the team's accounts. The team's owner and
 * admins only. A team can have up to 500 (`subteam_limit_reached`).
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {import('./types.js').CreateSubteamOptions} options
 * @returns {Promise<import('./types.js').TeamSubteam>}
 */
export async function createSubteam (uid, options) {
    const route = subteamsRoute(uid);
    const body = subteamFields(options, { requireName: true });
    return toSubteam(/** @type {Record<string, unknown>} */ (
        await req(this.puter, 'POST', route, { body, operation: 'createSubteam' })
    ));
}
