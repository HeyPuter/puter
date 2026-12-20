import { PuterJSError } from '../../lib/PuterJSError.js';
import { req, requireSegment } from './lib/req.js';
import { toMember } from './lib/shapes.js';

/**
 * @overload
 * @param {string} uid
 * @param {string} userUuid
 * @param {import('./types.js').UpdateMemberAttributes} attributes
 * @returns {Promise<import('./types.js').TeamMember>}
 */
/**
 * Changes an account of a team: its role, whether it is suspended, or its
 * unconfirmed email address. Omitted fields are left alone. Resolves with the
 * account as it is afterwards.
 *
 * The team's owner and admins may suspend and restore accounts and correct an
 * address; only the owner changes a role. Suspending an account ends its
 * sessions and takes its role. From an app, works only for an app Puter allows
 * to manage teams, for the team's owner or an admin, once the owner turns
 * `appsManageEnabled` on, and never for `email`.
 *
 * Change one kind of thing per call: the server may refuse `role` together
 * with `disabled` or `email`.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} userUuid
 * @param {import('./types.js').UpdateMemberAttributes} attributes
 * @returns {Promise<import('./types.js').TeamMember>}
 */
export async function updateMember (uid, userUuid, attributes) {
    const teamSegment = requireSegment(uid, 'uid');
    const userSegment = requireSegment(userUuid, 'userUuid');
    const { role, disabled, email, ...rest } = attributes ?? {};
    const unknown = Object.keys(rest);
    if ( unknown.length ) {
        throw new PuterJSError(`\`${unknown[0]}\` can't be changed here`, 'invalid_request');
    }
    if ( role !== undefined && role !== 'admin' && role !== 'member' ) {
        throw new PuterJSError("`role` must be 'admin' or 'member'", 'invalid_request');
    }
    if ( disabled !== undefined && typeof disabled !== 'boolean' ) {
        throw new PuterJSError('`disabled` must be true or false', 'invalid_request');
    }
    if ( email !== undefined && (typeof email !== 'string' || email.trim() === '') ) {
        throw new PuterJSError('`email` must be a non-empty string', 'invalid_request');
    }
    if ( role === undefined && disabled === undefined && email === undefined ) {
        throw new PuterJSError('Give `role`, `disabled` or `email`', 'invalid_request');
    }
    return toMember(/** @type {Record<string, unknown>} */ (
        await req(this.puter, 'PATCH', `/teams/${teamSegment}/members/${userSegment}`, {
            body: { role, disabled, email: email?.trim() },
            operation: 'updateMember',
        })
    ));
}
