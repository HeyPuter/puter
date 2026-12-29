// Picks the known fields of each `/teams` answer. The routes answer in
// camelCase; for one release a field falls back to its older snake_case key.

/** @typedef {import('../types.js').Team} Team */
/** @typedef {import('../types.js').TeamMember} TeamMember */

/**
 * @param {Record<string, unknown>} row
 * @param {string} camel
 * @param {string} snake
 * @returns {unknown}
 */
const field = (row, camel, snake) => (row[camel] !== undefined ? row[camel] : row[snake]);

/**
 * Epoch milliseconds; an older server sends an ISO string.
 *
 * @param {unknown} value
 * @returns {number | null}
 */
const toMs = (value) => {
    if ( typeof value === 'number' ) return value;
    if ( typeof value !== 'string' ) return null;
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
};

/**
 * @param {Record<string, unknown>} row
 * @returns {Team}
 */
export function toTeam (row) {
    /** @type {Record<string, unknown>} */
    const team = {
        uid: row.uid,
        name: row.name ?? null,
        handle: row.handle ?? null,
        role: row.role,
        createdAt: toMs(field(row, 'createdAt', 'created_at')) ?? undefined,
        directoryEnabled: field(row, 'directoryEnabled', 'directory_enabled'),
        require2fa: field(row, 'require2fa', 'require_2fa'),
        features: row.features ?? undefined,
        // For the team's owner and admins.
        appsManageEnabled: row.appsManageEnabled,
        seats: row.seats ?? undefined,
    };
    // A field the server left out stays out.
    for ( const key of Object.keys(team) ) {
        if ( team[key] === undefined ) delete team[key];
    }
    return /** @type {Team} */ (/** @type {unknown} */ (team));
}

/**
 * @param {Record<string, unknown>} row
 * @returns {import('../types.js').TeamDirectoryEntry}
 */
export function toDirectoryEntry (row) {
    return {
        username: /** @type {string} */ (row.username),
        uuid: /** @type {string} */ (row.uuid),
        role: /** @type {import('../types.js').TeamMemberRole} */ (row.role),
    };
}

/**
 * @param {Record<string, unknown>} row
 * @returns {TeamMember}
 */
export function toMember (row) {
    /** @type {Record<string, unknown>} */
    const member = {
        uuid: row.uuid,
        username: row.username,
        name: row.name,
        email: row.email,
        role: row.role,
        orgOwned: field(row, 'orgOwned', 'org_owned'),
        disabled: row.disabled,
        passwordPending: field(row, 'passwordPending', 'password_pending'),
        twoFactor: row.twoFactor,
        createdAt: toMs(field(row, 'createdAt', 'created_at')) ?? undefined,
    };
    // An older server leaves some of these out, and every server an app's `name` and `email`.
    for ( const key of Object.keys(member) ) {
        if ( member[key] === undefined ) delete member[key];
    }
    return /** @type {TeamMember} */ (/** @type {unknown} */ (member));
}

/**
 * What `createMember()` resolves to: the member and its one-time password.
 *
 * @param {Record<string, unknown>} row
 * @returns {import('../types.js').CreatedTeamMember}
 */
export function toCreatedMember (row) {
    return {
        ...toMember(row),
        temporaryPassword: /** @type {string | null} */ (field(row, 'temporaryPassword', 'temporary_password')),
    };
}

/**
 * @param {Record<string, unknown>} row
 * @returns {import('../types.js').TemporaryCredential}
 */
export function toCredential (row) {
    return { temporaryPassword: /** @type {string} */ (field(row, 'temporaryPassword', 'temporary_password')) };
}

/**
 * @param {Record<string, unknown>} row
 * @returns {import('../types.js').TeamAppGrant}
 */
export function toAppGrant (row) {
    return {
        appUid: /** @type {string} */ (row.appUid),
        name: /** @type {string | null} */ (row.name ?? null),
        title: /** @type {string | null} */ (row.title ?? null),
        // With `all: true`, whose grant it is.
        ...(typeof row.userUuid === 'string' ? { userUuid: row.userUuid } : {}),
        ...(typeof row.username === 'string' ? { username: row.username } : {}),
    };
}

