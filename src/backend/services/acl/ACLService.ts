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

import { posix as pathPosix } from 'node:path';
import type { LayerInstances } from '../../types';
import type { puterServices } from '../index';
import { PuterService } from '../types';
import type { Actor } from '../../core/actor';
import {
    isAccountContext,
    isAppActor,
    isPlainUserActor,
    isSystemActor,
    makeActor,
} from '../../core/actor';
import { teamAllowsPublicAccess } from '../../core/teamPolicy.js';
import { PermissionUtil } from '../permission/permissionUtil';
import { MANAGE_PERM_PREFIX } from '../permission/consts';
import {
    FS_LINK_MODE,
    FS_MODES_ABOVE,
    aclAnswerableFsPermission,
    fsEntryPermission,
    fsEntryPrefixes,
    fsPermissionsFor,
    parseFsEntryPermission,
} from '../permission/fsPathPermission.js';
import {
    appDataRootPath,
    closedAppDataOwners,
} from '../permission/appDataScopes';
import { HttpError } from '../../core/http/HttpError.js';
import { actorHasSubscription } from '../metering/enforcement';
import { runWithConcurrencyLimitSettled } from '../../util/concurrency.js';
import { withRedisLock } from '../../util/redisLock.js';
import { normalizeAbsolutePath } from '../fs/resolveNode.js';
import { appLinkFolders, appMayLinkAt } from '../share/appLinks.js';

// -- Types ------------------------------------------------------------

/**
 * Filesystem-agnostic view of a resource. `resolveAncestors()` returns the
 * chain from the resource itself to the direct child of root; empty means
 * root.
 */
export interface ResourceDescriptor {
    path: string;
    resolveAncestors: () => Promise<
        ReadonlyArray<{ uid: string; path: string }>
    >;
    /**
     * Throws what `resolveAncestors` would throw for a path it refuses, without
     * reading the chain. `check` runs it before deciding from the path alone.
     */
    validatePath?: () => void;
}

export type AclMode =
    | 'see'
    | 'list'
    | 'read'
    | 'write'
    | typeof MANAGE_PERM_PREFIX;

/** Duck-typed error shape compatible with APIError consumers (fsv2). */
export interface AclError {
    status: number;
    message: string;
    fields: { code: string };
}

/**
 * How a route words a refusal. The safe 404/403 split is fixed; these are the
 * parts routes have always answered differently.
 */
export interface AclRefusalOptions {
    /** `legacyCode` of a 403. The filesystem routes answer `access_denied`. */
    forbiddenCode?: string;
    /** Message of a 404. */
    notFoundMessage?: string;
    /**
     * Refuse an app actor with the 404 whatever it can see, so another app's or
     * user's files never show up as merely forbidden.
     */
    hideFromApps?: boolean;
}

/** How the filesystem routes word a refusal. */
export const FS_ROUTE_REFUSAL: AclRefusalOptions = {
    forbiddenCode: 'access_denied',
};

/** A descriptor whose chain is read at most once, however many checks share it. */
export const memoizedDescriptor = (
    path: string,
    readChain: () => Promise<ReadonlyArray<{ uid: string; path: string }>>,
): ResourceDescriptor => {
    let chain: Promise<ReadonlyArray<{ uid: string; path: string }>> | null =
        null;
    return { path, resolveAncestors: () => (chain ??= readChain()) };
};

/** The response for a refusal `getSafeAclError` described. */
export const aclRefusal = (
    safe: AclError,
    options: AclRefusalOptions = {},
): HttpError => {
    if (safe.status === 404) {
        return new HttpError(404, options.notFoundMessage ?? safe.message, {
            legacyCode: safe.fields.code,
        });
    }
    return new HttpError(403, safe.message, {
        legacyCode: options.forbiddenCode ?? safe.fields.code,
    });
};

