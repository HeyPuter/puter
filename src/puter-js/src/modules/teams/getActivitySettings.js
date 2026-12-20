import { req, requireSegment } from './lib/req.js';

/**
 * @overload
 * @param {string} uid
 * @returns {Promise<import('./types.js').TeamActivitySettings>}
 */
/**
 * Returns the settings of a team's activity log: retention, the standing
 * hold, where the log is sent, and whether holds and export are available.
 * The team's owner and admins only.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @returns {Promise<import('./types.js').TeamActivitySettings>}
 */
export async function getActivitySettings (uid) {
    const segment = requireSegment(uid, 'uid');
    return /** @type {import('./types.js').TeamActivitySettings} */ (
        await req(this.puter, 'GET', `/teams/${segment}/activity/settings`, { operation: 'getActivitySettings' })
    );
}
