import { listRoute } from './lib/listRoute.js';
import { mapListResult, toSubteamCandidate } from './lib/shapes.js';
import { subteamRoute } from './lib/subteams.js';

/** @typedef {import('./types.js').TeamSubteamCandidate} TeamSubteamCandidate */
/** @typedef {import('../../lib/types.js').ListPage<TeamSubteamCandidate>} TeamSubteamCandidatePage */
/** @typedef {Omit<import('../../lib/types.js').ListPaginationOptions, 'offset'> & { search?: string }} TeamListOptions */

/**
 * @overload
 * @param {string} uid
 * @param {string} subteamUid
 * @param {import('../../lib/types.js').ListStreamOptions & { search?: string }} options
 * @returns {AsyncIterableIterator<TeamSubteamCandidatePage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {string} subteamUid
 * @param {TeamListOptions & ({ cursor: string | null } | { includeTotal: true })} options
 * @returns {Promise<TeamSubteamCandidatePage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {string} subteamUid
 * @param {{ limit?: number, search?: string }} [options]
 * @returns {Promise<TeamSubteamCandidate[]>}
 */
/**
 * The team's accounts to pick a subteam's members from, each with its team
 * `role` and whether it is already `inSubteam`. The team's owner and admins,
 * and the subteam's admins, in their own session. `search` keeps the usernames
 * that contain it.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} subteamUid
 * @param {TeamListOptions | (import('../../lib/types.js').ListStreamOptions & { search?: string })} [options]
 * @returns {Promise<TeamSubteamCandidate[]> | Promise<TeamSubteamCandidatePage> | AsyncIterableIterator<TeamSubteamCandidatePage>}
 */
export function listSubteamCandidates (uid, subteamUid, options) {
    const route = `${subteamRoute(uid, subteamUid)}/candidates`;
    return /** @type {Promise<TeamSubteamCandidate[]>} */ (
        mapListResult(listRoute(this.puter, route, options, 'listSubteamCandidates'), toSubteamCandidate)
    );
}