/** Who a node grant goes to: one user, or every member of a group. */
interface AclHolder {
    /** Lock key segment after the issuer id. */
    lockKey: string;
    /** What the issuer granted this holder under any of `prefixes`. */
    query: (prefixes: string[]) => Promise<string[]>;
    grant: (permission: string) => Promise<unknown>;
    revoke: (permissions: string[]) => Promise<unknown>;
}

const PUBLIC_READ_MODES: ReadonlyArray<AclMode> = Object.freeze([
    'read',
    'list',
    'see',
]);

/** Ancestor scans one check runs at once. */
const ANCESTOR_SCAN_CONCURRENCY = 8;

/** Lock bounds for `setUserUser`; past the retry budget a 409 beats waiting. */
const SET_USER_LOCK_TTL_SECONDS = 5;
const SET_USER_LOCK_RETRY_MS = 40;
const SET_USER_LOCK_ATTEMPTS = 25;

// -- ACLService -------------------------------------------------------

/**
 * ACLService enforces filesystem access-control semantics for Puter.
 *
 * Design notes:
 *
 * - **No FSNode dependency.** Callers pass a `ResourceDescriptor` duck type (`{
 *   path, resolveAncestors() }`). This lets ACL live as a service without
 *   pulling in the filesystem layer (which would create a circular
 *   dependency).
 * - **No route registration.** The service is pure.
 *
 * Tree-walks are done via `resolveAncestors()`, which returns a pre-resolved
 * ancestor chain from the caller's FS layer.
 */
export class ACLService extends PuterService {
    declare protected services: LayerInstances<typeof puterServices>;

    // -- Public API ---------------------------------------------------

