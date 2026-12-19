import { req, requireSegment } from './lib/req.js';

/**
 * Restores an account previously suspended with `disableMember()`. The
 * team's owner or an admin only, and an admin only for ordinary members.
 *
 * From an app, works only for an app Puter allows to manage teams, for the
 * team's owner or an admin, once the owner turns `appsManageEnabled` on; a
 * manager otherwise gets `app_management_disabled`.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} username
 * @returns {Promise<void>}
 */
export async function enableMember (uid, username) {
    const teamSegment = requireSegment(uid, 'uid');
    const userSegment = requireSegment(username, 'username');
    await req(this.puter, 'POST', `/teams/${teamSegment}/members/${userSegment}/enable`, {
        operation: 'enableMember',
    });
}
