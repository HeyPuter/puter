import { req, requireSegment } from './lib/req.js';

/**
 * @overload
 * @param {string} uid
 * @param {string} appUid
 * @param {string} userUuid The manager whose grant it is.
 * @returns {Promise<void>}
 */
/**
 * Takes back another manager's grant to an app, as listed by
 * `listAppGrants(uid, { all: true })`. The team's owner only, in their own
 * session. Rejects with `not_found` when there is no such grant. A manager
 * revokes their own grants from their account's app settings.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {string} appUid
 * @param {string} userUuid The manager whose grant it is.
 * @returns {Promise<void>}
 */
export async function revokeAppGrant (uid, appUid, userUuid) {
    const teamSegment = requireSegment(uid, 'uid');
    const appSegment = requireSegment(appUid, 'appUid');
    requireSegment(userUuid, 'userUuid');
    await req(this.puter, 'DELETE', `/teams/${teamSegment}/app-grants/${appSegment}`, {
        query: { userUuid },
        operation: 'revokeAppGrant',
    });
}
