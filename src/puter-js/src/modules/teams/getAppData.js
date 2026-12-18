import { req, requireSegment } from './lib/req.js';

/** @typedef {import('./types.js').TeamAppData} TeamAppData */

/**
 * @overload
 * @param {string} uid
 * @param {{ includeSetByOwner: true }} options
 * @returns {Promise<TeamAppData>}
 */
/**
 * @overload
 * @param {string} uid
 * @param {{ includeSetByOwner?: false }} [options]
 * @returns {Promise<Record<string, unknown> | null>}
 */
/**
 * What the calling app keeps for a team, or `null` if it keeps nothing. Any
 * member's app may read it, once the team's directory is open to apps. With
 * `includeSetByOwner`, it resolves to the data and whether the team's owner
 * saved it.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {{ includeSetByOwner?: boolean }} [options]
 * @returns {Promise<TeamAppData | Record<string, unknown> | null>}
 */
export async function getAppData (uid, options = {}) {
    const segment = requireSegment(uid, 'uid');
    const { data, setByOwner } = /** @type {{ data: Record<string, unknown> | null, setByOwner?: boolean }} */ (
        await req(this.puter, 'GET', `/teams/${segment}/app-data`, { operation: 'getAppData' })
    );
    if ( options?.includeSetByOwner !== true ) return data;
    return { data, setByOwner: setByOwner === true };
}
