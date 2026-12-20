import { listRoute } from './lib/listRoute.js';
import { mapListResult, toTeam } from './lib/shapes.js';

/** @typedef {import('./types.js').Team} Team */
/** @typedef {import('../../lib/types.js').ListPage<Team>} TeamPage */

/**
 * @overload
 * @param {import('./types.js').TeamStreamOptions} options
 * @returns {AsyncIterableIterator<TeamPage>}
 */
/**
 * @overload
 * @param {import('./types.js').TeamListOptions} [options]
 * @returns {Promise<TeamPage>}
 */
/**
 * Returns a page of the teams the caller belongs to, as `{ items, cursor? }`.
 * Pass the page's `cursor` to get the next one, or `stream: true` for an async
 * iterator of pages.
 *
 * From an app, only includes teams whose owner opened the directory to apps
 * (see `directoryEnabled`), and the teams a managing app may manage; others
 * are omitted, not errored.
 *
 * A deployment with teams turned off has no `/teams` route at all, so this
 * rejects with `not_found` rather than returning an empty page, which is how
 * a caller tells "turned off" from "none yet".
 *
 * @this {import('./index.js').TeamsModule}
 * @param {import('./types.js').TeamListOptions | import('./types.js').TeamStreamOptions} [options]
 * @returns {Promise<TeamPage> | AsyncIterableIterator<TeamPage>}
 */
export function list (options) {
    return /** @type {Promise<TeamPage>} */ (
        mapListResult(listRoute(this.puter, '/teams', options, 'list'), toTeam)
    );
}
