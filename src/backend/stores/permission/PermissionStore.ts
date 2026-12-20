/*
 * Copyright (C) 2024-present Puter Technologies Inc.
 *
 * This file is part of Puter.
 *
 * Puter is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import {
    CACHE_TOMBSTONE_SUFFIX,
    CACHE_TOMBSTONE_TTL_SECONDS,
    PuterStore,
    readCacheValues,
} from '../types';
import { execTogether } from '../../clients/redis/execTogether.js';
import type { LayerInstances } from '../../types';
import type { puterStores } from '../index';
import { PermissionUtil } from '../../services/permission/permissionUtil';
import {
    PERM_KEY_PREFIX,
    PERMISSION_CACHE_GENERATION_LOCAL_TTL_SECONDS,
    PERMISSION_CACHE_GENERATION_TTL_SECONDS,
    PERMISSION_SCAN_CACHE_TTL_SECONDS,
} from '../../services/permission/consts';
import { chunk, runWithConcurrencyLimit } from '../../util/concurrency';
import { kv } from '../../util/kvSingleton';
import { fitsCharset } from '../../util/narrowCharset';
import { clampLimit, keysetPage, openIdCursor } from '../../util/pagination';
import { bumpGeneration } from '../../util/redisGeneration';
import { escapeLike } from '../../util/sqlLike';
import type { UserRow } from '../user/UserStore';

// Short TTLs: FK CASCADE on user/app delete + PermissionService rewriters
// can touch rows this store's mutators never see.
const U2A_CACHE_TTL_SECONDS = 5 * 60;
const D2A_CACHE_TTL_SECONDS = 5 * 60;
const U2U_CACHE_TTL_SECONDS = 5 * 60;
/**
 * Grants a holder may have and still be cached as one row set. Past it, each
 * check reads only the permissions it names, so a check costs the same however
 * many grants the holder has.
 */
export const U2U_CACHE_MAX_ROWS = 200;
/** Cached in place of the row set for a holder past {@link U2U_CACHE_MAX_ROWS}. */
const U2U_TOO_MANY = 'too-many';
const TOKEN_CACHE_TTL_SECONDS = 10 * 60;
// Rows per INSERT; five parameters each stays under SQLite's 999 limit.
const ACCESS_TOKEN_PERM_INSERT_CHUNK = 100;

const AUDIT_PAGE_SIZE = 50;
const MAX_AUDIT_PAGE_SIZE = 200;
/** Flat-entry prefix scans one subtree revoke keeps in flight. */
export const FLAT_PERM_SCAN_CONCURRENCY = 4;

/**
 * Grants one exact-match delete names, so a large subtree stays well under
 * every engine's limit on bound parameters.
 */
export const U2U_EXACT_DELETE_CHUNK = 500;
/** Bound parameters one holder/permission pair delete carries, under 999. */
export const U2U_PAIR_DELETE_MAX_BINDS = 900;
/** Flat entries one page of a deleted holder's purge lists, and the pages. */
const HELD_FLAT_PURGE_PAGE = 500;
const HELD_FLAT_PURGE_MAX_PAGES = 200;
/** Groups and members read for a deleted issuer; past these the TTLs apply. */
const ISSUED_GROUPS_CAP = 200;
const ISSUED_GROUP_MEMBERS_CAP = 2000;

/** The user-to-app grant a user's first sign-in to an app records. */
export const APP_AUTHENTICATED_FLAG = 'flag:app-is-authenticated';

const INSTALLED_APPS_ORDER_COLUMNS = {
    id: 'apps.id',
    name: 'apps.name',
    uid: 'apps.uid',
    title: 'apps.title',
    installed_at: 'installed_at',
} as const;
export type InstalledAppsOrder = keyof typeof INSTALLED_APPS_ORDER_COLUMNS;
export const INSTALLED_APPS_ORDERS = Object.keys(
    INSTALLED_APPS_ORDER_COLUMNS,
) as InstalledAppsOrder[];

// Re-export for back-compat — PermissionService et al. import `UserRow` from here.
// The canonical definition lives in `UserStore`, which owns the user table.
export type { UserRow };

// -- Types ------------------------------------------------------------

export interface FlatPermValue {
    permission?: string;
    issuer_user_id?: number;
    deleted?: boolean;
    [k: string]: unknown;
}

type DbRead = (
    query: string,
    params: unknown[],
) => Promise<Record<string, unknown>[]>;

export interface GroupMember {
    id: number;
    uuid: string | null;
}

export interface LinkedUserUserPermRow {
    holder_user_id: number;
    issuer_user_id: number;
    permission: string;
    extra: Record<string, unknown>;
    [k: string]: unknown;
}

export interface LinkedUserAppPermRow {
    user_id: number;
    app_id: number;
    permission: string;
    extra: Record<string, unknown>;
    [k: string]: unknown;
}

/** An app a user granted one permission to, from `listAppsWithUserAppPerm`. */
export type GrantedAppRow = {
    uid: string;
    name: string;
    title: string;
    index_url: string;
    description: string | null;
    icon?: unknown;
    /** The grant's `extra.via`; null when the grant names none. */
    via: string | null;
};

export interface LinkedUserGroupPermRow {
    user_id: number;
    group_id: number;
    permission: string;
    extra: Record<string, unknown>;
    [k: string]: unknown;
}

export interface AccessTokenPermRow {
    token_uid: string;
    permission: string;
    [k: string]: unknown;
}

export interface AuditEntry {
    action: 'grant' | 'revoke';
    reason: string;
    /** Recorded on the row, and read back by whoever reads the trail. */
    extra?: Record<string, unknown> | null;
    [k: string]: unknown;
}

/** One user-to-app or dev-to-app audit row. */
export type AppPermAuditEntry = AuditEntry & {
    user_id: number;
    app_id: number;
    permission: string;
};

/** One user-to-user audit row, as read back. */
export interface UserUserAuditRow {
    id: number;
    /** Null once that account is deleted; the FK columns are ON DELETE SET NULL. */
    issuer_user_id: number | null;
    holder_user_id: number | null;
    permission: string;
    action: string | null;
    extra: Record<string, unknown> | null;
    created_at: unknown;
}

/** What a read of the user-to-user audit trail may be narrowed to. */
export interface UserUserAuditFilter {
    issuerUserId?: number;
    holderUserId?: number;
    permissions?: string[];
    /**
     * Rows under these roots are kept only where the component after the root
     * is `ownerUuid`, for families whose grants name the owner of what they
     * grant. Narrows the other fields; it is not a filter on its own.
     */
    ownedRoots?: { roots: readonly string[]; ownerUuid: string };
}

/** One entry in the flat KV view, as addressed by a delete. */
export interface FlatPermRef {
    holderUserId: number;
    permission: string;
}

/**
 * A prefix as `subtreeClause` wants it. A caller may write the delimiter it is
 * matching under (`fs:`) or leave it off (`fs:<uuid>`); both mean the same
 * subtree, and the clause supplies the delimiter itself.
 */
const subtreeRoot = (prefix: string): string =>
    prefix.endsWith(':') ? prefix.slice(0, -1) : prefix;

/** A flat entry's issuer id, or null when it names none usable. */
const flatIssuerId = (value: FlatPermValue): number | null => {
    const id = Number(value.issuer_user_id);
    return Number.isFinite(id) && id > 0 ? id : null;
};

/** Match a permission and everything beneath it. */
const subtreeClause = (
    permissions: string[],
): { where: string; params: string[] } => ({
    where: permissions
        .map(() => "(`permission` = ? OR `permission` LIKE ? ESCAPE '!')")
        .join(' OR '),
    params: permissions.flatMap((permission) => [
        permission,
        `${escapeLike(permission)}:%`,
    ]),
});

/** Whether `permission` is `root` or beneath it, comparing case exactly. */
const inSubtree = (permission: string, root: string): boolean =>
    permission === root || permission.startsWith(`${root}:`);

/** `roots` less any at or beneath another of them, which that one's scan covers. */
const outermostRoots = (roots: readonly string[]): string[] => {
    const all = new Set(roots);
    return [...all].filter((root) => {
        for (
            let at = root.indexOf(':');
            at !== -1;
            at = root.indexOf(':', at + 1)
        )
            if (all.has(root.slice(0, at))) return false;
        return true;
    });
};

/**
 * PermissionStore owns the _persistence_ side of permissions:
 *
 * - SQL CRUD + audit inserts for all permission tables
 * - Flat KV reads/writes under `PERM_KEY_PREFIX` (system namespace)
 * - Redis scan-cache get/set/invalidate
 *
 * It does NOT own semantics — rewriters, implicators, exploders, and the
 * `scan()` algorithm all live on PermissionService. This store is just I/O.
 */
export class PermissionStore extends PuterStore {
    declare protected stores: LayerInstances<typeof puterStores>;

    override onServerStart(): void {
        this.#subscribeRemoteGenerationBumps();
        this.#subscribeRemoteFlatInvalidations();
    }

