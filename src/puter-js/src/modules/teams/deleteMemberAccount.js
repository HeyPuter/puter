import { req, requireSegment } from './lib/req.js';

/**
 * @overload
 * @param {string} uid
 * @param {string} userUuid
 * @returns {Promise<void>}
 */
/**
 * Permanently removes an account the team owns: its files go, its username
 * returns to the pool, and every credential is invalidated. The team's owner or an admin only.
 *
 * Irreversible, and there is no restore window. The account must already be
 * disabled — a live one is refused with `account_must_be_disabled_first`, so
 * `disableMember()` is always the step before this one.
 *
 * Disabling already ended the per-account charge; this is what ends the charge
 * for the bytes it held.
 *
 * From an app, works only for an app Puter allows to manage teams, for the
 * team's owner or an admin, once the owner turns `appsManageEnabled` on; a
 * manager otherwise gets `app_management_disabled`.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} userUuid
 * @returns {Promise<void>}
 */
export async function deleteMemberAccount (uid, userUuid) {
    const teamSegment = requireSegment(uid, 'uid');
    const userSegment = requireSegment(userUuid, 'userUuid');
    await req(this.puter, 'DELETE', `/teams/${teamSegment}/members/${userSegment}`, {
        operation: 'deleteMemberAccount',
    });
}
