import { holdBody, runHoldWalk } from './lib/holdScope.js';
import { req, requireSegment } from './lib/req.js';

/** @typedef {import('./types.js').TeamReleaseResult} TeamReleaseResult */

/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamHoldScope} scope
 * @returns {Promise<{ released: number, pastRetention: number }>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamHoldScope} scope
 * @param {{ cursor: string | null }} options
 * @returns {Promise<TeamReleaseResult>}
 */
/**
 * Releases holds on a team's activity log records. Released records past the
 * retention period are deleted by the next purge, and nothing is refunded. The
 * team's owner and admins only. `scope` and `cursor` work as in
 * `placeActivityHold()`.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {import('./types.js').TeamHoldScope} scope
 * @param {{ cursor?: string | null }} [options]
 * @returns {Promise<{ released: number, pastRetention: number }> | Promise<TeamReleaseResult>}
 */
export async function releaseActivityHold (uid, scope, options) {
    const segment = requireSegment(uid, 'uid');
    return await runHoldWalk({
        body: holdBody(scope),
        options,
        counts: ['released', 'pastRetention'],
        call: async body => /** @type {TeamReleaseResult} */ (
            await req(this.puter, 'POST', `/teams/${segment}/activity/holds/release`, { body, operation: 'releaseActivityHold' })
        ),
    });
}
