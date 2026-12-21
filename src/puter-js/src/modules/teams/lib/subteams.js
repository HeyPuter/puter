import { PuterJSError } from '../../../lib/PuterJSError.js';
import { requireSegment } from './req.js';

/** Most accounts one `changeSubteamMembers()` call takes. */
export const MAX_SUBTEAM_MEMBERS_PER_CALL = 100;

/**
 * @param {string} uid
 * @returns {string}
 */
export function subteamsRoute (uid) {
    return `/teams/${requireSegment(uid, 'uid')}/subteams`;
}

/**
 * @param {string} uid
 * @param {string} subteamUid
 * @returns {string}
 */
export function subteamRoute (uid, subteamUid) {
    return `${subteamsRoute(uid)}/${requireSegment(subteamUid, 'subteamUid')}`;
}

/**
 * Checks the fields `createSubteam()` and `updateSubteam()` send, and returns
 * only those that were given.
 *
 * @param {unknown} input
 * @param {{ requireName: boolean }} opts
 * @returns {{ name?: string, description?: string | null }}
 */
export function subteamFields (input, { requireName }) {
    if ( input === null || typeof input !== 'object' || Array.isArray(input) ) {
        throw new PuterJSError('The subteam\'s fields must be an object', 'invalid_request');
    }
    const { name, description } = /** @type {Record<string, unknown>} */ (input);
    /** @type {{ name?: string, description?: string | null }} */
    const fields = {};
    if ( name !== undefined || requireName ) {
        if ( typeof name !== 'string' || name.trim() === '' ) {
            throw new PuterJSError('`name` is required', 'invalid_request');
        }
        fields.name = name;
    }
    if ( description !== undefined ) {
        if ( description !== null && typeof description !== 'string' ) {
            throw new PuterJSError('`description` must be a string or null', 'invalid_request');
        }
        fields.description = description;
    }
    if ( Object.keys(fields).length === 0 ) {
        throw new PuterJSError('Pass `name` or `description` to change', 'invalid_request');
    }
    return fields;
}

/**
 * Checks the accounts `changeSubteamMembers()` adds and removes.
 *
 * @param {unknown} change
 * @returns {{ add?: string[], remove?: string[] }}
 */
export function subteamMemberChange (change) {
    if ( change === null || typeof change !== 'object' || Array.isArray(change) ) {
        throw new PuterJSError('`change` must be { add?, remove? }', 'invalid_request');
    }
    const { add, remove } = /** @type {Record<string, unknown>} */ (change);
    /** @type {{ add?: string[], remove?: string[] }} */
    const body = {};
    for ( const [field, list] of /** @type {const} */ ([['add', add], ['remove', remove]]) ) {
        if ( list === undefined ) continue;
        if ( ! Array.isArray(list) || ! list.every(item => typeof item === 'string' && item !== '') ) {
            throw new PuterJSError(`\`${field}\` must be a list of account uuids`, 'invalid_request');
        }
        body[field] = [...list];
    }
    const count = (body.add?.length ?? 0) + (body.remove?.length ?? 0);
    if ( count === 0 ) {
        throw new PuterJSError('Name accounts to add or remove', 'invalid_request');
    }
    if ( count > MAX_SUBTEAM_MEMBERS_PER_CALL ) {
        throw new PuterJSError(
            `At most ${MAX_SUBTEAM_MEMBERS_PER_CALL} accounts can change at once`,
            'invalid_request',
        );
    }
    if ( body.add?.some(uuid => body.remove?.includes(uuid)) ) {
        throw new PuterJSError('An account can\'t be both added and removed', 'invalid_request');
    }
    return body;
}

/**
 * The filters `listSubteams()` sends with every page, under their query names.
 *
 * @param {unknown} options
 * @returns {Record<string, string>}
 */
export function subteamFilter (options) {
    const { userUuid, name, namePrefix, externalId } = /** @type {Record<string, unknown>} */ (
        typeof options === 'object' && options !== null ? options : {}
    );
    /** @type {Record<string, string>} */
    const query = {};
    for ( const [field, key, value] of /** @type {const} */ ([
        ['userUuid', 'member', userUuid],
        ['name', 'name', name],
        ['namePrefix', 'namePrefix', namePrefix],
        ['externalId', 'externalId', externalId],
    ]) ) {
        if ( value === undefined ) continue;
        if ( typeof value !== 'string' || value === '' ) {
            throw new PuterJSError(`\`${field}\` must be a non-empty string`, 'invalid_request');
        }
        query[key] = value;
    }
    if ( query.name !== undefined && query.namePrefix !== undefined ) {
        throw new PuterJSError('Pass `name` or `namePrefix`, not both', 'invalid_request');
    }
    return query;
}
