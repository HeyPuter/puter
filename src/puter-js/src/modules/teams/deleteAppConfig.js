import { req, requireSegment } from './lib/req.js';

/**
 * @overload
 * @param {string} uid
 * @returns {Promise<void>}
 */
/**
 * Deletes the calling app's config for a team. The user must be the team's
 * owner or an admin. Resolves if there was nothing to delete.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @returns {Promise<void>}
 */
export async function deleteAppConfig (uid) {
    const segment = requireSegment(uid, 'uid');
    await req(this.puter, 'DELETE', `/teams/${segment}/app-config`, { operation: 'deleteAppConfig' });
}
