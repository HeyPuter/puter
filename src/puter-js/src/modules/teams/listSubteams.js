import { listRoute } from './lib/listRoute.js';
import { mapListResult, toSubteam } from './lib/shapes.js';
import { subteamFilter, subteamsRoute } from './lib/subteams.js';

/** @typedef {import('./types.js').TeamSubteam} TeamSubteam */
/** @typedef {import('./types.js').TeamSubteamPage} TeamSubteamPage */
/** @typedef {import('./types.js').TeamSubteamFilter} TeamSubteamFilter */
/** @typedef {Omit<import('../../lib/types.js').ListPaginationOptions, 'offset' | 'search'> & TeamSubteamFilter} TeamSubteamListOptions */

/**
 * @overload
 * @param {string} uid
 * @param {Omit<import('../../lib/types.js').ListStreamOptions, 'search'> & TeamSubteamFilter} options
 * @returns {AsyncIterableIterator<TeamSubteamPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {TeamSubteamListOptions & ({ cursor: string | null } | { includeTotal: true })} options
 * @returns {Promise<TeamSubteamPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {{ limit?: number } & TeamSubteamFilter} [options]
 * @returns {Promise<TeamSubteam[]>}
 */
/**
 * A team's subteams, in the order they were made. The team's owner and admins
 * get all of them, or with `userUuid` the ones that account is in; anyone
 * else gets the ones they are in. An app acting for a member gets what the
 * member gets, once the team's directory is open to apps (else
 * `team_not_found`). `name` finds subteams by name, ignoring case, and
 * `namePrefix` those whose name starts with it; `externalId` is for the owner
 * and admins.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {TeamSubteamListOptions | (Omit<import('../../lib/types.js').ListStreamOptions, 'search'> & TeamSubteamFilter)} [options]
 * @returns {Promise<TeamSubteam[]> | Promise<TeamSubteamPage> | AsyncIterableIterator<TeamSubteamPage>}
 */
export function listSubteams (uid, options) {
    const route = subteamsRoute(uid);
    return /** @type {Promise<TeamSubteam[]>} */ (
        mapListResult(listRoute(this.puter, route, options, 'listSubteams', subteamFilter(options)), toSubteam)
    );
}
