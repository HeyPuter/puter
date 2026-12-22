import { PuterJSError } from '../../lib/PuterJSError.js';
import { req, requireSegment } from './lib/req.js';
import { toCreatedMember } from './lib/shapes.js';

/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').CreateMemberOptions} options
 * @returns {Promise<import('./types.js').CreatedTeamMember>}
 */
/**
 * Provisions a new account owned by the team. The team's owner or an admin only.
 *
 * It starts as an ordinary member; `setMemberRole()` makes it an admin.
 * Resolves with the new member and its one-time password.
 *
 * The returned password is shown once and is not retrievable afterwards —
 * deliver it out of band. The member must change it at first sign-in.
 *
 * `email` is optional; these accounts sign in by username. Without one the
 * account is only recoverable through its team's admin.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {import('./types.js').CreateMemberOptions} options
 * @returns {Promise<import('./types.js').CreatedTeamMember>}
 */
export async function createMember (uid, options) {
    const segment = requireSegment(uid, 'uid');
    if ( typeof options?.username !== 'string' || options.username.trim() === '' ) {
        throw new PuterJSError('`username` is required', 'invalid_request');
    }
    if ( options?.email !== undefined && options.email !== null
        && typeof options.email !== 'string' ) {
        throw new PuterJSError('`email` must be a string', 'invalid_request');
    }

    const email = typeof options?.email === 'string' ? options.email.trim() : '';
    return toCreatedMember(/** @type {Record<string, unknown>} */ (await req(this.puter, 'POST', `/teams/${segment}/members`, {
        body: { username: options.username, ...(email ? { email } : {}) },
        operation: 'createMember',
    })));
}