    /**
     * Returns true iff `actor` is allowed to perform `mode` access on
     * `resource`. With `publicFolders: false`, a Public folder's reach doesn't
     * count for the actor asked about; with `anyoneLinks: false`, neither does
     * a link share's.
     */
    async check(
        actor: Actor,
        resource: ResourceDescriptor,
        mode: AclMode,
        {
            publicFolders = true,
            anyoneLinks = true,
        }: { publicFolders?: boolean; anyoneLinks?: boolean } = {},
    ): Promise<boolean> {
        if (isSystemActor(actor)) return true;
        if (typeof resource?.path !== 'string') return false;

        if (resource.path === '/') {
            return (PUBLIC_READ_MODES as AclMode[]).includes(mode);
        }
        // The chain is read on first use: the owner's own paths, the bulk of
        // checks, are answered from the path alone.
        resource.validatePath?.();
        let chain: ReturnType<ResourceDescriptor['resolveAncestors']> | null =
            null;
        const ancestors = () => (chain ??= resource.resolveAncestors());

        const components = resource.path.slice(1).split('/');

        // Short-circuit: users accessing their own home directory.
        if (isPlainUserActor(actor)) {
            const username = actor.user.username;
            if (
                username &&
                (resource.path === `/${username}` ||
                    resource.path.startsWith(`/${username}/`))
            ) {
                return true;
            }
        }

        // Short-circuit: apps accessing their own AppData directory (under
        // any user). Shared-appdata access is handled below via the
        // per-user-permission gate.
        if (isAppActor(actor)) {
            const username = actor.user.username;
            const appUid = actor.effectiveApp!.uid;
            if (username) {
                const appDataPath = appDataRootPath(username, appUid);
                if (
                    resource.path === appDataPath ||
                    resource.path.startsWith(`${appDataPath}/`)
                ) {
                    return true;
                }
            }
            // Closed whatever the app was granted, on the folder or above it.
            // The stored ancestor paths count too, so a case variant of the
            // asked path still names the folder.
            const closed = await closedAppDataOwners(
                this.stores.app,
                [resource.path, ...(await ancestors()).map((a) => a.path)],
                appUid,
            );
            if (closed.size > 0) return false;
        }

        // Public folders: /<user>/Public with read-ish mode, owner must have
        // confirmed email (or be admin). The folder has to be stored under
        // exactly that name: a path lookup collates case-insensitively, so
        // `/<user>/Public/...` can resolve a private `/<user>/public`, and the
        // asked path alone would pass it as public.
        if (
            publicFolders &&
            this.config.enable_public_folders &&
            (PUBLIC_READ_MODES as AclMode[]).includes(mode) &&
            components.length > 1 &&
            components[1] === 'Public' &&
            // Read ahead of the owner, so a failing chain read still fails first.
            (await ancestors()).some(
                (ancestor) => ancestor.path === `/${components[0]}/Public`,
            )
        ) {
            const ownerUsername = components[0];
            const owner = await this.stores.user.getByUsername(ownerUsername);
            if (owner) {
                if (
                    ((owner.email_confirmed ?? false) ||
                        owner.username === 'admin') &&
                    (await teamAllowsPublicAccess(owner.id, this.stores))
                ) {
                    return true;
                }
            }
        }

        // Access tokens: authorizer must have the permission, AND the token
        // itself must have it (or inherit it via an ancestor). Any "higher"
        // mode (e.g. `write` covers `read`/`list`/`see`) satisfies the check.
        if (actor.accessToken) {
            const authorizer = actor.accessToken.issuer;
            if (!(await this.check(authorizer, resource, mode))) return false;

            // Full-access tokens inherit every permission the issuer holds,
            // with no per-permission grant required (these are not stored as
            // access_token_permissions rows; the flag lives on the JWT).
            if (actor.accessToken.fullAccess) return true;

            return this.stores.permission.hasAnyAccessTokenPerm(
                actor.accessToken.uid,
                (await ancestors()).flatMap((ancestor) =>
                    fsPermissionsFor(ancestor.uid, mode),
                ),
            );
        }

        // App-under-user: underlying user must also hold the permission.
        if (isAppActor(actor)) {
            const userActor: Actor = { user: actor.user, effectiveApp: null };
            if (!(await this.check(userActor, resource, mode))) return false;

            // Shared-appdata rule: an app accessing its AppData under a
            // *different* user is allowed iff that user has access (checked
            // above), i.e. the directory has been explicitly shared.
            if (
                components[0] !== actor.user.username &&
                components[1] === 'AppData' &&
                components[2] === actor.effectiveApp!.uid
            ) {
                return true;
            }

            // Capped by the user check above, given the app's own grant.
            if (await this.#userAppGrantReaches(actor, await ancestors(), mode))
                return true;
        }

        // Fall back to the permission scan: walk ancestors, any hit wins.
        // Widen the scan to all "higher" modes (`write` covers `read`/`list`/
        // `see`, etc.) so granting a stronger mode implies the weaker ones.
        // The node, where grants usually sit, is scanned alone first. On a
        // miss the rest are scanned together and decided deepest first, so a
        // failed scan above the first hit doesn't count, as when they ran one
        // at a time.
        const ancestry = await ancestors();
        const holds = async (ancestor: { uid: string }) => {
            const reading = await this.services.permission.scan(
                actor,
                fsPermissionsFor(ancestor.uid, mode),
            );
            return PermissionUtil.readingToOptions(reading).length > 0;
        };
        if (ancestry.length > 0 && (await holds(ancestry[0]))) return true;
        const scans = await runWithConcurrencyLimitSettled(
            ancestry.slice(1),
            ANCESTOR_SCAN_CONCURRENCY,
            holds,
        );
        for (const scan of scans) {
            if (scan.status === 'rejected') throw scan.reason;
            if (scan.value) return true;
        }

        // An app reaches a link-shared node only through a grant, scanned above.
        if (isAppActor(actor) || !anyoneLinks) return false;

        // Last: a link share on the node or a folder above it. Nothing in the
        // permission tables stands behind one, so it is read on its own.
        return this.#anyoneWithLinkAllows(actor, ancestry, mode);
    }

    /**
     * Whether the user granted this app `mode` on the node, or on a folder
     * above it that the user holds `mode` on too.
     */
    async #userAppGrantReaches(
        actor: Actor,
        ancestors: ReadonlyArray<{ uid: string; path: string }>,
        mode: AclMode,
    ): Promise<boolean> {
        const appId = actor.app?.id;
        const userId = actor.user?.id;
        if (typeof appId !== 'number' || typeof userId !== 'number') {
            return false;
        }
        const rows = await this.stores.permission.readUserAppPerms(
            userId,
            appId,
            ancestors.flatMap((ancestor) =>
                fsPermissionsFor(ancestor.uid, mode),
            ),
        );
        if (rows.length === 0) return false;

        const granted = new Set(rows.map((row) => row.permission));
        const userActor: Actor = { user: actor.user, effectiveApp: null };
        for (const [depth, ancestor] of ancestors.entries()) {
            const grantedHere = fsPermissionsFor(ancestor.uid, mode).some(
                (permission) => granted.has(permission),
            );
            if (!grantedHere) continue;
            // The caller already checked the user on the node itself.
            if (depth === 0) return true;
            const folder: ResourceDescriptor = {
                path: ancestor.path,
                resolveAncestors: async () => ancestors.slice(depth),
            };
            if (await this.check(userActor, folder, mode)) return true;
        }
        return false;
    }

