import { PuterJSError } from '../../../lib/PuterJSError.js';
import { requireSegment } from './req.js';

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
    const { role, userUuid } = /** @type {{ role?: string, userUuid?: string }} */ (target ?? {});
    if ( role !== undefined ) return `${base}/role/${requireSegment(role, 'role')}`;
    if ( userUuid !== undefined ) return `${base}/user/${requireSegment(userUuid, 'userUuid')}`;
    throw new PuterJSError(
        "`target` must be 'team', { role } or { userUuid }",
        'invalid_request',
    );
}
