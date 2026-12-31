import { PuterJSError } from '../../../lib/PuterJSError.js';
import { Folder } from '../constants.js';

/** @typedef {import('../types.js').PermsAccess} PermsAccess */
/** @typedef {import('../types.js').PermsFolderName} PermsFolderName */

/** The special folders a permission can be requested for by name. */
export const FOLDER_NAMES = Object.values(Folder);

/**
 * @param {string} message
 * @returns {PuterJSError}
 */
export const invalidArgument = (message) =>
    new PuterJSError(message, 'invalid_argument');

/**
 * @param {unknown} accessLevel
 * @returns {PermsAccess}
 */
export const assertAccess = (accessLevel) => {
    if ( accessLevel !== 'read' && accessLevel !== 'write' ) {
        throw invalidArgument('access must be `read` or `write`');
    }
    return accessLevel;
};

/**
 * @param {unknown} accessLevel
 * @returns {import('../types.js').PermsFsAccess}
 */
export const assertFsAccess = (accessLevel) => {
    if ( accessLevel !== 'read' && accessLevel !== 'write' && accessLevel !== 'link' ) {
        throw invalidArgument('access must be `read`, `write` or `link`');
    }
    return accessLevel;
};

/**
 * @param {unknown} folderName
 * @returns {PermsFolderName}
 */
export const assertFolderName = (folderName) => {
    if ( typeof folderName !== 'string' || ! FOLDER_NAMES.includes(folderName) ) {
        throw invalidArgument(
            `folder name must be one of: ${FOLDER_NAMES.join(', ')}`,
        );
    }
    return /** @type {PermsFolderName} */ (folderName);
};

/**
 * @param {unknown} create
 * @returns {import('../types.js').PermsCreateKind | undefined}
 */
export const assertCreateKind = (create) => {
    if (
        create !== undefined &&
        create !== true &&
        create !== false &&
        create !== 'dir' &&
        create !== 'file'
    ) {
        throw invalidArgument('`create` must be true, false, "dir", or "file"');
    }
    return create;
};

// The uuids the server takes as a team uid, in lowercase as teams carry them.
const TEAM_UID_SHAPE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;

/**
 * @param {unknown} teamUid
 * @returns {string}
 */
export const assertTeamUid = (teamUid) => {
    if ( typeof teamUid !== 'string' || ! TEAM_UID_SHAPE.test(teamUid) ) {
        throw invalidArgument('`team` must be a team uid');
    }
    return teamUid;
};

/**
 * Refuses a field the resource doesn't take, so a misspelled option fails
 * instead of being ignored.
 *
 * @param {Record<string, unknown>} details
 * @param {string[]} allowed
 */
export const assertKnownFields = (details, allowed) => {
    for ( const key of Object.keys(details) ) {
        if ( ! allowed.includes(key) ) {
            throw invalidArgument(
                `unknown field: ${key} (expected one of: ${allowed.join(', ')})`,
            );
        }
    }
};