    /**
     * "Anyone with the link": the owner switched the node open to every
     * signed-in account, at `read` or `write`. Honoured only while the owner's
     * plan covers link sharing, so a lapsed plan silences the link without
     * anyone having to find and withdraw it; a deployment with no plan gates
     * honours it outright. One an app made stops with that app's grant too.
     */
    async #anyoneWithLinkAllows(
        actor: Actor,
        ancestors: ReadonlyArray<{ uid: string; path: string }>,
        mode: AclMode,
    ): Promise<boolean> {
        // Authority over the node is never handed out this way, and there has
        // to be an account on the other end for "anyone" to mean someone.
        if (mode === MANAGE_PERM_PREFIX) return false;
        if (typeof actor.user?.id !== 'number') return false;
        if (ancestors.length === 0) return false;

        const links = await this.stores.share.listAnyoneReaching(
            ancestors.map((ancestor) => ancestor.uid),
        );
        const covering = links.filter((link) =>
            FS_MODES_ABOVE[mode].some((above) => above === link.mode),
        );
        const standing =
            covering.find((link) => !link.appUid) ??
            (await this.#standingAppLink(covering, ancestors));
        if (!standing) return false;
        return this.#planCoversLinkSharing(standing.ownerUserId);
    }

    /** One of `links`, all made by apps, that its app may still have there. */
    async #standingAppLink<
        T extends {
            entryUuid: string;
            ownerUserId: number;
            appUid: string | null;
        },
    >(
        links: T[],
        ancestors: ReadonlyArray<{ uid: string; path: string }>,
    ): Promise<T | undefined> {
        const pathOf = new Map(ancestors.map(({ uid, path }) => [uid, path]));
        if (links.length === 0) return undefined;
        const folders = await appLinkFolders(
            this.stores,
            links.map((link) => ({
                appUid: link.appUid!,
                ownerId: link.ownerUserId,
                path: pathOf.get(link.entryUuid)!,
            })),
        );
        return links.find((_link, i) => folders[i] !== null);
    }

    /**
     * Whether the owner is on a plan that includes link sharing — the same
     * question `ShareService` asks when the link is made, asked again on each
     * use. Answered from the metering service's per-actor cache, so it costs a
     * map lookup once warm.
     */
    async #planCoversLinkSharing(ownerUserId: number): Promise<boolean> {
        const owner = await this.stores.user.getById(ownerUserId);
        if (!owner) return false;
        return actorHasSubscription(
            this.services.metering,
            makeActor({ user: owner }),
            true,
            this.config,
        );
    }

    /** See {@link fsPermissionsFor}. */
    permissionsFor(uid: string, mode: AclMode): string[] {
        return fsPermissionsFor(uid, mode);
    }

    /**
     * When `check` has refused `mode`, return a user-safe error: 404 if the
     * actor can't even `see` the resource (don't leak existence), 403
     * otherwise. A refused `see` is already that answer, so it isn't checked
     * again.
     */
    async getSafeAclError(
        actor: Actor,
        resource: ResourceDescriptor,
        mode: AclMode,
    ): Promise<AclError> {
        const canSee =
            mode !== 'see' && (await this.check(actor, resource, 'see'));
        if (!canSee) {
            return {
                status: 404,
                message: 'Subject does not exist',
                fields: { code: 'subject_does_not_exist' },
            };
        }
        return {
            status: 403,
            message: 'Forbidden',
            fields: { code: 'forbidden' },
        };
    }

    /**
     * Whether `actor` reaches the entry an `fs:` scope names, through grants on
     * its ancestors too, as the operation itself will. False for a scope ACL
     * doesn't answer, a missing entry, or a failed read.
     */
    async checkFsScope(actor: Actor, permission: string): Promise<boolean> {
        const target = aclAnswerableFsPermission(permission);
        if (!target) return false;
        try {
            const entry = target.uid
                ? await this.stores.fsEntry.getEntryByUuid(target.uid)
                : await this.stores.fsEntry.getEntryByPath(target.path!);
            if (!entry) return false;
            if (target.mode === FS_LINK_MODE) {
                if (!isAppActor(actor)) {
                    return (
                        isAccountContext(actor) &&
                        entry.userId === actor.user.id
                    );
                }
                return await appMayLinkAt(this.stores, {
                    appUid: actor.effectiveApp!.uid,
                    ownerId: actor.user.id!,
                    path: entry.path,
                });
            }
            return await this.check(
                actor,
                this.fsDescriptor(entry.path),
                target.mode as AclMode,
            );
        } catch {
            return false;
        }
    }

    /** Descriptor for a filesystem path, its chain read from the store. */
    fsDescriptor(path: string): ResourceDescriptor {
        const fsEntry = this.stores.fsEntry;
        return {
            ...memoizedDescriptor(path, () => fsEntry.getAncestorChain(path)),
            // The store reads the chain only for a normalized path. `trim`
            // first, so a missing path fails here as it does in the store.
            validatePath: () => {
                normalizeAbsolutePath(path.trim());
            },
        };
    }

    /** `check`, throwing the safe refusal (see `refusal`) when it fails. */
    async assertFsAccess(
        actor: Actor,
        resource: string | ResourceDescriptor,
        mode: AclMode,
        options: AclRefusalOptions = {},
    ): Promise<void> {
        const descriptor =
            typeof resource === 'string'
                ? this.fsDescriptor(resource)
                : resource;
        if (await this.check(actor, descriptor, mode)) return;
        throw await this.refusal(actor, descriptor, mode, options);
    }

    /**
     * Creating at `targetPath` takes `write` on the parent, or on the target
     * itself: that is what lets an app create its own
     * `/<user>/AppData/<app_uid>` (the parent is off-limits, the target is its
     * own subtree) and a recipient materialize a share granted on a path that
     * doesn't exist yet. Refused as a parent `write` would be.
     */
    async assertFsCreate(
        actor: Actor,
        targetPath: string,
        options: AclRefusalOptions = {},
    ): Promise<void> {
        const parent = pathPosix.dirname(targetPath);
        const parentDescriptor = this.fsDescriptor(
            parent === '/' ? targetPath : parent,
        );
        // A target that doesn't exist yet isn't on the chain `check` reads, so
        // another app's closed AppData is looked for in its path.
        if (
            isAppActor(actor) &&
            (
                await closedAppDataOwners(
                    this.stores.app,
                    [targetPath],
                    actor.effectiveApp!.uid,
                )
            ).size > 0
        ) {
            throw await this.refusal(actor, parentDescriptor, 'write', options);
        }
        if (await this.check(actor, parentDescriptor, 'write')) return;
        if (await this.check(actor, this.fsDescriptor(targetPath), 'write'))
            return;
        throw await this.refusal(actor, parentDescriptor, 'write', options);
    }

    /** The error to answer a failed `check` with. */
    async refusal(
        actor: Actor,
        resource: ResourceDescriptor,
        mode: AclMode,
        options: AclRefusalOptions = {},
    ): Promise<HttpError> {
        if (options.hideFromApps && isAppActor(actor)) {
            return new HttpError(404, 'Subject does not exist', {
                legacyCode: 'subject_does_not_exist',
            });
        }
        return aclRefusal(
            await this.getSafeAclError(actor, resource, mode),
            options,
        );
    }

    /**
     * Grant `mode` on `resource` from `issuer` to `holder`, clearing any
     * existing different-mode grants on the same node. With `onlyIfHigher`,
     * nothing is written if the same or a higher mode is already present.
     *
     * Returns `false` when `onlyIfHigher` declined the write; `true` otherwise.
     */
    async setUserUser(
        issuer: Actor,
        holder: Actor,
        resource: ResourceDescriptor,
        mode: AclMode,
        options: { onlyIfHigher?: boolean } = {},
    ): Promise<boolean> {
        const userHolder = this.#userHolder(issuer, holder);
        if (!holder.user.username)
            throw new HttpError(400, 'holder is missing username', {
                legacyCode: 'bad_request',
            });
        return this.#set(issuer, userHolder, resource, mode, options);
    }

    /** Same read-modify-write and one-mode-per-node rule as `setUserUser`. */
    async setUserGroup(
        issuer: Actor,
        groupUid: string,
        resource: ResourceDescriptor,
        mode: AclMode,
        options: { onlyIfHigher?: boolean } = {},
    ): Promise<boolean> {
        return this.#set(
            issuer,
            this.#groupHolder(issuer, groupUid),
            resource,
            mode,
            options,
        );
    }

    #userHolder(issuer: Actor, holder: Actor): AclHolder {
        if (!isPlainUserActor(issuer))
            throw new HttpError(403, 'issuer must be a user actor', {
                legacyCode: 'forbidden',
            });
        if (!isPlainUserActor(holder))
            throw new HttpError(403, 'holder must be a user actor', {
                legacyCode: 'forbidden',
            });
        const permission = this.services.permission;
        // Read when a write happens; `setUserUser` has checked it by then.
        const username = () => holder.user.username as string;
        return {
            lockKey: String(holder.user.id),
            query: (prefixes) =>
                permission.queryIssuerHolderPermissionsByPrefixes(
                    issuer,
                    holder,
                    prefixes,
                ),
            grant: (perm) =>
                permission.grantUserUserPermission(issuer, username(), perm),
            revoke: (perms) =>
                permission.revokeUserUserPermissions(issuer, username(), perms),
        };
    }

    #groupHolder(issuer: Actor, groupUid: string): AclHolder {
        if (!isPlainUserActor(issuer))
            throw new HttpError(403, 'issuer must be a user actor', {
                legacyCode: 'forbidden',
            });
        const permission = this.services.permission;
        return {
            lockKey: `group:${groupUid}`,
            // The primary, as for users: `#setLocked` revokes from this read.
            query: (prefixes) =>
                permission.queryIssuerGroupPermissionsByPrefixes(
                    issuer,
                    groupUid,
                    prefixes,
                    { primary: true },
                ),
            grant: (perm) =>
                permission.grantUserGroupPermission(issuer, groupUid, perm),
            revoke: (perms) =>
                permission.revokeUserGroupPermissions(issuer, groupUid, perms),
        };
    }

    async #set(
        issuer: Actor,
        holder: AclHolder,
        resource: ResourceDescriptor,
        mode: AclMode,
        options: { onlyIfHigher?: boolean },
    ): Promise<boolean> {
        // Resolved up front so the whole read-modify-write runs under one
        // lock.
        const ancestors = await resource.resolveAncestors();
        const self = ancestors[0];
        if (!self)
            throw new HttpError(
                400,
                'resource has no ancestor chain (is it root?)',
                { legacyCode: 'bad_request' },
            );

        return this.#withNodeLock(
            `${issuer.user.id}:${holder.lockKey}:${self.uid}`,
            () => this.#setLocked(holder, mode, self.uid, options),
        );
    }

    /**
     * Body of {@link setUserUser} / {@link setUserGroup}. Read-modify-write, so
     * it only runs under the lock above: concurrent calls would each act on
     * their own snapshot and both grants would survive.
     */
    async #setLocked(
        holder: AclHolder,
        mode: AclMode,
        uid: string,
        options: { onlyIfHigher?: boolean },
    ): Promise<boolean> {
        // Both namespaces: a `manage:fs:<uid>` grant lives outside the
        // `fs:<uid>` prefix, and a downgrade from manage has to see it to clear
        // it.
        const prefixes = fsEntryPrefixes(uid);
        const perm = fsEntryPermission(uid, mode);
        const modeOf = (p: string) => parseFsEntryPermission(p)?.mode ?? null;

        let existing: string[];
        if (options.onlyIfHigher) {
            existing = await holder.query(prefixes);
            const existingModes = existing.map(modeOf);
            if (existingModes.every((m) => m === mode) && existing.length > 0)
                return false;
            const higher = FS_MODES_ABOVE[mode] ?? [mode];
            if (
                existingModes.some(
                    (m) =>
                        m === MANAGE_PERM_PREFIX ||
                        (m && higher.includes(m as AclMode)),
                )
            ) {
                return false;
            }
            await holder.grant(perm);
        } else {
            // The grant is an upsert, so it doesn't wait on the read: the read
            // only decides what else to revoke, and the new row is filtered
            // out below whether or not it sees it. Both settle before the
            // lock is released.
            const [read, granted] = await Promise.allSettled([
                holder.query(prefixes),
                holder.grant(perm),
            ]);
            if (granted.status === 'rejected') throw granted.reason;
            existing =
                read.status === 'fulfilled'
                    ? read.value
                    : await holder.query(prefixes);
        }

        // One mode per node per issuer/holder — higher modes supersede lower.
        // Also clears a higher grant a half-finished downgrade left behind.
        const superseded = existing.filter((p) => modeOf(p) !== mode);
        if (superseded.length > 0) await holder.revoke(superseded);
        return true;
    }

    /**
     * Runs `fn` under the lock `setUserUser` holds for this issuer, holder and
     * node, so a revoke can't interleave with a grant's writes.
     */
    withUserUserLock<T>(
        issuerUserId: number,
        holderUserId: number,
        nodeUid: string,
        fn: () => Promise<T>,
    ): Promise<T> {
        return this.#withNodeLock(
            `${issuerUserId}:${holderUserId}:${nodeUid}`,
            fn,
        );
    }

    /**
     * Serialize writes to one (issuer, holder, node) triple. Fails open on a
     * Redis error — a narrow race beats taking sharing down with the cache.
     */
    #withNodeLock<T>(suffix: string, fn: () => Promise<T>): Promise<T> {
        return withRedisLock(
            this.clients.redis,
            `acl:set-user-user:${suffix}`,
            fn,
            {
                ttlMs: SET_USER_LOCK_TTL_SECONDS * 1000,
                attempts: SET_USER_LOCK_ATTEMPTS,
                retryMs: SET_USER_LOCK_RETRY_MS,
                onUnavailable: 'run',
                onBusy: () => {
                    throw new HttpError(
                        409,
                        'another change to this share is in progress',
                        { legacyCode: 'conflict' },
                    );
                },
            },
        );
    }
}
