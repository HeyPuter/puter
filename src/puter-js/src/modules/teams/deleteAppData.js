import { req, requireSegment } from './lib/req.js';

/**
 * Deletes what the calling app keeps for a team. The user must be the team's
 * owner or an admin. Resolves if there was nothing to delete.
 *
 * @deprecated Use `deleteAppConfig()`, which reads and writes the same record.
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @returns {Promise<void>}
 */
export async function deleteAppData (uid) {
    const segment = requireSegment(uid, 'uid');
    await req(this.puter, 'DELETE', `/teams/${segment}/app-data`, { operation: 'deleteAppData' });
}
