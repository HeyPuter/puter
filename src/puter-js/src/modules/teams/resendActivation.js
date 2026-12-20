import { req, requireSegment } from './lib/req.js';
import { toCredential } from './lib/shapes.js';

/**
 * @overload
 * @param {string} uid
 * @param {string} userUuid
 * @returns {Promise<import('./types.js').TemporaryCredential>}
 */
/**
 * Issues a fresh one-time credential for an account that has never signed in,
 * invalidating the previous one. The team's owner or an admin only.
 *
 * It refuses with `member_already_active` once the account has been activated: after that
 * the member owns their own password, and an administrator able to replace it
 * would be able to reach their data.
 *
 * The returned password is shown once and is not retrievable afterwards.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} userUuid
 * @returns {Promise<import('./types.js').TemporaryCredential>}
 */
export async function resendActivation (uid, userUuid) {
    const teamSegment = requireSegment(uid, 'uid');
    const userSegment = requireSegment(userUuid, 'userUuid');

    const result = /** @type {Record<string, unknown>} */ (await req(
        this.puter,
        'POST',
        `/teams/${teamSegment}/members/${userSegment}/activation`,
        { operation: 'resendActivation' },
    ));
    return toCredential(result);
}
