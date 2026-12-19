import { PuterJSError } from '../../../lib/PuterJSError.js';
import { requireSegment } from './req.js';
import { subteamRoute } from './subteams.js';

/**
 * The route of the settings `target` names.
 *
 * @param {string} uid
 * @param {import('../types.js').TeamPolicyTarget} target
 * @returns {string}
 */
export function policyRoute (uid, target) {
    const base = `/teams/${requireSegment(uid, 'uid')}/policies`;
    if ( target === 'team' ) return `${base}/team`;
    const { role, userUuid, subteamUid } = /** @type {{ role?: string, userUuid?: string, subteamUid?: string }} */ (
        target ?? {}
    );
    if ( role !== undefined ) return `${base}/role/${requireSegment(role, 'role')}`;
    if ( userUuid !== undefined ) return `${base}/user/${requireSegment(userUuid, 'userUuid')}`;
    if ( subteamUid !== undefined ) return `${subteamRoute(uid, subteamUid)}/policies`;
    throw new PuterJSError(
        "`target` must be 'team', { role }, { userUuid } or { subteamUid }",
        'invalid_request',
    );
}
