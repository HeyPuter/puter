import { req, requireSegment } from './lib/req.js';

/**
 * What the calling app keeps for a team, or `null` if it keeps nothing. Any
 * member's app may read it, once the team's directory is open to apps.
 *
 * @deprecated Use `getAppConfig()`, which reads and writes the same record.
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @returns {Promise<Record<string, unknown> | null>}
 */
export async function getAppData (uid) {
    const segment = requireSegment(uid, 'uid');
    const { data } = /** @type {{ data: Record<string, unknown> | null }} */ (
        await req(this.puter, 'GET', `/teams/${segment}/app-data`, { operation: 'getAppData' })
    );
    return data;
}
