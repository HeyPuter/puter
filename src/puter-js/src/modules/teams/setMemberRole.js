/**
 * @overload
 * @param {string} uid
 * @param {string} userUuid
 * @param {'admin' | 'member'} role
 * @returns {Promise<import('./types.js').TeamMember>}
 */
/**
 * @deprecated Pass `'member'` instead of `null`.
 * @overload
 * @param {string} uid
 * @param {string} userUuid
 * @param {null} role
 * @returns {Promise<import('./types.js').TeamMember>}
 */
/**
 * Makes a member an admin, or an ordinary member again. Owner account only.
 * Same as `updateMember(uid, userUuid, { role })`.
 * For one release, a username in place of `userUuid` and `null` for
 * `'member'` still work.
 *
 * An admin manages the team's accounts and settings, but not its billing, its
 * other admins or the team's deletion. Disabling an account takes its role.
 *
 * From an app, works only for an app Puter allows to manage teams, for the
 * team's owner, once the owner turns `appsManageEnabled` on; a manager
 * otherwise gets `app_management_disabled`.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} userUuid
 * @param {'admin' | 'member' | null} role
 * @returns {Promise<import('./types.js').TeamMember>}
 */
export async function setMemberRole (uid, userUuid, role) {
    return await this.updateMember(uid, userUuid, { role: role === null ? 'member' : role });
}