/**
 * A subteam is already camelCase on the wire; this keeps only its known fields.
 *
 * @param {Record<string, unknown>} row
 * @returns {import('../types.js').TeamSubteam}
 */
export function toSubteam (row) {
    return {
        uid: /** @type {string} */ (row.uid),
        name: /** @type {string} */ (row.name),
        managedBy: /** @type {import('../types.js').TeamSubteam['managedBy']} */ (row.managedBy),
        description: /** @type {string | null} */ (row.description ?? null),
        // Managers only.
        ...(row.externalId !== undefined ? { externalId: /** @type {string | null} */ (row.externalId) } : {}),
        memberCount: /** @type {number} */ (row.memberCount),
        version: /** @type {number} */ (row.version),
        createdAt: /** @type {number} */ (row.createdAt),
        updatedAt: /** @type {number} */ (row.updatedAt),
        // Listed by member, in a session.
        ...(row.memberRole !== undefined ? { memberRole: /** @type {'admin' | null} */ (row.memberRole) } : {}),
    };
}

/**
 * @param {Record<string, unknown>} row
 * @returns {import('../types.js').TeamSubteamMember}
 */
export function toSubteamMember (row) {
    return {
        uuid: /** @type {string} */ (row.uuid),
        username: /** @type {string} */ (row.username),
        addedAt: /** @type {number} */ (row.addedAt),
        // Managers only.
        ...(typeof row.disabled === 'boolean' ? { disabled: row.disabled } : {}),
        ...(typeof row.passwordPending === 'boolean' ? { passwordPending: row.passwordPending } : {}),
        ...(row.name !== undefined ? { name: /** @type {string | null} */ (row.name) } : {}),
        ...(row.email !== undefined ? { email: /** @type {string | null} */ (row.email) } : {}),
        // Sessions only.
        ...(row.role !== undefined ? { role: /** @type {'admin' | null} */ (row.role) } : {}),
        ...(row.teamRole !== undefined ? { teamRole: /** @type {import('../types.js').TeamMemberRole} */ (row.teamRole) } : {}),
    };
}

/**
 * @param {Record<string, unknown>} row
 * @returns {import('../types.js').TeamSubteamCandidate}
 */
export function toSubteamCandidate (row) {
    return {
        uuid: /** @type {string} */ (row.uuid),
        username: /** @type {string} */ (row.username),
        role: /** @type {import('../types.js').TeamMemberRole} */ (row.role),
        inSubteam: row.inSubteam === true,
    };
}

/**
 * @param {Record<string, unknown>} row
 * @returns {import('../types.js').TeamSubteamMemberResult}
 */
export function toSubteamMemberResult (row) {
    return {
        userUuid: /** @type {string} */ (row.userUuid),
        op: /** @type {'add' | 'remove'} */ (row.op),
        status: /** @type {import('../types.js').TeamSubteamMemberResult['status']} */ (row.status),
        ...(typeof row.code === 'string'
            ? { code: /** @type {import('../types.js').TeamSubteamMemberResult['code']} */ (row.code) }
            : {}),
        ...(typeof row.limit === 'number' ? { limit: row.limit } : {}),
    };
}

/**
 * Applies `map` to the items of a page, or of every page of a stream.
 *
 * @template T
 * @param {Promise<{ items: unknown[] }> | AsyncIterableIterator<{ items: unknown[] }>} result
 * @param {(row: Record<string, unknown>) => T} map
 * @returns {Promise<import('../../../lib/types.js').ListPage<T>> | AsyncIterableIterator<import('../../../lib/types.js').ListPage<T>>}
 */
export function mapListResult (result, map) {
    /** @param {{ items?: unknown[] }} page */
    const mapPage = page => ({
        ...page,
        items: (page?.items ?? []).map(row => map(/** @type {Record<string, unknown>} */ (row))),
    });
    if ( Symbol.asyncIterator in result ) {
        const pages = result;
        return (async function* () {
            for await ( const page of pages ) yield mapPage(page);
        })();
    }
    return (async () => mapPage(await result))();
}
