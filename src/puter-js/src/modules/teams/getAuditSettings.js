import { req, requireSegment } from './lib/req.js';

/**
 * Returns the settings of a team's activity log: retention, the standing hold
 * and whether holds are available. The team's owner and admins only.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @returns {Promise<import('./types.js').TeamAuditSettings>}
 */
export async function getAuditSettings (uid) {
    const segment = requireSegment(uid, 'uid');
    return /** @type {import('./types.js').TeamAuditSettings} */ (
        await req(this.puter, 'GET', `/teams/${segment}/audit/settings`, { operation: 'getAuditSettings' })
    );
}
