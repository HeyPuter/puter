import { listRoute } from './lib/listRoute.js';
import { mapListResult, toSubteamMember } from './lib/shapes.js';
import { subteamRoute } from './lib/subteams.js';

/** @typedef {import('./types.js').TeamSubteamMember} TeamSubteamMember */
/** @typedef {import('../../lib/types.js').ListPage<TeamSubteamMember>} TeamSubteamMemberPage */

/**
 * @overload
 * @param {string} uid
 * @param {string} subteamUid
 * @param {import('./types.js').TeamStreamOptions} options
 * @returns {AsyncIterableIterator<TeamSubteamMemberPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {string} subteamUid
 * @param {import('./types.js').TeamListOptions} [options]
 * @returns {Promise<TeamSubteamMemberPage>}
 */
/**
 * A page of the accounts in a subteam. The team's owner and admins may read any
 * subteam's, and get `disabled` and `passwordPending` for each; anyone else
 * only those of a subteam they are in. An app reads the same once the team's
 * directory is open to apps, without suspended accounts, ones that haven't
 * set their password, or `disabled` and `passwordPending`.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} subteamUid
 * @param {import('./types.js').TeamListOptions | import('./types.js').TeamStreamOptions} [options]
 * @returns {Promise<TeamSubteamMemberPage> | AsyncIterableIterator<TeamSubteamMemberPage>}
 */
export function listSubteamMembers (uid, subteamUid, options) {
    const route = `${subteamRoute(uid, subteamUid)}/members`;
    return /** @type {Promise<TeamSubteamMemberPage>} */ (
        mapListResult(listRoute(this.puter, route, options, 'listSubteamMembers'), toSubteamMember)
    );
}
