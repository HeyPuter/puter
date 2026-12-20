import { req, requireSegment } from './lib/req.js';
import { toDirectoryEntry } from './lib/shapes.js';

/**
 * @overload
 * @param {string} uid
 * @param {string} userUuid
 * @returns {Promise<import('./types.js').TeamDirectoryEntry>}
 */
/**
 * One person of `listDirectory()`, under the same rules. Rejects with
 * `not_a_team_member` for anyone that list would leave out, whether or not the
 * account exists.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} userUuid
 * @returns {Promise<import('./types.js').TeamDirectoryEntry>}
 */
export async function getDirectoryEntry (uid, userUuid) {
    const teamSegment = requireSegment(uid, 'uid');
    const userSegment = requireSegment(userUuid, 'userUuid');
    return toDirectoryEntry(/** @type {Record<string, unknown>} */ (
        await req(this.puter, 'GET', `/teams/${teamSegment}/directory/${userSegment}`, {
            operation: 'getDirectoryEntry',
        })
    ));
}
