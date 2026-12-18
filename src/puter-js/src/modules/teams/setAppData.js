import { PuterJSError } from '../../lib/PuterJSError.js';
import { req, requireSegment } from './lib/req.js';

/**
 * Replaces everything the calling app keeps for a team, up to 8 KB of JSON.
 * The user must be the team's owner or an admin. Every member can read it.
 *
 * @deprecated Use `setAppConfig()`, which reads and writes the same record.
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {Record<string, unknown>} data
 * @returns {Promise<void>}
 */
export async function setAppData (uid, data) {
    const segment = requireSegment(uid, 'uid');
    if ( typeof data !== 'object' || data === null || Array.isArray(data) ) {
        throw new PuterJSError('`data` must be an object', 'invalid_request');
    }
    await req(this.puter, 'PUT', `/teams/${segment}/app-data`, {
        body: { data },
        operation: 'setAppData',
    });
}
