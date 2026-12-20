import { toActivityEvent } from './lib/activityEvents.js';
import { activityRoute, LEGACY_ROUTE, sendActivity } from './lib/activityQueue.js';
import { requireSegment } from './lib/req.js';

const PAGE_ENVS = new Set(['web', 'app', 'gui']);

/** @typedef {import('./types.js').TeamActivityEvent} TeamActivityEvent */

/**
 * @overload
 * @param {string} uid
 * @param {TeamActivityEvent | TeamActivityEvent[]} events
 * @returns {Promise<void>}
 */
/**
 * @overload
 * @deprecated Pass the team's `uid` first.
 * @param {TeamActivityEvent | TeamActivityEvent[]} events
 * @returns {Promise<void>}
 */
/**
 * Adds what the signed-in user did to a team's activity log. Works only for
 * apps the deployment lets report; the server sets the user, app and time.
 *
 * In a page it resolves once the events are queued, and a failed delivery is
 * dropped. Workers and Node resolve once they are sent, and reject otherwise.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string | TeamActivityEvent | TeamActivityEvent[]} uidOrEvents
 * @param {TeamActivityEvent | TeamActivityEvent[]} [events]
 * @returns {Promise<void>}
 */
export async function reportActivity (uidOrEvents, events) {
    const withUid = typeof uidOrEvents === 'string';
    const route = withUid ? activityRoute(requireSegment(uidOrEvents, 'uid')) : LEGACY_ROUTE;
    const input = withUid ? events : uidOrEvents;
    const list = (Array.isArray(input) ? input : [input]).map(event =>
        toActivityEvent(/** @type {TeamActivityEvent} */ (event)));
    if ( PAGE_ENVS.has(this.puter.env) ) {
        this.activityQueue.add(list, route);
        return;
    }
    await sendActivity(this.puter, list, route);
}
