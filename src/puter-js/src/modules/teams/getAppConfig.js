import { req, requireSegment } from './lib/req.js';

/** @typedef {import('./types.js').TeamAppConfig} TeamAppConfig */

/**
 * @overload
 * @param {string} uid
 * @returns {Promise<TeamAppConfig>}
 */
/**
 * The calling app's config for a team, and whether the team's owner saved it.
 * Any member's app may read it, once the team's directory is open to apps.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @returns {Promise<TeamAppConfig>}
 */
export async function getAppConfig (uid) {
    const segment = requireSegment(uid, 'uid');
    const body = /** @type {{ config?: Record<string, unknown> | null, setByOwner?: boolean }} */ (
        await req(this.puter, 'GET', `/teams/${segment}/app-config`, { operation: 'getAppConfig' })
    );
    return { config: body.config ?? null, setByOwner: body.setByOwner === true };
}
