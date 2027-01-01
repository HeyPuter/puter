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

import { contentType as contentTypeFromMime } from 'mime-types';
import { posix as pathPosix } from 'node:path';
import {
    isAccessTokenActor,
    isAccountContext,
    isAppActor,
    isPlainUserActor,
    makeActor,
    userRelatedActor,
    type Actor,
} from '../../core/actor';
import { HttpError, isHttpError } from '../../core/http/HttpError.js';
import {
    awaitLater,
    runWithConcurrencyLimitSettled,
} from '../../util/concurrency.js';
import { isUniqueViolation } from '../../util/dbError.js';
import { fileLibraryFor } from '../../util/fileLibrary.js';
import { BoundedTtlMap } from '../../util/boundedTtlMap.js';
import { isTrashedPath } from '../../util/hostedAppBacking.js';
import { newLinkNonce } from '../../util/publicLinkToken.js';
import {
    abuseKey,
    cleanEmail,
    isBlockedEmail,
    isProviderCanonicalized,
    isSameAddress,
    isStorableEmail,
} from '../../util/email.js';
import type { EventMap } from '../../clients/event/types';
import type { AppStore } from '../../stores/app/AppStore.js';
import type { FSEntry } from '../../stores/fs/FSEntry';
import type { UserUserAuditFilter } from '../../stores/permission/PermissionStore';
import {
    assertTeamSharing,
    type ShareAudience,
} from '../../core/teamPolicy.js';
import { type TeamRow } from '../../core/teams.js';
import type { UserRow } from '../../stores/user/UserStore';
import type { AclMode } from '../acl/ACLService';
import {
    learnShareRoots,
    maskEntryPath,
    maskUnder,
    resolveSharePath,
} from '../fs/sharePathMask';
import {
    actorHasSubscription,
    assertActorHasSubscription,
} from '../metering/enforcement.js';
import {
    appDataOwnerOf,
    appDataSharingAllowed,
    carriesClosedAppData,
} from '../permission/appDataScopes';
import { MANAGE_PERM_PREFIX } from '../permission/consts';
import {
    fsEntryPermission,
    fsEntryPrefixes,
    fsPermissionsFor,
    isOwnHomePath,
    parseFsEntryPermission,
} from '../permission/fsPathPermission.js';
import { SubscriptionCache } from '../events/subscriptionCache.js';
import { KV_SHARE_ACCESS_LEVELS, kvShareRoot } from '../kvShare/kvShares.js';
import { PuterService } from '../types';
import {
    appLinkFolders,
    assertLinkGrantable,
    grantedLinkFolders,
    issuedByApp,
    linkFolderOf,
    linkGrantFolder,
    type AppLinkPlace,
} from './appLinks.js';
import {
    isNoAccountLink,
    linkExpired,
    noAccountFields,
    parseNoAccountRequest,
    requiresAccount,
    type NoAccountRequest,
} from './noAccountLink.js';
import {
    BLOCK_ALL_SHARES_KEY,
    blocksAllShares,
    recipientNotAcceptingShares,
    refusesSharesFrom,
} from './shareBlocks.js';

// -- Types ------------------------------------------------------------

/**
 * A recipient named by whichever identifier the caller had. `teamHandle` is
 * separate from `team` so the call site shows a handle was used: handles are
 * released on soft delete and can be reclaimed by another team.
 */
export interface ShareRecipient {
    email?: string;
    username?: string;
    team?: string;
    teamHandle?: string;
    /** Anyone with the link: every signed-in account that can name the item. */
    anyone?: boolean;
    /**
     * With `anyone`: false for a link that opens the item without an account,
     * and gives signed-in accounts nothing beyond it.
     */
    requireAccount?: boolean;
}

type ResolvedRecipient =
    | { kind: 'user'; user: UserRow }
    | { kind: 'pending'; email: string }
    | { kind: 'team'; team: TeamRow }
    | { kind: 'anyone' };

export interface ShareTarget {
    path?: string;
    uid?: string;
}

/** A `share` row, as much of it as this service reads back. */
interface ShareIndexRow {
    uid: string;
    mode: string;
    holder_user_id: number;
    issuer_user_id: number;
    fsentry_id: number;
    created_at?: unknown;
    data?: unknown;
}

/**
 * As above, from a listing that carries unclaimed invites: those have no
 * holder.
 */
interface OutboundShareRow extends Omit<ShareIndexRow, 'holder_user_id'> {
    holder_user_id: number | null;
    /** Set instead of `holder_user_id` when the holder is a team. */
    holder_group_id?: number | null;
    /** 1 on a link share, which has no holder of any kind; NULL otherwise. */
    anyone?: number | null;
    /** Set on a link that needs no account; see `noAccountLink.ts`. */
    link_nonce?: string | null;
    /** Epoch ms, only ever beside a nonce. */
    expires_at?: number | null;
    recipient_email?: string;
}

export interface ShareInput extends ShareTarget {
    recipient: ShareRecipient;
    mode: AclMode;
    /**
     * For a link that needs no account: when it stops working, as an ISO date
     * or epoch ms. Null for never; left out, an existing link keeps its own.
     */
    expiresAt?: string | number | null;
    /** For the same link: hand out a new address and end the old one. */
    rotate?: boolean;
}

/** What still backs one (holder, entry) pair; see `#grantEvidence`. */
interface GrantEvidence {
    /** Issuers with a live, attributable grant. */
    issuers: Set<number>;
    /** Issuers reaching via a group; they back no user-to-user row. */
    groupIssuers: Set<number>;
    /** A live grant that names no issuer — a legacy flat entry. */
    unattributed: boolean;
    /** The holder owns the entry outright, so no grant is needed. */
    owned: boolean;
}

/** Whether the holder reaches the entry at all, whoever's grant backs it. */
const reaches = (found: GrantEvidence): boolean =>
    found.owned ||
    found.unattributed ||
    found.issuers.size > 0 ||
    found.groupIssuers.size > 0;

/**
 * One entry in the grant audit trail. Written when a grant is made or
 * withdrawn, and kept afterwards — the row is what remains once the grant
 * itself is gone.
 */
export interface GrantAuditEntry {
    /** 'grant' or 'revoke'; null on a row that predates the column. */
    action: string | null;
    permission: string;
    /** Set when the grant names an fs node; other permissions carry neither. */
    entryUid: string | null;
    mode: string | null;
    issuer: { username: string | null };
    holder: { username: string | null };
    /** The app that was acting, when one was. */
    appUid: string | null;
    createdAt: unknown;
}

/** One app in the outbound listing's group-by-app view. */
export interface OutboundAppSummary {
    /** Null for the grants the user made themselves, outside any app. */
    appUid: string | null;
    /** Null once the app is gone; its grants outlive it. */
    name: string | null;
    title: string | null;
    count: number;
}

/** One live share, resolved for a response. */
export interface ResolvedShare {
    uid: string;
    mode: string;
    path: string;
    /**
     * The entry's own name, content type and thumbnail. A share has no fsentry
     * behind it for the client to stat for them, and the masked path hides
     * which folder it sits in. `type` and `thumbnail` come with a listing
     * only.
     */
    name?: string;
    type?: string | null;
    thumbnail?: string | null;
    entryUid: string;
    isDir: boolean;
    /** Whose entry it is. */
    owner?: { username: string | null };
    issuer: { username: string | null };
    holder: { username: string | null };
    createdAt: unknown;
    /** Set when the access comes from a shared ancestor, not this node. */
    inheritedFrom?: string | null;
    /** The app that asked for this share, when one did. */
    issuedByApp?: string | null;
    modified: number;
    size: number | null;
    /** Set by `share()` only: who to notify. Never sent to a client. */
    holderId?: number;
    /** The team this went to, when the recipient was one. */
    holderTeam?: { uid: string; name: string | null; handle: string | null };
    /** Internal group id; the notification fan-out reads it. Never sent out. */
    holderGroupId?: number;
    /** Whether this call created reach that didn't exist before. */
    isNew?: boolean;
    /**
     * An invite to an address with no confirmed account. No grant exists yet —
     * it is written when the recipient confirms the address.
     */
    pending?: boolean;
    /** Address the invite was aimed at. Set only when `pending`. */
    recipientEmail?: string;
    /**
     * Anyone with the link: no holder, every signed-in account that names the
     * item reaches it — while the owner's plan covers link sharing.
     */
    anyone?: true;
    /** Set beside `anyone` on a link that needs no account, and only there. */
    requireAccount?: false;
    /** ISO date, or null for never. Set with `requireAccount`. */
    expiresAt?: string | null;
    /** The link's address. Set with `requireAccount`, for the owner alone. */
    url?: string;
}

const SHAREABLE_MODES: ReadonlySet<string> = new Set([
    'see',
    'list',
    'read',
    'write',
    'manage',
]);

/** The one mode `rows` hold, or null when they hold none or several. */
const soleMode = (rows: Array<{ mode?: unknown }>): string | null => {
    const modes = new Set(rows.map((row) => String(row.mode ?? '')));
    const [mode] = modes;
    return modes.size === 1 && mode ? mode : null;
};

const notOwnersLink = (): HttpError =>
    new HttpError(403, 'Only the owner can share with anyone with the link', {
        legacyCode: 'forbidden',
    });

/** An item has one link, and this one isn't the calling app's to change. */
const linkNotApps = (): HttpError =>
    new HttpError(409, 'This item already has a link this app did not make', {
        legacyCode: 'link_exists',
    });

/** The address an invite row was aimed at, as the sharer typed it. */
const invitedAddress = (row: {
    data?: unknown;
    recipient_email?: string;
}): string | undefined =>
    (row.data as { invitedAddress?: string } | null)?.invitedAddress ??
    row.recipient_email;

/** Who a share to this recipient reaches, as a team's rules see it. */
const audienceOf = (recipient: ResolvedRecipient): ShareAudience => {
    switch (recipient.kind) {
        case 'user':
            return { kind: 'user', userId: recipient.user.id };
        case 'team':
            return { kind: 'team', teamUid: recipient.team.uid };
        case 'anyone':
            return { kind: 'link' };
        default:
            return { kind: 'outside' };
    }
};

/** What a link share may grant: access to the item, never authority over it. */
const ANYONE_MODES: ReadonlySet<string> = new Set(['read', 'write']);

/** `see` says a node is there; `list` is what says what is inside it. */
const showsContents = (mode: unknown): boolean =>
    ['list', 'read', 'write', MANAGE_PERM_PREFIX].includes(String(mode));

/**
 * How many entries' grants one retire query covers. Each entry contributes two
 * indexed range scans (`fs:<uuid>` and `manage:fs:<uuid>`), so this bounds the
 * work per statement while still collapsing a deleted subtree into a few round
 * trips instead of one per descendant.
 */
const RETIRE_CHUNK_SIZE = 100;

/** Owner usernames kept per process, so the home check rarely reads a user. */
const USERNAME_CACHE_MAX_ENTRIES = 10_000;
const USERNAME_CACHE_TTL_MS = 60_000;

/** How long after an owner shares the retire reads stay on the primary. */
const RECENT_SHARE_WINDOW_MS = 30_000;

/** Shares one user may create per UTC day, absent a config override. */
export const DEFAULT_DAILY_SHARE_LIMIT = 200;

/**
 * What a share recipient's browser is told about someone else's entry.
 *
 * Curated rather than the row: the row carries the owner's real path, their
 * numeric id, storage internals and the capability tokens — none of which are a
 * recipient's to see. The path is masked at `root`, the share they reach it
 * through, so it matches what their own reads returned.
 */
const holderPayload = (
    entry: FSEntry,
    /** Defaults to the entry itself, for the paths with no root to mask by. */
    root: FSEntry = entry,
    /** Where the entry was; differs from `entry.path` once it has moved. */
    realPath: string = entry.path,
): Record<string, unknown> => {
    const path = maskUnder(root, realPath) ?? maskedSelfPath(entry, realPath);
    return {
        uid: entry.uuid,
        uuid: entry.uuid,
        name: entry.name,
        path,
        // The desktop finds the container to render into by `dirpath`.
        dirpath: pathPosix.dirname(path),
        is_dir: Boolean(entry.isDir),
        type: entry.isDir ? 'folder' : contentTypeFromMime(entry.name) || null,
        immutable: Boolean(entry.immutable),
        size: entry.size ?? null,
        modified: entry.modified,
        from_new_service: true,
    };
};

/**
 * An `fs.*` event replayed onto this bus by replication rather than raised by a
 * write here. Broadcast only carries `outer.*` and `pubsub.*`, so today nothing
 * reaches these handlers that way — but the node that did the write has already
 * told the audience, and a second fan-out would only duplicate it.
 */
const fromAnotherNode = (meta?: { from_outside?: boolean }): boolean =>
    Boolean(meta?.from_outside);

/** The GUI events a share recipient is an audience for. */
type HolderGuiEvent =
    | 'outer.gui.item.added'
    | 'outer.gui.item.moved'
    | 'outer.gui.item.removed'
    | 'outer.gui.item.renamed'
    | 'outer.gui.item.updated';

/** `entry` masked as the root of its own share, at `realPath`. */
const maskedSelfPath = (entry: FSEntry, realPath: string): string =>
    maskUnder(
        {
            path: realPath,
            uuid: entry.uuid,
            name: realPath.split('/').pop() ?? '',
        },
        realPath,
    ) ?? realPath;

/** Where `entry` was, as this holder knew it; `root` carries the new path. */
const maskedFormerPath = (
    root: FSEntry,
    entry: FSEntry,
    realPath: string,
): string | null =>
    maskUnder(root, realPath) ??
    (root.uuid === entry.uuid ? maskedSelfPath(entry, realPath) : null);

// -- ShareService -----------------------------------------------------

/**
 * Sharing a filesystem node with another user.
 *
 * A share is two writes that belong together: the permission grant, which is
 * what actually authorizes access, and a `share` row, which is what makes the
 * share listable and ties it to an fsentry so it dies with the file. This
 * service owns that pairing — nothing else should grant `fs:*` to a user.
 *
 * Authorization reuses `PermissionService.canManagePermission`: an owner
 * satisfies it through the `is-owner` implicator, a delegate through an
 * explicit `manage:fs:<uid>` grant.
 */
