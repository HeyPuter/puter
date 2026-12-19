import { listRoute } from './lib/listRoute.js';
import { mapListResult, toSubteamMember } from './lib/shapes.js';
import { subteamRoute } from './lib/subteams.js';

/** @typedef {import('./types.js').TeamSubteamMember} TeamSubteamMember */
/** @typedef {import('../../lib/types.js').ListPage<TeamSubteamMember>} TeamSubteamMemberPage */
/** @typedef {Omit<import('../../lib/types.js').ListPaginationOptions, 'offset' | 'search'>} TeamListOptions */

/**
 * @overload
 * @param {string} uid
 * @param {string} subteamUid
 * @param {Omit<import('../../lib/types.js').ListStreamOptions, 'search'>} options
 * @returns {AsyncIterableIterator<TeamSubteamMemberPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {string} subteamUid
 * @param {TeamListOptions & ({ cursor: string | null } | { includeTotal: true })} options
 * @returns {Promise<TeamSubteamMemberPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {string} subteamUid
 * @param {{ limit?: number }} [options]
 * @returns {Promise<TeamSubteamMember[]>}
 */
/**
 * The accounts in a subteam. The team's owner and admins may read any
 * subteam's, and get `disabled` and `passwordPending` for each; anyone else
 * only those of a subteam they are in. An app reads the same once the team's
 * directory is open to apps, without suspended accounts, ones that haven't
 * set their password, or `disabled` and `passwordPending`.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} subteamUid
 * @param {TeamListOptions | Omit<import('../../lib/types.js').ListStreamOptions, 'search'>} [options]
 * @returns {Promise<TeamSubteamMember[]> | Promise<TeamSubteamMemberPage> | AsyncIterableIterator<TeamSubteamMemberPage>}
 */
export function listSubteamMembers (uid, subteamUid, options) {
    const route = `${subteamRoute(uid, subteamUid)}/members`;
    return /** @type {Promise<TeamSubteamMember[]>} */ (
        mapListResult(listRoute(this.puter, route, options, 'listSubteamMembers'), toSubteamMember)
    );
}