    /**
     * Apply a peer region's flat-permission deletes. Independent of whether the
     * KV table replicates: a redundant delete is a no-op, a needed one is the
     * only thing that makes the revoke real there.
     */
    #subscribeRemoteFlatInvalidations(): void {
        this.clients.event.on(
            'outer.permission.flatInvalidated',
            async (_key, data, meta) => {
                if (!(meta as { from_outside?: boolean })?.from_outside) return;
                const raw = (data as { entries?: unknown })?.entries;
                if (!Array.isArray(raw)) return;
                const entries = raw.filter(
                    (entry): entry is FlatPermRef =>
                        typeof (entry as FlatPermRef)?.holderUserId ===
                            'number' &&
                        typeof (entry as FlatPermRef)?.permission ===
                            'string' &&
                        (entry as FlatPermRef).permission !== '',
                );
                if (entries.length === 0) return;
                // Guarded: a transient KV error applying a peer's delete must
                // not become an unhandled rejection. The entry stays until the
                // next invalidation or its TTL — same as a lost event.
                try {
                    await this.#applyFlatUserPermDeletes(entries);
                } catch (err) {
                    console.warn(
                        '[PermissionStore] failed to apply remote flat-perm deletes:',
                        err,
                    );
                }
            },
        );
    }

    /**
     * Apply a peer region's cache-generation bumps. Our own emit reaches local
     * listeners too, and that half already ran before it went out.
     */
    #subscribeRemoteGenerationBumps(): void {
        this.clients.event.on(
            'outer.permission.generationBumped',
            (_key, data, meta) => {
                if (!(meta as { from_outside?: boolean })?.from_outside) return;
                const raw = (data as { actorUids?: unknown })?.actorUids;
                if (!Array.isArray(raw)) return;
                const actorUids = raw.filter(
                    (uid): uid is string =>
                        typeof uid === 'string' && uid !== '',
                );
                if (actorUids.length === 0) return;
                void Promise.all(
                    actorUids.map((uid) => this.#applyCacheGenerationBump(uid)),
                );
            },
        );
    }

    // -- Flat view (KV under system namespace) ------------------------

    /**
     * Read the flat user-to-user permissions for a holder across a set of
     * permission strings. Returns the KV values that exist; missing keys are
     * filtered out.
     */
    async getFlatUserPerms(
        holderUserId: number,
        permissions: string[],
    ): Promise<FlatPermValue[]> {
        const found = await this.getFlatUserPermsForRefs(
            [...new Set(permissions)].map((permission) => ({
                holderUserId,
                permission,
            })),
        );
        return found.map(({ value }) => value);
    }

    /**
     * Drops entries whose issuer is gone, deleting them off the request path.
     * Issuers in `knownUsers` (rows the caller already read) aren't read
     * again.
     */
    async withoutOrphanedFlatPerms<
        T extends { ref: FlatPermRef; value: FlatPermValue },
    >(
        items: T[],
        knownUsers?: Map<number, UserRow>,
    ): Promise<{ kept: T[]; issuers: Map<number, UserRow> }> {
        const ids = [
            ...new Set(items.map(({ value }) => flatIssuerId(value))),
        ].filter((id): id is number => id !== null);
        const issuers = new Map<number, UserRow>();
        const unknown: number[] = [];
        for (const id of ids) {
            const user = knownUsers?.get(id);
            if (user) issuers.set(id, user);
            else unknown.push(id);
        }
        if (unknown.length > 0) {
            const read = await this.stores.user.getByIds(unknown);
            for (const [id, user] of read) issuers.set(id, user);
            // A lagging replica can miss part of a batch; the primary decides.
            const missing = unknown.filter((id) => !issuers.has(id));
            if (missing.length > 0) {
                const reread =
                    await this.stores.user.getByIdsFromPrimary(missing);
                for (const [id, user] of reread) issuers.set(id, user);
            }
        }

        const orphaned: T[] = [];
        const kept = items.filter((item) => {
            const issuerId = flatIssuerId(item.value);
            if (issuerId === null || issuers.has(issuerId)) return true;
            orphaned.push(item);
            return false;
        });
        if (orphaned.length > 0) {
            void (async () => {
                try {
                    await this.#deleteOrphanedFlatPerms(orphaned);
                } catch (e) {
                    console.warn(
                        '[PermissionStore] orphaned flat entries kept:',
                        e,
                    );
                }
            })();
        }
        return { kept, issuers };
    }

    /** Only where the entry still names the gone issuer; a fresh grant stays. */
    async #deleteOrphanedFlatPerms(
        orphaned: Array<{ ref: FlatPermRef; value: FlatPermValue }>,
    ): Promise<void> {
        const goneBy = new Map(
            orphaned.map(({ ref, value }) => [
                `${ref.holderUserId}:${ref.permission}`,
                flatIssuerId(value),
            ]),
        );
        const current = await this.getFlatUserPermsForRefs(
            orphaned.map(({ ref }) => ref),
        );
        const stale = current
            .filter(
                ({ ref, value }) =>
                    flatIssuerId(value) ===
                    goneBy.get(`${ref.holderUserId}:${ref.permission}`),
            )
            .map(({ ref }) => ref);
        if (stale.length > 0) await this.delFlatUserPerms(stale);
    }

    /**
     * Write a single flat user-to-user permission entry to KV.
     *
     * `opts.expireAt` (epoch seconds) marks the entry as a derived cache warm
     * rather than an authoritative grant: warms self-expire so a warm that
     * raced a concurrent revoke cannot re-materialize the grant indefinitely.
     * Grant-path writes omit it and are permanent.
     */
    async setFlatUserPerm(
        holderUserId: number,
        permission: string,
        value: FlatPermValue,
        opts: { expireAt?: number } = {},
    ): Promise<void> {
        const key = PermissionUtil.join(
            PERM_KEY_PREFIX,
            String(holderUserId),
            permission,
        );
        await this.stores.kv.set({ key, value, expireAt: opts.expireAt });
    }

    /** Delete a single flat user-to-user permission entry from KV. */
    async delFlatUserPerm(
        holderUserId: number,
        permission: string,
    ): Promise<void> {
        await this.delFlatUserPerms([{ holderUserId, permission }]);
    }

    /**
     * Delete many flat entries and tell peer regions once. Retiring a shared
     * directory can touch hundreds of grants; one event per grant would put
     * that whole fan-out on the cross-region path.
     */
    async delFlatUserPerms(entries: FlatPermRef[]): Promise<void> {
        if (entries.length === 0) return;
        await this.#applyFlatUserPermDeletes(entries);
        try {
            this.clients.event.emit(
                'outer.permission.flatInvalidated',
                { entries },
                {},
            );
        } catch {
            // Peer regions keep the entries until their KV replicates.
        }
    }

    /**
     * Delete every flat entry one holder has, a page at a time. For an account
     * that is gone: its SQL rows cascaded, these are keyed on its id.
     */
    async purgeFlatUserPermsHeldBy(holderUserId: number): Promise<number> {
        const prefix = `${PermissionUtil.join(PERM_KEY_PREFIX, String(holderUserId))}:`;
        let purged = 0;
        let cursor: string | undefined;
        for (let page = 0; page < HELD_FLAT_PURGE_MAX_PAGES; page++) {
            const { res } = await this.stores.kv.list({
                as: 'keys',
                keyPrefix: prefix,
                limit: HELD_FLAT_PURGE_PAGE,
                ...(cursor ? { cursor } : {}),
            });
            const { items, cursor: next } = res as {
                items: string[];
                cursor?: string;
            };
            await this.delFlatUserPerms(
                items.map((key) => ({
                    holderUserId,
                    permission: PermissionUtil.unescape_permission_component(
                        key.slice(prefix.length),
                    ),
                })),
            );
            purged += items.length;
            if (!next) break;
            cursor = next;
        }
        return purged;
    }

    /** Local half of a flat delete. Never emits, so a remote one can't loop. */
    async #applyFlatUserPermDeletes(entries: FlatPermRef[]): Promise<void> {
        await this.stores.kv.batchDel({
            keys: entries.map(({ holderUserId, permission }) =>
                PermissionUtil.join(
                    PERM_KEY_PREFIX,
                    String(holderUserId),
                    permission,
                ),
            ),
        });
    }

    // -- SQL: user-to-user permissions -------------------------------

    async readLinkedUserUserPerms(
        holderUserId: number,
        permissions: string[],
    ): Promise<LinkedUserUserPermRow[]> {
        if (permissions.length === 0) return [];
        const { tombstoned, raw } = await this.readCacheUnlessDeleted(
            this.#u2uCacheKey(holderUserId),
        );
        const read = this.#grantRead(tombstoned);
        const rows =
            this.#parseCachedUserUserPerms(raw) ??
            (await this.#loadUserUserPerms(holderUserId, read));
        return this.#pickUserUserPerms(holderUserId, rows, permissions, read);
    }

    /**
     * Read-after-write variant of {@link readLinkedUserUserPerms}: skips the row
     * cache and queries the primary, so a check that immediately follows a
     * write on this holder cannot be misled by replica lag or by a stale cached
     * row set. Re-warms the cache with what the primary returned — the plain
     * read path would otherwise re-cache the replica's stale view.
     */
    async readLinkedUserUserPermsFromPrimary(
        holderUserId: number,
        permissions: string[],
    ): Promise<LinkedUserUserPermRow[]> {
        if (permissions.length === 0) return [];
        const pread = this.#grantRead(true);
        const rows = await this.#loadUserUserPerms(holderUserId, pread);
        return this.#pickUserUserPerms(holderUserId, rows, permissions, pread);
    }

    /**
     * Batched {@link readLinkedUserUserPerms} across holders: an indexed `holder
     * IN … AND permission IN …` read instead of one row-set per holder, which
     * on a cold cache fans a listing page out into that many queries.
     */
    async readLinkedUserUserPermsForHolders(
        holderUserIds: number[],
        permissions: string[],
    ): Promise<LinkedUserUserPermRow[]> {
        const holders = [...new Set(holderUserIds)].filter((id) =>
            Number.isFinite(id),
        );
        const perms = [...new Set(permissions)];
        if (holders.length === 0 || perms.length === 0) return [];

        const changed = await this.tombstonedCacheKeys(
            holders.map((holder) => this.#u2uCacheKey(holder)),
        );
        return this.#selectUserUserPermsIn(
            this.#grantRead(changed.size > 0),
            holders,
            perms,
        );
    }

    /**
     * Batched {@link getFlatUserPerms} across holders — one multi-get for all of
     * a listing page's (holder, permission) pairs. Entries come back paired
     * with the ref they answer, because a flat value doesn't name its holder.
     */
    async getFlatUserPermsForRefs(
        refs: FlatPermRef[],
    ): Promise<Array<{ ref: FlatPermRef; value: FlatPermValue }>> {
        if (refs.length === 0) return [];
        const keys = refs.map(({ holderUserId, permission }) =>
            PermissionUtil.join(
                PERM_KEY_PREFIX,
                String(holderUserId),
                permission,
            ),
        );
        const { res } = await this.stores.kv.get({ key: keys });
        const values = Array.isArray(res) ? res : [res];
        const out: Array<{ ref: FlatPermRef; value: FlatPermValue }> = [];
        for (let i = 0; i < refs.length; i++) {
            const value = values[i];
            if (value !== null && typeof value === 'object') {
                out.push({ ref: refs[i], value: value as FlatPermValue });
            }
        }
        return out;
    }

    async upsertUserUserPerm(
        holderUserId: number,
        issuerUserId: number,
        permission: string,
        extra: Record<string, unknown>,
    ): Promise<void> {
        const upsertClause = this.clients.db.upsertClause(
            ['holder_user_id', 'issuer_user_id', 'permission'],
            ['extra'],
        );
        await this.clients.db.write(
            'INSERT INTO `user_to_user_permissions` (`holder_user_id`, `issuer_user_id`, `permission`, `extra`) ' +
                `VALUES (?, ?, ?, ?) ${upsertClause}`,
            [
                holderUserId,
                issuerUserId,
                permission,
                JSON.stringify(extra),
                JSON.stringify(extra),
            ],
        );
        await this.tombstoneCacheKeys([this.#u2uCacheKey(holderUserId)]);
    }

    /**
     * Remove one issuer's grant. Scoped to the issuer because grants are keyed
     * on (holder, issuer, permission) — two people can grant the same access
     * independently, and one withdrawing must not take the other's with it.
     *
     * Returns whether a row was actually deleted.
     */
    async deleteUserUserPermByHolder(
        holderUserId: number,
        permission: string,
        issuerUserId: number,
    ): Promise<boolean> {
        const { scope, params } = this.#issuerHolderScope(
            holderUserId,
            issuerUserId,
            [permission],
        );
        const result = await this.clients.db.write(
            `DELETE FROM \`user_to_user_permissions\` WHERE ${scope}`,
            params,
        );
        if (!result.anyRowsAffected) return false;
        await this.tombstoneCacheKeys([this.#u2uCacheKey(holderUserId)]);
        return true;
    }

    /**
     * {@link deleteUserUserPermByHolder} for several permissions in one
     * statement. Returns the ones that were there to delete.
     */
    async deleteUserUserPermsByHolder(
        holderUserId: number,
        permissions: readonly string[],
        issuerUserId: number,
    ): Promise<string[]> {
        // One permission needs no lookup: the delete says whether it was there.
        if (new Set(permissions).size === 1) {
            const [permission] = permissions;
            return (await this.deleteUserUserPermByHolder(
                holderUserId,
                permission,
                issuerUserId,
            ))
                ? [permission]
                : [];
        }
        const found = await this.findUserUserPermsByIssuer(
            holderUserId,
            issuerUserId,
            permissions,
        );
        if (found.length === 0) return [];

        const { scope, params } = this.#issuerHolderScope(
            holderUserId,
            issuerUserId,
            permissions,
        );
        await this.clients.db.write(
            `DELETE FROM \`user_to_user_permissions\` WHERE ${scope}`,
            params,
        );
        await this.tombstoneCacheKeys([this.#u2uCacheKey(holderUserId)]);
        return found;
    }

    /**
     * Which of `permissions` this issuer granted this holder. A point lookup on
     * the table's key.
     */
    async findUserUserPermsByIssuer(
        holderUserId: number,
        issuerUserId: number,
        permissions: readonly string[],
    ): Promise<string[]> {
        if (permissions.length === 0) return [];
        const { scope, params } = this.#issuerHolderScope(
            holderUserId,
            issuerUserId,
            permissions,
        );
        const rows = await this.clients.db.pread(
            `SELECT \`permission\` FROM \`user_to_user_permissions\` WHERE ${scope}`,
            params,
        );
        return rows.map((row) => String(row.permission));
    }

    /**
     * One issuer's grants of `permissions` to one holder, matched byte for byte
     * as checks and the flat view match them. MySQL's column collation folds
     * case, so there the indexed comparison is narrowed by a binary one.
     */
    #issuerHolderScope(
        holderUserId: number,
        issuerUserId: number,
        permissions: readonly string[],
    ): { scope: string; params: unknown[] } {
        const unique = this.#matchable(permissions);
        if (unique.length === 0) return { scope: '1 = 0', params: [] };
        const list = unique.map(() => '?').join(', ');
        const exact = this.clients.db.case({
            mysql: {
                sql: `\`permission\` IN (${list}) AND CAST(\`permission\` AS BINARY) IN (${list})`,
                params: [...unique, ...unique],
            },
            otherwise: { sql: `\`permission\` IN (${list})`, params: unique },
        });
        return {
            scope: `\`holder_user_id\` = ? AND \`issuer_user_id\` = ? AND ${exact.sql}`,
            params: [holderUserId, issuerUserId, ...exact.params],
        };
    }

    /**
     * `permissions` without duplicates and, on MySQL, without the values its
     * ascii `permission` columns cannot hold: such a value matches no row, and
     * in an `IN` list it fails the statement.
     */
    #matchable(permissions: readonly string[]): string[] {
        const unique = [...new Set(permissions)];
        if (this.clients.db.engineName !== 'mysql') return unique;
        return unique.filter((permission) => fitsCharset(permission, 'ascii'));
    }

    /**
     * The grants an account issued, as flat-view refs. Read before the account
     * row goes: the SQL rows cascade with it, the holders' flat entries do
     * not.
     */
    async listUserUserPermRefsIssuedBy(
        issuerUserId: number,
    ): Promise<FlatPermRef[]> {
        // Primary: a grant the replica lacks would keep its flat entry forever.
        const rows = (await this.clients.db.pread(
            'SELECT `holder_user_id`, `permission` FROM `user_to_user_permissions` ' +
                'WHERE `issuer_user_id` = ?',
            [issuerUserId],
        )) as Array<{ holder_user_id: number; permission: string }>;
        return rows.map((row) => ({
            holderUserId: row.holder_user_id,
            permission: row.permission,
        }));
    }

    /** Drops these holders' cached grant rows, for rows that cascaded away. */
    async markUserUserPermsChanged(holderUserIds: number[]): Promise<void> {
        const ids = [...new Set(holderUserIds.map(Number))].filter((id) =>
            Number.isFinite(id),
        );
        await this.tombstoneCacheKeys(ids.map((id) => this.#u2uCacheKey(id)));
    }

    /**
     * The primary when a grant may be too new for a replica to have it, or a
     * cached reading was just tombstoned.
     */
    #grantRead(primary: boolean): DbRead {
        return primary
            ? this.clients.db.pread.bind(this.clients.db)
            : this.clients.db.read.bind(this.clients.db);
    }

    /** The group analogue: a deleted node's group grants must go with it. */
    async deleteUserGroupPermsByPermissionPrefixes(
        permissions: string[],
        {
            primary = false,
            onlyRowsRead = false,
        }: { primary?: boolean; onlyRowsRead?: boolean } = {},
    ): Promise<{
        rows: Array<{ group_id: number; permission: string }>;
        members: GroupMember[];
    }> {
        if (permissions.length === 0) return { rows: [], members: [] };
        const { where, params } = subtreeClause(permissions);

        const rows = (await this.#grantRead(primary)(
            'SELECT `group_id`, `permission` FROM `user_to_group_permissions` ' +
                `WHERE ${where}`,
            params,
        )) as Array<{ group_id: number; permission: string }>;
        if (rows.length === 0) return { rows, members: [] };

        const groupIds = [...new Set(rows.map((row) => Number(row.group_id)))];
        // `onlyRowsRead`: only the groups read, whose members are the ones
        // invalidated, so a group a replica missed is left for a primary sweep.
        const { members } = await this.#deleteGroupGrants(groupIds, () =>
            onlyRowsRead
                ? this.clients.db.write(
                      'DELETE FROM `user_to_group_permissions` WHERE `group_id` IN ' +
                          `(${groupIds.map(() => '?').join(', ')}) AND (${where})`,
                      [...groupIds, ...params],
                  )
                : this.clients.db.write(
                      `DELETE FROM \`user_to_group_permissions\` WHERE ${where}`,
                      params,
                  ),
        );
        return { rows, members };
    }

    /**
     * Delete every user-to-user grant at or beneath any of `permissions`, in
     * one scan, clearing the flat KV view of the rows read, and return those
     * rows so the caller can audit them and bust caches. With `onlyRowsRead`,
     * only the rows read are deleted, so a grant a replica missed keeps its row
     * and flat entry for a primary sweep to find.
     *
     * The subject lives in the permission text rather than a column, so no
     * foreign key can cascade it — this is how a deleted fsentry's grants get
     * withdrawn. `permission` has no index, so this is a table scan: fine on
     * deletion, never on a hot path.
     */
    async deleteUserUserPermsByPermissionPrefixes(
        permissions: string[],
        {
            primary = false,
            onlyRowsRead = false,
        }: { primary?: boolean; onlyRowsRead?: boolean } = {},
    ): Promise<
        Array<{
            holder_user_id: number;
            issuer_user_id: number;
            permission: string;
        }>
    > {
        if (permissions.length === 0) return [];
        const { where, params } = subtreeClause(permissions);

        const rows = (await this.#grantRead(primary)(
            'SELECT `holder_user_id`, `issuer_user_id`, `permission` FROM `user_to_user_permissions` ' +
                `WHERE ${where}`,
            params,
        )) as Array<{
            holder_user_id: number;
            issuer_user_id: number;
            permission: string;
        }>;
        if (rows.length === 0) return [];

        if (onlyRowsRead) await this.#deleteUserUserPermPairs(rows);
        else
            await this.clients.db.write(
                `DELETE FROM \`user_to_user_permissions\` WHERE ${where}`,
                params,
            );

        // One batched invalidation, so retiring a busy directory doesn't put a
        // row-sized fan-out on the cross-region path.
        await this.delFlatUserPerms(
            rows.map((row) => ({
                holderUserId: row.holder_user_id,
                permission: row.permission,
            })),
        );

        const keys = [
            ...new Set(rows.map((r) => this.#u2uCacheKey(r.holder_user_id))),
        ];
        if (keys.length > 0) await this.tombstoneCacheKeys(keys);

        return rows;
    }

    /**
     * Delete these holders' rows for exactly these permissions, compared byte
     * for byte, in one transaction: a failed chunk rolls back the others.
     */
    async #deleteUserUserPermPairs(
        rows: Array<{ holder_user_id: number; permission: string }>,
    ): Promise<void> {
        const pairs = [
            ...new Map(
                rows.map((row) => [
                    `${row.holder_user_id}:${row.permission}`,
                    [Number(row.holder_user_id), row.permission] as const,
                ]),
            ).values(),
        ];
        // `=` folds case on MySQL, which would take a `:READ` row with `:read`.
        const exact = this.clients.db.engineName === 'mysql';
        const match = exact
            ? '(`holder_user_id` = ? AND `permission` = ? AND CAST(`permission` AS BINARY) = ?)'
            : '(`holder_user_id` = ? AND `permission` = ?)';
        const perStatement = Math.floor(
            U2U_PAIR_DELETE_MAX_BINDS / (exact ? 3 : 2),
        );
        await this.clients.db.batchWrite(
            chunk(pairs, perStatement).map((batch) => ({
                statement:
                    'DELETE FROM `user_to_user_permissions` WHERE ' +
                    batch.map(() => match).join(' OR '),
                values: batch.flatMap(([holder, permission]) =>
                    exact
                        ? [holder, permission, permission]
                        : [holder, permission],
                ),
            })),
        );
    }

    /**
     * The same subtree delete, narrowed to one issuer's grants to one holder.
     *
     * Withdrawing a share names a person, not a region: two people granted on
     * the same prefix hold two independent grants, and taking one back must not
     * take the other's with it. Returns the permissions removed, so the caller
     * can audit them and announce each one.
     */
    async deleteUserUserPermSubtreeForHolder(
        holderUserId: number,
        issuerUserId: number,
        permission: string | readonly string[],
    ): Promise<string[]> {
        const roots =
            typeof permission === 'string' ? [permission] : [...permission];
        if (roots.length === 0) return [];
        const { where, params } = subtreeClause(roots);

        // The primary: a replica behind it misses a grant just made, whose
        // flat entry would then outlive the revoke. Narrowed here because
        // `LIKE` folds case on MySQL and SQLite, and checks never do.
        const removed = (
            await this.clients.db.pread(
                'SELECT `permission` FROM `user_to_user_permissions` ' +
                    `WHERE \`holder_user_id\` = ? AND \`issuer_user_id\` = ? AND (${where})`,
                [holderUserId, issuerUserId, ...params],
            )
        )
            .map((row) => String(row.permission))
            .filter((held) => roots.some((root) => inSubtree(held, root)));
        if (removed.length > 0) {
            for (const batch of chunk(removed, U2U_EXACT_DELETE_CHUNK)) {
                const { scope, params: exact } = this.#issuerHolderScope(
                    holderUserId,
                    issuerUserId,
                    batch,
                );
                await this.clients.db.write(
                    `DELETE FROM \`user_to_user_permissions\` WHERE ${scope}`,
                    exact,
                );
            }
            await this.tombstoneCacheKeys([this.#u2uCacheKey(holderUserId)]);
        }

        // The whole flat subtree, not only what SQL returned: an entry can
        // outlive its row. An entry another issuer's row still backs is kept.
        const candidates = [
            ...new Set([
                ...removed,
                ...(await this.#flatPermsUnder(holderUserId, roots)),
            ]),
        ];
        if (candidates.length === 0) return removed;
        const remaining = new Set(
            (
                await this.readLinkedUserUserPermsFromPrimary(
                    holderUserId,
                    candidates,
                )
            ).map((row) => row.permission),
        );
        await this.delFlatUserPerms(
            candidates
                .filter((perm) => !remaining.has(perm))
                .map((perm) => ({ holderUserId, permission: perm })),
        );
        return removed;
    }

    /**
     * The flat entries a holder has at or beneath any of `roots`, found by key
     * prefix, so an entry with no SQL row behind it is found too.
     */
    async #flatPermsUnder(
        holderUserId: number,
        roots: readonly string[],
    ): Promise<string[]> {
        const holderKey = PermissionUtil.join(
            PERM_KEY_PREFIX,
            String(holderUserId),
        );
        const escapedSeparator =
            PermissionUtil.escape_permission_component(':');
        const found = await runWithConcurrencyLimit(
            outermostRoots(roots),
            FLAT_PERM_SCAN_CONCURRENCY,
            async (root) => {
                const base = PermissionUtil.join(
                    PERM_KEY_PREFIX,
                    String(holderUserId),
                    root,
                );
                const { res } = await this.stores.kv.list({
                    as: 'keys',
                    keyPrefix: base,
                });
                // The prefix also matches siblings that merely start the same.
                return (res as string[])
                    .filter(
                        (key) =>
                            key === base ||
                            key.startsWith(`${base}${escapedSeparator}`),
                    )
                    .map((key) =>
                        PermissionUtil.unescape_permission_component(
                            key.slice(holderKey.length + 1),
                        ),
                    );
            },
        );
        return found.flat();
    }

    async auditUserUserPerm(
        entry: AuditEntry & {
            holder_user_id: number;
            issuer_user_id: number;
            permission: string;
        },
    ): Promise<void> {
        await this.clients.db.write(
            'INSERT INTO `audit_user_to_user_permissions` (' +
                '`holder_user_id`, `holder_user_id_keep`, `issuer_user_id`, `issuer_user_id_keep`, ' +
                '`permission`, `extra`, `action`, `reason`) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [
                entry.holder_user_id,
                entry.holder_user_id,
                entry.issuer_user_id,
                entry.issuer_user_id,
                entry.permission,
                entry.extra ? JSON.stringify(entry.extra) : null,
                entry.action,
                entry.reason,
            ],
        );
    }

    /**
     * The user-to-user audit trail, newest first, keyset-paginated on `id`.
     *
     * Rows are never deleted with the grant they describe, so this answers when
     * something was granted long after it was withdrawn. The caller decides who
     * may see which rows and narrows `filter` accordingly — this applies it, it
     * does not authorize it.
     */
    async listUserUserAudit(
        filter: UserUserAuditFilter,
        opts: { limit?: number; cursor?: string } = {},
    ): Promise<{ items: UserUserAuditRow[]; cursor?: string }> {
        const size = clampLimit(opts.limit, {
            fallback: AUDIT_PAGE_SIZE,
            cap: MAX_AUDIT_PAGE_SIZE,
        });
        const beforeId =
            openIdCursor(opts.cursor, this.config.jwt_secret_v2, {
                label: 'audit cursor',
            }) || null;
        const { sql, params } = this.#auditWhere(filter);

        const rows = await this.clients.db.read(
            'SELECT * FROM `audit_user_to_user_permissions` WHERE ' +
                sql +
                (beforeId === null ? '' : ' AND `id` < ?') +
                ' ORDER BY `id` DESC LIMIT ?',
            [...params, ...(beforeId === null ? [] : [beforeId]), size + 1],
        );

        const page = keysetPage(rows, size, this.config.jwt_secret_v2);
        return {
            items: page.rows.map((row) => this.#auditRow(row)),
            cursor: page.cursor,
        };
    }

    /** How many rows `listUserUserAudit` walks under the same filter. */
    async countUserUserAudit(filter: UserUserAuditFilter): Promise<number> {
        const { sql, params } = this.#auditWhere(filter);
        const rows = await this.clients.db.read(
            'SELECT COUNT(*) AS `count` FROM `audit_user_to_user_permissions` ' +
                `WHERE ${sql}`,
            params,
        );
        return Number(rows[0]?.count ?? 0);
    }

    /**
     * The filter as SQL. An empty filter would read the whole table, so it is
     * refused rather than quietly returning everyone's trail.
     */
    #auditWhere(filter: UserUserAuditFilter): {
        sql: string;
        params: unknown[];
    } {
        const clauses: string[] = [];
        const params: unknown[] = [];
        if (filter.issuerUserId !== undefined) {
            clauses.push('`issuer_user_id` = ?');
            params.push(filter.issuerUserId);
        }
        if (filter.holderUserId !== undefined) {
            clauses.push('`holder_user_id` = ?');
            params.push(filter.holderUserId);
        }
        if (filter.permissions !== undefined) {
            const permissions = this.#matchable(filter.permissions);
            if (permissions.length === 0) {
                return { sql: '1 = 0', params: [] };
            }
            clauses.push(
                `\`permission\` IN (${permissions.map(() => '?').join(', ')})`,
            );
            params.push(...permissions);
        }
        if (clauses.length === 0) {
            throw new Error('listUserUserAudit requires a filter');
        }
        const owned = filter.ownedRoots;
        for (const root of owned?.roots ?? []) {
            clauses.push(
                "NOT (`permission` LIKE ? ESCAPE '!' AND `permission` NOT LIKE ? ESCAPE '!')",
            );
            params.push(
                `${escapeLike(root)}:%`,
                `${escapeLike(`${root}:${owned?.ownerUuid}`)}:%`,
            );
        }
        return { sql: clauses.join(' AND '), params };
    }

    #auditRow(row: Record<string, unknown>): UserUserAuditRow {
        let extra = row.extra;
        if (typeof extra === 'string') {
            try {
                extra = JSON.parse(extra);
            } catch {
                extra = null;
            }
        }
        const userId = (value: unknown) =>
            value === null || value === undefined ? null : Number(value);
        return {
            id: Number(row.id),
            issuer_user_id: userId(row.issuer_user_id),
            holder_user_id: userId(row.holder_user_id),
            permission: String(row.permission),
            action: (row.action as string | null) ?? null,
            extra: (extra as Record<string, unknown> | null) ?? null,
            created_at: row.created_at,
        };
    }

    // -- SQL: user-to-app permissions --------------------------------

    /** `primary` reads past the row cache, as `listUserAppPermsFromPrimary`. */
    async readUserAppPerms(
        userId: number,
        appId: number,
        permissions: string[],
        { primary = false }: { primary?: boolean } = {},
    ): Promise<LinkedUserAppPermRow[]> {
        if (permissions.length === 0) return [];
        const all = primary
            ? await this.listUserAppPermsFromPrimary(userId, appId)
            : await this.#readAllUserAppPerms(userId, appId);
        const wanted = new Set(permissions);
        return all.filter((row) => wanted.has(row.permission));
    }

    async hasUserAppPerm(
        userId: number,
        appId: number,
        permission: string,
    ): Promise<boolean> {
        const all = await this.#readAllUserAppPerms(userId, appId);
        return all.some((row) => row.permission === permission);
    }

    /**
     * Whether this user granted this app anything at all. Every way an app gets
     * a token for a user leaves a row, and removing the app takes them all, so
     * this is what "still installed" reads off.
     */
    async hasAnyUserAppPerm(userId: number, appId: number): Promise<boolean> {
        const all = await this.#readAllUserAppPerms(userId, appId);
        return all.length > 0;
    }

    /** `hasAnyUserAppPerm` by user uuid and app uid, from the primary. */
    async hasAnyUserAppPermByUuids(
        userUuid: string,
        appUid: string,
    ): Promise<boolean> {
        const rows = await this.clients.db.pread(
            `SELECT 1 AS found FROM user_to_app_permissions p
             JOIN apps a ON a.id = p.app_id
             JOIN ${this.clients.db.quoteIdentifier('user')} u ON u.id = p.user_id
             WHERE u.uuid = ? AND a.uid = ? LIMIT 1`,
            [userUuid, appUid],
        );
        return rows.length > 0;
    }

    /**
     * Every row this user granted this app, read from the primary past the row
     * cache — for a write that must see a grant made moments before.
     */
    async listUserAppPermsFromPrimary(
        userId: number,
        appId: number,
    ): Promise<LinkedUserAppPermRow[]> {
        const rows = await this.clients.db.pread(
            'SELECT * FROM `user_to_app_permissions` WHERE `user_id` = ? AND `app_id` = ?',
            [userId, appId],
        );
        return rows.map((row) => this.#decodeExtra<LinkedUserAppPermRow>(row));
    }

    /**
     * The apps a user has granted anything to, each with when it first was
     * (`installed_at`), one page at a time.
     */
    async listAppsGrantedByUser(
        userId: number,
        {
            orderBy,
            descending,
            limit,
            offset,
        }: {
            orderBy: InstalledAppsOrder;
            descending: boolean;
            limit: number;
            offset: number;
        },
    ): Promise<Array<Record<string, unknown>>> {
        const orderColumn = INSTALLED_APPS_ORDER_COLUMNS[orderBy];
        return this.clients.db.read(
            `SELECT
                apps.name,
                apps.uid,
                apps.title,
                apps.description,
                apps.icon,
                apps.index_url,
                apps.owner_user_id,
                MIN(perm.dt) AS installed_at
            FROM apps
            LEFT JOIN user_to_app_permissions AS perm ON apps.id = perm.app_id
            WHERE perm.user_id = ?
            GROUP BY apps.id, apps.name, apps.uid, apps.title, apps.description
            ORDER BY ${orderColumn} ${descending ? 'DESC' : 'ASC'}
            LIMIT ?
            OFFSET ?`,
            [userId, limit, offset],
        );
    }

    /** Apps holding `permission` from the user, by title. */
    async listAppsWithUserAppPerm(
        userId: number,
        permission: string,
        { limit, withIcon = false }: { limit: number; withIcon?: boolean },
    ): Promise<GrantedAppRow[]> {
        const rows = await this.clients.db.read(
            `SELECT apps.uid, apps.name, apps.title, apps.index_url, apps.description${withIcon ? ', apps.icon' : ''}, perm.extra
            FROM user_to_app_permissions AS perm
            JOIN apps ON apps.id = perm.app_id
            WHERE perm.user_id = ? AND perm.permission = ?
            ORDER BY apps.title, apps.id
            LIMIT ?`,
            [userId, permission, limit],
        );
        return rows.map((row) => {
            const { extra, ...app } = this.#decodeExtra<
                Record<string, unknown> & { extra: Record<string, unknown> }
            >(row);
            const via = extra?.via;
            return {
                ...(app as Omit<GrantedAppRow, 'via'>),
                via: typeof via === 'string' ? via : null,
            };
        });
    }

    /**
     * Every grant `userId` made to apps and to users, and every grant users
     * made to them, with `extra` parsed. The app side names the app's `uid`.
     */
    async listGrantsForUser(userId: number): Promise<{
        toApps: Array<{
            appUid: string;
            permission: string;
            extra: Record<string, unknown>;
        }>;
        toUsers: Array<{
            username: string;
            permission: string;
            extra: Record<string, unknown>;
        }>;
        fromUsers: Array<{
            username: string;
            permission: string;
            extra: Record<string, unknown>;
        }>;
    }> {
        type Row = {
            app_uid?: string;
            username?: string;
            permission: string;
            extra?: string | Record<string, unknown> | null;
        };
        const parseExtra = (extra: Row['extra']): Record<string, unknown> =>
            typeof extra === 'string' ? JSON.parse(extra) : (extra ?? {});
        const [toApps, toUsers, fromUsers] = (await Promise.all([
            this.clients.db.read(
                'SELECT a.`uid` AS app_uid, p.`permission`, p.`extra` ' +
                    'FROM `user_to_app_permissions` p ' +
                    'JOIN `apps` a ON a.`id` = p.`app_id` ' +
                    'WHERE p.`user_id` = ?',
                [userId],
            ),
            this.clients.db.read(
                'SELECT u.`username`, p.`permission`, p.`extra` FROM `user_to_user_permissions` p ' +
                    'JOIN `user` u ON u.`id` = p.`holder_user_id` WHERE p.`issuer_user_id` = ?',
                [userId],
            ),
            this.clients.db.read(
                'SELECT u.`username`, p.`permission`, p.`extra` FROM `user_to_user_permissions` p ' +
                    'JOIN `user` u ON u.`id` = p.`issuer_user_id` WHERE p.`holder_user_id` = ?',
                [userId],
            ),
        ])) as [Row[], Row[], Row[]];
        const byUser = (r: Row) => ({
            username: r.username as string,
            permission: r.permission,
            extra: parseExtra(r.extra),
        });
        return {
            toApps: toApps.map((r) => ({
                appUid: r.app_uid as string,
                permission: r.permission,
                extra: parseExtra(r.extra),
            })),
            toUsers: toUsers.map(byUser),
            fromUsers: fromUsers.map(byUser),
        };
    }

    /**
     * Users who have authenticated into an app, oldest first, with whether each
     * one shared their email with it (`user:<uuid>:email:read`).
     */
    async listAppAuthenticatedUsers(
        appId: number,
        { limit, offset }: { limit: number; offset: number },
    ): Promise<
        Array<{
            id: number;
            username: string;
            uuid: string;
            email: string | null;
            emailShared: boolean;
        }>
    > {
        const users = (await this.clients.db.read(
            `SELECT u.id, u.username, u.uuid, u.email FROM user_to_app_permissions p
             INNER JOIN ${this.clients.db.quoteIdentifier('user')} u ON p.user_id = u.id
             WHERE p.permission = ? AND p.app_id = ?
             ORDER BY (p.dt IS NOT NULL), p.dt, p.user_id
             LIMIT ? OFFSET ?`,
            [APP_AUTHENTICATED_FLAG, appId, limit, offset],
        )) as Array<{
            id: number;
            username: string;
            uuid: string;
            email: string | null;
        }>;
        if (users.length === 0) return [];

        const emailGrants = users.map((u) => `user:${u.uuid}:email:read`);
        const grants = (await this.clients.db.read(
            `SELECT user_id FROM user_to_app_permissions
             WHERE app_id = ? AND permission IN (${emailGrants.map(() => '?').join(', ')})`,
            [appId, ...emailGrants],
        )) as Array<{ user_id: number }>;
        const shared = new Set(grants.map((g) => Number(g.user_id)));
        return users.map((u) => ({ ...u, emailShared: shared.has(u.id) }));
    }

    /** How many users have authenticated into an app. */
    async countAppUsers(appId: number): Promise<number> {
        const [row] = (await this.clients.db.read(
            `SELECT COUNT(*) AS n FROM user_to_app_permissions
             WHERE permission = ? AND app_id = ?`,
            [APP_AUTHENTICATED_FLAG, appId],
        )) as Array<{ n: number | string }>;
        return Number(row?.n ?? 0);
    }

    async upsertUserAppPerm(
        userId: number,
        appId: number,
        permission: string,
        extra: Record<string, unknown>,
    ): Promise<void> {
        const upsertClause = this.clients.db.upsertClause(
            ['user_id', 'app_id', 'permission'],
            ['extra'],
        );
        await this.clients.db.write(
            'INSERT INTO `user_to_app_permissions` (`user_id`, `app_id`, `permission`, `extra`) ' +
                `VALUES (?, ?, ?, ?) ${upsertClause}`,
            [
                userId,
                appId,
                permission,
                JSON.stringify(extra),
                JSON.stringify(extra),
            ],
        );
        await this.tombstoneCacheKeys([this.#u2aCacheKey(userId, appId)]);
    }

    /** Whether a row was there to delete. */
    async deleteUserAppPerm(
        userId: number,
        appId: number,
        permission: string,
    ): Promise<boolean> {
        const result = await this.clients.db.write(
            'DELETE FROM `user_to_app_permissions` WHERE `user_id` = ? AND `app_id` = ? AND `permission` = ?',
            [userId, appId, permission],
        );
        await this.tombstoneCacheKeys([this.#u2aCacheKey(userId, appId)]);
        return result.anyRowsAffected;
    }

    /** Returns the permissions removed, as read from the primary just before. */
    async deleteUserAppAll(userId: number, appId: number): Promise<string[]> {
        const rows = await this.listUserAppPermsFromPrimary(userId, appId);
        await this.clients.db.write(
            'DELETE FROM `user_to_app_permissions` WHERE `user_id` = ? AND `app_id` = ?',
            [userId, appId],
        );
        await this.tombstoneCacheKeys([this.#u2aCacheKey(userId, appId)]);
        return rows.map((row) => row.permission);
    }

    /**
     * Delete every app grant whose permission is exactly `permission` or sits
     * beneath it, across both the user-to-app and dev-to-app tables, returning
     * the rows removed so the caller can audit them and bust their caches.
     *
     * Kept generic — the caller owns what the prefix means. Used to withdraw
     * cross-app data grants when their _target_ app goes away: the target lives
     * in the permission text rather than a column, so no foreign key can
     * cascade it. `permission` has no index, making this a table scan —
     * acceptable on app deletion, never on a hot path.
     */
    async deleteAppGrantsByPermissionPrefix(permission: string): Promise<
        Array<{
            table: 'user_to_app_permissions' | 'dev_to_app_permissions';
            user_id: number;
            app_id: number;
            permission: string;
        }>
    > {
        const { where, params } = subtreeClause([permission]);

        const removed: Array<{
            table: 'user_to_app_permissions' | 'dev_to_app_permissions';
            user_id: number;
            app_id: number;
            permission: string;
        }> = [];

        for (const table of [
            'user_to_app_permissions',
            'dev_to_app_permissions',
        ] as const) {
            // The primary: a grant a replica lacks would be deleted without
            // its cached rows being dropped.
            const rows = (await this.clients.db.pread(
                `SELECT \`user_id\`, \`app_id\`, \`permission\` FROM \`${table}\` ` +
                    `WHERE ${where}`,
                params,
            )) as Array<{
                user_id: number;
                app_id: number;
                permission: string;
            }>;
            if (rows.length === 0) continue;

            await this.clients.db.write(
                `DELETE FROM \`${table}\` WHERE ${where}`,
                params,
            );
            for (const row of rows) removed.push({ table, ...row });
        }

        const keys = [
            ...new Set(
                removed.map((r) =>
                    r.table === 'user_to_app_permissions'
                        ? this.#u2aCacheKey(r.user_id, r.app_id)
                        : this.#d2aCacheKey(r.app_id),
                ),
            ),
        ];
        if (keys.length > 0) await this.tombstoneCacheKeys(keys);

        return removed;
    }

    async auditUserAppPerm(entry: AppPermAuditEntry): Promise<void> {
        await this.auditUserAppPerms([entry]);
    }

    async auditUserAppPerms(entries: AppPermAuditEntry[]): Promise<void> {
        await this.#insertAppPermAudits(
            'audit_user_to_app_permissions',
            entries,
        );
    }

    // -- SQL: dev-to-app permissions ---------------------------------

    async readDevAppPerms(
        appId: number,
        permissions: string[],
    ): Promise<LinkedUserAppPermRow[]> {
        if (permissions.length === 0) return [];
        const all = await this.#readAllDevAppPerms(appId);
        // Same match the column's case-insensitive, pad-space collation gave.
        const fold = (permission: string) =>
            permission.toLowerCase().replace(/ +$/, '');
        const wanted = new Set(permissions.map(fold));
        return all.filter((row) => wanted.has(fold(row.permission)));
    }

    async upsertDevAppPerm(
        userId: number,
        appId: number,
        permission: string,
        extra: Record<string, unknown>,
    ): Promise<void> {
        const upsertClause = this.clients.db.upsertClause(
            ['user_id', 'app_id', 'permission'],
            ['extra'],
        );
        await this.clients.db.write(
            'INSERT INTO `dev_to_app_permissions` (`user_id`, `app_id`, `permission`, `extra`) ' +
                `VALUES (?, ?, ?, ?) ${upsertClause}`,
            [
                userId,
                appId,
                permission,
                JSON.stringify(extra),
                JSON.stringify(extra),
            ],
        );
        await this.tombstoneCacheKeys([this.#d2aCacheKey(appId)]);
    }

    async deleteDevAppPerm(
        userId: number,
        appId: number,
        permission: string,
    ): Promise<void> {
        await this.clients.db.write(
            'DELETE FROM `dev_to_app_permissions` WHERE `user_id` = ? AND `app_id` = ? AND `permission` = ?',
            [userId, appId, permission],
        );
        await this.tombstoneCacheKeys([this.#d2aCacheKey(appId)]);
    }

    async deleteDevAppAll(userId: number, appId: number): Promise<void> {
        await this.clients.db.write(
            'DELETE FROM `dev_to_app_permissions` WHERE `user_id` = ? AND `app_id` = ?',
            [userId, appId],
        );
        await this.tombstoneCacheKeys([this.#d2aCacheKey(appId)]);
    }

    async auditDevAppPerm(entry: AppPermAuditEntry): Promise<void> {
        await this.auditDevAppPerms([entry]);
    }

    async auditDevAppPerms(entries: AppPermAuditEntry[]): Promise<void> {
        await this.#insertAppPermAudits(
            'audit_dev_to_app_permissions',
            entries,
        );
    }

    /** One multi-row INSERT per 200 audit rows. */
    async #insertAppPermAudits(
        table: 'audit_user_to_app_permissions' | 'audit_dev_to_app_permissions',
        entries: AppPermAuditEntry[],
    ): Promise<void> {
        for (const slice of chunk(entries, 200)) {
            await this.clients.db.write(
                `INSERT INTO \`${table}\` (` +
                    '`user_id`, `user_id_keep`, `app_id`, `app_id_keep`, ' +
                    '`permission`, `action`, `reason`) VALUES ' +
                    slice.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', '),
                slice.flatMap((entry) => [
                    entry.user_id,
                    entry.user_id,
                    entry.app_id,
                    entry.app_id,
                    entry.permission,
                    entry.action,
                    entry.reason,
                ]),
            );
        }
    }

    // -- SQL: user-to-group permissions ------------------------------

    /**
     * Reads group permissions granted to groups the user is a member of, for a
     * given set of permission strings. Result already joined against
     * `jct_user_group` so callers don't need group membership resolution.
     * Deliberately blind to the block list: this reading also answers authority
     * checks that gate permanent revocations, and a block only suspends
     * delivery (which the share listings and fan-out filter themselves).
     */
    async readUserGroupPerms(
        userId: number,
        permissions: string[],
    ): Promise<LinkedUserGroupPermRow[]> {
        if (permissions.length === 0) return [];
        let permClause = permissions.map(() => 'p.permission = ?').join(' OR ');
        if (permissions.length > 1) permClause = `(${permClause})`;
        const tombstoned = await this.isCacheKeyTombstoned([
            this.#u2gCacheKey(userId),
        ]);
        const read = this.#grantRead(tombstoned);
        // Deletion leaves memberships and grants, so a deleted team would
        // otherwise keep resolving access nothing can withdraw.
        const rows = await read(
            'SELECT p.permission, p.user_id, p.group_id, p.extra FROM `user_to_group_permissions` p ' +
                'JOIN `jct_user_group` ug ON p.group_id = ug.group_id ' +
                'JOIN `group` g ON g.`id` = ug.group_id ' +
                `WHERE ug.user_id = ? AND g.\`deleted_at\` IS NULL AND ${permClause}`,
            [userId, ...permissions],
        );
        return rows.map((row) =>
            this.#decodeExtra<LinkedUserGroupPermRow>(row),
        );
    }

    /** Any group, seeded or team: a grant does not care which kind it is. */
    async resolveGroupId(groupUid: string): Promise<number | null> {
        const rows = (await this.clients.db.read(
            'SELECT `id` FROM `group` WHERE `uid` = ? LIMIT 1',
            [groupUid],
        )) as { id: number }[];
        return rows[0]?.id ?? null;
    }

    /** Whose cached readings a grant to this group invalidates. */
    async listGroupMemberUuids(groupId: number): Promise<string[]> {
        const rows = (await this.clients.db.read(
            'SELECT u.`uuid` FROM `jct_user_group` ug ' +
                'JOIN `user` u ON u.`id` = ug.`user_id` ' +
                'WHERE ug.`group_id` = ?',
            [groupId],
        )) as { uuid: string | null }[];
        return rows
            .map((r) => r.uuid)
            .filter((uuid): uuid is string => Boolean(uuid));
    }

    async #listGroupMembers(
        groupIds: number[],
        limit?: number,
    ): Promise<GroupMember[]> {
        const ids = [...new Set(groupIds.map(Number))].filter((id) =>
            Number.isFinite(id),
        );
        if (ids.length === 0) return [];
        const rows = (await this.clients.db.pread(
            'SELECT DISTINCT u.`id`, u.`uuid` FROM `jct_user_group` ug ' +
                'JOIN `user` u ON u.`id` = ug.`user_id` ' +
                `WHERE ug.\`group_id\` IN (${ids.map(() => '?').join(', ')})` +
                (limit === undefined ? '' : ' LIMIT ?'),
            limit === undefined ? ids : [...ids, limit],
        )) as { id: number; uuid: string | null }[];
        return rows.map((row) => ({ id: Number(row.id), uuid: row.uuid }));
    }

    /** Members of the groups this user granted to; their grants go with it. */
    async listIssuedGroupMembers(issuerUserId: number): Promise<GroupMember[]> {
        const groups = (await this.clients.db.pread(
            'SELECT DISTINCT `group_id` FROM `user_to_group_permissions` ' +
                'WHERE `user_id` = ? LIMIT ?',
            [issuerUserId, ISSUED_GROUPS_CAP],
        )) as { group_id: number }[];
        return this.#listGroupMembers(
            groups.map((g) => g.group_id),
            ISSUED_GROUP_MEMBERS_CAP,
        );
    }

    /**
     * Runs a delete of these groups' grants with their members' group reads
     * already on the primary. Returns the members, later joiners included.
     */
    async #deleteGroupGrants<T>(
        groupIds: number[],
        deleteGrants: () => Promise<T>,
    ): Promise<{ result: T; members: GroupMember[] }> {
        // Before the delete: a failed member read leaves the grants to retry.
        const members = await this.#listGroupMembers(groupIds);
        await this.markGroupMembershipChanged(members.map((m) => m.id));
        const result = await deleteGrants();
        try {
            const known = new Set(members.map((m) => m.id));
            const joined = (await this.#listGroupMembers(groupIds)).filter(
                (m) => !known.has(m.id),
            );
            await this.markGroupMembershipChanged(joined.map((m) => m.id));
            members.push(...joined);
        } catch (e) {
            // The grants are gone; only someone who joined meanwhile is missed.
            console.warn('[permission] group members not re-read:', e);
        }
        return { result, members };
    }

    /** Batched `readUserGroupPerms`, tagged with the user each row reached. */
    async readUserGroupPermsForHolders(
        userIds: number[],
        permissions: string[],
    ): Promise<
        Array<{ holder_user_id: number; permission: string; user_id: number }>
    > {
        const holders = [...new Set(userIds)];
        const perms = this.#matchable(permissions);
        if (holders.length === 0 || perms.length === 0) return [];
        const changed = await this.tombstonedCacheKeys(
            holders.map((holder) => this.#u2gCacheKey(holder)),
        );
        const rows = await this.#grantRead(changed.size > 0)(
            'SELECT ug.`user_id` AS `holder_user_id`, p.`permission`, p.`user_id` ' +
                'FROM `user_to_group_permissions` p ' +
                'JOIN `jct_user_group` ug ON p.`group_id` = ug.`group_id` ' +
                'JOIN `group` g ON g.`id` = ug.`group_id` ' +
                `WHERE ug.\`user_id\` IN (${holders.map(() => '?').join(', ')}) ` +
                'AND g.`deleted_at` IS NULL ' +
                `AND p.\`permission\` IN (${perms.map(() => '?').join(', ')})`,
            [...holders, ...perms],
        );
        return rows as unknown as Array<{
            holder_user_id: number;
            permission: string;
            user_id: number;
        }>;
    }

    /**
     * The grants under any of `prefixes` that any issuer/group pair made.
     * `primary` for a read-modify-write that must see the latest grants.
     */
    async queryIssuerGroupPermsByPrefixes(
        pairs: Array<{ issuerUserId: number; groupId: number }>,
        prefixes: string[],
        { primary = false }: { primary?: boolean } = {},
    ): Promise<
        Array<{ issuerUserId: number; groupId: number; permission: string }>
    > {
        if (pairs.length === 0 || prefixes.length === 0) return [];
        const subtree = subtreeClause([...new Set(prefixes)].map(subtreeRoot));
        const who = pairs
            .map(() => '(`user_id` = ? AND `group_id` = ?)')
            .join(' OR ');
        const rows = await this.#grantRead(primary)(
            'SELECT `user_id`, `group_id`, `permission` FROM ' +
                `\`user_to_group_permissions\` WHERE (${who}) AND (${subtree.where})`,
            [
                ...pairs.flatMap((pair) => [pair.issuerUserId, pair.groupId]),
                ...subtree.params,
            ],
        );
        return rows.map((row) => ({
            issuerUserId: Number(row.user_id),
            groupId: Number(row.group_id),
            permission: String(row.permission),
        }));
    }

    /** `user_id` is the issuer; `group_id` is who receives it. */
    async upsertUserGroupPerm(
        groupId: number,
        issuerUserId: number,
        permission: string,
        extra: Record<string, unknown>,
    ): Promise<void> {
        const upsertClause = this.clients.db.upsertClause(
            ['user_id', 'group_id', 'permission'],
            ['extra'],
        );
        await this.clients.db.write(
            'INSERT INTO `user_to_group_permissions` (`user_id`, `group_id`, `permission`, `extra`) ' +
                `VALUES (?, ?, ?, ?) ${upsertClause}`,
            [
                issuerUserId,
                groupId,
                permission,
                JSON.stringify(extra),
                JSON.stringify(extra),
            ],
        );
    }

    /** Scoped to the issuer: one issuer's revoke must not drop another's. */
    async deleteUserGroupPerm(
        groupId: number,
        issuerUserId: number,
        permission: string,
    ): Promise<{ removed: boolean; members: GroupMember[] }> {
        const { result, members } = await this.#deleteGroupGrants(
            [groupId],
            () =>
                this.clients.db.write(
                    'DELETE FROM `user_to_group_permissions` ' +
                        'WHERE `group_id` = ? AND `user_id` = ? AND `permission` = ?',
                    [groupId, issuerUserId, permission],
                ),
        );
        return { removed: result.anyRowsAffected, members };
    }

    /**
     * {@link deleteUserGroupPerm} for several permissions in one statement.
     * Returns the ones that were there to delete.
     */
    async deleteUserGroupPerms(
        groupId: number,
        issuerUserId: number,
        permissions: readonly string[],
    ): Promise<{ removed: string[]; members: GroupMember[] }> {
        const unique = this.#matchable(permissions);
        if (unique.length === 0) return { removed: [], members: [] };
        const where =
            '`group_id` = ? AND `user_id` = ? AND `permission` IN (' +
            `${unique.map(() => '?').join(', ')})`;
        const params = [groupId, issuerUserId, ...unique];
        const { result, members } = await this.#deleteGroupGrants(
            [groupId],
            async () => {
                const found = await this.clients.db.pread(
                    `SELECT \`permission\` FROM \`user_to_group_permissions\` WHERE ${where}`,
                    params,
                );
                if (found.length === 0) return [];
                await this.clients.db.write(
                    `DELETE FROM \`user_to_group_permissions\` WHERE ${where}`,
                    params,
                );
                return found.map((row) => String(row.permission));
            },
        );
        return { removed: result, members };
    }

    /** Group reads of these users go to the primary; for leaves and deletes. */
    async markGroupMembershipChanged(userIds: number[]): Promise<void> {
        const ids = [...new Set(userIds.map(Number))].filter((id) =>
            Number.isFinite(id),
        );
        if (ids.length === 0) return;
        // Only the tombstones: nothing is cached under the base key.
        await this.publishCacheKeys({
            keys: ids.map(
                (id) => this.#u2gCacheKey(id) + CACHE_TOMBSTONE_SUFFIX,
            ),
            serializedData: '1',
            ttlSeconds: CACHE_TOMBSTONE_TTL_SECONDS,
            broadcast: true,
        });
    }

    async auditUserGroupPerm(
        entry: AuditEntry & {
            group_id: number;
            issuer_user_id: number;
            permission: string;
        },
    ): Promise<void> {
        await this.clients.db.write(
            'INSERT INTO `audit_user_to_group_permissions` (' +
                '`user_id`, `user_id_keep`, `group_id`, `group_id_keep`, ' +
                '`permission`, `extra`, `action`, `reason`) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [
                entry.issuer_user_id,
                entry.issuer_user_id,
                entry.group_id,
                entry.group_id,
                entry.permission,
                entry.extra ? JSON.stringify(entry.extra) : null,
                entry.action,
                entry.reason,
            ],
        );
    }

    // -- SQL: access token permissions -------------------------------

    /** The token's whole grant list, so a check reads it once. */
    async listAccessTokenPerms(tokenUid: string): Promise<string[]> {
        const cacheKey = this.#tokenCacheKey(tokenUid);
        const { tombstoned, raw } = await this.readCacheUnlessDeleted(cacheKey);
        if (raw) {
            try {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) return parsed;
            } catch {
                // Fall through to DB.
            }
        }

        // A replica can lag a mint (rows missing) or a revoke (rows still there).
        const sql =
            'SELECT `permission` FROM `access_token_permissions` WHERE `token_uid` = ?';
        const rows = tombstoned
            ? await this.clients.db.pread(sql, [tokenUid])
            : await this.clients.db.tryHardRead(sql, [tokenUid], {
                  race: false,
              });
        const perms = rows.map((r) => String(r.permission));

        if (!tombstoned) {
            void this.writeCacheUnlessDeleted([cacheKey], () =>
                this.#cacheAccessTokenPerms(tokenUid, perms, false),
            ).catch(() => {});
        }
        return perms;
    }

    /** Whether the token holds any of `permissions`, from one read. */
    async hasAnyAccessTokenPerm(
        tokenUid: string,
        permissions: readonly string[],
    ): Promise<boolean> {
        const all = await this.listAccessTokenPerms(tokenUid);
        return permissions.some((permission) => all.includes(permission));
    }

    /**
     * Record a new token's grants, once per token, in chunked multi-row
     * inserts.
     */
    async insertAccessTokenPerms(
        tokenUid: string,
        authorizer: { userId: number | null; appId: number | null },
        grants: ReadonlyArray<{
            permission: string;
            extra?: Record<string, unknown>;
        }>,
    ): Promise<void> {
        for (const batch of chunk(grants, ACCESS_TOKEN_PERM_INSERT_CHUNK)) {
            await this.clients.db.write(
                'INSERT INTO `access_token_permissions` (`token_uid`, `authorizer_user_id`, `authorizer_app_id`, `permission`, `extra`) VALUES ' +
                    batch.map(() => '(?, ?, ?, ?, ?)').join(', '),
                batch.flatMap(({ permission, extra }) => [
                    tokenUid,
                    authorizer.userId,
                    authorizer.appId,
                    permission,
                    extra ? JSON.stringify(extra) : '{}',
                ]),
            );
        }
        // Seeded with what was just stored, so a check right after the mint
        // finds it without a read.
        const perms = grants.map(({ permission }) => permission);
        await this.writeCacheUnlessDeleted(
            [this.#tokenCacheKey(tokenUid)],
            () => this.#cacheAccessTokenPerms(tokenUid, perms, true),
        );
    }

    /** Drop a token's grant manifest. */
    async deleteAccessTokenPerms(tokenUid: string): Promise<void> {
        await this.clients.db.write(
            'DELETE FROM `access_token_permissions` WHERE `token_uid` = ?',
            [tokenUid],
        );
        await this.tombstoneCacheKeys([this.#tokenCacheKey(tokenUid)]);
    }

    /** `deleteAccessTokenPerms` for many tokens: one DELETE per 500. */
    async deleteAccessTokenPermsMany(tokenUids: string[]): Promise<void> {
        const uids = [...new Set(tokenUids.filter(Boolean))];
        if (uids.length === 0) return;
        for (const slice of chunk(uids, 500)) {
            await this.clients.db.write(
                `DELETE FROM \`access_token_permissions\` WHERE \`token_uid\` IN (${slice.map(() => '?').join(', ')})`,
                slice,
            );
        }
        await this.tombstoneCacheKeys(
            uids.map((uid) => this.#tokenCacheKey(uid)),
        );
    }

    /**
     * The user recorded as authorizing a token's grants. Null for a token with
     * none, which every full-access token is.
     */
    async getAccessTokenAuthorizerId(tokenUid: string): Promise<number | null> {
        const rows = (await this.clients.db.tryHardRead(
            'SELECT `authorizer_user_id` FROM `access_token_permissions` WHERE `token_uid` = ? LIMIT 1',
            [tokenUid],
            { race: false },
        )) as Array<{ authorizer_user_id?: number | null }>;
        return rows[0]?.authorizer_user_id ?? null;
    }

    async #cacheAccessTokenPerms(
        tokenUid: string,
        perms: string[],
        broadcast: boolean,
    ): Promise<void> {
        await this.publishCacheKeys({
            keys: [this.#tokenCacheKey(tokenUid)],
            serializedData: JSON.stringify(perms),
            ttlSeconds: TOKEN_CACHE_TTL_SECONDS,
            broadcast,
        });
    }

    // -- SQL: issuer-prefix queries (share discovery, etc.) ----------
    //
    // All of these go through `subtreeClause`: a prefix is a permission and
    // everything under it, so `fs:abc` must not reach `fs:abcdef`, and a `%`
    // or `_` in one must not widen the match.

    /**
     * What this issuer granted this holder under any of `prefixes`. From the
     * primary: its one caller decides what to grant and revoke from it.
     */
    async queryIssuerHolderPermsByPrefixes(
        issuerUserId: number,
        holderUserId: number,
        prefixes: string[],
    ): Promise<string[]> {
        if (prefixes.length === 0) return [];
        const subtree = subtreeClause([...new Set(prefixes)].map(subtreeRoot));
        const rows = await this.clients.db.pread(
            'SELECT permission FROM `user_to_user_permissions` ' +
                `WHERE issuer_user_id = ? AND holder_user_id = ? AND (${subtree.where})`,
            [issuerUserId, holderUserId, ...subtree.params],
        );
        return rows.map((r) => String(r.permission));
    }

    // -- Cache generation (per-actor invalidation) -------------------
    //
    // A monotonically increasing counter per actor, folded into the scan
    // and check cache keys. Bumping it (a single-key INCR — cluster-safe,
    // no CROSSSLOT pattern scan) instantly orphans every cached reading for
    // that actor: subsequent lookups compute a new key and miss.
    //
    // Derived actors (app-under-user, access-token) fold the generations of
    // every actor they act through into their cache keys — see
    // PermissionService's cacheGenerationTag — so a bump of `user:<uuid>`
    // also orphans that user's app and token actors' readings.
    //
    // The authoritative counter lives in shared Redis. Permission checks are
    // extremely hot, so each node keeps a tiny in-process cache (the kv.js
    // singleton, ~2s TTL) in front of the Redis read — this collapses the
    // per-check round-trip and the `checkMany`/recursive-scan fan-out to
    // in-memory lookups. A bump on any node updates that node's local copy
    // immediately and propagates to other nodes within the local TTL, which
    // is therefore the cross-node revocation lag. Old-generation cache keys
    // expire via their own short TTL.
    #cacheGenerationKey(actorUid: string): string {
        return PermissionUtil.join('permission-cachegen', actorUid);
    }

    #localCacheGenerationKey(actorUid: string): string {
        return `permgen-local:${actorUid}`;
    }

    async getCacheGeneration(actorUid: string): Promise<number> {
        const localKey = this.#localCacheGenerationKey(actorUid);
        const local = kv.get(localKey);
        if (typeof local === 'number') return local;
        try {
            const raw = await this.clients.redis.get(
                this.#cacheGenerationKey(actorUid),
            );
            const n = raw === null ? 0 : Number.parseInt(raw, 10);
            const generation = Number.isFinite(n) && n >= 0 ? n : 0;
            kv.set(localKey, generation, {
                EX: PERMISSION_CACHE_GENERATION_LOCAL_TTL_SECONDS,
            });
            return generation;
        } catch {
            // On a cache read failure, fall back to generation 0 — the worst
            // case is a stale reading bounded by the scan-cache TTL.
            return 0;
        }
    }

    async bumpCacheGeneration(actorUid: string): Promise<void> {
        await this.bumpCacheGenerations([actorUid]);
    }

    /** Bump several actors and tell peer regions once. */
    async bumpCacheGenerations(actorUids: string[]): Promise<void> {
        const unique = [...new Set(actorUids.filter(Boolean))];
        if (unique.length === 0) return;
        await Promise.all(
            unique.map((uid) => this.#applyCacheGenerationBump(uid)),
        );
        try {
            this.clients.event.emit(
                'outer.permission.generationBumped',
                { actorUids: unique },
                {},
            );
        } catch {
            // Peer regions fall back to their scan-cache TTL.
        }
    }

    /** Local half of a bump. Never emits, so a remote bump can't ping-pong. */
    async #applyCacheGenerationBump(actorUid: string): Promise<void> {
        const key = this.#cacheGenerationKey(actorUid);
        try {
            // Keep the counter alive well past the cache TTL so it can't
            // reset to 0 and revive same-generation stale entries.
            const next = await bumpGeneration(
                this.clients.redis,
                key,
                PERMISSION_CACHE_GENERATION_TTL_SECONDS,
            );
            // Make this node consistent immediately; other nodes pick up the
            // new value when their local copy expires (≤ local TTL).
            if (Number.isFinite(next)) {
                kv.set(this.#localCacheGenerationKey(actorUid), next, {
                    EX: PERMISSION_CACHE_GENERATION_LOCAL_TTL_SECONDS,
                });
            } else {
                kv.del(this.#localCacheGenerationKey(actorUid));
            }
        } catch {
            // Best-effort: if the bump fails, the scan-cache TTL still
            // bounds how long a revoked grant can linger. Drop the local
            // copy so we re-read from Redis rather than serve a stale gen.
            kv.del(this.#localCacheGenerationKey(actorUid));
        }
    }

    // -- Scan cache (redis) ------------------------------------------

    buildScanCacheKey(
        actorUid: string,
        permissionOptions: string[],
        generation: number | string = 0,
    ): string {
        return PermissionUtil.join(
            'permission-scan',
            actorUid,
            `g${generation}`,
            'options-list',
            ...permissionOptions,
        );
    }

    async getScanCache(cacheKey: string): Promise<unknown | null> {
        try {
            const raw = await this.clients.redis.get(cacheKey);
            return raw ? JSON.parse(raw) : null;
        } catch {
            return null;
        }
    }

    async setScanCache(
        cacheKey: string,
        value: unknown,
        ttlSeconds: number = PERMISSION_SCAN_CACHE_TTL_SECONDS,
    ): Promise<void> {
        await this.clients.redis.set(
            cacheKey,
            JSON.stringify(value),
            'EX',
            ttlSeconds,
        );
    }

    // -- Per-permission check cache (for `checkMany`) -----------------
    //
    // Cached as `1`/`0` per (actor, permission) pair so a batch lookup
    // reduces to a single MGET. Same TTL as the scan cache. The cache
    // generation (see above) is folded into the key, so a grant/revoke
    // bump invalidates these entries immediately rather than waiting for
    // the TTL to lapse.
    #checkCacheKey(
        actorUid: string,
        permission: string,
        generation: number | string = 0,
    ): string {
        return PermissionUtil.join(
            'permission-check',
            actorUid,
            `g${generation}`,
            'p',
            permission,
        );
    }

    async getMultiCheckCache(
        actorUid: string,
        permissions: string[],
        generation: number | string = 0,
    ): Promise<Map<string, boolean>> {
        const out = new Map<string, boolean>();
        if (permissions.length === 0) return out;
        // Single-key GETs, not MGET: the keys span cluster slots.
        const raw = await readCacheValues(
            this.clients.redis,
            permissions.map((p) =>
                this.#checkCacheKey(actorUid, p, generation),
            ),
        );
        for (let i = 0; i < permissions.length; i++) {
            const v = raw[i];
            if (v === '1') out.set(permissions[i], true);
            else if (v === '0') out.set(permissions[i], false);
        }
        return out;
    }

    async setMultiCheckCache(
        actorUid: string,
        entries: Array<{ permission: string; granted: boolean }>,
        generation: number | string = 0,
        ttlSeconds: number = PERMISSION_SCAN_CACHE_TTL_SECONDS,
    ): Promise<void> {
        if (entries.length === 0) return;
        try {
            await execTogether(
                this.clients.redis,
                entries.map(({ permission, granted }) => [
                    'set',
                    this.#checkCacheKey(actorUid, permission, generation),
                    granted ? '1' : '0',
                    'EX',
                    ttlSeconds,
                ]),
            );
        } catch {
            // Best-effort cache write.
        }
    }

    // -- Internals ---------------------------------------------------

    #u2uCacheKey(holderUserId: number): string {
        return `perms:u2u:holder:${holderUserId}`;
    }

    /** Holds only a tombstone: group reads aren't cached here. */
    #u2gCacheKey(userId: number): string {
        return `perms:u2g:${userId}`;
    }

    #u2aCacheKey(userId: number, appId: number): string {
        return `perms:u2a:${userId}:${appId}`;
    }

    #d2aCacheKey(appId: number): string {
        return `perms:d2a:${appId}`;
    }

    #tokenCacheKey(tokenUid: string): string {
        return `perms:token:${tokenUid}`;
    }

    #parseCachedUserUserPerms(
        raw: string | null,
    ): LinkedUserUserPermRow[] | typeof U2U_TOO_MANY | null {
        if (!raw) return null;
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed) || parsed === U2U_TOO_MANY) return parsed;
        } catch {
            // Fall through to DB.
        }
        return null;
    }

    /** Off the request path; the tombstone re-check runs either way. */
    #fillCache(cacheKey: string, value: unknown, ttlSeconds: number): void {
        void (async () => {
            try {
                await this.writeCacheUnlessDeleted([cacheKey], async () => {
                    await this.clients.redis.set(
                        cacheKey,
                        JSON.stringify(value),
                        'EX',
                        ttlSeconds,
                    );
                });
            } catch {
                // A missed fill is just a later miss.
            }
        })();
    }

    /** The holder's whole row set, or the marker once it is too big to cache. */
    async #loadUserUserPerms(
        holderUserId: number,
        read: DbRead,
    ): Promise<LinkedUserUserPermRow[] | typeof U2U_TOO_MANY> {
        const rows = await read(
            'SELECT * FROM `user_to_user_permissions` WHERE `holder_user_id` = ? LIMIT ?',
            [holderUserId, U2U_CACHE_MAX_ROWS + 1],
        );
        const value =
            rows.length > U2U_CACHE_MAX_ROWS
                ? U2U_TOO_MANY
                : rows.map((row) =>
                      this.#decodeExtra<LinkedUserUserPermRow>(row),
                  );
        this.#fillCache(
            this.#u2uCacheKey(holderUserId),
            value,
            U2U_CACHE_TTL_SECONDS,
        );
        return value;
    }

    /**
     * The rows naming exactly one of `permissions`. Exact in JS too: MySQL
     * compares `permission` case-insensitively.
     */
    async #pickUserUserPerms(
        holderUserId: number,
        rows: LinkedUserUserPermRow[] | typeof U2U_TOO_MANY,
        permissions: string[],
        read: DbRead,
    ): Promise<LinkedUserUserPermRow[]> {
        const wanted = new Set(permissions);
        const candidates =
            rows === U2U_TOO_MANY
                ? await this.#selectUserUserPermsIn(
                      read,
                      [holderUserId],
                      [...wanted],
                  )
                : rows;
        return candidates.filter((row) => wanted.has(row.permission));
    }

    /** Chunked to stay under the dialects' placeholder limits. */
    async #selectUserUserPermsIn(
        read: DbRead,
        holders: number[],
        perms: string[],
    ): Promise<LinkedUserUserPermRow[]> {
        const rows: LinkedUserUserPermRow[] = [];
        const permChunks = chunk(this.#matchable(perms), 700);
        for (const holderChunk of chunk(holders, 200)) {
            for (const permChunk of permChunks) {
                const found = await read(
                    'SELECT * FROM `user_to_user_permissions` WHERE ' +
                        `\`holder_user_id\` IN (${holderChunk.map(() => '?').join(', ')}) ` +
                        `AND \`permission\` IN (${permChunk.map(() => '?').join(', ')})`,
                    [...holderChunk, ...permChunk],
                );
                const wanted = new Set(permChunk);
                for (const row of found) {
                    // The column's collation also matches other casings.
                    if (!wanted.has(row.permission as string)) continue;
                    rows.push(this.#decodeExtra<LinkedUserUserPermRow>(row));
                }
            }
        }
        return rows;
    }

    async #readAllUserAppPerms(
        userId: number,
        appId: number,
    ): Promise<LinkedUserAppPermRow[]> {
        return this.#readCachedAppPerms(
            this.#u2aCacheKey(userId, appId),
            'SELECT * FROM `user_to_app_permissions` WHERE `user_id` = ? AND `app_id` = ?',
            [userId, appId],
            U2A_CACHE_TTL_SECONDS,
        );
    }

    async #readAllDevAppPerms(appId: number): Promise<LinkedUserAppPermRow[]> {
        return this.#readCachedAppPerms(
            this.#d2aCacheKey(appId),
            'SELECT * FROM `dev_to_app_permissions` WHERE `app_id` = ?',
            [appId],
            D2A_CACHE_TTL_SECONDS,
        );
    }

    /** Every row `sql` selects, read through the cache under `cacheKey`. */
    async #readCachedAppPerms(
        cacheKey: string,
        sql: string,
        params: unknown[],
        ttlSeconds: number,
    ): Promise<LinkedUserAppPermRow[]> {
        const { tombstoned, raw } = await this.readCacheUnlessDeleted(cacheKey);
        if (raw) {
            try {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) return parsed;
            } catch {
                // Fall through to DB.
            }
        }

        const rows = await this.#grantRead(tombstoned)(sql, params);
        const decoded = rows.map((row) =>
            this.#decodeExtra<LinkedUserAppPermRow>(row),
        );

        this.#fillCache(cacheKey, decoded, ttlSeconds);
        return decoded;
    }

    /** Parse the JSON `extra` column into an object. */
    #decodeExtra<T extends Record<string, unknown>>(
        row: Record<string, unknown>,
    ): T {
        const extra = this.clients.db.case<() => unknown>({
            mysql: () => row.extra,
            otherwise: () => {
                if (row.extra == null) return {};
                if (typeof row.extra === 'object') return row.extra;
                try {
                    return JSON.parse(String(row.extra));
                } catch {
                    return {};
                }
            },
        })();
        return {
            ...row,
            extra: (extra ?? {}) as Record<string, unknown>,
        } as unknown as T;
    }
}
