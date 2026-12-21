import { req, requireSegment } from './lib/req.js';
import { toTeam } from './lib/shapes.js';

/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').UpdateTeamAttributes} attributes
 * @returns {Promise<import('./types.js').Team>}
 */
/**
 * Renames a team, changes its handle, opens or closes its directory to apps,
 * or turns required 2FA on or off. The team's owner or an admin only, in their
 * own session; `appsManageEnabled` is the owner's alone. Omitted attributes are
 * left alone. A released
 * handle becomes available to other teams, so anything holding one should
 * hold the `uid` instead.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {import('./types.js').UpdateTeamAttributes} attributes
 * @returns {Promise<import('./types.js').Team>}
 */
export async function update (uid, attributes) {
    const segment = requireSegment(uid, 'uid');

    /** @type {Record<string, unknown>} */
    const body = {};
    if ( attributes?.name !== undefined ) body.name = attributes.name;
    if ( attributes?.handle !== undefined ) body.handle = attributes.handle;
    if ( attributes?.directoryEnabled !== undefined ) body.directoryEnabled = attributes.directoryEnabled;
    if ( attributes?.require2fa !== undefined ) body.require2fa = attributes.require2fa;
    if ( attributes?.appsManageEnabled !== undefined ) body.appsManageEnabled = attributes.appsManageEnabled;

    return toTeam(/** @type {Record<string, unknown>} */ (await req(this.puter, 'PATCH', `/teams/${segment}`, { body, operation: 'update' })));
}
