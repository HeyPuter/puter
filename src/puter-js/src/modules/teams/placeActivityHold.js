import { holdBody, runHoldWalk } from './lib/holdScope.js';
import { req, requireSegment } from './lib/req.js';

/** @typedef {import('./types.js').TeamHoldResult} TeamHoldResult */

/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamHoldScope} scope
 * @returns {Promise<{ held: number }>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamHoldScope} scope
 * @param {{ cursor: string | null }} options
 * @returns {Promise<TeamHoldResult>}
 */
/**
 * Puts records of a team's activity log on hold: a held record is kept past
 * the retention period until it is released. The team's owner and admins only.
 * `scope` is `{ refs }` (up to 1000 record refs), `{ filter }` (at least one
 * field) or `{ all: true }`. Held records are billed to the team's owner.
 *
 * A call by `filter` or `all` covers up to 20,000 records. By default the
 * method repeats until all are covered and resolves with the total. Pass
 * `cursor` (`null` to start) to make one call and resolve with its `cursor`
 * while more remain. Rejects with `team_feature_unavailable` (`feature:
 * 'activityHolds'`) where holds are not available.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {import('./types.js').TeamHoldScope} scope
 * @param {{ cursor?: string | null }} [options]
 * @returns {Promise<{ held: number }> | Promise<TeamHoldResult>}
 */
export async function placeActivityHold (uid, scope, options) {
    const segment = requireSegment(uid, 'uid');
    return await runHoldWalk({
        body: holdBody(scope),
        options,
        counts: ['held'],
        call: async body => /** @type {TeamHoldResult} */ (
            await req(this.puter, 'POST', `/teams/${segment}/activity/holds`, { body, operation: 'placeActivityHold' })
        ),
    });
}
