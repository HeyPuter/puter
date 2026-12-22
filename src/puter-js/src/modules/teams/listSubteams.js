import { listRoute } from './lib/listRoute.js';
import { mapListResult, toSubteam } from './lib/shapes.js';
import { subteamFilter, subteamsRoute } from './lib/subteams.js';

/** @typedef {import('./types.js').TeamSubteamPage} TeamSubteamPage */
/** @typedef {import('./types.js').TeamSubteamFilter} TeamSubteamFilter */

/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamStreamOptions & TeamSubteamFilter} options
 * @returns {AsyncIterableIterator<TeamSubteamPage>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamListOptions & TeamSubteamFilter} [options]
 * @returns {Promise<TeamSubteamPage>}
 */
/**
 * A page of a team's subteams, in the order they were made. The team's owner and admins
 * get all of them, or with `userUuid` the ones that account is in; anyone
 * else gets the ones they are in. An app gets the same once the team's
 * directory is open to apps (else `team_directory_closed`), without `externalId`. `name` finds subteams by name, ignoring case, and
 * `namePrefix` those whose name starts with it; `externalId` is for the owner
 * and admins.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {(import('./types.js').TeamListOptions | import('./types.js').TeamStreamOptions) & TeamSubteamFilter} [options]
 * @returns {Promise<TeamSubteamPage> | AsyncIterableIterator<TeamSubteamPage>}
 */
export function listSubteams (uid, options) {
    const route = subteamsRoute(uid);
    return /** @type {Promise<TeamSubteamPage>} */ (
        mapListResult(listRoute(this.puter, route, options, 'listSubteams', subteamFilter(options)), toSubteam)
    );
}
