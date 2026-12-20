import { req, requireSegment } from './lib/req.js';

/**
 * @overload
 * @param {string} uid
 * @returns {Promise<import('./types.js').TeamActivityExportTest>}
 */
/**
 * Sends one test record to the receiver the team's activity log is sent to,
 * and resolves with whether it was accepted. The team's owner and admins only.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @returns {Promise<import('./types.js').TeamActivityExportTest>}
 */
export async function testActivityExport (uid) {
    const segment = requireSegment(uid, 'uid');
    return /** @type {import('./types.js').TeamActivityExportTest} */ (
        await req(this.puter, 'POST', `/teams/${segment}/activity/settings/test`, { operation: 'testActivityExport' })
    );
}
