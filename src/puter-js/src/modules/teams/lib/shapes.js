// The `/teams` routes answer in the backend's `snake_case` wire keys. Mapping
// happens here so the published SDK shapes stay camelCase and any wire change
// lands in one file.

/** @typedef {import('../types.js').Team} Team */
/** @typedef {import('../types.js').TeamMember} TeamMember */
/** @typedef {import('../types.js').TeamAuditEntry} TeamAuditEntry */

/**
 * @param {Record<string, unknown>} row
 * @returns {Team}
 */
export function toTeam (row) {
    return {
        uid: /** @type {string} */ (row.uid),
        name: /** @type {string | null} */ (row.name ?? null),
        handle: /** @type {string | null} */ (row.handle ?? null),
        isOwner: row.is_owner === true,
        role: /** @type {import('../types.js').TeamMemberRole} */ (row.role),
        directoryEnabled: row.directory_enabled === true,
        require2fa: row.require_2fa === true,
        createdAt: /** @type {string} */ (row.created_at),
        // From `get()`, for the team's owner and admins.
        ...(row.seats ? { seats: /** @type {import('../types.js').TeamSeats} */ (row.seats) } : {}),
        // For the team's owner and admins.
        ...(typeof row.appsManageEnabled === 'boolean' ? { appsManageEnabled: row.appsManageEnabled } : {}),
    };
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
    return {
        username: /** @type {string} */ (row.username),
        // Account context only; an app's row carries none of these.
        ...(typeof row.org_owned === 'boolean' ? { orgOwned: row.org_owned } : {}),
        ...(typeof row.role === 'string' ? { role: /** @type {import('../types.js').TeamMemberRole} */ (row.role) } : {}),
        ...(typeof row.created_at === 'string' ? { createdAt: row.created_at } : {}),
        // Managers only, and what billing keys a seat's plan on.
        ...(typeof row.uuid === 'string' ? { uuid: row.uuid } : {}),
        ...(typeof row.disabled === 'boolean' ? { disabled: row.disabled } : {}),
        // Managers only; true until the account sets its own password.
        ...(typeof row.password_pending === 'boolean' ? { passwordPending: row.password_pending } : {}),
        ...(typeof row.twoFactor === 'boolean' ? { twoFactor: row.twoFactor } : {}),
    };
}

/**
 * @param {Record<string, unknown>} row
 * @returns {TeamAuditEntry}
 */
export function toAuditEntry (row) {
    return {
        action: /** @type {string} */ (row.action),
        reason: /** @type {string | null} */ (row.reason ?? null),
        username: /** @type {string | null} */ (row.username ?? null),
        actorUsername: /** @type {string | null} */ (row.actor_username ?? null),
        createdAt: /** @type {string} */ (row.created_at),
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
 * Applies `map` to whichever of the three list forms `result` is, leaving the
 * form itself alone.
 *
 * @template T
 * @param {unknown} result
 * @param {(row: Record<string, unknown>) => T} map
 * @returns {unknown}
 */
export function mapListResult (result, map) {
    if ( result !== null && typeof result === 'object' && Symbol.asyncIterator in result ) {
        const pages = /** @type {AsyncIterableIterator<{ items: Record<string, unknown>[] }>} */ (result);
        return (async function* () {
            for await ( const page of pages ) {
                yield { ...page, items: (page.items ?? []).map(map) };
            }
        })();
    }
    return Promise.resolve(result).then(value => {
        if ( Array.isArray(value) ) return value.map(map);
        const page = /** @type {{ items?: Record<string, unknown>[] }} */ (value);
        return { ...page, items: (page?.items ?? []).map(map) };
    });
}
