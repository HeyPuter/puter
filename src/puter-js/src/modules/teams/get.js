import { req, requireSegment } from './lib/req.js';
import { toTeam } from './lib/shapes.js';

/**
 * @overload
 * @param {string} uid
 * @returns {Promise<import('./types.js').Team>}
 */
/**
 * Returns one team the caller belongs to.
 *
 * From an app, works only for an app Puter allows to manage teams, for the
 * team's owner or an admin, once the owner turns `appsManageEnabled` on; a
 * manager otherwise gets `app_management_disabled`.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @returns {Promise<import('./types.js').Team>}
 */
export async function get (uid) {
    const segment = requireSegment(uid, 'uid');
    return toTeam(/** @type {Record<string, unknown>} */ (await req(this.puter, 'GET', `/teams/${segment}`, { operation: 'get' })));
}