export class ShareService extends PuterService {
    /** Entries awaiting the next retire flush, deduped by uuid. */
    #pendingRetire = new Map<string, FSEntry>();
    /** The in-flight flush, shared by everything buffered for it. */
    #retireFlush: Promise<void> | null = null;
    /** New entries awaiting the next fan-out, by parent path. */
    #pendingCreates = new Map<string, FSEntry[]>();
    #createFlush: Promise<void> | null = null;
    /**
     * Whether an owner has anything shared, per process: the per-user flag
     * cache events keeps for subscriptions. Nearly no owner has, and this is
     * what lets their writes skip looking for an audience. Sharing bumps it
     * fleet-wide; its TTL covers a process the bump missed.
     */
    readonly #ownerShares = new SubscriptionCache();
    /** Owners who shared just now: a replica may not have the row yet. */
    readonly #recentSharers = new SubscriptionCache(
        undefined,
        RECENT_SHARE_WINDOW_MS,
    );
    readonly #ownerLookups = new Map<string, Promise<boolean>>();
    readonly #usernames = new BoundedTtlMap<number, string | null>({
        maxEntries: USERNAME_CACHE_MAX_ENTRIES,
        ttlMs: USERNAME_CACHE_TTL_MS,
    });
    readonly #usernameLookups = new Map<number, Promise<string | null>>();

    /**
     * FS mutations only notify the owner, leaving a recipient's open window
     * stale. Handled here rather than per controller so the audience logic
     * lives in one place, and over the event bus because fs is constructed
     * first and cannot depend on this service.
     */
    override onServerStart(): void {
        this.services.permission.registerUserAppGrantValidator({
            id: 'fs-link-folder',
            matches: (permission) => linkGrantFolder(permission) !== null,
            validate: async (grant) => {
                await assertLinkGrantable(this.stores, grant);
                await this.#dropLeftoverLinks(
                    this.#requireUserId(grant.actor),
                    grant.appUid,
                    linkGrantFolder(grant.permission)!,
                );
            },
        });

        this.clients.event.on(
            'outer.pubsub.share.ownerShared',
            (_key, data, meta) => {
                // Our own emit was applied before it went out.
                if (!fromAnotherNode(meta)) return;
                const { ownerUserId } = (data ?? {}) as {
                    ownerUserId?: number;
                };
                if (typeof ownerUserId === 'number')
                    this.#markShared(ownerUserId);
            },
        );

        this.clients.event.on('fs.remove.node', (_key, data, meta) => {
            if (fromAnotherNode(meta)) return;
            const entry = (data as { node?: FSEntry })?.node;
            if (!entry?.uuid) return;
            // Returned so an `emitAndWait` caller can observe the cleanup; the
            // FS path uses plain `emit`, where it stays best-effort.
            return this.#scheduleRetire(entry).catch((err) => {
                console.warn(
                    '[ShareService] failed to retire grants for a deleted entry:',
                    entry.uuid,
                    err,
                );
            });
        });

        this.clients.event.on('fs.move.node', (_key, data, meta) => {
            if (fromAnotherNode(meta)) return;
            const { node, fromPath, fromUserId } = (data ?? {}) as {
                node?: FSEntry;
                fromPath?: string;
                fromUserId?: number;
            };
            if (!node?.uuid) return;
            const handedOver =
                typeof fromUserId === 'number' && fromUserId !== node.userId;
            // The subtree's share rows were re-pointed at its new owner.
            if (handedOver) this.#ownerShared(node.userId);
            const notify = this.#fanOutMove(node, fromPath).catch(() => {
                // A stale window is better than a failed move.
            });

            // Grants are keyed on uuid, so they would otherwise follow the
            // entry into its new owner's tree — leaving the new owner with
            // recipients they never agreed to. Awaited alongside the notify so
            // an `emitAndWait` caller sees both.
            if (!handedOver) return notify;
            return Promise.all([
                notify,
                this.onEntryOwnerChanged(node).catch((err: unknown): void => {
                    console.warn(
                        '[ShareService] failed to retire grants after an ownership change:',
                        node.uuid,
                        err,
                    );
                }),
            ]).then((): void => undefined);
        });

        // Owning a confirmed address is what turns it from a claim into an
        // identity, and so the only moment an invite may become a grant. That
        // happens on more paths than typing a code: an OIDC signup arrives with
        // the provider's word for the address, and the change-email flow
        // confirms the new one before it lands. Missing any of them strands the
        // invite forever — there is no later event to catch.
        const claimFor = (user_id?: number, email?: string) => {
            if (!user_id || !email) return;
            return this.claimPendingShares(user_id, email)
                .then((claimed) =>
                    this.services.shareNotification.notifyClaimed(
                        user_id,
                        claimed,
                    ),
                )
                .catch((err) => {
                    console.warn(
                        '[ShareService] failed to claim pending shares for',
                        user_id,
                        err,
                    );
                });
        };
        this.clients.event.on('user.email-confirmed', (_key, data) => {
            const { user_id, email } = (data ?? {}) as {
                user_id?: number;
                email?: string;
            };
            return claimFor(user_id, email);
        });
        this.clients.event.on('user.email-changed', (_key, data) => {
            const { user_id, new_email } = (data ?? {}) as {
                user_id?: number;
                new_email?: string;
            };
            return claimFor(user_id, new_email);
        });

        // An invite an app sent stands on the app's reach, which goes with it.
        this.clients.event.on('app.uninstalled', async (_key, data) => {
            if (!data?.userId || !data.appUid) return;
            try {
                await this.stores.share.deletePendingIssuedByApp(
                    data.userId,
                    data.appUid,
                );
            } catch (err) {
                console.warn(
                    '[ShareService] failed to drop invites of an uninstalled app',
                    err,
                );
            }
        });

        // The links stopped with the grant. Their rows go too, so granting it
        // again doesn't open an address handed out before.
        this.clients.event.on('permission.revoked', async (_key, data) => {
            if (!data?.appUid) return;
            const folders = (
                data.permissions ?? [data.permission ?? '']
            ).flatMap(
                (permission): string | string[] =>
                    linkGrantFolder(permission) ?? [],
            );
            if (folders.length === 0) return;
            try {
                await this.#dropStoppedAppLinks(
                    data.holderUserId,
                    data.appUid,
                    folders,
                );
            } catch (err) {
                console.warn(
                    '[ShareService] failed to drop the links of an app',
                    err,
                );
            }
        });

        this.clients.event.on('fs.write.file', (_key, data, meta) => {
            if (fromAnotherNode(meta)) return;
            const entry = (data as { node?: FSEntry })?.node;
            if (!entry?.uuid) return;
            return this.#fanOutToHolders(entry, 'outer.gui.item.updated').catch(
                () => {
                    // Same — never fail a write over its notification.
                },
            );
        });

        // A create is `fs.create.<flavor>`, not `fs.write.file`.
        this.clients.event.on('fs.create.*', (_key, data, meta) => {
            if (fromAnotherNode(meta)) return;
            const entry = (data as { node?: FSEntry })?.node;
            if (!entry?.uuid) return;
            return this.#scheduleCreateFanOut(entry).catch(() => {});
        });

        // An app can't share a folder holding a closed app's AppData, so its
        // share of one doesn't outlast that app moving in.
        this.clients.event.on('fs.create.directory', (_key, data, meta) => {
            if (fromAnotherNode(meta)) return;
            const entry = (data as { node?: FSEntry })?.node;
            if (!entry?.uuid || !appDataOwnerOf(entry.path)) return;
            // Only the app's root: what is made inside it changes nothing.
            if (appDataOwnerOf(pathPosix.dirname(entry.path))) return;
            return this.#withdrawAppSharesAbove(entry).catch((err) => {
                console.warn(
                    '[ShareService] failed to withdraw app shares above closed AppData:',
                    entry.uuid,
                    err,
                );
            });
        });

        this.clients.event.on('fs.rename', (_key, data, meta) => {
            if (fromAnotherNode(meta)) return;
            const { node: entry, old_path: oldPath } = (data ?? {}) as {
                node?: FSEntry;
                old_path?: string;
            };
            if (!entry?.uuid) return;
            return this.#fanOutToHolders(
                entry,
                'outer.gui.item.renamed',
                (root) => {
                    // The GUI rewrites descendants and open windows by it.
                    const from = oldPath
                        ? maskedFormerPath(root, entry, oldPath)
                        : null;
                    return from ? { old_path: from } : {};
                },
            ).catch(() => {});
        });
    }

    /**
     * Buffer a removed entry for the next retire flush, and hand back the
     * promise for the flush that will carry it.
     *
     * `remove()` emits one `fs.remove.node` per descendant in a synchronous
     * loop, so deleting a directory arrives here as a burst. Retiring each one
     * on its own would put one permission lookup per descendant on the delete
     * path; coalescing turns a whole subtree into a handful of queries. The
     * buffer is swapped out before the flush runs, so entries removed while it
     * is in flight land in the next one rather than being lost.
     */
    #scheduleRetire(entry: FSEntry): Promise<void> {
        this.#pendingRetire.set(entry.uuid, entry);
        this.#retireFlush ??= new Promise<void>((resolve, reject) => {
            setImmediate(() => {
                const batch = this.#pendingRetire;
                this.#pendingRetire = new Map();
                this.#retireFlush = null;
                this.#flushRetire([...batch.values()]).then(resolve, reject);
            });
        });
        return this.#retireFlush;
    }

    /** Same buffering for creates, by parent: siblings share one lookup. */
    #scheduleCreateFanOut(entry: FSEntry): Promise<void> {
        const parent = pathPosix.dirname(entry.path);
        this.#pendingCreates.set(parent, [
            ...(this.#pendingCreates.get(parent) ?? []),
            entry,
        ]);
        this.#createFlush ??= new Promise<void>((resolve, reject) => {
            setImmediate(() => {
                const batch = this.#pendingCreates;
                this.#pendingCreates = new Map();
                this.#createFlush = null;
                this.#flushCreates(batch).then(resolve, reject);
            });
        });
        return this.#createFlush;
    }

    async #flushCreates(batch: Map<string, FSEntry[]>): Promise<void> {
        for (const entries of batch.values()) {
            const first = entries[0];
            if (!first) continue;
            // Safe from one sibling: nothing holds a share on an entry this new.
            const groups = await this.#reachingRoots(first);
            for (const { root, holders } of groups) {
                for (const entry of entries) {
                    await this.#emitGui(
                        'outer.gui.item.added',
                        holders,
                        holderPayload(entry, root),
                    );
                }
            }
        }
    }

    /**
     * Retire the grants, then tell the recipients. The revoke reports exactly
     * who lost access, which the index can no longer answer — its rows cascade
     * away with the fsentry — and it reports it per permission, so the holders
     * are attributed back to the entry each grant named.
     */
    async #flushRetire(entries: FSEntry[]): Promise<void> {
        const ownerOf = new Map(entries.map((e) => [e.uuid, e]));
        const notified = new Map<string, Set<number>>();

        for (let i = 0; i < entries.length; i += RETIRE_CHUNK_SIZE) {
            const chunk = entries.slice(i, i + RETIRE_CHUNK_SIZE);
            const removed = await this.onEntryDeleted(
                chunk.map((entry) => entry.uuid),
                {
                    primary: this.#sharedRecently(
                        chunk.map((entry) => entry.userId),
                    ),
                },
            );

            const holdersByEntry = new Map<string, Set<number>>();
            for (const row of removed) {
                const uuid = parseFsEntryPermission(row.permission)?.uid;
                const entry = uuid ? ownerOf.get(uuid) : undefined;
                const holderId = Number(row.holder_user_id);
                if (!entry || !Number.isFinite(holderId)) continue;
                if (holderId === entry.userId) continue;
                const holders =
                    holdersByEntry.get(entry.uuid) ?? new Set<number>();
                holders.add(holderId);
                holdersByEntry.set(entry.uuid, holders);
            }

            for (const [uuid, holders] of holdersByEntry) {
                const entry = ownerOf.get(uuid) as FSEntry;
                await this.#emitGui(
                    'outer.gui.item.removed',
                    [...holders],
                    holderPayload(entry),
                );
                notified.set(uuid, holders);
            }
        }

        await this.#fanOutRetiredToAncestors(entries, notified);
    }

    /**
     * Tell whoever reached these through a folder above them — their grant is
     * on that folder, so the revoke reports no holder for them. Coalesced by
     * parent like creates, so a subtree stays a few queries.
     */
    async #fanOutRetiredToAncestors(
        entries: FSEntry[],
        notified: Map<string, Set<number>>,
    ): Promise<void> {
        const byParent = new Map<string, FSEntry[]>();
        for (const entry of entries) {
            const parent = pathPosix.dirname(entry.path);
            byParent.set(parent, [...(byParent.get(parent) ?? []), entry]);
        }

        for (const siblings of byParent.values()) {
            const first = siblings[0];
            if (!first) continue;
            // Ancestors only; a share on the entry is the revoke's to report.
            const groups = (await this.#reachingRoots(first)).filter(
                ({ root }) => root.uuid !== first.uuid,
            );
            for (const { root, holders } of groups) {
                for (const entry of siblings) {
                    const unheard = holders.filter(
                        (holder) => !notified.get(entry.uuid)?.has(holder),
                    );
                    if (!unheard.length) continue;
                    await this.#emitGui(
                        'outer.gui.item.removed',
                        unheard,
                        holderPayload(entry, root),
                    );
                }
            }
        }
    }

    /**
     * A move seen from both ends, since it can take an item out of a share as
     * easily as into it: both ends is a move, only the destination an arrival,
     * only the origin a removal.
     */
    async #fanOutMove(entry: FSEntry, fromPath?: string): Promise<void> {
        const destination = await this.#reachingRoots(entry);
        const origin =
            fromPath && fromPath !== entry.path
                ? await this.#reachingRoots(entry, fromPath)
                : destination;

        const rootsBySide = (
            groups: Array<{ root: FSEntry; holders: number[] }>,
        ) =>
            new Map<number, FSEntry>(
                groups.flatMap(({ root, holders }) =>
                    holders.map((holder) => [holder, root] as const),
                ),
            );
        const originRootOf = rootsBySide(origin);
        const destinationRootOf = rootsBySide(destination);

        // Keyed on both: a holder can see each end through a different share.
        const batches = new Map<
            string,
            {
                event: HolderGuiEvent;
                from?: FSEntry;
                to?: FSEntry;
                holders: number[];
            }
        >();
        const place = (
            holder: number,
            event: HolderGuiEvent,
            from?: FSEntry,
            to?: FSEntry,
        ) => {
            const key = `${event}|${from?.id ?? ''}|${to?.id ?? ''}`;
            const batch = batches.get(key) ?? { event, from, to, holders: [] };
            batch.holders.push(holder);
            batches.set(key, batch);
        };

        // A grant follows its entry into Trash, so Delete would read as a move
        // and rename their item to the GUID Trash gave it. Listings omit it.
        const nowTrashed = isTrashedPath(entry.path);
        const wasTrashed = fromPath ? isTrashedPath(fromPath) : false;

        for (const [holder, to] of destinationRootOf) {
            if (nowTrashed) continue;
            const from = originRootOf.get(holder);
            place(
                holder,
                from && !wasTrashed
                    ? 'outer.gui.item.moved'
                    : 'outer.gui.item.added',
                from,
                to,
            );
        }
        for (const [holder, from] of originRootOf) {
            if (nowTrashed) {
                // Already gone from their view if it was trashed before.
                if (!wasTrashed) place(holder, 'outer.gui.item.removed', from);
                continue;
            }
            if (destinationRootOf.has(holder)) continue;
            place(holder, 'outer.gui.item.removed', from);
        }

        for (const { event, from, to, holders } of batches.values()) {
            if (event === 'outer.gui.item.removed') {
                // Named by where they last saw it, which is all they have.
                await this.#emitGui(
                    event,
                    holders,
                    holderPayload(entry, from as FSEntry, fromPath),
                );
                continue;
            }
            const payload = holderPayload(entry, to as FSEntry);
            const formerPath =
                from && fromPath
                    ? maskedFormerPath(from, entry, fromPath)
                    : null;
            // A share masks its own root, so this move is invisible to them.
            if (formerPath && formerPath === payload.path) continue;
            await this.#emitGui(event, holders, {
                ...payload,
                // The GUI rewrites the item it already has by this: the
                // desktop reads `old_path`, older dashboards `from_path`.
                ...(formerPath
                    ? { old_path: formerPath, from_path: formerPath }
                    : {}),
            });
        }
    }

    async #fanOutToHolders(
        entry: FSEntry,
        event: HolderGuiEvent,
        extrasFor: (root: FSEntry) => Record<string, unknown> = () => ({}),
    ): Promise<void> {
        // Ancestors too: someone given a folder sees what happens inside it,
        // and the changed file itself carries no share of its own.
        const groups = await this.#reachingRoots(entry);
        // One event per root: the path depends on the share they came through.
        for (const { root, holders } of groups) {
            await this.#emitGui(event, holders, {
                ...holderPayload(entry, root),
                ...extrasFor(root),
            });
        }
    }

    /** Holders who can reach `entry`, grouped by the share they came through. */
    async #reachingRoots(
        entry: FSEntry,
        /** Where to look from; the former path once the entry has moved. */
        realPath: string = entry.path,
    ): Promise<Array<{ root: FSEntry; holders: number[] }>> {
        const { rows, nodesById } = await this.#sharesReaching(entry, realPath);
        // An index row outlives the grant it records, so a recipient revoked
        // through the ACL alone would keep receiving pushes. Free when nothing
        // is shared, which is the path every write takes.
        const live = await this.#reachingHolders(rows, nodesById);

        // Deepest root wins, so a holder with nested shares is told once.
        const rootByHolder = new Map<number, FSEntry>();
        for (const row of rows) {
            const holderId = Number(row.holder_user_id);
            const root = nodesById.get(Number(row.fsentry_id));
            if (!root || !Number.isFinite(holderId)) continue;
            if (holderId === entry.userId) continue;
            if (!live.has(`${holderId}:${root.id}`)) continue;
            // `see` says the folder is there, not what is inside it.
            if (root.id !== entry.id && !showsContents(row.mode)) continue;
            const current = rootByHolder.get(holderId);
            if (!current || root.path.length > current.path.length) {
                rootByHolder.set(holderId, root);
            }
        }

        const holdersByRoot = new Map<
            number,
            { root: FSEntry; holders: number[] }
        >();
        for (const [holderId, root] of rootByHolder) {
            const group = holdersByRoot.get(root.id) ?? { root, holders: [] };
            group.holders.push(holderId);
            holdersByRoot.set(root.id, group);
        }
        return [...holdersByRoot.values()];
    }

    /**
     * Active shares on this node or on anything above it.
     *
     * This runs behind every file write, so it stays on indexed access paths
     * only: the ancestors are resolved to row ids through the fsentry store
     * (cached, and by path, which is indexed), and the share lookup is then a
     * single `fsentry_id IN (...)` against `idx_share_fsentry`. Asking the
     * share table to join fsentries and match `path IN (...)` instead put an
     * un-indexable OR on the write path.
     */
    async #sharesReaching(
        entry: FSEntry,
        realPath: string = entry.path,
    ): Promise<{
        rows: ShareIndexRow[];
        nodesById: Map<number, FSEntry>;
    }> {
        // Under another user's home an ancestor may belong to someone else.
        const username = await this.#usernameOf(entry.userId);
        if (
            username !== null &&
            isOwnHomePath(realPath, username) &&
            !(await this.#ownerHasShares(entry.userId))
        ) {
            return { rows: [], nodesById: new Map() };
        }
        const ancestors = await this.stores.fsEntry.getAncestors(
            pathPosix.dirname(realPath),
        );
        const nodesById = new Map<number, FSEntry>(
            [entry, ...ancestors]
                .filter((node) => typeof node.id === 'number')
                .map((node) => [node.id, node]),
        );
        const owners = new Set([...nodesById.values()].map((n) => n.userId));
        const shared = await Promise.all(
            [...owners].map((owner) => this.#ownerHasShares(owner)),
        );
        if (!shared.some(Boolean)) return { rows: [], nodesById };
        const ids = [...nodesById.keys()];
        const [direct, viaGroup] = await Promise.all([
            this.stores.share.listReaching(ids),
            this.stores.share.listGroupReachingMembers(ids),
        ]);
        return { rows: [...direct, ...viaGroup], nodesById };
    }

    /**
     * Withdraw what other apps shared of the folders above `root`, a new
     * AppData root, when its app keeps its data closed. The user's own shares
     * stand, and an unclaimed invite is checked when it is claimed.
     */
    async #withdrawAppSharesAbove(root: FSEntry): Promise<void> {
        const closed = appDataOwnerOf(root.path);
        const app = closed && (await this.stores.app.getByUid(closed));
        // A folder named after no app withdraws nothing.
        if (!app || appDataSharingAllowed(app)) return;
        if (!(await this.#ownerHasShares(root.userId))) return;
        const ancestors = await this.stores.fsEntry.getAncestors(
            pathPosix.dirname(root.path),
        );
        const ids = ancestors.map((node) => node.id);
        const [direct, viaTeam] = await Promise.all([
            this.stores.share.listReaching(ids),
            this.stores.share.listGroupOnFsentries(ids),
        ]);
        const byOtherApps = [...direct, ...viaTeam].filter((row) => {
            const app = issuedByApp(row)?.toLowerCase();
            return app && app !== closed;
        });
        if (byOtherApps.length === 0) return;
        const owner = await this.stores.user.getById(root.userId);
        if (!owner) return;
        let failure: unknown;
        for (const row of byOtherApps) {
            try {
                await this.revokeSharedByMe(this.#actorFor(owner), row.uid);
            } catch (err) {
                // One that can't be withdrawn doesn't keep the others.
                failure ??= err;
            }
        }
        if (failure) throw failure;
    }

    /** `userId`'s username, or null for none; cached per process. */
    #usernameOf(userId: number): Promise<string | null> {
        const cached = this.#usernames.get(userId);
        if (cached !== undefined) return Promise.resolve(cached);
        const inFlight = this.#usernameLookups.get(userId);
        if (inFlight) return inFlight;
        const lookup = (async () => {
            try {
                const user = await this.stores.user.getById(userId);
                const username = user?.username || null;
                this.#usernames.set(userId, username);
                return username;
            } catch {
                // Unknown reads as someone else's home: the full lookup runs.
                return null;
            } finally {
                this.#usernameLookups.delete(userId);
            }
        })();
        this.#usernameLookups.set(userId, lookup);
        return lookup;
    }

    /** Whether `ownerUserId` has anything shared, cached per process. */
    async #ownerHasShares(ownerUserId: number): Promise<boolean> {
        const cached = this.#ownerShares.read(ownerUserId);
        if (cached !== null) return cached;
        const epoch = this.#ownerShares.generationOf(ownerUserId);
        const key = `${ownerUserId}|${epoch}`;
        // A burst of writes misses together; one read answers all of them.
        const inFlight = this.#ownerLookups.get(key);
        if (inFlight) return inFlight;
        const lookup = (async () => {
            try {
                const found =
                    await this.stores.share.ownerHasShares(ownerUserId);
                this.#ownerShares.write(ownerUserId, epoch, found);
                return found;
            } catch {
                // Not knowing reads as shared, so the full lookup decides.
                return true;
            } finally {
                this.#ownerLookups.delete(key);
            }
        })();
        this.#ownerLookups.set(key, lookup);
        return lookup;
    }

    /** `ownerUserId` now has a share: drop "nothing shared" everywhere. */
    #ownerShared(ownerUserId: number): void {
        this.#markShared(ownerUserId);
        try {
            this.clients.event.emit(
                'outer.pubsub.share.ownerShared',
                { ownerUserId },
                {},
            );
        } catch {
            // The cache's TTL covers a process the bump misses.
        }
    }

    /**
     * Cache "shared" outright rather than only dropping the old answer: the
     * next lookup could read a replica that hasn't seen the new row yet.
     */
    #markShared(ownerUserId: number): void {
        this.#ownerShares.bump(ownerUserId);
        this.#ownerShares.write(
            ownerUserId,
            this.#ownerShares.generationOf(ownerUserId),
            true,
        );
        this.#recentSharers.write(
            ownerUserId,
            this.#recentSharers.generationOf(ownerUserId),
            true,
        );
    }

    /** Whether this process heard any of these owners share within the window. */
    #sharedRecently(ownerUserIds: number[]): boolean {
        return ownerUserIds.some((id) => this.#recentSharers.read(id) === true);
    }

    async #emitGui(
        event: HolderGuiEvent,
        userIds: number[],
        response: Record<string, unknown>,
    ): Promise<void> {
        try {
            await this.clients.event.emit(
                event,
                { user_id_list: userIds, response },
                {},
            );
        } catch {
            // Non-critical.
        }
    }

    // -- Writes -------------------------------------------------------

    /**
     * Grant `mode` on a node to a recipient and index it.
     *
     * The permission is written first: if the index write then fails because
     * the entry died mid-flight, the grant is rolled back rather than left
     * standing invisibly.
     */
    async share(actor: Actor, input: ShareInput): Promise<ResolvedShare> {
        const issuerId = this.#requireUserId(actor);
        const mode = this.#requireMode(input.mode);
        const noAccount = parseNoAccountRequest(this.config, issuerId, input);

        // Authorization before recipient resolution: a caller who cannot
        // manage the entry must learn nothing from this endpoint — including
        // whether an email or username has an account. "Recipient does not
        // exist" may only be observed by someone entitled to share.
        const entry = await this.#resolveEntry(input, actor);
        const app = actor.effectiveApp;
        // An app never gives anyone with the link more than `read`, so that is
        // the reach it needs: `#assertMayLinkShare` refuses the rest.
        const linkWrite = app && input.recipient?.anyone && mode === 'write';
        await this.#assertCanManage(actor, entry, linkWrite ? 'read' : mode);
        // The recipient reads as a user, past the per-app opt-out.
        if (app && (await carriesClosedAppData(this.stores, entry, app.uid))) {
            throw new HttpError(
                403,
                "Cannot share a folder holding another app's private data",
                { legacyCode: 'forbidden' },
            );
        }
        const resolved = await this.#resolveRecipient(input.recipient);
        await assertTeamSharing(actor, audienceOf(resolved), this.stores);

        if (resolved.kind === 'anyone') {
            return this.#shareWithAnyone(
                actor,
                issuerId,
                entry,
                mode,
                noAccount,
            );
        }
        if (resolved.kind === 'pending') {
            return this.#invite(actor, issuerId, entry, resolved.email, mode);
        }
        if (resolved.kind === 'team') {
            // Handles are public, so without this anyone could push files into
            // every member's inbox by naming one.
            if (
                !(await this.stores.team?.isMember(resolved.team.uid, issuerId))
            ) {
                throw new HttpError(404, 'Team does not exist', {
                    legacyCode: 'team_not_found',
                });
            }
            return this.#shareWithTeam(
                actor,
                issuerId,
                entry,
                resolved.team,
                mode,
            );
        }
        const holder = resolved.user;

        if (holder.id === issuerId) {
            throw new HttpError(400, 'cannot share with yourself', {
                legacyCode: 'cannot_share_with_self',
            });
        }
        if (holder.id === entry.userId) {
            throw new HttpError(400, 'recipient already owns this item', {
                legacyCode: 'cannot_share_with_owner',
            });
        }
        // Changing the mode on an existing share isn't new reach, so it
        // shouldn't spend budget — only a share to someone who doesn't already
        // have one on this node counts.
        const [, existing] = await Promise.all([
            this.#assertNotBlocked(issuerId, holder),
            this.stores.share.listByFsentry(entry.id),
        ]);
        const indexed: ShareIndexRow | undefined = existing.find(
            (row: ShareIndexRow) =>
                row.holder_user_id === holder.id &&
                row.issuer_user_id === issuerId,
        );
        // A grant can predate the index, so the index alone can't say whether
        // this recipient already had reach here.
        const hadAccess =
            !!indexed || (await this.#hasGrantFrom(entry, holder.id, issuerId));
        if (
            hadAccess &&
            this.#appRemode(actor, indexed, mode) === 'unchanged'
        ) {
            return {
                ...this.#resolve(indexed!, entry, actor, holder),
                holderId: holder.id,
                isNew: false,
            };
        }
        // Not new reach, so not the share budget -- but still a write.
        const releaseQuota = hadAccess
            ? await this.#reserveRemodeQuota(issuerId)
            : await this.#reserveDailyQuota(issuerId);

        try {
            // The grant is user-to-user and belongs to the user, so an app
            // issues it on their behalf rather than in its own name. Which app
            // asked is recorded on the index row below.
            await this.services.acl.setUserUser(
                userRelatedActor(actor),
                this.#actorFor(holder),
                this.services.acl.fsDescriptor(entry.path),
                mode,
            );

            const row = await this.stores.share.upsertActive({
                issuerUserId: issuerId,
                holderUserId: holder.id,
                fsentryId: entry.id,
                mode,
                recipientEmail: holder.email ?? null,
                issuerAppUid: this.#actingAppUid(actor),
            });
            this.#ownerShared(entry.userId);
            this.#announceGranted(
                {
                    entry,
                    issuerUserId: issuerId,
                    recipient: {
                        kind: 'user',
                        userId: holder.id,
                        username: holder.username,
                    },
                    mode,
                    isNew: !hadAccess,
                },
                indexed?.mode,
            );
            return {
                ...this.#resolve(row, entry, actor, holder),
                holderId: holder.id,
                isNew: !hadAccess,
            };
        } catch (err) {
            await releaseQuota?.();
            // Undo only reach this call created. Rolling back a mode change
            // would revoke access the caller already had and leave the index
            // row pointing at a grant that no longer exists.
            if (!hadAccess) {
                await this.#revokeQuietly(
                    userRelatedActor(actor),
                    entry,
                    holder,
                    issuerId,
                );
            }
            throw err;
        }
    }

    /** Best effort, and nothing when the mode is the one already held. */
    #announceGranted(
        data: EventMap['share.granted'],
        formerMode: string | null | undefined,
    ): void {
        if (formerMode === data.mode) return;
        try {
            this.clients.event.emit('share.granted', data, {});
        } catch (err) {
            console.warn('[ShareService] share.granted emit failed', err);
        }
    }

    #announceWithdrawn(data: EventMap['share.withdrawn']): void {
        try {
            this.clients.event.emit('share.withdrawn', data, {});
        } catch (err) {
            console.warn('[ShareService] share.withdrawn emit failed', err);
        }
    }

    /** Whether `issuerId` already grants `holderId` anything on this node. */
    async #hasGrantFrom(
        entry: FSEntry,
        holderId: number,
        issuerId: number,
    ): Promise<boolean> {
        return (await this.#issuersGranting(entry, holderId)).includes(
            issuerId,
        );
    }

    /** Everyone currently granting `holderId` something on this node. */
    async #issuersGranting(
        entry: FSEntry,
        holderId: number,
    ): Promise<number[]> {
        const rows = await this.stores.permission.readLinkedUserUserPerms(
            holderId,
            fsPermissionsFor(entry.uuid, 'see'),
        );
        return [
            ...new Set(rows.map((row) => Number(row.issuer_user_id))),
        ].filter((id) => Number.isFinite(id));
    }

    /**
     * What still backs each (holder, entry) pair: the issuers with a live
     * grant, whether a live grant exists that names no issuer (legacy flat
     * entries), and whether the holder now owns the entry outright (a move
     * handed the tree over — no grant row, held all the same).
     *
     * The index is not proof of access: a grant can be withdrawn or downgraded
     * by a path that never touches a share row (an ACL mode change, say), and
     * the listings publish name, size and a signed thumbnail URL — so rows are
     * checked against the grants themselves.
     *
     * Two batched reads for all pairs together, however many holders: the
     * linked rows by `holder IN … AND permission IN …`, the flat view as one
     * multi-get. Reading per holder here turned a full outbound page into
     * hundreds of queries on a cold cache. `knownUsers` are rows the caller
     * already read, so a flat entry's issuer isn't read again.
     */
    async #grantEvidence(
        pairs: Array<{ holderId: number; entry: FSEntry }>,
        knownUsers?: Map<number, UserRow>,
    ): Promise<Map<string, GrantEvidence>> {
        const evidence = new Map<string, GrantEvidence>();
        const unique = new Map<string, { holderId: number; entry: FSEntry }>();
        for (const pair of pairs) {
            unique.set(`${pair.holderId}:${pair.entry.id}`, pair);
        }
        if (unique.size === 0) return evidence;

        const refs = [...unique.values()].flatMap(({ holderId, entry }) =>
            fsPermissionsFor(entry.uuid, 'see').map((permission) => ({
                holderUserId: holderId,
                permission,
            })),
        );
        const [linked, flat, viaGroup] = await Promise.all([
            this.stores.permission.readLinkedUserUserPermsForHolders(
                refs.map((ref) => ref.holderUserId),
                refs.map((ref) => ref.permission),
            ),
            this.stores.permission.getFlatUserPermsForRefs(refs),
            // Third source, or a team share is listed as dead.
            this.stores.permission.readUserGroupPermsForHolders(
                refs.map((ref) => ref.holderUserId),
                refs.map((ref) => ref.permission),
            ),
        ]);

        // Both reads folded onto (holder, permission); the linked read spans
        // every holder's permissions, so it can return pairs never asked for —
        // they simply go unread below.
        const byHolderPerm = new Map<
            string,
            {
                issuers: Set<number>;
                groupIssuers: Set<number>;
                unattributed: boolean;
            }
        >();
        const record = (
            holderId: number,
            permission: string,
            issuer: unknown,
            viaGroup = false,
        ) => {
            const key = `${holderId}:${permission}`;
            const found = byHolderPerm.get(key) ?? {
                issuers: new Set<number>(),
                groupIssuers: new Set<number>(),
                unattributed: false,
            };
            const issuerId = Number(issuer);
            if (!Number.isFinite(issuerId)) found.unattributed = true;
            else if (viaGroup) found.groupIssuers.add(issuerId);
            else found.issuers.add(issuerId);
            byHolderPerm.set(key, found);
        };
        for (const row of linked) {
            record(
                Number(row.holder_user_id),
                row.permission,
                row.issuer_user_id,
            );
        }
        const { kept: liveFlat } =
            await this.stores.permission.withoutOrphanedFlatPerms(
                flat.filter(({ value }) => !value.deleted),
                knownUsers,
            );
        for (const { ref, value } of liveFlat) {
            record(ref.holderUserId, ref.permission, value.issuer_user_id);
        }
        // Kept apart: a group grant from this issuer does not make their
        // withdrawn user-to-user share live again.
        for (const row of viaGroup) {
            record(
                Number(row.holder_user_id),
                row.permission,
                row.user_id,
                true,
            );
        }

        for (const [key, { holderId, entry }] of unique) {
            const merged: GrantEvidence = {
                issuers: new Set(),
                groupIssuers: new Set(),
                unattributed: false,
                owned: entry.userId === holderId,
            };
            for (const permission of fsPermissionsFor(entry.uuid, 'see')) {
                const found = byHolderPerm.get(`${holderId}:${permission}`);
                if (!found) continue;
                for (const issuer of found.issuers) merged.issuers.add(issuer);
                for (const issuer of found.groupIssuers)
                    merged.groupIssuers.add(issuer);
                merged.unattributed ||= found.unattributed;
            }
            evidence.set(key, merged);
        }
        return evidence;
    }

    /** Of `entries`, the uuids `holderId` still holds a live grant on. */
    async #liveGrants(
        holderId: number,
        entries: FSEntry[],
        knownUsers?: Map<number, UserRow>,
    ): Promise<Set<string>> {
        const evidence = await this.#grantEvidence(
            entries.map((entry) => ({ holderId, entry })),
            knownUsers,
        );
        const live = new Set<string>();
        for (const entry of entries) {
            const found = evidence.get(`${holderId}:${entry.id}`);
            if (!found) continue;
            // Group reach counts here: the question is whether they reach it at
            // all, not whose row backs it.
            if (reaches(found)) live.add(entry.uuid);
        }
        return live;
    }

    /** The (holder, node) pairs `rows` name that both sides resolve for. */
    #rowPairs(
        rows: Array<{ holder_user_id: number | null; fsentry_id: number }>,
        nodeById: Map<number, FSEntry>,
    ): Array<{ holderId: number; entry: FSEntry }> {
        const pairs: Array<{ holderId: number; entry: FSEntry }> = [];
        for (const row of rows) {
            // `Number(null)` is 0, so a pending row must not slip through as
            // holder 0.
            if (!row.holder_user_id) continue;
            const holderId = Number(row.holder_user_id);
            const node = nodeById.get(Number(row.fsentry_id));
            if (!node || !Number.isFinite(holderId)) continue;
            pairs.push({ holderId, entry: node });
        }
        return pairs;
    }

    /**
     * The `<holderId>:<fsentryId>` pairs some grant still backs, whoever issued
     * it. The right bound for fan-out: a holder is reachable through anyone's
     * grant.
     */
    async #reachingHolders(
        rows: ShareIndexRow[],
        nodeById: Map<number, FSEntry>,
    ): Promise<Set<string>> {
        const evidence = await this.#grantEvidence(
            this.#rowPairs(rows, nodeById),
        );
        const live = new Set<string>();
        for (const [key, found] of evidence) {
            // Reach is reach, however it arrived -- unlike `#reachingGrants`,
            // which asks whose grant backs one row.
            if (reaches(found)) live.add(key);
        }
        return live;
    }

    /**
     * The `<holderId>:<fsentryId>:<issuerId>` triples whose own grant still
     * stands. Sharper than `#reachingHolders`, and what the listings need: on
     * the pair alone, an issuer whose grant was withdrawn outside `unshare` is
     * shown a dead share for as long as anyone else still grants the same
     * holder the same node. A grant that names no issuer backs every issuer's
     * row for its pair, but only while no attributable grant exists — once any
     * does, the attributed set is the answer.
     */
    async #reachingGrants(
        rows: Array<{
            holder_user_id: number | null;
            issuer_user_id: number;
            fsentry_id: number;
        }>,
        nodeById: Map<number, FSEntry>,
        knownUsers?: Map<number, UserRow>,
    ): Promise<Set<string>> {
        const evidence = await this.#grantEvidence(
            this.#rowPairs(rows, nodeById),
            knownUsers,
        );
        const live = new Set<string>();
        for (const row of rows) {
            const holderId = Number(row.holder_user_id);
            const node = nodeById.get(Number(row.fsentry_id));
            if (!node || !Number.isFinite(holderId)) continue;
            const found = evidence.get(`${holderId}:${node.id}`);
            if (!found) continue;
            const issuerId = Number(row.issuer_user_id);
            const backed =
                found.owned ||
                found.issuers.has(issuerId) ||
                (found.unattributed && found.issuers.size === 0);
            if (backed) live.add(`${holderId}:${node.id}:${issuerId}`);
        }
        return live;
    }

    /**
     * Withdraw a recipient's access. An owner may clear any issuer's share of
     * their node; anyone else may only clear the ones they issued. An app
     * credential is narrower than the user behind it: only the shares that app
     * issued, whatever authority its user has over the rest.
     */
    async unshare(
        actor: Actor,
        input: ShareTarget & { recipient: ShareRecipient },
    ): Promise<{ revoked: number }> {
        const issuerId = this.#requireUserId(actor);
        const actingApp = this.#actingAppUid(actor);
        const requireAccount = requiresAccount(input.recipient);
        const [entry, resolved] = await Promise.all([
            this.#resolveEntry(input, actor),
            this.#resolveRecipient(input.recipient),
        ]);

        if (resolved.kind === 'anyone') {
            // Either kind goes unless one was named; read beside the check so
            // the event can say which it was.
            const [link] = await Promise.all([
                requireAccount === undefined &&
                this.#hasPublicLinks(entry.userId)
                    ? this.stores.share.getAnyone(entry.id)
                    : null,
                this.#assertCanManage(actor, entry),
            ]);
            await this.#assertMayLinkShare(actor, entry, issuerId);
            return this.#withdrawLink(entry, issuerId, {
                requireAccount,
                noAccount: requireAccount === false || isNoAccountLink(link),
                appUid: actingApp,
            });
        }
        // Nothing was granted, so there is only the invitation to take back.
        if (resolved.kind === 'pending') {
            await this.#assertCanManage(actor, entry);
            return this.#cancelInvite(
                entry,
                resolved.email,
                issuerId,
                actingApp,
            );
        }
        if (resolved.kind === 'team') {
            await this.#assertCanManage(actor, entry);
            return this.#unshareTeam(actor, issuerId, entry, resolved.team);
        }
        const holder = resolved.user;

        // Dropping your own access needs no authority over the node — only
        // enough visibility that the call can't be used to probe for one.
        const isLeaving = holder.id === issuerId;
        if (isLeaving) {
            await this.#assertCanSee(actor, entry);
        } else {
            await this.#assertCanManage(actor, entry);
        }

        if (holder.id === entry.userId) {
            throw new HttpError(400, 'cannot revoke the owner of an item', {
                legacyCode: 'cannot_revoke_owner',
            });
        }

        // Leaving also takes back what the user re-shared, so it is theirs to
        // do in person.
        if (isLeaving && actingApp) return { revoked: 0 };

        // An owner may clear any issuer's share of their node; anyone else may
        // clear the ones they issued, or their own access. An app is held to
        // the rows it issued itself, the same bound `revokeSharedByMe` puts on
        // a row addressed by uid.
        const isOwner = entry.userId === issuerId;
        const appScoped = Boolean(actingApp);
        const rows = (await this.stores.share.listByFsentry(entry.id)).filter(
            (row: ShareIndexRow) =>
                row.holder_user_id === holder.id &&
                (isOwner || isLeaving || row.issuer_user_id === issuerId) &&
                (!appScoped || issuedByApp(row) === actingApp),
        );

        // The index is the only record of which app issued what, so an app
        // with no row of its own here has nothing to take back — and must not
        // reach the grant fallback below, which is not attributed to any app.
        if (appScoped && rows.length === 0) return { revoked: 0 };

        // Fall back to the live grants when no index row exists — a grant may
        // predate the index, and a revoke must still work. Reading them is what
        // makes "leave this share" work at all: the issuer there is whoever
        // shared with you, never yourself, so defaulting to the caller would
        // scope the delete to a row that cannot exist and report nothing
        // revoked. Indexed on holder_user_id, and only reached when the index
        // came up empty.
        let issuers: number[] =
            rows.length > 0
                ? [
                      ...new Set(
                          rows.map(
                              (row: { issuer_user_id: number }) =>
                                  row.issuer_user_id,
                          ),
                      ),
                  ]
                : await this.#issuersGranting(entry, holder.id);
        // Held only through a team: there is nothing of the caller's own to
        // drop, and the team's grant is not theirs to withdraw.
        if (
            isLeaving &&
            issuers.length === 0 &&
            (
                await this.stores.permission.readUserGroupPerms(
                    holder.id,
                    fsPermissionsFor(entry.uuid, 'see'),
                )
            ).length > 0
        ) {
            throw new HttpError(409, 'cannot leave a share held by your team', {
                legacyCode: 'team_share',
            });
        }
        if (!isOwner && !isLeaving) {
            issuers = issuers.filter((issuer) => issuer === issuerId);
        }
        if (issuers.length === 0) issuers = [issuerId];

        return this.#withdrawGrants(
            actor,
            entry,
            holder,
            issuers,
            soleMode(rows),
        );
    }

    async #withdrawLink(
        entry: FSEntry,
        userId: number,
        {
            mode = null,
            requireAccount,
            noAccount,
            appUid,
        }: {
            mode?: string | null;
            /** Take back only a link of this kind. */
            requireAccount?: boolean;
            /** The kind to announce. */
            noAccount: boolean;
            /** Take back only a link this app made. */
            appUid: string | null;
        },
    ): Promise<{ revoked: number }> {
        const removed = await this.stores.share.deleteAnyone(
            entry.id,
            entry.uuid,
            { requireAccount, appUid },
        );
        if (!removed) return { revoked: 0 };
        this.#announceWithdrawn({
            entry,
            actorUserId: userId,
            recipient: {
                kind: 'anyone',
                ...(noAccount ? { requireAccount: false as const } : {}),
            },
            mode,
        });
        return { revoked: 1 };
    }

    /**
     * Clear `issuers`' grants to `holder` on this node, and everything the
     * holder re-shared in turn. The caller has already decided which issuers
     * are in scope — everyone's for an owner, one row's for the uid-addressed
     * revoke — and passed the gates for it.
     */
    async #withdrawGrants(
        actor: Actor,
        entry: FSEntry,
        holder: { id: number; username: string },
        issuers: number[],
        mode: string | null,
    ): Promise<{ revoked: number }> {
        // Whatever the holder re-shared goes with them, and this has to run
        // first: when the holder is the actor, clearing their own grants would
        // strip the very `manage` the cascade needs to do it. Unless the
        // holder keeps `manage` from outside this revoke, in which case what
        // they granted never rested on it.
        const writer = userRelatedActor(actor);
        const keepsAuthority = await this.#managedFromOutside(
            entry,
            holder.id,
            {
                issuers: new Set(issuers),
            },
        );
        let revoked = keepsAuthority
            ? 0
            : await this.#revokeDownstream(writer, entry, holder.id);

        for (const issuer of issuers) {
            const { revoked: didRevoke, authorized } = await this.#revokeFor(
                writer,
                entry,
                holder,
                issuer,
            );
            if (didRevoke) revoked++;
            if (authorized) {
                await this.stores.share.deleteActive({
                    holderUserId: holder.id,
                    fsentryId: entry.id,
                    issuerUserId: issuer,
                });
            }
        }
        if (revoked > 0) {
            this.#announceWithdrawn({
                entry,
                actorUserId: this.#requireUserId(actor),
                recipient: {
                    kind: 'user',
                    userId: holder.id,
                    username: holder.username,
                },
                mode,
            });
        }
        return { revoked };
    }

    /**
     * Whether `holderId` would still hold `manage` here once the revoke in
     * `scope` has run — from an issuer it does not reach, another team's grant,
     * or a folder above. Read before anything is withdrawn, so the answer is
     * not confused by the revoke's own effect.
     *
     * What the holder re-shared rests on that authority, so while any of it
     * stands the re-shares are nobody's to cascade away.
     */
    async #managedFromOutside(
        entry: FSEntry,
        holderId: number,
        scope: { issuers?: Set<number>; groupId?: number },
    ): Promise<boolean> {
        const managePerm = fsEntryPermission(entry.uuid, MANAGE_PERM_PREFIX);
        const [linked, viaGroup] = await Promise.all([
            this.stores.permission.readLinkedUserUserPerms(holderId, [
                managePerm,
            ]),
            this.stores.permission.readUserGroupPerms(holderId, [managePerm]),
        ]);
        if (
            linked.some(
                (row) => !scope.issuers?.has(Number(row.issuer_user_id)),
            )
        ) {
            return true;
        }
        if (viaGroup.some((row) => Number(row.group_id) !== scope.groupId)) {
            return true;
        }

        // `manage` inherits downwards, so a grant on a folder above outlives
        // anything withdrawn on this node. Asked about the parent rather than
        // the node itself, or the grants just ruled out would answer it.
        const [parent] = (
            await this.stores.fsEntry.getAncestorChain(entry.path)
        ).slice(1);
        if (!parent) return false;
        const holder = await this.stores.user.getById(holderId);
        if (!holder) return false;
        return this.services.permission.canManagePermission(
            this.#actorFor(holder),
            fsEntryPermission(parent.uid, 'read'),
        );
    }

    /** Nodes under `entry` that `userId` manages by a grant of their own. */
    async #nodesManagedDirectly(
        entry: FSEntry,
        userId: number,
        unwinding: Set<number>,
    ): Promise<Set<number>> {
        // A file has no nodes under it.
        if (!entry.isDir) return new Set<number>();
        // Every row, not just the applied ones: a node whose only share is a
        // pending invite or a team grant is exactly what the group and invite
        // sweeps ask about.
        const rows = await this.stores.share.listAllByFsentrySubtree(entry.id, {
            primary: true,
        });
        const nodes = await this.stores.fsEntry.getEntriesByIds(
            rows.map((row: { fsentry_id: number }) => Number(row.fsentry_id)),
        );
        const candidates = [...nodes.values()].filter(
            (node) => node.id !== entry.id,
        );
        if (candidates.length === 0) return new Set<number>();

        // One read for the whole subtree: the query is holder-scoped, so
        // asking per node is the same rows over and over.
        const permOf = (node: FSEntry) =>
            fsEntryPermission(node.uuid, MANAGE_PERM_PREFIX);
        const wanted = candidates.map(permOf);
        const [linked, viaGroup] = await Promise.all([
            this.stores.permission.readLinkedUserUserPermsFromPrimary(
                userId,
                wanted,
            ),
            this.stores.permission.readUserGroupPerms(userId, wanted),
        ]);
        // Not from anyone being unwound: two delegates can hold each other up.
        const held = new Set<string>([
            ...linked
                .filter((row) => !unwinding.has(Number(row.issuer_user_id)))
                .map((row) => String(row.permission)),
            ...viaGroup.map((row) => String(row.permission)),
        ]);

        // `manage` inherits downwards, so a grant on a folder between `entry`
        // and the node answers for the node too.
        const managedNodes = candidates.filter((node) =>
            held.has(permOf(node)),
        );
        const managed = new Set<number>();
        for (const node of candidates) {
            const covered = managedNodes.some(
                (held) =>
                    held.id === node.id ||
                    node.path.startsWith(`${held.path}/`),
            );
            if (covered) managed.add(node.id);
        }
        return managed;
    }

    /**
     * Withdraw everything `issuerId` granted on this node, and everything those
     * recipients granted in turn.
     *
     * `seen` guards the walk: two delegates can each have granted the other,
     * and without it the recursion would not terminate.
     */
    async #revokeDownstream(
        actor: Actor,
        entry: FSEntry,
        issuerId: number,
        seen: Set<number> = new Set(),
    ): Promise<number> {
        if (seen.has(issuerId)) return 0;
        seen.add(issuerId);

        // The whole subtree, not just this node: `manage` inherits downwards,
        // so a grant on a descendant can rest on authority held here.
        const rows = (
            await this.stores.share.listByFsentrySubtree(entry.id)
        ).filter(
            (row: { issuer_user_id: number }) =>
                Number(row.issuer_user_id) === issuerId,
        );

        // Nodes they manage in their own right, exempt from all three sweeps.
        const exempt = await this.#nodesManagedDirectly(entry, issuerId, seen);

        // Their unclaimed invites go the same way as their re-shares: an
        // invite rests on the same authority, and nothing else retires it —
        // claiming re-checks, but only when the recipient shows up, and until
        // then the row keeps the entry in the revoked issuer's listing.
        await this.stores.share.deletePendingByIssuerSubtree(
            issuerId,
            entry.id,
            { exemptFsentryIds: [...exempt] },
        );

        // What they re-shared to teams goes too: a group grant left behind is
        // dormant, and springs back if the issuer ever requalifies.
        let revoked = await this.#revokeGroupSharesBy(
            actor,
            entry,
            issuerId,
            exempt,
        );
        if (rows.length === 0) return revoked;

        const [nodes, holders] = await Promise.all([
            this.stores.fsEntry.getEntriesByIds(
                rows.map((row: { fsentry_id: number }) =>
                    Number(row.fsentry_id),
                ),
            ),
            this.stores.user.getByIds(
                rows.map((row: { holder_user_id: number }) =>
                    Number(row.holder_user_id),
                ),
            ),
        ]);

        for (const row of rows) {
            const holderId = Number(row.holder_user_id);
            const node = nodes.get(Number(row.fsentry_id));
            const downstream = holders.get(holderId);
            if (!node || !downstream?.username) continue;

            // Their own authority here, not the one being withdrawn above.
            if (node.id !== entry.id && exempt.has(node.id)) continue;

            const { revoked: didRevoke, authorized } = await this.#revokeFor(
                actor,
                node,
                { id: holderId, username: downstream.username },
                issuerId,
            );
            if (didRevoke) revoked++;
            if (authorized) {
                await this.stores.share.deleteActive({
                    holderUserId: holderId,
                    fsentryId: node.id,
                    issuerUserId: issuerId,
                });
            }

            // Only carry on down if this actually cost them their authority.
            // A delegate granted `manage` by two people keeps it when one
            // withdraws, and what they granted is not theirs to lose.
            const stillHolds =
                await this.services.permission.canManagePermission(
                    this.#actorFor(downstream),
                    fsEntryPermission(node.uuid, 'read'),
                );
            if (stillHolds) continue;

            revoked += await this.#revokeDownstream(
                actor,
                entry,
                holderId,
                seen,
            );
        }
        return revoked;
    }

    /** Withdraw every team-held grant `issuerId` made in this subtree. */
    async #revokeGroupSharesBy(
        actor: Actor,
        entry: FSEntry,
        issuerId: number,
        exempt: Set<number> = new Set(),
    ): Promise<number> {
        const rows = (
            await this.stores.share.listGroupSharesBySubtree(entry.id)
        ).filter(
            (row: { issuer_user_id: number; fsentry_id: number }) =>
                Number(row.issuer_user_id) === issuerId &&
                !exempt.has(Number(row.fsentry_id)),
        );
        if (rows.length === 0) return 0;

        const [nodes, teams] = await Promise.all([
            this.stores.fsEntry.getEntriesByIds(
                rows.map((row: { fsentry_id: number }) =>
                    Number(row.fsentry_id),
                ),
            ),
            // Deleted teams included: their grants are still revocable.
            this.#teamsByIds(
                rows.map((row: { holder_group_id: number }) =>
                    Number(row.holder_group_id),
                ),
            ),
        ]);
        let revoked = 0;
        for (const row of rows) {
            const node = nodes.get(Number(row.fsentry_id));
            const team = teams.get(Number(row.holder_group_id));
            if (!node || !team) continue;
            const manageable = await this.#manageableEntryPermissions(
                actor,
                node,
            );
            // Gated as the user path is: a surviving grant keeps its index row.
            if (manageable.length === 0) continue;
            revoked += await this.#revokeTeamGrants(
                actor,
                team,
                node,
                issuerId,
                manageable,
            );
        }
        return revoked;
    }

    /** The permissions on `node` that `actor` may withdraw. */
    async #manageableEntryPermissions(
        actor: Actor,
        node: FSEntry,
    ): Promise<string[]> {
        const permissions = fsPermissionsFor(node.uuid, 'see');
        const manageable = await Promise.all(
            permissions.map((permission) =>
                this.services.permission.canManagePermission(actor, permission),
            ),
        );
        return permissions.filter((_, i) => manageable[i]);
    }

    /**
     * Withdraw `permissions`, as granted by `issuerId` to `team` on `node`, and
     * drop that issuer's index row. Returns how many grants were removed.
     */
    async #revokeTeamGrants(
        actor: Actor,
        team: TeamRow,
        node: FSEntry,
        issuerId: number,
        permissions: string[],
    ): Promise<number> {
        const removed =
            await this.services.permission.revokeUserGroupPermissions(
                actor,
                team.uid,
                permissions,
                { reason: 'unshared' },
                { issuerUserId: issuerId },
            );
        await this.stores.share.deleteActiveGroup({
            holderGroupId: team.id,
            fsentryId: node.id,
            issuerUserId: issuerId,
        });
        return removed.length;
    }

    /**
     * Retire the grants pointing at a node that no longer exists. Returns the
     * rows removed, which is the only record of who had access — the index rows
     * cascade away with the fsentry. Reads a replica unless `primary` says a
     * grant may be too new for one. `onlyRowsRead` leaves the grants that read
     * missed for a primary sweep that follows.
     */
    async onEntryDeleted(
        entryUids: string | string[],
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
        const uids = Array.isArray(entryUids) ? entryUids : [entryUids];
        if (uids.length === 0) return [];
        // Both prefixes per entry: leaving `manage:fs:<uuid>` behind would keep
        // a live grant on a node that no longer exists. Group grants go too,
        // or they outlive the file and keep answering "allowed".
        const prefixes = uids.flatMap(fsEntryPrefixes);
        const [removed, { members }] = await Promise.all([
            this.stores.permission.deleteUserUserPermsByPermissionPrefixes(
                prefixes,
                { primary, onlyRowsRead },
            ),
            this.stores.permission.deleteUserGroupPermsByPermissionPrefixes(
                prefixes,
                { primary, onlyRowsRead },
            ),
        ]);

        // Retiring the rows is not enough: a holder's cached scan still answers
        // "allowed" until it ages out. The revoke path bumps for this reason,
        // and a delete has to as well or access outlives the file.
        const holderIds = [
            ...new Set(removed.map((row) => Number(row.holder_user_id))),
        ].filter((id) => Number.isFinite(id));
        const holders = await this.stores.user.getByIds(holderIds);
        const memberUuids = members
            .map((member) => member.uuid)
            .filter((uuid): uuid is string => Boolean(uuid));

        await this.stores.permission.bumpCacheGenerations([
            ...new Set([
                ...[...holders.values()]
                    .filter((user) => user.uuid)
                    .map((user) => `user:${user.uuid}`),
                ...memberUuids.map((uuid) => `user:${uuid}`),
            ]),
        ]);

        return removed;
    }

    /**
     * Drop the index row behind a grant that was withdrawn through the
     * permission API rather than `unshare`. The row would otherwise outlive the
     * access it records, and a listing reads the index, not the grant.
     */
    async onGrantRevoked(
        issuer: Actor,
        holderUsername: string,
        permission: string,
    ): Promise<void> {
        const uuid = parseFsEntryPermission(permission)?.uid;
        if (!uuid) return;

        const issuerId = issuer?.user?.id;
        const [entry, holder] = await Promise.all([
            this.stores.fsEntry.getEntryByUuid(uuid),
            this.stores.user.getByUsername(holderUsername),
        ]);
        if (!entry || !holder || typeof issuerId !== 'number') return;

        const removed = await this.stores.share.deleteActive({
            holderUserId: holder.id,
            fsentryId: entry.id,
            issuerUserId: issuerId,
        });
        if (!removed) return;
        this.#announceWithdrawn({
            entry,
            actorUserId: issuerId,
            recipient: {
                kind: 'user',
                userId: holder.id,
                username: holder.username,
            },
            mode: parseFsEntryPermission(permission)?.mode ?? null,
        });
    }

    /**
     * Retire the shares on a node that has just changed owner.
     *
     * A grant names a uuid, so it would otherwise ride along into the new
     * owner's tree and leave them with recipients they never agreed to. The
     * fsentry survives the move, so nothing cascades — the rows have to go
     * explicitly.
     *
     * Scoped by the share index rather than by walking the subtree: the work is
     * bounded by how many shares exist under the node (usually none), not by
     * how many files it holds, and the recursive walk rides `parent_id`.
     *
     * Every kind of row, holders or not: a link share or a team grant deeper in
     * the subtree stands on its own, and one left behind keeps granting the
     * issuer's recipients access under an owner who never agreed to them.
     */
    async onEntryOwnerChanged(
        entry: FSEntry,
        { primary = true }: { primary?: boolean } = {},
    ): Promise<void> {
        // A file's share rows can only name the file itself, so there is
        // nothing to list or hydrate.
        let fsentryIds = [entry.id];
        let uuids = [entry.uuid];
        if (entry.isDir) {
            const rows = await this.stores.share.listAllByFsentrySubtree(
                entry.id,
                { primary },
            );
            fsentryIds = [
                ...new Set([
                    entry.id,
                    ...rows.map((row: { fsentry_id: number }) =>
                        Number(row.fsentry_id),
                    ),
                ]),
            ].filter((id) => Number.isFinite(id));
            const nodes = await this.stores.fsEntry.getEntriesByIds(fsentryIds);
            uuids = [...nodes.values()].map((node) => node.uuid);
        }

        // Each sweep deletes only the grants it read, so the flat entries and
        // caches it clears match, and a grant a replica missed stays findable.
        if (uuids.length > 0)
            await this.onEntryDeleted(uuids, { primary, onlyRowsRead: true });
        const indexed = await this.stores.share.deleteByFsentryIds(
            fsentryIds,
            uuids,
        );
        // Share rows mean grants a replica may not have yet, so sweep again
        // on the primary for any the read above missed.
        if (!primary && indexed > 0 && uuids.length > 0) {
            await this.onEntryDeleted(uuids, {
                primary: true,
                onlyRowsRead: true,
            });
        }
    }

    /**
     * Withdraw every share on a node the owner has just deleted, and on
     * everything inside it.
     *
     * Trashing only moves the entry, so nothing cascades: grants name a uuid
     * and the ACL walks ancestors by uuid, which left a recipient reading and
     * writing an item the owner considers gone. Link shares and unclaimed
     * invites go with them, and a restore does not bring any of it back.
     */
    async onEntryTrashed(entry: FSEntry): Promise<void> {
        // The same sweep as a change of owner: every kind of row in the
        // subtree, since a link share deeper down grants access on its own.
        // Nearly every trashed entry has no shares, so the reads stay off the
        // primary unless its owner shared just now or it has share rows.
        await this.onEntryOwnerChanged(entry, {
            primary: this.#sharedRecently([entry.userId]),
        });
    }

    // -- Reads --------------------------------------------------------

    /**
     * What has been shared with `actor`, newest page first by id. Entries are
     * hydrated in one batch; rows whose entry is gone, or which resolve into
     * the owner's trash, are dropped. Trashing withdraws the shares on an item,
     * so the trash filter only catches rows written before that was true.
     */
    async listSharedWithMe(
        actor: Actor,
        opts: { limit?: number; cursor?: string; includeTotal?: boolean } = {},
    ): Promise<{
        items: ResolvedShare[];
        cursor?: string;
        total?: number;
    }> {
        const holderId = this.#requireUserId(actor);
        // Resolved once; team shares ride the caller's own page.
        const groupIds =
            (await this.stores.team?.listGroupIdsForUser(holderId)) ?? [];
        // Account-wide, so only for a caller acting as the account.
        const totalLookup =
            opts.includeTotal && isAccountContext(actor)
                ? awaitLater(
                      this.stores.share.countByHolder(holderId, { groupIds }),
                  )
                : null;
        const page = await this.stores.share.listByHolder(holderId, {
            limit: opts.limit,
            cursor: opts.cursor,
            groupIds,
        });

        // Named, so a client can tell a team share from one made to the caller.
        const teamsLookup = awaitLater(
            this.#teamsByIds(
                page.items
                    .filter((row: OutboundShareRow) => row.holder_group_id)
                    .map((row: OutboundShareRow) =>
                        Number(row.holder_group_id),
                    ),
            ),
        );
        const entries = await this.stores.fsEntry.getEntriesByIds(
            page.items.map((row: { fsentry_id: number }) => row.fsentry_id),
        );
        const issuers = await this.stores.user.getByIds([
            ...page.items.map((row: { issuer_user_id: number }) =>
                Number(row.issuer_user_id),
            ),
            ...[...entries.values()].map((entry) => entry.userId),
        ]);

        // Everything listed here is a shared root, so record them all: entries
        // reached by opening one keep the same masked root and stay navigable.
        await learnShareRoots([...entries.values()], actor);

        // Two independent bounds. The grant has to still be there — the index
        // row outlives it if access was withdrawn any other way. And an app
        // sees only the part of that its user handed to the app, where a
        // session sees all of it.
        const [live, reachable] = await Promise.all([
            this.#liveGrants(holderId, [...entries.values()], issuers),
            this.#reachableBy(actor, [...entries.values()]),
        ]);
        const teamsById = await teamsLookup;

        const items: ResolvedShare[] = [];
        for (const row of page.items) {
            const entry = entries.get(Number(row.fsentry_id));
            if (!entry || this.#isTrashed(entry)) continue;
            if (!live.has(entry.uuid)) continue;
            if (!reachable.has(entry.uuid)) continue;
            const team = row.holder_group_id
                ? teamsById.get(Number(row.holder_group_id))
                : undefined;
            items.push(
                this.#resolvedShareRow(row, entry, issuers, {
                    entryMeta: true,
                    // Which app the sharer went through is their business, not
                    // the recipient's.
                    provenance: false,
                    holderUsername: actor.user.username ?? null,
                    ...(team
                        ? {
                              holderTeam: {
                                  uid: team.uid,
                                  name: team.name,
                                  handle: team.handle,
                              },
                          }
                        : {}),
                }),
            );
        }

        return {
            items,
            ...(page.cursor ? { cursor: page.cursor } : {}),
            ...(totalLookup ? { total: await totalLookup } : {}),
        };
    }

    /**
     * What the caller has shared out, across every item: the shares they
     * issued, plus the ones a `manage` delegate issued on a node they own.
     * `listSharesOf` answers the same question for a node the caller can
     * already name; this is what answers it when they can't.
     *
     * Trashed items are kept, unlike the inbound listing: the grant on one is
     * still standing, and this is where someone comes to find that out.
     *
     * An app credential sees only what its own app issued, whatever `appUid`
     * asks for; a session may filter by app, and `null` asks for the grants no
     * app issued.
     */
    async listSharedByMe(
        actor: Actor,
        opts: {
            limit?: number;
            cursor?: string;
            includeTotal?: boolean;
            appUid?: string | null;
        } = {},
    ): Promise<{
        items: ResolvedShare[];
        cursor?: string;
        total?: number;
    }> {
        const userId = this.#requireUserId(actor);
        const scope = this.#outboundAppScope(actor, opts.appUid);
        if (scope.empty) {
            return {
                items: [],
                ...(opts.includeTotal ? { total: 0 } : {}),
            };
        }
        const totalLookup = opts.includeTotal
            ? awaitLater(
                  this.stores.share.countOutbound(userId, {
                      appUid: scope.appUid,
                  }),
              )
            : null;
        const page = await this.stores.share.listOutbound(userId, {
            limit: opts.limit,
            cursor: opts.cursor,
            appUid: scope.appUid,
        });
        const rows: OutboundShareRow[] = page.items;

        // Named so the listing can say which team, not just that it is one.
        const teamsLookup = awaitLater(
            this.#teamsByIds(
                rows
                    .filter((row) => row.holder_group_id)
                    .map((row) => Number(row.holder_group_id)),
            ),
        );
        const entries = await this.stores.fsEntry.getEntriesByIds(
            rows.map((row) => Number(row.fsentry_id)),
        );
        const users = await this.stores.user.getByIds([
            ...rows.flatMap((row) => [
                Number(row.issuer_user_id),
                ...(row.holder_user_id ? [Number(row.holder_user_id)] : []),
            ]),
            ...[...entries.values()].map((entry) => entry.userId),
        ]);

        const nodeById = new Map<number, FSEntry>(
            [...entries.values()].map((entry) => [entry.id, entry]),
        );
        const teamsById = await teamsLookup;
        // Link rows are the caller's own (owner-only by construction), so one
        // answer covers them all; only asked when there is one to show.
        const linkRows = rows.filter((row) => row.anyone);
        const linksLookup = awaitLater(
            Promise.all([
                linkRows.length > 0 ? this.#linkSharingCovered(actor) : true,
                this.#standingLinks(linkRows, nodeById),
            ]),
        );
        // Three bounds. A claimed row needs the grant *this issuer* made to
        // still be there — on the pair alone, a grant withdrawn outside
        // `unshare` stays listed while anyone else grants the same holder the
        // same node. An invite, and any row a delegate issued on a node they
        // don't own, needs its issuer to still hold the authority it granted,
        // or a revoked delegate keeps reading the entry's name, size and
        // thumbnail. And an app sees only the part of any of it the
        // credential reaches in its own right.
        const [stillReaches, issuerAllowed, reachable, liveGroupGrants] =
            await Promise.all([
                this.#reachingGrants(rows, nodeById, users),
                this.#issuerStillAuthorized(
                    rows.filter((row) => {
                        if (row.anyone) return false;
                        const pending =
                            !row.holder_user_id && !row.holder_group_id;
                        const node = nodeById.get(Number(row.fsentry_id));
                        return pending || node?.userId !== userId;
                    }),
                    nodeById,
                    users,
                ),
                this.#reachableBy(actor, [...entries.values()]),
                this.#liveGroupGrants(rows, nodeById),
            ]);
        const [linkCovered, standingLinks] = await linksLookup;

        const items: ResolvedShare[] = [];
        for (const row of rows) {
            const entry = entries.get(Number(row.fsentry_id));
            if (!entry) continue;
            if (!reachable.has(entry.uuid)) continue;
            // Group and link rows have no holder user either, and are not
            // invites.
            const anyone = Boolean(row.anyone);
            const pending =
                !anyone && !row.holder_user_id && !row.holder_group_id;
            const delegated = !anyone && entry.userId !== userId;
            if ((pending || delegated) && !issuerAllowed.has(row.uid)) {
                continue;
            }
            // Its liveness is the grant, not a holder's reach.
            if (anyone) {
                // Silent while the plan is lapsed, so not listed either.
                if (!linkCovered || !standingLinks.has(row)) continue;
                // A link the caller issued on a node that has since changed
                // hands is no longer theirs to see. One *they* own that another
                // issuer left behind is, or they cannot find it to remove it.
                if (entry.userId !== userId) continue;
            } else if (row.holder_group_id) {
                if (!liveGroupGrants.has(row.uid)) continue;
            } else if (
                !pending &&
                !stillReaches.has(
                    `${Number(row.holder_user_id)}:${entry.id}:${Number(row.issuer_user_id)}`,
                )
            ) {
                continue;
            }
            const team = row.holder_group_id
                ? teamsById.get(Number(row.holder_group_id))
                : undefined;
            items.push(
                this.#resolvedShareRow(row, entry, users, {
                    entryMeta: true,
                    linkUrl: this.#maySeeLinkUrl(actor, entry, row),
                    ...(team
                        ? {
                              holderTeam: {
                                  uid: team.uid,
                                  name: team.name,
                                  handle: team.handle,
                              },
                          }
                        : {}),
                }),
            );
        }

        return {
            items,
            ...(page.cursor ? { cursor: page.cursor } : {}),
            ...(totalLookup ? { total: await totalLookup } : {}),
        };
    }

    /**
     * Which apps hold shares the caller made — the way into the per-app listing
     * for someone who doesn't know which apps to ask about. The group with no
     * `appUid` is what the caller shared themselves.
     *
     * Counts come from the index, so they are what `includeTotal` reports on
     * the listing rather than what survives its per-grant re-checks.
     */
    async listSharedByMeApps(
        actor: Actor,
        opts: { limit?: number; cursor?: string; includeTotal?: boolean } = {},
    ): Promise<{
        items: OutboundAppSummary[];
        cursor?: string;
        total?: number;
    }> {
        const userId = this.#requireUserId(actor);
        if (this.#actingAppUid(actor)) {
            throw new HttpError(
                403,
                'This view is only available to user sessions',
                { legacyCode: 'forbidden' },
            );
        }

        const page = await this.stores.share.listOutboundApps(userId, {
            limit: opts.limit,
            cursor: opts.cursor,
        });
        const apps = await this.stores.app.getByUids(
            page.items
                .map((row: { appUid: string | null }) => row.appUid)
                .filter((uid: string | null): uid is string => Boolean(uid)),
        );

        return {
            items: page.items.map(
                (row: { appUid: string | null; count: number }) => {
                    // An app that has since been removed leaves its grants behind,
                    // so the group stands with nothing to name it.
                    const app = row.appUid ? apps.get(row.appUid) : null;
                    return {
                        appUid: row.appUid,
                        name: app?.name ?? null,
                        title: app?.title ?? null,
                        count: row.count,
                    };
                },
            ),
            ...(page.cursor ? { cursor: page.cursor } : {}),
            ...(opts.includeTotal
                ? { total: await this.stores.share.countOutboundApps(userId) }
                : {}),
        };
    }

    /**
     * Withdraw one share the caller listed, named by its own uid.
     *
     * An uid the caller may not see answers 404 alike — one that names nothing,
     * another user's row, an app's view of another app's row — so the endpoint
     * can't be used to find out which. Past that gate the revoke's own rules
     * answer: a caller whose authority over the node has lapsed gets the ACL's
     * error, and a grant already withdrawn elsewhere reports `revoked: 0`.
     *
     * Scoped to the named row: only its issuer's grant is withdrawn, and only
     * this one invite is cancelled — an owner (or an app) addressing one row
     * must not take another issuer's grant on the same pair with it. The
     * item-addressed `unshare` is the broad form.
     */
    async revokeSharedByMe(
        actor: Actor,
        shareUid: string,
    ): Promise<{ revoked: number }> {
        const userId = this.#requireUserId(actor);
        const notFound = () =>
            new HttpError(404, 'Subject does not exist', {
                legacyCode: 'subject_does_not_exist',
            });

        const row = await this.stores.share.getByUid(shareUid);
        if (!row?.fsentry_id) throw notFound();

        const actingApp = this.#actingAppUid(actor);
        if (actingApp && issuedByApp(row) !== actingApp) throw notFound();

        const entry = await this.stores.fsEntry.getEntryById(
            Number(row.fsentry_id),
        );
        if (!entry) throw notFound();
        // The row must be one the caller's own listing would show them.
        if (
            Number(row.issuer_user_id) !== userId &&
            Number(entry.userId) !== userId
        ) {
            throw notFound();
        }
        if (!(await this.#hasOwnReach(actor, entry, 'see'))) throw notFound();

        // A link share has no holder to address, and only the owner may take
        // it back — the same bound as setting it.
        if (row.anyone) {
            await this.#assertCanManage(actor, entry);
            await this.#assertMayLinkShare(actor, entry, userId);
            return this.#withdrawLink(entry, userId, {
                mode: row.mode as string,
                noAccount: isNoAccountLink(row),
                appUid: actingApp,
            });
        }

        // Not an invite: deleting the row alone leaves every member's access.
        if (row.holder_group_id) {
            const team =
                (await this.stores.team?.getByIdIncludingDeleted(
                    Number(row.holder_group_id),
                )) ?? null;
            if (!team) throw notFound();
            await this.#assertCanManage(actor, entry);
            return this.#unshareTeam(
                actor,
                userId,
                entry,
                team,
                Number(row.issuer_user_id),
            );
        }

        // An invite is just its row — including one whose address has since
        // been registered but never claimed: no holder, no grant, so
        // recipient-addressed revocation would never find it.
        if (!row.holder_user_id) {
            // A claim racing this has already named a holder, and the row
            // stays to show the grant it writes.
            const removed = await this.stores.share.deletePendingByUid(row.uid);
            if (!removed) return { revoked: 0 };
            this.#announceWithdrawn({
                entry,
                actorUserId: userId,
                recipient: { kind: 'email', email: invitedAddress(row) ?? '' },
                mode: row.mode as string,
            });
            return { revoked: 1 };
        }

        const holder = await this.stores.user.getById(
            Number(row.holder_user_id),
        );
        if (!holder?.username) throw notFound();

        await this.#assertCanManage(actor, entry);
        if (holder.id === entry.userId) {
            throw new HttpError(400, 'cannot revoke the owner of an item', {
                legacyCode: 'cannot_revoke_owner',
            });
        }

        return this.#withdrawGrants(
            actor,
            entry,
            holder,
            [Number(row.issuer_user_id)],
            row.mode as string,
        );
    }

    /**
     * When a grant was made, by which actor, and under which app.
     *
     * Named with an item, this is everything granted on it, whoever granted it
     * — which is what an owner is left with after a revoke, the grant itself
     * being gone by then. Named with nothing, it is what the caller granted,
     * wherever it landed. Between them they cover the caller's own trail and
     * their items', and nothing else: authority over the item is the gate on
     * the first, and being the issuer is the whole of the second.
     */
    async listGrantAudit(
        actor: Actor,
        target: ShareTarget = {},
        opts: { limit?: number; cursor?: string; includeTotal?: boolean } = {},
    ): Promise<{
        items: GrantAuditEntry[];
        cursor?: string;
        total?: number;
    }> {
        const userId = this.#requireUserId(actor);

        // A key-value share's grant names its owner and prefix, which its
        // holder is never told, so only the owner sees those rows.
        const ownedRoots = {
            roots: KV_SHARE_ACCESS_LEVELS.map(kvShareRoot),
            ownerUuid: actor.user.uuid ?? '',
        };
        let filter: UserUserAuditFilter;
        if (target.uid || target.path) {
            const entry = await this.#resolveEntry(target, actor);
            await this.#assertCanManage(actor, entry);
            filter = {
                permissions: fsPermissionsFor(entry.uuid, 'see'),
                ownedRoots,
            };
        } else {
            filter = { issuerUserId: userId, ownedRoots };
        }

        const page = await this.stores.permission.listUserUserAudit(filter, {
            limit: opts.limit,
            cursor: opts.cursor,
        });
        const users = await this.stores.user.getByIds(
            page.items.flatMap((row) =>
                [row.issuer_user_id, row.holder_user_id].filter(
                    (id): id is number => typeof id === 'number',
                ),
            ),
        );
        const username = (id: number | null) =>
            id === null ? null : (users.get(id)?.username ?? null);

        return {
            items: page.items.map((row) => ({
                action: row.action,
                permission: row.permission,
                entryUid: parseFsEntryPermission(row.permission)?.uid ?? null,
                mode: parseFsEntryPermission(row.permission)?.mode ?? null,
                issuer: { username: username(row.issuer_user_id) },
                holder: { username: username(row.holder_user_id) },
                appUid:
                    typeof row.extra?.appUid === 'string'
                        ? row.extra.appUid
                        : null,
                createdAt: row.created_at,
            })),
            ...(page.cursor ? { cursor: page.cursor } : {}),
            ...(opts.includeTotal
                ? {
                      total: await this.stores.permission.countUserUserAudit(
                          filter,
                      ),
                  }
                : {}),
        };
    }

    /**
     * Which app's grants this actor may see. An app credential is bound to its
     * own app whatever it asks for; a session may filter freely.
     */
    #outboundAppScope(
        actor: Actor,
        requested: string | null | undefined,
    ): { appUid?: string | null; empty?: boolean } {
        const acting = this.#actingAppUid(actor);
        if (!acting) return { appUid: requested };
        if (requested !== undefined && requested !== acting) {
            return { empty: true };
        }
        return { appUid: acting };
    }

    /**
     * The app this credential acts as, or null for a plain user session.
     * `effectiveApp` is the one derived field for this question — see
     * `makeActor`; re-deriving from `app` here would be a second gate to
     * drift.
     */
    #actingAppUid(actor: Actor): string | null {
        return actor.effectiveApp?.uid ?? null;
    }

    /**
     * Who can reach one node. Includes shares a `manage` delegate issued, which
     * the permission tables alone can't show the owner.
     */
    async listSharesOf(
        actor: Actor,
        target: ShareTarget,
    ): Promise<ResolvedShare[]> {
        const entry = await this.#resolveEntry(target, actor);
        await this.#assertCanManage(actor, entry);

        // Access is inherited down the tree, so a node's own rows are only
        // half the answer — without the ancestors' the caller is told nobody
        // can reach a file that several people can. The node's own rows don't
        // wait for the ancestors.
        const [ancestry, ownRows, ownPendingRows] = await Promise.all([
            this.stores.fsEntry.getAncestors(entry.path),
            this.stores.share.listByFsentry(entry.id),
            this.stores.share.listPendingOnFsentry(entry.id),
        ]);
        const ancestorNodes = ancestry.slice(1);
        // The ancestor a share was granted on is published masked too: to a
        // delegate, the folder above their share is still the owner's business.
        const viaById = new Map(
            ancestorNodes.map((node) => [node.id, maskEntryPath(node)]),
        );
        const nodeById = new Map(
            [entry, ...ancestorNodes].map((node) => [node.id, node]),
        );
        // An app credential sees only what it issued itself, the bound
        // `listSharedByMe` already puts on the flat listing: whoever else
        // reaches the node — another app, a delegate, an address the user
        // invited — is the user's business, not the app's.
        const actingApp = this.#actingAppUid(actor);
        // A scoped token issues nothing under its own name, so it is bounded
        // to nothing: filtering it by a null app would hand it the owner's own
        // rows instead of none. A full-access token holds the account's reach
        // and is not bounded at all.
        const scopedToken =
            !!actor.accessToken && actor.accessToken.fullAccess !== true;
        const issuedHere = <T extends { data?: unknown }>(list: T[]): T[] => {
            if (scopedToken) return [];
            if (actingApp) {
                return list.filter((row) => issuedByApp(row) === actingApp);
            }
            return list;
        };

        // Listed node first, then upward, as the dialog shows them.
        const nodeOrder = [entry.id, ...viaById.keys()];
        // Ancestors too: a team, or anyone with the link, can reach this
        // through a folder above it.
        const [reaching, groupList, anyoneList] = await Promise.all([
            this.stores.share.listReaching([...viaById.keys()]),
            this.stores.share.listGroupOnFsentries(nodeOrder),
            this.stores.share.listAnyoneOnFsentries(nodeOrder, entry.userId),
        ]);

        const inherited: Array<{ row: ShareIndexRow; via: string }> =
            issuedHere(reaching).map((row: ShareIndexRow) => ({
                row,
                via: viaById.get(Number(row.fsentry_id)) as string,
            }));

        const rows = issuedHere(ownRows);
        const pendingRows = issuedHere(ownPendingRows);
        const groupRows = issuedHere(groupList).sort(
            (a: OutboundShareRow, b: OutboundShareRow) =>
                nodeOrder.indexOf(Number(a.fsentry_id)) -
                nodeOrder.indexOf(Number(b.fsentry_id)),
        );
        // Group grants are checked beside the user lookups below.
        const liveGroupLookup = awaitLater(
            this.#liveGroupGrants(groupRows, nodeById),
        );
        const teamsLookup = awaitLater(
            this.#teamsByIds(
                groupRows.map((row) => Number(row.holder_group_id)),
            ),
        );
        // A link share only while the owner's plan covers it. A link the ACL
        // turns away is not a share the owner should see listed as one; it is
        // silent, and stays silent until the plan is back.
        let anyoneRows: OutboundShareRow[] = issuedHere(anyoneList);
        if (anyoneRows.length > 0) {
            const [covered, standing] = await Promise.all([
                this.#linkSharingCovered(entry),
                this.#standingLinks(anyoneRows, nodeById),
            ]);
            anyoneRows = covered
                ? anyoneRows.filter((row) => standing.has(row))
                : [];
        }
        const userIds = [
            ...[...rows, ...inherited.map((i) => i.row)].flatMap(
                (row: { issuer_user_id: number; holder_user_id: number }) => [
                    Number(row.issuer_user_id),
                    Number(row.holder_user_id),
                ],
            ),
            ...pendingRows.map((row: { issuer_user_id: number }) =>
                Number(row.issuer_user_id),
            ),
            ...groupRows.map((row: { issuer_user_id: number }) =>
                Number(row.issuer_user_id),
            ),
            ...anyoneRows.map((row) => Number(row.issuer_user_id)),
        ];
        const users = await this.stores.user.getByIds(userIds);
        const maskedPath = maskEntryPath(entry);

        // As in `#liveGrants`: an index row outlives the grant it records —
        // and it names an issuer, so it is that issuer's grant that has to
        // still be there.
        const stillReaches = await this.#reachingGrants(
            [...rows, ...inherited.map((i) => i.row)],
            nodeById,
            users,
        );
        const isLive = (row: ShareIndexRow): boolean =>
            stillReaches.has(
                `${Number(row.holder_user_id)}:${Number(row.fsentry_id)}:${Number(row.issuer_user_id)}`,
            );

        // Every item reports the queried node — a grant on an ancestor is
        // still published against the path the caller asked about.
        const inheritedShares: ResolvedShare[] = inherited
            .filter(({ row }) => isLive(row))
            .map(({ row, via }) =>
                this.#resolvedShareRow(row, entry, users, {
                    path: maskedPath,
                    via,
                }),
            );

        const own: ResolvedShare[] = rows
            .filter(isLive)
            .map((row: OutboundShareRow) =>
                this.#resolvedShareRow(row, entry, users, {
                    path: maskedPath,
                }),
            );
        // Nobody holds an invite yet, but whoever manages the node needs to
        // see who was asked, and be able to take it back.
        const pending: ResolvedShare[] = pendingRows.map(
            (row: OutboundShareRow) =>
                this.#resolvedShareRow(row, entry, users, {
                    path: maskedPath,
                    inviteAddress: this.#maySeeInviteAddress(actor, entry, row),
                }),
        );

        // The team itself, so whoever manages the node can see it is shared
        // with one and take it back from here.
        const [liveGroup, teamsById] = await Promise.all([
            liveGroupLookup,
            teamsLookup,
        ]);
        const groups: ResolvedShare[] = groupRows
            .filter((row) => liveGroup.has(String(row.uid)))
            .map((row: OutboundShareRow) => {
                const team = teamsById.get(Number(row.holder_group_id));
                return this.#resolvedShareRow(row, entry, users, {
                    path: maskedPath,
                    ...(team
                        ? {
                              holderTeam: {
                                  uid: team.uid,
                                  name: team.name,
                                  handle: team.handle,
                              },
                          }
                        : {}),
                });
            });

        // The link share itself: a row on this node, or inherited from a
        // folder above, published against the queried node like the rest.
        const anyone: ResolvedShare[] = anyoneRows.map((row) =>
            this.#resolvedShareRow(row, entry, users, {
                path: maskedPath,
                linkUrl: this.#maySeeLinkUrl(
                    actor,
                    nodeById.get(Number(row.fsentry_id)),
                    row,
                ),
                via:
                    Number(row.fsentry_id) === entry.id
                        ? null
                        : viaById.get(Number(row.fsentry_id)),
            }),
        );

        return inheritedShares.concat(own, groups, anyone, pending);
    }

    /** Whether each of the caller's own `entries` is shared, keyed by uuid. */
    async shareFlags(
        actor: Actor,
        entries: FSEntry[],
    ): Promise<Map<string, boolean>> {
        // No user behind the actor means no flag, not a failed listing.
        const userId = actor?.user?.id;
        if (typeof userId !== 'number') return new Map();

        const own = entries.filter(
            (entry) => entry.userId === userId && Number.isFinite(entry.id),
        );
        if (own.length === 0) return new Map();

        const shared = await this.stores.share.getSharedFsentryIds(
            own.map((entry) => entry.id),
            userId,
        );
        // A link share nobody can use must not badge the item as shared, so
        // that is asked only when some item's only share is a link.
        const links = [...shared.values()].filter((row) => !row.direct);
        const [linkCovered, standing] =
            links.length > 0
                ? await Promise.all([
                      this.#linkSharingCovered(actor),
                      this.#standingLinks(
                          links,
                          new Map(own.map((entry) => [entry.id, entry])),
                      ),
                  ])
                : [false, new Set()];
        return new Map(
            own.map((entry) => {
                const row = shared.get(entry.id);
                return [
                    entry.uuid,
                    row !== undefined &&
                        (row.direct || (linkCovered && standing.has(row))),
                ];
            }),
        );
    }

    /** `listSharesOf`, but null instead of throwing when manage is missing. */
    async tryListSharesOf(
        actor: Actor,
        target: ShareTarget,
    ): Promise<ResolvedShare[] | null> {
        try {
            return await this.listSharesOf(actor, target);
        } catch (error) {
            if (
                isHttpError(error) &&
                (error.statusCode === 403 || error.statusCode === 404)
            ) {
                return null;
            }
            throw error;
        }
    }

    // -- Blocking -----------------------------------------------------

    /**
     * Refuse shares from everyone, or accept them again. The blanket answer to
     * the same question `blockSender` answers about one person; the per-sender
     * list is kept either way, so turning this off restores it rather than
     * asking the user to rebuild it.
     *
     * `updateMetadata` merges rather than replaces, and refreshes the cached
     * row, so the switch bites on the very next share. Shares made to a team
     * are out of scope, as they are for `blockSender`: leaving the team is what
     * ends those.
     */
    async setBlockAllSenders(
        actor: Actor,
        blocked: boolean,
    ): Promise<{ all: boolean }> {
        const blockerId = this.#requireUserId(actor);
        await this.stores.user.updateMetadata(blockerId, {
            [BLOCK_ALL_SHARES_KEY]: blocked,
        });
        return { all: blocked };
    }

    /**
     * Refuse further shares from `username`. Existing shares stand: access
     * someone already has is theirs until it is withdrawn, and a control
     * labelled "block" silently revoking it would be a surprise.
     *
     * Shares made to a team both accounts belong to are deliberately out of
     * scope: the grant is the team's, and one colleague does not get to
     * withhold the team's files from another. Leaving the team ends those. The
     * notification is still suppressed, so a block always stops the
     * interruption even where it does not stop the access.
     */
    async blockSender(
        actor: Actor,
        username: string,
    ): Promise<{ username: string; created: boolean }> {
        const blockerId = this.#requireUserId(actor);
        const target = await this.#requireUserByUsername(username);
        if (target.id === blockerId) {
            throw new HttpError(400, 'cannot block yourself', {
                legacyCode: 'cannot_block_self',
            });
        }
        const created = await this.stores.userBlock.create(
            blockerId,
            target.id,
        );
        return { username: target.username as string, created };
    }

    /** Accept shares from `username` again. */
    async unblockSender(
        actor: Actor,
        username: string,
    ): Promise<{ username: string; unblocked: boolean }> {
        const blockerId = this.#requireUserId(actor);
        const target = await this.#requireUserByUsername(username);
        const unblocked = await this.stores.userBlock.deleteByPair(
            blockerId,
            target.id,
        );
        return { username: target.username as string, unblocked };
    }

    /**
     * Who the caller refuses shares from, and whether they refuse everyone.
     * Usernames only — ids aren't theirs.
     */
    async listBlockedSenders(actor: Actor): Promise<{
        all: boolean;
        items: Array<{ username: string; createdAt: number }>;
    }> {
        const blockerId = this.#requireUserId(actor);
        const [blocker, rows] = await Promise.all([
            this.stores.user.getById(blockerId),
            this.stores.userBlock.listByBlocker(blockerId),
        ]);
        const users = await this.stores.user.getByIds(
            rows.map((row) => Number(row.blocked_user_id)),
        );
        const items: Array<{ username: string; createdAt: number }> = [];
        for (const row of rows) {
            // A miss means the read raced an account deletion.
            const username = users.get(Number(row.blocked_user_id))?.username;
            if (!username) continue;
            items.push({ username, createdAt: Number(row.created_at) });
        }
        return { all: blocksAllShares(blocker), items };
    }

    /**
     * Stop here when the recipient is not accepting this share. Said plainly
     * rather than disguised as a missing recipient, so a sender whose share
     * will never arrive stops re-sending it; only a caller who already passed
     * the manage check can get this far, so it is no probe for who blocked
     * whom.
     *
     * Refusing everyone and refusing this sender report identically — which of
     * the two it is is the recipient's business, not the sender's.
     *
     * The recipient's row is already in hand from resolution, so the blanket
     * switch is free; only a caller who cleared it pays for the pair lookup.
     */
    async #assertNotBlocked(issuer: number, holder: UserRow): Promise<void> {
        if (await refusesSharesFrom(this.stores.userBlock, holder, issuer))
            throw recipientNotAcceptingShares();
    }

    // -- Internals ----------------------------------------------------

    async #requireUserByUsername(username: string): Promise<UserRow> {
        const name = typeof username === 'string' ? username.trim() : '';
        const user = name ? await this.stores.user.getByUsername(name) : null;
        if (!user?.username) {
            throw new HttpError(404, 'Recipient does not exist', {
                legacyCode: 'user_does_not_exist',
            });
        }
        return user;
    }

    /**
     * Turn every invite aimed at `email` into a real grant, now that its owner
     * is known.
     *
     * Each is re-authorized as it is claimed: an invite can sit for weeks, and
     * the issuer may have lost the right to share it since. One that no longer
     * holds is dropped, and never blocks the rest.
     */
    async claimPendingShares(
        holderUserId: number,
        email: string,
    ): Promise<ResolvedShare[]> {
        // Canonical on both sides: rows are stored cleaned, and the confirmed
        // address may be any variant of what the sharer typed.
        const pending = await this.stores.share.listPendingByEmail(
            cleanEmail(email),
        );
        if (pending.length === 0) return [];

        const [holder, issuingApps] = await Promise.all([
            this.stores.user.getById(holderUserId),
            // Every app that sent one of the invites, in one read.
            this.stores.app.getByUids(
                pending
                    .map(issuedByApp)
                    .filter((uid): uid is string => uid !== null),
            ),
        ]);
        if (!holder?.username) return [];

        const claimed: ResolvedShare[] = [];
        for (const row of pending) {
            try {
                const entry = await this.stores.fsEntry.getEntryById(
                    Number(row.fsentry_id),
                );
                if (!entry) {
                    await this.stores.share.deleteByUid(row.uid);
                    continue;
                }
                // The address may have been theirs all along.
                if (
                    entry.userId === holderUserId ||
                    Number(row.issuer_user_id) === holderUserId
                ) {
                    await this.stores.share.deleteByUid(row.uid);
                    continue;
                }

                const issuer = await this.stores.user.getById(
                    Number(row.issuer_user_id),
                );
                if (!issuer) {
                    await this.stores.share.deleteByUid(row.uid);
                    continue;
                }
                // An invite can sit for weeks; its address's owner may have
                // stopped accepting shares — from this sender, or from anyone
                // — since it was sent.
                if (
                    await refusesSharesFrom(
                        this.stores.userBlock,
                        holder,
                        Number(row.issuer_user_id),
                    )
                ) {
                    await this.stores.share.deleteByUid(row.uid);
                    continue;
                }
                const issuerActor = this.#actorFor(issuer);
                // Re-authorized against the mode the invite actually grants:
                // an issuer can keep authority over `read` while having lost
                // `write`, and checking a fixed `read` here would wave a
                // write-mode invite through to a grant that then fails.
                const stillAllowed =
                    await this.services.permission.canManagePermission(
                        issuerActor,
                        fsEntryPermission(entry.uuid, row.mode as string),
                    );
                if (
                    !stillAllowed ||
                    !(await this.#issuingAppStillReaches(
                        row,
                        issuingApps,
                        issuerActor,
                        entry,
                    ))
                ) {
                    await this.stores.share.deleteByUid(row.uid);
                    continue;
                }
                // Refused, the invite waits: the team may allow it later.
                await assertTeamSharing(
                    issuerActor,
                    { kind: 'user', userId: holderUserId },
                    this.stores,
                );

                // The row is claimed before the grant is written. In this
                // order, losing the race to a concurrent cancel means no grant
                // exists yet — nothing to clean up. Granting first left a
                // durable permission behind whenever the cancel won, and no
                // listing showed it, because listings are driven by the rows.
                let applied;
                try {
                    applied = await this.stores.share.applyPending({
                        uid: row.uid,
                        holderUserId,
                    });
                } catch (err) {
                    // A duplicate of an invite already claimed (or of an
                    // active share) collides with the unique index the moment
                    // it gains a holder. It can never be applied, so it is
                    // noise to be cleared, not an invite to keep retrying.
                    if (!isUniqueViolation(err)) throw err;
                    await this.stores.share.deleteByUid(row.uid);
                    continue;
                }
                if (!applied) continue;
                this.#ownerShared(entry.userId);

                try {
                    await this.services.acl.setUserUser(
                        issuerActor,
                        this.#actorFor(holder),
                        this.services.acl.fsDescriptor(entry.path),
                        row.mode as AclMode,
                    );
                } catch (err) {
                    // The row now names a holder but no grant backs it; left
                    // standing it would re-fail identically on every future
                    // claim. An invite whose grant cannot be written no longer
                    // holds, and those are dropped.
                    await this.stores.share.deleteByUid(row.uid);
                    throw err;
                }

                this.#announceGranted(
                    {
                        entry,
                        issuerUserId: issuer.id,
                        recipient: {
                            kind: 'user',
                            userId: holder.id,
                            username: holder.username,
                        },
                        mode: row.mode as string,
                        isNew: true,
                    },
                    null,
                );
                claimed.push({
                    ...this.#resolve(applied, entry, issuerActor, holder),
                    holderId: holderUserId,
                    isNew: true,
                });
            } catch (err) {
                console.warn(
                    '[ShareService] could not claim pending share',
                    row.uid,
                    err,
                );
            }
        }
        return claimed;
    }

    /**
     * An invite an app sent holds only while that app, acting for the issuer,
     * could still send it: it reaches the item at the invite's mode, and the
     * item holds no other app's closed AppData. True for one no app sent.
     */
    async #issuingAppStillReaches(
        row: { data?: unknown; mode?: unknown },
        apps: Awaited<ReturnType<AppStore['getByUids']>>,
        issuerActor: Actor,
        entry: FSEntry,
    ): Promise<boolean> {
        const appUid = issuedByApp(row);
        if (!appUid) return true;
        const app = apps.get(appUid);
        if (typeof app?.id !== 'number') return false;
        const appActor = makeActor({
            user: issuerActor.user,
            app: { uid: app.uid, id: app.id },
        });
        return (
            (await this.#hasOwnReach(appActor, entry, row.mode as AclMode)) &&
            !(await carriesClosedAppData(this.stores, entry, app.uid))
        );
    }

    /**
     * Withdraw an invite before it is claimed. An owner may clear any issuer's
     * invite on their node; anyone else only the ones they sent, and an app
     * only the ones it sent itself.
     */
    async #cancelInvite(
        entry: FSEntry,
        email: string,
        issuerId: number,
        actingApp: string | null = null,
    ): Promise<{ revoked: number }> {
        const isOwner = entry.userId === issuerId;
        const rows = (
            await this.stores.share.listPendingByEmail(cleanEmail(email))
        ).filter(
            (row: OutboundShareRow) =>
                Number(row.fsentry_id) === entry.id &&
                (isOwner || Number(row.issuer_user_id) === issuerId) &&
                (!actingApp || issuedByApp(row) === actingApp),
        );
        let revoked = 0;
        for (const row of rows) {
            if (await this.stores.share.deletePendingByUid(row.uid)) {
                revoked += 1;
            }
        }
        if (revoked > 0) {
            this.#announceWithdrawn({
                entry,
                actorUserId: issuerId,
                recipient: { kind: 'email', email },
                mode: soleMode(rows),
            });
        }
        return { revoked };
    }

    /**
     * Record a share for an address with no confirmed account. There is nobody
     * to grant to, so the row is the whole share until it is claimed.
     *
     * Spends daily quota: an invite is reach the issuer is handing out, and
     * exempting it would make the limit optional.
     */
    /** The modes this issuer already grants this team here. */
    async #groupModesFrom(
        entry: FSEntry,
        groupUid: string,
        issuer: Actor,
    ): Promise<Array<{ mode: string | null }>> {
        const perms =
            await this.services.permission.queryIssuerGroupPermissionsByPrefixes(
                issuer,
                groupUid,
                fsEntryPrefixes(entry.uuid),
            );
        return perms.map((permission) => ({
            mode: parseFsEntryPermission(permission)?.mode ?? null,
        }));
    }

    /**
     * Anyone with the link: one row on the node, no holder and no permission
     * row. ACLService honours it directly, and only while the owner's plan
     * covers link sharing — which is why the plan is checked here as well: a
     * lapsed plan silences an existing link, and a free account never gets to
     * mint one. Owner-only, since it opens the node to every account, a say a
     * `manage` delegate was never given and an app only has where the owner
     * granted it (`appLinks.ts`).
     *
     * With `noAccount` the same row holds a link opened by its token instead,
     * through `PublicLinkService`. A node has one or the other, never both.
     */
    async #shareWithAnyone(
        actor: Actor,
        issuerId: number,
        entry: FSEntry,
        mode: AclMode,
        noAccount: NoAccountRequest | null = null,
    ): Promise<ResolvedShare> {
        if (!ANYONE_MODES.has(mode)) {
            throw new HttpError(
                400,
                'Anyone with the link can be given read or write access',
                { legacyCode: 'invalid_mode' },
            );
        }
        const linkFolder = await this.#assertMayLinkShare(
            actor,
            entry,
            issuerId,
            mode,
        );
        // Such a link would never open: shortcuts aren't followed.
        if (
            noAccount &&
            (entry.isShortcut || entry.isSymlink || isTrashedPath(entry.path))
        ) {
            throw new HttpError(400, 'This item cannot be shared by link', {
                legacyCode: 'cannot_share_item',
            });
        }
        await assertActorHasSubscription(
            this.services.metering,
            actor,
            true,
            this.config,
            { events: this.clients.event, surface: 'share.anyone' },
        );

        const appUid = this.#actingAppUid(actor);
        const found = await this.stores.share.getAnyone(entry.id, {
            // Which kind stands decides whether an address handed out has to
            // die, so a lagging replica can't be asked.
            primary: this.#hasPublicLinks(entry.userId),
        });
        const prior =
            found && (await this.#linkIsOver(entry, found, appUid))
                ? null
                : found;
        if (appUid && prior && issuedByApp(prior) !== appUid) {
            throw linkNotApps();
        }
        // Moving an existing link to another mode is not new reach. One of the
        // other kind reaches other people, and an expired one reaches nobody.
        const existing =
            prior &&
            isNoAccountLink(prior) === Boolean(noAccount) &&
            !linkExpired(prior)
                ? prior
                : null;
        const nonce = newLinkNonce();
        const releaseQuota = existing
            ? await this.#reserveRemodeQuota(issuerId)
            : await this.#reserveDailyQuota(issuerId);
        try {
            if (found && !prior) {
                // Only now that nothing refuses the request, since the old link
                // could have worked again.
                await this.stores.share.deleteAnyone(
                    entry.id,
                    entry.uuid,
                    linkExpired(found)
                        ? { endedBy: Date.now() }
                        : { appUid: issuedByApp(found) },
                );
            }
            const row = await this.stores.share.upsertAnyone({
                issuerUserId: issuerId,
                fsentryId: entry.id,
                mode,
                issuerAppUid: appUid,
                linkFolder,
                noAccount: noAccount && {
                    nonce,
                    // Left out, the expiry it has by then stays.
                    expiresAt: noAccount.expiresAt,
                    replace: noAccount.rotate,
                },
                prior,
            });
            // It changed owner since `entry` was read.
            if (!row) throw notOwnersLink();
            // Someone else's link got there first, and was left as it is.
            if (appUid && issuedByApp(row) !== appUid) throw linkNotApps();
            this.#ownerShared(entry.userId);
            // Another session's nonce means that session made this link.
            const isNew = !existing && (!noAccount || row.link_nonce === nonce);
            const granted = {
                entry,
                issuerUserId: issuerId,
                recipient: { kind: 'anyone' as const },
                mode,
                isNew,
            };
            if (noAccount) {
                const expiresAt = row.expires_at ?? null;
                const rotated = Boolean(existing && noAccount.rotate);
                const changed =
                    rotated || expiresAt !== (existing?.expires_at ?? null);
                this.#announceGranted(
                    {
                        ...granted,
                        recipient: { kind: 'anyone', requireAccount: false },
                        expiresAt,
                        ...(rotated ? { rotated: true as const } : {}),
                    },
                    changed ? null : existing?.mode,
                );
            } else {
                this.#announceGranted(granted, existing?.mode);
            }
            return {
                ...this.#resolve(row, entry, actor, { username: null }),
                anyone: true,
                ...noAccountFields(
                    this.config,
                    row,
                    this.#maySeeLinkUrl(actor, entry, row),
                ),
                issuedByApp: issuedByApp(row),
                isNew,
            };
        } catch (err) {
            await releaseQuota?.();
            throw err;
        }
    }

    #hasPublicLinks(ownerId: number): boolean {
        return fileLibraryFor(this.config, ownerId).publicLinks;
    }

    /**
     * Whoever holds the address of a link that needs no account can open it, so
     * only the owner is shown it, and the app that made it: not a `manage`
     * delegate, nor another app or a scoped token of the owner's.
     */
    #maySeeLinkUrl(
        actor: Actor,
        entry: FSEntry | undefined,
        row: { data?: unknown },
    ): boolean {
        if (entry?.userId !== actor.user.id) return false;
        if (isAccountContext(actor)) return true;
        const appUid = this.#actingAppUid(actor);
        return (
            appUid !== null &&
            !isAccessTokenActor(actor) &&
            issuedByApp(row) === appUid
        );
    }

    /**
     * Which of these link rows still work as far as their maker goes: the
     * user's own always do, an app's while it may still make one there.
     */
    async #standingLinks<T extends { fsentry_id?: unknown; data?: unknown }>(
        rows: T[],
        nodeById: ReadonlyMap<number, FSEntry>,
    ): Promise<Set<T>> {
        const standing = new Set<T>();
        const byApps: { row: T; place: AppLinkPlace }[] = [];
        for (const row of rows) {
            const appUid = issuedByApp(row);
            const entry = nodeById.get(Number(row.fsentry_id));
            if (!appUid) standing.add(row);
            else if (entry) {
                byApps.push({ row, place: this.#linkPlace(appUid, entry) });
            }
        }
        if (byApps.length === 0) return standing;
        const folders = await appLinkFolders(
            this.stores,
            byApps.map(({ place }) => place),
        );
        byApps.forEach(({ row }, i) => {
            if (folders[i]) standing.add(row);
        });
        return standing;
    }

    /** A file's folder stands for it, so the files in one share a lookup. */
    #linkPlace(appUid: string, entry: FSEntry): AppLinkPlace {
        return {
            appUid,
            ownerId: entry.userId,
            path: entry.isDir ? entry.path : pathPosix.dirname(entry.path),
        };
    }

    /**
     * Whether a new link here starts over with an address of its own: this one
     * is an app's and stopped working, or it expired and an app is asking,
     * which can't write over a link it didn't make.
     */
    async #linkIsOver(
        entry: FSEntry,
        row: Pick<OutboundShareRow, 'fsentry_id' | 'data' | 'expires_at'>,
        appUid: string | null,
    ): Promise<boolean> {
        if (appUid && linkExpired(row)) return true;
        const standing = await this.#standingLinks(
            [row],
            new Map([[entry.id, entry]]),
        );
        return !standing.has(row);
    }

    /**
     * Before `ownerId` lets an app make links in `folder`: drop those an
     * earlier grant left, or they would work again. A deleted app with the same
     * uid leaves them, and then has no link grant, or a clean-up that failed.
     */
    async #dropLeftoverLinks(
        ownerId: number,
        appUid: string,
        folder: string,
    ): Promise<void> {
        const { app, permission, share } = this.stores;
        const appId = (await app.getByUid(appUid))?.id;
        if (!appId) return;
        const [grants, left] = await Promise.all([
            permission.listUserAppPermsFromPrimary(ownerId, appId),
            share.hasLinkMadeUnder(ownerId, appUid, folder),
        ]);
        const granted = grants.flatMap(
            (row): string | string[] => linkGrantFolder(row.permission) ?? [],
        );
        if (granted.includes(folder) || (granted.length > 0 && !left)) return;
        await this.#dropStoppedAppLinks(ownerId, appUid);
    }

    /**
     * Drop the links `appUid` made for `ownerId` that stopped with their grant:
     * made under a folder no longer granted, or now in one of `revoked`. One
     * whose item only left its folder stays, to work again once it is back.
     */
    async #dropStoppedAppLinks(
        ownerId: number,
        appUid: string,
        revoked: string[] = [],
    ): Promise<void> {
        const { fsEntry, share } = this.stores;
        // A cache or replica that lags would make a good link look stopped.
        const primary = { primary: true };
        const app = await this.stores.app.getByUid(appUid);
        for await (const rows of share.linksIssuedByApp(ownerId, appUid)) {
            const folderUids = [
                ...new Set(
                    rows.flatMap(
                        (row: OutboundShareRow): string | string[] =>
                            linkFolderOf(row) ?? [],
                    ),
                ),
            ];
            const [nodeById, madeUnder, granted] = await Promise.all([
                fsEntry.getEntriesByIds(
                    rows.map((row: OutboundShareRow) => Number(row.fsentry_id)),
                    primary,
                ),
                fsEntry.getEntriesByUuidsFromPrimary(folderUids),
                app
                    ? grantedLinkFolders(
                          this.stores,
                          ownerId,
                          app.id,
                          folderUids,
                          primary,
                      )
                    : new Set<string>(),
            ]);
            const entries = [...nodeById.values(), ...madeUnder];
            const places = entries.map((e) => this.#linkPlace(appUid, e));
            const folders = await appLinkFolders(this.stores, places, primary);
            // A granted folder counts even while it is in the Trash, as does one
            // below a granted folder.
            const allowed = new Set([
                ...granted,
                ...entries.filter((_e, i) => folders[i]).map((e) => e.uuid),
            ]);
            const ancestors = await fsEntry.getAncestorsByPaths(
                revoked.length > 0 ? places.map(({ path }) => path) : [],
                primary,
            );
            const inRevoked = (entry: FSEntry) =>
                ancestors
                    .get(this.#linkPlace(appUid, entry).path)
                    ?.some((node) => revoked.includes(node.uuid));
            const stopped = rows.filter((row: OutboundShareRow) => {
                const entry = nodeById.get(Number(row.fsentry_id));
                if (entry && allowed.has(entry.uuid)) return false;
                return (
                    !allowed.has(linkFolderOf(row) ?? '') ||
                    Boolean(entry && inRevoked(entry))
                );
            });
            await share.deleteLinks(stopped, appUid);
            for (const row of stopped) {
                const entry = nodeById.get(Number(row.fsentry_id));
                if (!entry) continue;
                this.#announceWithdrawn({
                    entry,
                    actorUserId: ownerId,
                    recipient: {
                        kind: 'anyone',
                        ...(isNoAccountLink(row)
                            ? { requireAccount: false as const }
                            : {}),
                    },
                    mode: String(row.mode),
                });
            }
        }
    }

    /**
     * Whether link shares on this owner's items work right now — the ACL's
     * question, asked here so no listing shows a link the ACL would turn away.
     * Takes the owner's actor, or the entry to look the owner up from.
     */
    async #linkSharingCovered(owner: Actor | FSEntry): Promise<boolean> {
        let actor: Actor | undefined;
        if ('user' in owner) {
            actor = owner;
        } else {
            const row = await this.stores.user.getById(owner.userId);
            if (!row) return false;
            actor = makeActor({ user: row });
        }
        return actorHasSubscription(
            this.services.metering,
            actor,
            true,
            this.config,
        );
    }

    /**
     * Link sharing is the owner's call, on and off alike. An app makes it only
     * where the owner granted `fs:<folder>:link`, and only to read. That grant
     * is the app's to use, not to pass on, so its access tokens are refused.
     * Returns the folder an app was granted, or null for the owner.
     */
    async #assertMayLinkShare(
        actor: Actor,
        entry: FSEntry,
        userId: number,
        mode: AclMode = 'read',
    ): Promise<string | null> {
        if (entry.userId !== userId) throw notOwnersLink();
        const appUid = this.#actingAppUid(actor);
        if (!appUid) return null;
        const refuse = (legacyCode: string) =>
            new HttpError(
                403,
                'An app cannot share with anyone with the link',
                { legacyCode },
            );
        if (isAccessTokenActor(actor)) throw refuse('forbidden');
        const [folder] = await appLinkFolders(this.stores, [
            { appUid, ownerId: userId, path: entry.path },
        ]);
        if (!folder) throw refuse('link_permission_required');
        if (mode !== 'read') {
            throw new HttpError(
                400,
                'An app can only give anyone with the link read access',
                { legacyCode: 'invalid_mode' },
            );
        }
        return folder;
    }

    /** One grant, resolved per member at scan time; one unit of quota. */
    async #shareWithTeam(
        actor: Actor,
        issuerId: number,
        entry: FSEntry,
        team: TeamRow,
        mode: AclMode,
    ): Promise<ResolvedShare> {
        // No self / owner check: a team is not a person.
        const userActor = userRelatedActor(actor);
        const held = await this.#groupModesFrom(entry, team.uid, userActor);
        const hadAccess = held.length > 0;
        const resolved = (
            row: { uid: string; mode: string; created_at?: unknown },
            isNew: boolean,
        ): ResolvedShare => ({
            ...this.#resolve(row, entry, actor, { username: null }),
            holderTeam: {
                uid: team.uid,
                name: team.name ?? null,
                handle: team.handle ?? null,
            },
            holderGroupId: team.id,
            isNew,
        });
        if (hadAccess && this.#actingAppUid(actor)) {
            const current = await this.stores.share.getActiveGroup({
                holderGroupId: team.id,
                fsentryId: entry.id,
                issuerUserId: issuerId,
            });
            if (this.#appRemode(actor, current, mode) === 'unchanged') {
                return resolved(current, false);
            }
        }
        const releaseQuota = hadAccess
            ? await this.#reserveRemodeQuota(issuerId)
            : await this.#reserveDailyQuota(issuerId);

        try {
            await this.services.acl.setUserGroup(
                userActor,
                team.uid,
                this.services.acl.fsDescriptor(entry.path),
                mode,
            );

            const row = await this.stores.share.upsertActiveGroup({
                issuerUserId: issuerId,
                holderGroupId: team.id,
                fsentryId: entry.id,
                mode,
                issuerAppUid: this.#actingAppUid(actor),
            });
            this.#ownerShared(entry.userId);
            this.#announceGranted(
                {
                    entry,
                    issuerUserId: issuerId,
                    recipient: {
                        kind: 'team',
                        teamUid: team.uid,
                        name: team.name ?? null,
                    },
                    mode,
                    isNew: !hadAccess,
                },
                soleMode(held),
            );
            return resolved(row, !hadAccess);
        } catch (err) {
            await releaseQuota?.();
            // Undo only reach this call created, as the user path does.
            if (!hadAccess) {
                try {
                    // `manage` is written prefix-first; the naive join misses it.
                    await this.services.permission.revokeUserGroupPermission(
                        userActor,
                        team.uid,
                        fsEntryPermission(entry.uuid, mode),
                    );
                } catch {
                    // Best effort; the throw below is what the caller sees.
                }
            }
            throw err;
        }
    }

    /**
     * An owner clears any issuer's grant; anyone else only their own, and an
     * app only the ones it issued itself. A row addressed by uid arrives as
     * `onlyIssuer`, already bounded by its caller.
     */
    async #unshareTeam(
        actor: Actor,
        issuerId: number,
        entry: FSEntry,
        team: TeamRow,
        onlyIssuer?: number,
    ): Promise<{ revoked: number }> {
        const isOwner = entry.userId === issuerId;
        const actingApp =
            onlyIssuer === undefined ? this.#actingAppUid(actor) : null;
        const groupShares: OutboundShareRow[] =
            await this.stores.share.listGroupSharesByFsentry(entry.id);
        const indexedIssuers = (): number[] => [
            ...new Set(
                groupShares
                    .filter(
                        (row) =>
                            Number(row.holder_group_id) === team.id &&
                            (!actingApp || issuedByApp(row) === actingApp),
                    )
                    .map((row) => Number(row.issuer_user_id)),
            ),
        ];

        let issuers: number[];
        if (onlyIssuer !== undefined) issuers = [onlyIssuer];
        else if (actingApp)
            issuers = indexedIssuers().filter(
                (id) => isOwner || id === issuerId,
            );
        else if (isOwner) issuers = [...indexedIssuers(), issuerId];
        else issuers = [issuerId];
        // Nothing of the app's own to withdraw, so nothing downstream either.
        if (issuers.length === 0) return { revoked: 0 };

        // Authority is the caller's throughout, as on the user-to-user path:
        // impersonating a delegate who has since lost it throws 403 and aborts
        // the whole unshare, including the caller's own grant.
        const me = userRelatedActor(actor);

        // Whatever a member re-shared goes with them, as on the user path, and
        // first: clearing the group grant would strip the `manage` it needs.
        // Swept by the rows that exist, not by a capped member page.
        let revoked = 0;
        const issuerSet = new Set(issuers);
        // Sweep only when this call takes the team's last grant on the entry:
        // while another issuer's grant stands, members keep the very authority
        // their re-shares rest on, and revoking those would orphan live access.
        const teamStillGranted = groupShares.some(
            (row) =>
                Number(row.holder_group_id) === team.id &&
                !issuerSet.has(Number(row.issuer_user_id)),
        );
        if (!teamStillGranted) {
            const candidates = (
                await this.stores.share.listIssuerIdsBySubtree(entry.id)
            ).filter(
                // The owner and the issuers are handled by the revoke loop below.
                (id: number) => id !== entry.userId && !issuerSet.has(id),
            );
            // One walk: two members can have re-shared to each other.
            const seen = new Set<number>();
            for (const memberId of (await this.stores.team?.memberIdsAmong(
                team.uid,
                candidates,
            )) ?? []) {
                // Nor does what a member re-shared on `manage` held elsewhere —
                // another person's grant, another team's, or a folder above.
                if (
                    await this.#managedFromOutside(entry, memberId, {
                        groupId: team.id,
                    })
                ) {
                    continue;
                }
                revoked += await this.#revokeDownstream(
                    me,
                    entry,
                    memberId,
                    seen,
                );
            }
        }

        const manageable = await this.#manageableEntryPermissions(me, entry);
        for (const id of new Set(issuers)) {
            revoked += await this.#revokeTeamGrants(
                me,
                team,
                entry,
                id,
                manageable,
            );
        }
        if (revoked > 0) {
            this.#announceWithdrawn({
                entry,
                actorUserId: issuerId,
                recipient: {
                    kind: 'team',
                    teamUid: team.uid,
                    name: team.name ?? null,
                },
                mode: soleMode(
                    groupShares.filter(
                        (row) =>
                            Number(row.holder_group_id) === team.id &&
                            issuerSet.has(Number(row.issuer_user_id)),
                    ),
                ),
            });
        }
        return { revoked };
    }

    async #invite(
        actor: Actor,
        issuerId: number,
        entry: FSEntry,
        email: string,
        mode: AclMode,
    ): Promise<ResolvedShare> {
        // Checked before anything is written or spent: an address that can't
        // receive the invite must not become a permanent pending row. The
        // send-time check can't do this — by then the row exists whatever
        // happens to the email.
        if (
            !isStorableEmail(email) ||
            isBlockedEmail(email, this.config.blockedEmailDomains)
        ) {
            throw new HttpError(400, 'invalid recipient email address', {
                legacyCode: 'email_not_allowed',
            });
        }

        // An alias we won't grant on can still land in the blocker's inbox.
        const mayReach =
            (await this.stores.user.findEmailOwner(email)) ??
            (await this.stores.user.getByCleanEmail(abuseKey(email)));
        // Confirmed only: a claim must not decide who may write to an address.
        if (mayReach?.email_confirmed)
            await this.#assertNotBlocked(issuerId, mayReach);

        // Stored canonicalized, because claiming matches on it: the confirmed
        // address arrives in whatever form the signup normalized to, and an
        // exact match against what the sharer happened to type loses the
        // invite to a capital letter. The typed form still matters — it is
        // where the invite email goes, and what the sharer recognizes in the
        // dialog — so it rides along in the row's data.
        const canonical = cleanEmail(email);
        const existing = await this.stores.share.listPendingByEmail(canonical);
        const already: OutboundShareRow | undefined = existing.find(
            (row: OutboundShareRow) =>
                Number(row.fsentry_id) === entry.id &&
                Number(row.issuer_user_id) === issuerId,
        );
        if (already && this.#appRemode(actor, already, mode) === 'unchanged') {
            return {
                ...this.#resolve(already, entry, actor, { username: null }),
                pending: true,
                recipientEmail: email,
                isNew: false,
            };
        }
        const releaseQuota = already
            ? await this.#reserveRemodeQuota(issuerId)
            : await this.#reserveDailyQuota(issuerId);

        try {
            const { row, created } = await this.stores.share.upsertPending({
                issuerUserId: issuerId,
                recipientEmail: canonical,
                displayEmail: email,
                fsentryId: entry.id,
                mode,
                issuerAppUid: this.#actingAppUid(actor),
            });
            this.#ownerShared(entry.userId);
            this.#announceGranted(
                {
                    entry,
                    issuerUserId: issuerId,
                    recipient: { kind: 'email', email },
                    mode,
                    isNew: created,
                },
                already?.mode,
            );
            return {
                ...this.#resolve(row, entry, actor, { username: null }),
                pending: true,
                recipientEmail: email,
                isNew: created,
            };
        } catch (err) {
            await releaseQuota?.();
            throw err;
        }
    }

    /**
     * One index row resolved for a listing. The listings' differences are
     * arguments rather than a hand-built literal per call site: `entry` is the
     * node the item reports (the row's own node in the flat listings, the
     * queried node in `listSharesOf`), `entryMeta` adds what the caller can't
     * stat for themselves, `provenance` withholds who-issued-how from a listing
     * whose caller it isn't for, and `via` marks access inherited from an
     * ancestor. A row with no holder is an unclaimed invite and reports the
     * address it was aimed at — the typed form when that differs from the
     * canonical one the row is keyed on, since that is what the sharer will
     * recognize in a dialog.
     */
    #resolvedShareRow(
        row: OutboundShareRow,
        entry: FSEntry,
        users: Map<number, UserRow>,
        opts: {
            entryMeta?: boolean;
            provenance?: boolean;
            /**
             * Withholds an invite's address when false; see
             * `#maySeeInviteAddress`.
             */
            inviteAddress?: boolean;
            holderUsername?: string | null;
            holderTeam?: {
                uid: string;
                name: string | null;
                handle: string | null;
            };
            /** Includes a no-account link's address; see `#maySeeLinkUrl`. */
            linkUrl?: boolean;
            via?: string | null;
            path?: string;
        } = {},
    ): ResolvedShare {
        // Group and link rows have no holder user and are not invites.
        const anyone = Boolean(row.anyone);
        const pending = !anyone && !row.holder_user_id && !row.holder_group_id;
        return {
            uid: String(row.uid),
            mode: String(row.mode),
            path: opts.path ?? maskEntryPath(entry),
            ...(anyone
                ? {
                      anyone: true as const,
                      ...noAccountFields(
                          this.config,
                          row,
                          opts.linkUrl === true,
                      ),
                  }
                : {}),
            ...(opts.entryMeta
                ? {
                      name: entry.name,
                      type: entry.isDir
                          ? 'folder'
                          : contentTypeFromMime(entry.name) || null,
                      thumbnail: entry.thumbnail ?? null,
                      owner: {
                          username:
                              users.get(Number(entry.userId))?.username ?? null,
                      },
                  }
                : {}),
            entryUid: entry.uuid,
            isDir: Boolean(entry.isDir),
            issuer: {
                username:
                    users.get(Number(row.issuer_user_id))?.username ?? null,
            },
            holder: {
                username:
                    opts.holderUsername !== undefined
                        ? opts.holderUsername
                        : pending
                          ? null
                          : (users.get(Number(row.holder_user_id))?.username ??
                            null),
            },
            ...(pending
                ? {
                      pending: true,
                      ...(opts.inviteAddress === false
                          ? {}
                          : {
                                recipientEmail: invitedAddress(row),
                            }),
                  }
                : {}),
            ...(opts.holderTeam ? { holderTeam: opts.holderTeam } : {}),
            createdAt: row.created_at,
            ...(opts.provenance === false
                ? {}
                : {
                      issuedByApp: issuedByApp(row),
                      inheritedFrom: opts.via ?? null,
                  }),
            modified: entry.modified,
            size: entry.size,
        };
    }

    /**
     * Group rows on this page whose grant is still there. The index row and the
     * grant are separate writes, so a row can outlive what it records.
     */
    /** Empty where the deployment has no teams, so a group grant finds none. */
    async #teamsByIds(ids: number[]): Promise<Map<number, TeamRow>> {
        return (
            (await this.stores.team?.getByIdsIncludingDeleted(ids)) ?? new Map()
        );
    }

    async #liveGroupGrants(
        rows: OutboundShareRow[],
        nodeById: Map<number, FSEntry>,
    ): Promise<Set<string>> {
        const live = new Set<string>();
        const groupRows = rows.filter(
            (row) =>
                row.holder_group_id && nodeById.has(Number(row.fsentry_id)),
        );
        if (groupRows.length === 0) return live;

        const prefixesOf = (row: OutboundShareRow) => {
            const uuid = (nodeById.get(Number(row.fsentry_id)) as FSEntry).uuid;
            return fsEntryPrefixes(uuid);
        };
        // One read for every row; each row then picks out its own grants.
        const grants =
            await this.stores.permission.queryIssuerGroupPermsByPrefixes(
                groupRows.map((row) => ({
                    issuerUserId: Number(row.issuer_user_id),
                    groupId: Number(row.holder_group_id),
                })),
                groupRows.flatMap(prefixesOf),
            );
        for (const row of groupRows) {
            const prefixes = prefixesOf(row);
            const held = grants.some(
                (grant) =>
                    grant.issuerUserId === Number(row.issuer_user_id) &&
                    grant.groupId === Number(row.holder_group_id) &&
                    prefixes.some(
                        (prefix) =>
                            grant.permission === prefix ||
                            grant.permission.startsWith(`${prefix}:`),
                    ),
            );
            if (held) live.add(row.uid);
        }
        return live;
    }

    /**
     * Of `rows`, the uids whose issuer still holds the authority the row
     * grants. A dead invite can never become access, and a delegate's dead
     * grant is not theirs to revoke, but listed either would keep publishing
     * the entry to an issuer whose own access was withdrawn.
     *
     * The owner's rows are theirs by definition; a delegate's cost one check
     * per issuer, node and mode.
     */
    async #issuerStillAuthorized(
        rows: OutboundShareRow[],
        nodeById: Map<number, FSEntry>,
        users: Map<number, UserRow>,
    ): Promise<Set<string>> {
        const allowed = new Set<string>();
        const toCheck = new Map<string, OutboundShareRow[]>();
        for (const row of rows) {
            const entry = nodeById.get(Number(row.fsentry_id));
            const issuer = users.get(Number(row.issuer_user_id));
            if (!entry || !issuer?.username) continue;
            if (entry.userId === issuer.id) {
                allowed.add(row.uid);
                continue;
            }
            const key = `${issuer.id}:${entry.id}:${row.mode}`;
            toCheck.set(key, [...(toCheck.get(key) ?? []), row]);
        }
        await runWithConcurrencyLimitSettled(
            [...toCheck.values()],
            8,
            async (group) => {
                const row = group[0] as OutboundShareRow;
                const entry = nodeById.get(Number(row.fsentry_id)) as FSEntry;
                const issuer = users.get(Number(row.issuer_user_id)) as UserRow;
                const ok = await this.services.permission.canManagePermission(
                    this.#actorFor(issuer),
                    fsEntryPermission(entry.uuid, String(row.mode)),
                );
                if (ok) for (const each of group) allowed.add(each.uid);
            },
        );
        return allowed;
    }

    #resolve(
        row: { uid: string; mode: string; created_at?: unknown },
        entry: FSEntry,
        issuer: Actor,
        holder: { username: string | null },
    ): ResolvedShare {
        return {
            uid: row.uid,
            mode: row.mode,
            path: maskEntryPath(entry),
            name: entry.name,
            entryUid: entry.uuid,
            isDir: Boolean(entry.isDir),
            issuer: { username: issuer.user.username ?? null },
            holder: { username: holder.username ?? null },
            createdAt: row.created_at,
            modified: entry.modified,
            size: entry.size,
        };
    }

    /**
     * An app re-shares only over a share it issued, as it withdraws only those.
     * Over anyone else's, asking for the mode already held changes nothing and
     * any other mode is refused.
     */
    #appRemode(
        actor: Actor,
        row: { data?: unknown; mode?: unknown } | null | undefined,
        mode: AclMode,
    ): 'write' | 'unchanged' {
        const actingApp = this.#actingAppUid(actor);
        if (!actingApp || (row && issuedByApp(row) === actingApp)) {
            return 'write';
        }
        if (row?.mode === mode) return 'unchanged';
        throw new HttpError(
            403,
            "An app can't change a share it didn't create",
            {
                legacyCode: 'forbidden',
            },
        );
    }

    /** A plain user actor, for asking the permission layer about someone else. */
    #actorFor(user: { id: number; uuid?: string; username?: string }): Actor {
        return {
            user: {
                id: user.id,
                uuid: user.uuid,
                username: user.username,
            } as Actor['user'],
            effectiveApp: null,
        };
    }

    #requireUserId(actor: Actor): number {
        const id = actor?.user?.id;
        if (typeof id !== 'number') {
            throw new HttpError(403, 'actor must be a user', {
                legacyCode: 'forbidden',
            });
        }
        return id;
    }

    #requireMode(mode: string): AclMode {
        if (!SHAREABLE_MODES.has(mode)) {
            throw new HttpError(400, `unknown share mode: ${mode}`, {
                legacyCode: 'invalid_mode',
            });
        }
        return mode as AclMode;
    }

    async #resolveEntry(target: ShareTarget, actor?: Actor): Promise<FSEntry> {
        const entry = target.uid
            ? await this.stores.fsEntry.getEntryByUuid(target.uid)
            : target.path
              ? await this.stores.fsEntry.getEntryByPath(
                    await resolveSharePath(
                        this.stores.fsEntry,
                        actor,
                        target.path,
                    ),
                )
              : null;
        if (!entry) {
            throw new HttpError(404, 'Subject does not exist', {
                legacyCode: 'subject_does_not_exist',
            });
        }
        return entry;
    }

    /**
     * Who the share is for. An unconfirmed address resolves to an invite rather
     * than a failure; a username cannot be invited, there is nothing to reach.
     */
    /** Null when the caller named no team; throws when they named a bad one. */
    async #resolveTeamRecipient(
        recipient: ShareRecipient,
    ): Promise<TeamRow | null> {
        const uid = recipient?.team?.trim();
        const handle = recipient?.teamHandle?.trim();
        if (!uid && !handle) return null;
        if (uid && handle) {
            throw new HttpError(400, 'pass `team` or `teamHandle`, not both', {
                legacyCode: 'bad_request',
            });
        }

        const team = uid
            ? await this.stores.team?.getByUid(uid)
            : // Filters soft-deleted, so a released handle 404s until reclaimed.
              await this.stores.team?.getByHandle(handle!);
        if (!team) {
            throw new HttpError(404, 'Team does not exist', {
                legacyCode: 'team_not_found',
            });
        }
        return team;
    }

    async #resolveRecipient(
        recipient: ShareRecipient,
    ): Promise<ResolvedRecipient> {
        if (recipient?.anyone === true) return { kind: 'anyone' };
        // Before email and username, and never falling through to them.
        const team = await this.#resolveTeamRecipient(recipient);
        if (team) return { kind: 'team', team };

        const email = recipient?.email?.trim();
        const username = recipient?.username?.trim();
        // Case and provider aliases resolve to the account; see #addressOwner.
        const user = email
            ? await this.#addressOwner(email)
            : username
              ? await this.stores.user.getByUsername(username)
              : null;
        // An unconfirmed email is a claim, not an identity: resolving it would
        // hand the share to whoever registered the address first.
        const unconfirmedEmailMatch = Boolean(email) && !user?.email_confirmed;
        if (email && (!user?.username || unconfirmedEmailMatch)) {
            return { kind: 'pending', email };
        }
        if (!user?.username) {
            throw new HttpError(404, 'Recipient does not exist', {
                legacyCode: 'user_does_not_exist',
            });
        }
        return { kind: 'user', user };
    }

    /** Who holds this address. A rewritten local part needs a known domain. */
    async #addressOwner(email: string): Promise<UserRow | null> {
        const owner = await this.stores.user.findEmailOwner(email);
        if (!owner?.email) return owner ?? null;
        if (isSameAddress(owner.email, email) || isProviderCanonicalized(email))
            return owner;
        return null;
    }

    /**
     * Gate every share operation on the same question the permission layer
     * already answers. Reported as the ACL's own safe error so a caller who
     * can't even see the node learns nothing from the difference.
     */
    async #assertCanManage(
        actor: Actor,
        entry: FSEntry,
        mode: AclMode = 'see',
    ): Promise<void> {
        // `manage` is a delegation right, not access: it lets the recipient
        // re-share onward in the user's name. An app inherits the authority to
        // share but not the authority to pass that on — and inside its own
        // AppData the ACL short-circuit would otherwise supply every mode.
        if (mode === MANAGE_PERM_PREFIX && actor.effectiveApp) {
            throw new HttpError(
                403,
                'An app cannot grant edit & share access',
                { legacyCode: 'cannot_delegate_manage' },
            );
        }

        // Authority to share lives with the user: they own the node, or hold a
        // `manage` grant on it. An app inherits that authority but is not the
        // one who has it, so this asks the user behind the actor.
        //
        // Asked about the permission actually being handed out, not a fixed
        // `read`. Handing out `manage` needs authority over `manage`, which
        // only the owner has — `grantUserUserPermission` enforces that too, but
        // two layers down and with a rawer error, so a caller who cannot do it
        // should be turned away here.
        const allowed = await this.services.permission.canManagePermission(
            userRelatedActor(actor),
            fsEntryPermission(entry.uuid, mode),
        );
        // Reach is the second, independent bound: a credential may only hand
        // out access it holds itself. For a session that is a no-op; for an app
        // it is what keeps sharing to its own AppData and the files it was
        // given, rather than everything its user owns.
        if (allowed && (await this.#hasOwnReach(actor, entry, mode))) return;

        // Only for someone who can already share here, so it leaks nothing.
        if (mode === MANAGE_PERM_PREFIX) {
            const canDelegateAccess =
                await this.services.permission.canManagePermission(
                    userRelatedActor(actor),
                    fsEntryPermission(entry.uuid, 'write'),
                );
            if (canDelegateAccess) {
                throw new HttpError(
                    403,
                    'Only the owner can grant edit & share access',
                    { legacyCode: 'cannot_delegate_manage' },
                );
            }
        }

        throw await this.#manageRefusal(actor, entry);
    }

    /**
     * The ACL's own safe refusal, so a caller who can't see the node learns
     * nothing.
     */
    async #manageRefusal(actor: Actor, entry: FSEntry): Promise<HttpError> {
        const acl = this.services.acl;
        return acl.refusal(actor, acl.fsDescriptor(entry.path), 'manage');
    }

    /** An invite's address is the owner's and the issuer's, and no app's. */
    #maySeeInviteAddress(
        actor: Actor,
        entry: FSEntry,
        row: OutboundShareRow,
    ): boolean {
        if (!isAccountContext(actor)) return false;
        const userId = actor.user?.id;
        if (typeof userId !== 'number') return false;
        return (
            userId === Number(entry.userId) ||
            userId === Number(row.issuer_user_id)
        );
    }

    /**
     * Of `entries`, the uuids the acting credential reaches in its own right. A
     * plain session reaches all of them; the checks only run for an app or a
     * token, where each one is a cached scan.
     */
    async #reachableBy(actor: Actor, entries: FSEntry[]): Promise<Set<string>> {
        if (isPlainUserActor(actor)) {
            return new Set(entries.map((entry) => entry.uuid));
        }
        const checks = await Promise.all(
            entries.map(async (entry) =>
                (await this.#hasOwnReach(actor, entry, 'see'))
                    ? entry.uuid
                    : null,
            ),
        );
        return new Set(checks.filter((uuid): uuid is string => uuid !== null));
    }

    /**
     * Whether the acting credential itself reaches `entry` at `mode`. For an
     * app that is its AppData and what it was granted: a Public folder opens an
     * item to everyone, and a share resting on that would outlive it.
     */
    async #hasOwnReach(
        actor: Actor,
        entry: FSEntry,
        mode: AclMode,
    ): Promise<boolean> {
        if (isPlainUserActor(actor)) return true;
        const acl = this.services.acl;
        return acl.check(actor, acl.fsDescriptor(entry.path), mode, {
            publicFolders: !isAppActor(actor),
        });
    }

    /** Re-issuing an existing share: its own budget, not the share one. */
    #reserveRemodeQuota(userId: number): Promise<() => Promise<void>> {
        return this.#reserveDailyQuota(userId, {
            scope: 'remode',
            limit: this.#remodeLimit(),
        });
    }

    /** Mode changes get their own, looser budget; they are not new reach. */
    #remodeLimit(): number {
        const configured = this.config.share_remode_daily_limit;
        if (typeof configured === 'number') return configured;
        const base = this.config.share_daily_limit ?? DEFAULT_DAILY_SHARE_LIMIT;
        return base * 10;
    }

    /**
     * Take a slot out of today's budget, returning the release for it.
     *
     * The increment is the check: it is atomic, so concurrent callers get
     * distinct numbers and only those at or under the limit proceed. Counting
     * first and writing after would let them all read the same count and pass.
     */
    async #reserveDailyQuota(
        userId: number,
        opts: { scope?: string; limit?: number; code?: string } = {},
    ): Promise<() => Promise<void>> {
        const scope = opts.scope ?? 'quota';
        const limit =
            opts.limit ??
            this.config.share_daily_limit ??
            DEFAULT_DAILY_SHARE_LIMIT;
        const noop = async () => {};
        if (limit <= 0) return noop;

        const release = async (): Promise<void> => {
            try {
                await this.stores.share.incrementDailyShareCount(
                    userId,
                    -1,
                    scope,
                );
            } catch {
                // A leaked slot costs the user one share until midnight;
                // failing the request over it would cost them more.
            }
        };

        const used = await this.stores.share.incrementDailyShareCount(
            userId,
            1,
            scope,
        );
        if (used > limit) {
            await release();
            throw new HttpError(
                429,
                `daily share limit reached (${limit}); try again tomorrow`,
                {
                    legacyCode: opts.code ?? 'share_daily_limit_reached',
                },
            );
        }
        return release;
    }

    async #assertCanSee(actor: Actor, entry: FSEntry): Promise<void> {
        await this.services.acl.assertFsAccess(actor, entry.path, 'see');
    }

    #isTrashed(entry: FSEntry): boolean {
        return isTrashedPath(entry.path);
    }

    /**
     * Clear whichever modes the recipient holds on this node.
     *
     * Skips any the actor can't manage rather than aborting: stripping a
     * `manage` grant needs authority only the owner has, so a delegate
     * withdrawing a plain `read` would otherwise fail on reaching it.
     *
     * `authorized` is false when it could manage none of them — the caller must
     * then leave the index row alone, or it hides a grant that is still live.
     */
    async #revokeFor(
        actor: Actor,
        entry: FSEntry,
        holder: { id: number; username: string },
        issuerUserId: number,
    ): Promise<{ revoked: boolean; authorized: boolean }> {
        const manageable =
            holder.username === actor.user.username
                ? fsPermissionsFor(entry.uuid, 'see')
                : await this.#manageableEntryPermissions(actor, entry);

        // Under the lock a share takes for its grant, so this can't land
        // between the grant's row and flat writes and leave the flat one.
        const removed = await this.services.acl.withUserUserLock(
            issuerUserId,
            holder.id,
            entry.uuid,
            () =>
                this.services.permission.revokeUserUserPermissions(
                    actor,
                    holder.username,
                    manageable,
                    { reason: 'unshared' },
                    { issuerUserId },
                ),
        );
        return {
            revoked: removed.length > 0,
            authorized: manageable.length > 0,
        };
    }

    async #revokeQuietly(
        actor: Actor,
        entry: FSEntry,
        holder: { id: number; username: string },
        issuerUserId: number,
    ): Promise<void> {
        try {
            await this.#revokeFor(actor, entry, holder, issuerUserId);
        } catch {
            // Already failing the request; don't mask the original error.
        }
    }
}
