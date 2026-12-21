/**
 * @overload
 * @param {string} uid
 * @param {string} userUuid
 * @returns {Promise<import('./types.js').TeamMember>}
 */
/**
 * Restores an account previously suspended with `disableMember()`. The
 * team's owner or an admin only, and an admin only for ordinary members.
 * Same as `updateMember(uid, userUuid, { disabled: false })`.
 *
 * From an app, works only for an app Puter allows to manage teams, for the
 * team's owner or an admin, once the owner turns `appsManageEnabled` on; a
 * manager otherwise gets `app_management_disabled`.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} userUuid
 * @returns {Promise<import('./types.js').TeamMember>}
 */
export async function enableMember (uid, userUuid) {
    return await this.updateMember(uid, userUuid, { disabled: false });
}
