// How each resource maps onto a backend permission string, defined once so a
// request and its matching `check` can never name it differently.

/** @typedef {import('../types.js').PermsAccess} PermsAccess */
/** @typedef {import('../types.js').PermsKvShareAccess} PermsKvShareAccess */

/**
 * One component, escaped the way the server splits it back: `\` as `\\` and
 * `:` as `\C`.
 *
 * @param {string} component
 */
const escapeComponent = (component) =>
    component.replace(/\\/g, '\\\\').replace(/:/g, '\\C');

/** @param {string} userUuid */
export const emailPermission = (userUuid) => `user:${userUuid}:email:read`;

/** @param {string} userUuid @param {PermsAccess} access */
export const appsPermission = (userUuid, access) =>
    `apps-of-user:${userUuid}:${access}`;

/** @param {string} userUuid @param {PermsAccess} access */
export const subdomainsPermission = (userUuid, access) =>
    `subdomains-of-user:${userUuid}:${access}`;

/** @param {string} pathOrUid @param {import('../types.js').PermsFsAccess} access */
export const fsPermission = (pathOrUid, access) =>
    `fs:${escapeComponent(pathOrUid)}:${access}`;

/** @param {string} appUid @param {PermsAccess} access */
export const appRootDirPermission = (appUid, access) =>
    `app-root-dir:${appUid}:${access}`;

/** @param {string} teamUid */
export const teamMembersPermission = (teamUid) =>
    `team-members:${teamUid}:manage`;

/**
 * Asks the desktop to let the user pick one of the teams they own or
 * administer. Never granted as written: the desktop grants the picked team's
 * `team-members:<teamUid>:manage` in its place.
 */
export const TEAM_MEMBERS_PICK_PERMISSION = 'team-members:pick:manage';

/**
 * The team uid in a granted `team-members:<teamUid>:manage`, or undefined.
 *
 * @param {string} permission
 * @returns {string | undefined}
 */
export const teamUidOfMembersPermission = (permission) =>
    /^team-members:([0-9a-f-]{36}):manage$/.exec(permission)?.[1];

export const BACKGROUND_EVENTS_PERMISSION = 'events:background';

export const PUSH_NOTIFICATIONS_PERMISSION = 'notifications:push';

/**
 * Share-delegation roots by the level of share they let the app create for its
 * user. Mirrors the server's list.
 *
 * @type {Readonly<Record<PermsKvShareAccess, string>>}
 */
export const KV_SHARE_ROOTS = Object.freeze({
    watch: 'kv-share',
    read: 'kv-share-read',
    write: 'kv-share-write',
});

/**
 * @param {string} userUuid
 * @param {string} appUid
 * @param {string[]} segments - Key segments, already validated.
 * @param {PermsKvShareAccess} access
 */
export const kvSharePermission = (userUuid, appUid, segments, access) =>
    ['manage', KV_SHARE_ROOTS[access], userUuid, appUid, ...segments].join(':');
