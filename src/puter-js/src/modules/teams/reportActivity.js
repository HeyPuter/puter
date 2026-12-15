import { toActivityEvent } from './lib/activityEvents.js';
import { sendActivity } from './lib/activityQueue.js';

const PAGE_ENVS = new Set(['web', 'app', 'gui']);

/**
 * Adds what the signed-in user did to their team's activity log. Works only for
 * apps the deployment lets report; the server sets the user, app and time.
 *
 * In a page it resolves once the events are queued, and a failed delivery is
 * dropped. Workers and Node resolve once they are sent, and reject otherwise.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {import('./types.js').TeamActivityEvent | import('./types.js').TeamActivityEvent[]} events
 * @returns {Promise<void>}
 */
export async function reportActivity (events) {
    const list = (Array.isArray(events) ? events : [events]).map(toActivityEvent);
    if ( PAGE_ENVS.has(this.puter.env) ) {
        this.activityQueue.add(list);
        return;
    }
    await sendActivity(this.puter, list);
}
