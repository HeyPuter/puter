import { PuterJSError } from '../../lib/PuterJSError.js';
import { req, requireSegment } from './lib/req.js';

/** @typedef {import('./types.js').TeamAppConfig} TeamAppConfig */

/**
 * @overload
 * @param {string} uid
 * @param {Record<string, unknown>} config
 * @returns {Promise<TeamAppConfig>}
 */
/**
 * Replaces the calling app's config for a team, a JSON object of up to 8 KB.
 * The user must be the team's owner or an admin. Every member can read it.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {Record<string, unknown>} config
 * @returns {Promise<TeamAppConfig>}
 */
export async function setAppConfig (uid, config) {
    const segment = requireSegment(uid, 'uid');
    // A Map, Set, Date or class instance would be sent as `{}` and replace the config.
    const proto = typeof config === 'object' && config !== null ? Object.getPrototypeOf(config) : undefined;
    if ( proto !== Object.prototype && proto !== null ) {
        throw new PuterJSError('`config` must be a plain object', 'invalid_request');
    }
    const body = /** @type {{ config?: Record<string, unknown> | null, setByOwner?: boolean }} */ (
        await req(this.puter, 'PUT', `/teams/${segment}/app-config`, {
            body: { config },
            operation: 'setAppConfig',
        })
    );
    return { config: body.config ?? null, setByOwner: body.setByOwner === true };
}
