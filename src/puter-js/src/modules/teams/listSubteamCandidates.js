import { listRoute } from './lib/listRoute.js';
import { mapListResult, toSubteamCandidate } from './lib/shapes.js';
import { subteamRoute } from './lib/subteams.js';

/** @typedef {import('./types.js').TeamSubteamCandidate} TeamSubteamCandidate */
/** @typedef {import('../../lib/types.js').ListPage<TeamSubteamCandidate>} TeamSubteamCandidatePage */

/**
 * @overload
 * @param {string} uid
 * @param {string} subteamUid
 * @param {import('./types.js').TeamStreamOptions & { search?: string }} options
 * @returns {AsyncIterableIterator<TeamSubteamCandidatePage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {string} subteamUid
 * @param {import('./types.js').TeamListOptions & { search?: string }} [options]
 * @returns {Promise<TeamSubteamCandidatePage>}
 */
/**
 * A page of the team's accounts to pick a subteam's members from, each with its team
 * `role` and whether it is already `inSubteam`. The team's owner and admins,
 * and the subteam's admins, in their own session. `search` keeps the usernames
 * that contain it.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} subteamUid
 * @param {(import('./types.js').TeamListOptions | import('./types.js').TeamStreamOptions) & { search?: string }} [options]
 * @returns {Promise<TeamSubteamCandidatePage> | AsyncIterableIterator<TeamSubteamCandidatePage>}
 */
export function listSubteamCandidates (uid, subteamUid, options) {
    const route = `${subteamRoute(uid, subteamUid)}/candidates`;
    return /** @type {Promise<TeamSubteamCandidatePage>} */ (
        mapListResult(listRoute(this.puter, route, options, 'listSubteamCandidates'), toSubteamCandidate)
    );
}
