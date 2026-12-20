/**
 * @overload
 * @param {string} uid
 * @param {string} userUuid
 * @param {string} email
 * @returns {Promise<import('./types.js').TeamMember>}
 */
/**
 * Corrects the address of an account the team owns, before the account
 * confirms it. The team's owner or an admin, in their own session. Same as
 * `updateMember(uid, userUuid, { email })`. Rejects with
 * `email_already_confirmed` once the address is confirmed.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} userUuid
 * @param {string} email
 * @returns {Promise<import('./types.js').TeamMember>}
 */
export async function updateMemberEmail (uid, userUuid, email) {
    return await this.updateMember(uid, userUuid, { email });
}
