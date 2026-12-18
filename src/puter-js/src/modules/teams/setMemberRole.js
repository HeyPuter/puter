import { req, requireSegment } from './lib/req.js';

/**
 * Makes a member an admin, or an ordinary member again. Owner account only.
 *
 * An admin manages the team's accounts and settings, but not its billing, its
 * other admins or the team's deletion. Disabling an account takes its role.
 *
 * From an app, works only for an app Puter allows to manage teams, for the
 * team's owner or an admin, once the owner turns `appsManageEnabled` on; a
 * manager otherwise gets `app_management_disabled`.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} username
 * @param {'admin' | null} role `null` for an ordinary member.
 * @returns {Promise<void>}
 */
export async function setMemberRole (uid, username, role) {
    const teamSegment = requireSegment(uid, 'uid');
    const userSegment = requireSegment(username, 'username');
    await req(this.puter, 'PUT', `/teams/${teamSegment}/members/${userSegment}/role`, {
        body: { role },
        operation: 'setMemberRole',
    });
}
