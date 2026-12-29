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

import { createHash, randomUUID } from 'node:crypto';
import type { Actor } from '../../core/actor';
import { isPermanentRejection } from '../../clients/email/EmailClient.js';
import { checkRateLimit } from '../../core/http/middleware/rateLimit.js';
import { runWithConcurrencyLimitSettled } from '../../util/concurrency.js';
import { finalFlush } from '../../util/gracefulShutdown.js';
import { PuterService } from '../types';
import {
    digestItemPaths,
    digestLines,
    digestSubject,
    mergeDigestEntry,
    mergeShareSender,
    shareNotifyCount,
    shareNotifyTitle,
    shareSendersFromFields,
    type DigestEntry,
    type DigestItem,
    type ShareSender,
} from './shareNotifyTitle';
import {
    maskedSharePath,
    ownerFromSharePath,
    shareDeepLink,
    sharedViewLink,
} from './shareDeepLink';
import { NOTIFY_FANOUT_CAP } from '../../core/teams.js';
import {
    abuseKey,
    cleanEmail,
    isBlockedEmail,
    mayEmailNotify,
} from '../../util/email.js';
import { blocksAllShares } from './shareBlocks.js';
import type { ResolvedShare } from './ShareService';
import { withRedisLock } from '../../util/redisLock.js';
import { unsubscribeUrl } from '../../util/unsubscribeLink.js';

/**
 * How long one sharer stays quiet after reaching a recipient, and how long a
 * recipient's notification keeps absorbing new shares.
 */
export const SHARE_NOTIFY_WINDOW_SECONDS = 15 * 60;

/** Times one sharer may interrupt the same recipient in a day. */
export const SHARE_NOTIFY_PAIR_DAILY_LIMIT = 20;

/** Times a recipient may be interrupted per hour, whoever it is from. */
export const SHARE_NOTIFY_RECIPIENT_HOURLY_LIMIT = 10;

/** Same, over a day. */
export const SHARE_NOTIFY_RECIPIENT_DAILY_LIMIT = 50;

/**
 * How long emails to one recipient are held so that everything triggered in the
 * span goes as a single message. Email can't be rewritten the way the in-app
 * notification can, so it gets the grouped wording by waiting instead.
 */
export const SHARE_EMAIL_BATCH_SECONDS = 5;

// Long enough to list, claim and send; short enough that a crashed flusher
// doesn't strand the digest.
const DIGEST_LOCK_SECONDS = 20;

// Ceiling on how long an entry may sit unflushed: a node dying with the only
// timer leaves entries behind, and mail this stale is noise rather than news.
const DIGEST_ENTRY_TTL_SECONDS = 24 * 60 * 60;

/** When an entry queued at `queuedAt` (ms) expires, in epoch seconds. */
const digestExpiry = (queuedAt: number | undefined): number =>
    Math.floor((queuedAt ?? 0) / 1000) + DIGEST_ENTRY_TTL_SECONDS;

/**
 * How long past its window an entry must sit before the sweep treats it as
 * orphaned.
 *
 * The sweep exists for entries whose timer died with the node that armed it,
 * and only the owning node can tell the difference between that and a timer
 * about to fire. Claiming an entry is exclusive only among flushers that can
 * see each other's deletes, so a sweep racing a live timer elsewhere can send
 * the same digest twice. Waiting gives the owner first refusal, and costs a
 * genuinely stranded digest only this much delay.
 */
const DIGEST_SWEEP_GRACE_MS = 5 * 60_000;

/**
 * Entries one listing carries. A recipient over this in a single window has the
 * rest picked up by the next pass rather than dropped, but the cap is logged
 * either way — a silent truncation here reads as "nothing left to send".
 */
const DIGEST_LIST_LIMIT = 200;
/** Digest entries one flush claims at once. */
const DIGEST_TAKE_CONCURRENCY = 8;

/** Names carried per sender; the wording counts the rest. */
const DIGEST_NAMES_PER_SENDER = 5;

/** How far back to look for the notification a new share folds into. */
const OPEN_NOTIFICATION_SCAN = 20;

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** Notifications this service folds shares into. */
const SHARE_TYPE = 'share.received';

/**
 * The `template` marker `SHARE_TYPE` rows carried before the type registry.
 * Still matched when looking for an open group, so a notification written by
 * the previous release still absorbs today's shares.
 */
const LEGACY_SHARE_TEMPLATE = 'file-shared-with-you';

/** A budget: a key, how many are allowed, and over what window. */
type Budget = [key: string, limit: number, windowMs: number];

/**
 * Why a recipient heard nothing. Every gate on this path is a deliberate early
 * return, so without a line each they are indistinguishable from a lost email
 * once it's running somewhere you can't attach a debugger to.
 */
const skipped = (reason: string, detail: Record<string, unknown>): void => {
    console.log('[share-notify] not emailing:', reason, detail);
};

/** `kv.list` answers with a paged envelope or a bare array: its items. */
const listedItems = (res: unknown): unknown[] =>
    Array.isArray(res) ? res : ((res as { items?: unknown[] })?.items ?? []);

/** Where a single-item notification points; a masked path, opened in place. */
interface ShareNotificationTarget {
    path: string;
    name: string;
}

/**
 * The issuing app: `label` is what the mail says, `match` what the link
 * carries.
 */
interface IssuingApp {
    label: string | null;
    match: string;
}

/**
 * A queued send's durable form: persisted to KV so it survives the node that
 * queued it and is visible to every other node's flush.
 */
interface DigestEntryRecord {
    kind: 'holder' | 'invite';
    to: string;
    /** Holder's username, for the greeting. Absent for invites. */
    recipient?: string;
    /** Holder's uuid, so the digest can carry their unsubscribe link. */
    recipientUuid?: string;
    sender?: string;
    count: number;
    names: string[];
    /** As `names`, plus links. Absent on records queued before this shipped. */
    items?: DigestItem[];
    /** The app the shares came through, when one did. */
    app?: IssuingApp | null;
    /** Arrival order — KV lists by key, which is a uuid and says nothing. */
    queuedAt: number;
}

/**
 * Tells people what was shared with them, off the response path. What the
 * notification says is always kept current; whether it may interrupt them
 * (push, email) is budgeted.
 */
export class ShareNotificationService extends PuterService {
    /**
     * The flush timers this node owns, keyed per recipient. Timers only — the
     * queued sends live in KV, where any node's flush can pick them up.
     */
    #digestTimers = new Map<string, ReturnType<typeof setTimeout>>();
    #digestFlushes = new Map<string, Promise<void>>();

    /** The recovery sweep; see `onServerStart`. */
    #digestSweep: ReturnType<typeof setInterval> | null = null;

    /**
     * Recover digests whose timer died with the node that armed it — a restart,
     * a rolling deploy, or a SIGKILL that never reached the drain below. The
     * entries are in KV, so any node can finish them; without this sweep they
     * would sit there until their TTL and nobody would ever be told.
     */
    override onServerStart(): void {
        const every = Math.max(30, this.#limits().emailBatchSeconds) * 1000;
        const sweep = setInterval(() => {
            void this.#sweepDigests();
        }, every);
        sweep.unref?.();
        this.#digestSweep = sweep;
    }

    /** Send what's still waiting while the transport is alive to send it. */
    override async onServerPrepareShutdown(): Promise<void> {
        await this.#drainDigests();
    }

    override async onServerShutdown(): Promise<void> {
        await this.#drainDigests();
    }

    async #drainDigests(): Promise<void> {
        if (this.#digestSweep) clearInterval(this.#digestSweep);
        this.#digestSweep = null;
        const keys = new Set([
            ...this.#digestTimers.keys(),
            ...this.#digestFlushes.keys(),
        ]);
        for (const [, timer] of this.#digestTimers) clearTimeout(timer);
        this.#digestTimers.clear();
        const active = [...this.#digestFlushes.values()];
        await finalFlush('share-notify', async (deadline) => {
            try {
                await Promise.allSettled(active);
                if (Date.now() >= deadline) return;
                for (const [key, timer] of this.#digestTimers) {
                    keys.add(key);
                    clearTimeout(timer);
                }
                this.#digestTimers.clear();
                await Promise.allSettled(
                    [...keys].map((key) => this.#flushDigest(key)),
                );
            } catch (err) {
                console.warn(
                    '[share-notify] shutdown digest flush failed:',
                    err,
                );
            }
        });
    }

    /** The recovery sweep, for tests that can't wait out an interval. */
    async sweepForTests(): Promise<void> {
        await this.#sweepDigests();
    }

    /**
     * Flush every digest whose window has elapsed and which no node here is
     * still holding a timer for. Cheap: one prefix listing, and the lock plus
     * `take` make a premature or duplicated sweep harmless.
     */
    async #sweepDigests(): Promise<void> {
        try {
            const { res } = await this.stores.kv.list({
                as: 'entries',
                pattern: 'share:digest:',
                limit: DIGEST_LIST_LIMIT,
            });
            const listed = listedItems(res) as Array<{
                key: string;
                value: unknown;
            }>;
            if (listed.length === 0) return;
            if (listed.length >= DIGEST_LIST_LIMIT) {
                console.log('[share-notify] sweep listing hit its cap:', {
                    limit: DIGEST_LIST_LIMIT,
                });
            }

            const staleAfterMs =
                this.#limits().emailBatchSeconds * 1000 + DIGEST_SWEEP_GRACE_MS;
            const due = new Set<string>();
            for (const entry of listed) {
                const key = entry.key.slice(
                    'share:digest:'.length,
                    entry.key.lastIndexOf(':'),
                );
                if (!key || this.#digestTimers.has(key)) continue;
                const queuedAt = Number(
                    (entry.value as DigestEntryRecord | null)?.queuedAt ?? 0,
                );
                if (Date.now() - queuedAt < staleAfterMs) continue;
                due.add(key);
            }
            if (due.size === 0) return;

            console.log('[share-notify] sweeping orphaned digests:', {
                count: due.size,
            });
            for (const key of due) await this.#flushDigest(key);
        } catch (err) {
            console.warn('[share-notify] digest sweep failed:', err);
        }
    }

    /**
     * Announce a batch of shares, one notification per recipient — five items
     * for one person is one notification, not five. Never throws: a share that
     * landed must not be reported as failed because the announcement wasn't.
     *
     * Only shares that created new reach count; a mode change is not worth
     * interrupting anyone for.
     */
    async notifyShared(actor: Actor, shares: ResolvedShare[]): Promise<void> {
        const issuerId = actor.user?.id;
        const issuer = actor.user?.username;
        if (typeof issuerId !== 'number') return;
        const app = await this.#issuingApp(actor);

        const counts = new Map<number, number>();
        const named = new Map<number, DigestItem[]>();
        const targets = new Map<number, ShareNotificationTarget | null>();
        // A team share has no holder of its own, so it is expanded here.
        for (const { holderId, share } of await this.#recipientsOf(
            shares,
            issuerId,
        )) {
            counts.set(holderId, (counts.get(holderId) ?? 0) + 1);
            const item = this.#digestItem(share, app);
            if (item) {
                const items = named.get(holderId) ?? [];
                if (items.length < DIGEST_NAMES_PER_SENDER) items.push(item);
                named.set(holderId, items);
            }
            // Only a lone item is worth pointing at; a second nulls it.
            const path = this.#targetPath(share);
            targets.set(
                holderId,
                targets.has(holderId) || !path
                    ? null
                    : { path, name: share.name as string },
            );
        }

        // Each recipient fails alone: one refused send must not cost the next
        // person their notification. Failures are logged, never thrown.
        await Promise.allSettled(
            [...counts].map(async ([holderId, count]) => {
                try {
                    const interrupt = await this.#claimInterruption(
                        issuerId,
                        holderId,
                    );
                    await this.#announce(
                        holderId,
                        issuer,
                        count,
                        interrupt,
                        targets.get(holderId) ?? null,
                    );
                    await this.#emailHolder(
                        holderId,
                        issuer,
                        count,
                        named.get(holderId) ?? [],
                        interrupt,
                        app,
                    );
                } catch (err) {
                    console.warn(
                        '[share-notify] could not announce to user',
                        holderId,
                        err,
                    );
                }
            }),
        );

        try {
            await this.#emailInvites(actor, shares, app);
        } catch (err) {
            console.warn('[share-notify] could not email invites:', err);
        }
    }

    /**
     * Who each share announces to. A user share is its own holder; a team share
     * is every live member except the issuer, expanded at announcement time so
     * the grant stays one row and only the telling fans out.
     *
     * A member who joins later resolves the grant through the scan but is never
     * told: access follows the team, announcements describe a moment.
     */
    async #recipientsOf(
        shares: ResolvedShare[],
        issuerId: number,
    ): Promise<Array<{ holderId: number; share: ResolvedShare }>> {
        const out: Array<{ holderId: number; share: ResolvedShare }> = [];
        const byGroup = new Map<number, number[]>();
        const allowedByGroup = new Map<number, number[]>();
        for (const share of shares) {
            if (share.pending || !share.isNew) continue;

            if (share.holderId) {
                if (share.holderId === issuerId) continue;
                out.push({ holderId: share.holderId, share });
                continue;
            }
            if (!share.holderGroupId) continue;

            // Cached per group: N items shared with one team is one read.
            let members = byGroup.get(share.holderGroupId);
            if (!members) {
                try {
                    members =
                        (await this.stores.team?.listMemberIdsByGroupId(
                            share.holderGroupId,
                        )) ?? [];
                } catch (err) {
                    // Silence is this path's failure mode, so say so out loud.
                    console.warn(
                        '[share-notify] could not expand team',
                        share.holderGroupId,
                        err,
                    );
                    continue;
                }
                byGroup.set(share.holderGroupId, members);
            }
            // The store reads one past the cap, so `>` means it really did
            // truncate; exactly the cap did not.
            if (members.length > NOTIFY_FANOUT_CAP) {
                members = members.slice(0, NOTIFY_FANOUT_CAP);
                byGroup.set(share.holderGroupId, members);
                console.warn(
                    '[share-notify] team fan-out hit the cap; some members were not told',
                    { groupId: share.holderGroupId, cap: NOTIFY_FANOUT_CAP },
                );
            }
            // A block refuses contact, and this is the contact: the group grant
            // is one row so it cannot exclude a member, but the telling can.
            // Cached with the member list -- block state is per pair, not per item.
            let allowed = allowedByGroup.get(share.holderGroupId);
            if (!allowed) {
                allowed = await this.#unblocked(members, issuerId);
                allowedByGroup.set(share.holderGroupId, allowed);
            }
            for (const holderId of allowed) {
                if (holderId === issuerId) continue;
                out.push({ holderId, share });
            }
        }
        return out;
    }

    /** Members who have not refused shares from this issuer. */
    async #unblocked(members: number[], issuerId: number): Promise<number[]> {
        try {
            const [users, blockers] = await Promise.all([
                this.stores.user.getByIds(members),
                this.stores.userBlock.blockersAmong(members, issuerId),
            ]);
            return members.filter(
                (id) =>
                    !blockers.has(id) &&
                    !blocksAllShares(users.get(id) ?? null),
            );
        } catch (err) {
            // Failing open would announce to someone who refused it.
            console.warn('[share-notify] block check failed', members, err);
            return [];
        }
    }

    /**
     * Fold this batch into the notification the recipient hasn't dealt with, or
     * start one. Written either way — a suppressed interruption must not lose
     * the share — so `interrupt` gates only the push.
     */
    async #announce(
        holderId: number,
        issuer: string | undefined,
        count: number,
        interrupt: boolean,
        target: ShareNotificationTarget | null,
    ): Promise<void> {
        const silent = !interrupt;
        const open = await this.#openShareNotification(holderId);

        if (open) {
            // Folding means the group now covers more than one item, so no
            // single target describes it — the click goes to Shared instead.
            const folded = this.#payload(
                issuer,
                mergeShareSender(open.senders, issuer, count),
                open.groupUntil,
                null,
            );
            if (
                await this.services.notification.notifyUpdate(
                    open.uid,
                    holderId,
                    folded,
                    { type: SHARE_TYPE, silent },
                )
            ) {
                return;
            }
            // Dismissed between the read and the write — fall through and start
            // a fresh group rather than reviving what they just cleared.
        }

        await this.services.notification.notify(
            [holderId],
            this.#payload(
                issuer,
                mergeShareSender([], issuer, count),
                Date.now() + this.#limits().pairWindowSeconds * 1000,
                count === 1 ? target : null,
            ),
            { type: SHARE_TYPE, silent },
        );
    }

    /**
     * `groupUntil` is when this notification stops absorbing shares. Carried on
     * the payload rather than derived from `created_at`, whose type differs per
     * dialect, and kept as the group grows so a busy hour still closes it on
     * schedule.
     */
    #payload(
        issuer: string | undefined,
        senders: ShareSender[],
        groupUntil: number,
        target: ShareNotificationTarget | null,
    ): Record<string, unknown> {
        return {
            title: shareNotifyTitle(senders),
            // `username` and `count` are the pre-grouping shape, kept for
            // anything still reading it; `senders` is what the title is from.
            fields: {
                username: issuer,
                count: shareNotifyCount(senders),
                senders,
                groupUntil,
                // A masked path, not a URL: the GUI opens it in place.
                ...(target ? { target } : {}),
            },
        };
    }

    /** The share notification still open for more, if there is one. */
    async #openShareNotification(holderId: number): Promise<{
        uid: string;
        senders: ShareSender[];
        groupUntil: number;
    } | null> {
        const rows = await this.stores.notification.listByUserId(holderId, {
            filter: 'unacknowledged',
            limit: OPEN_NOTIFICATION_SCAN,
        });

        for (const row of rows) {
            const value = (row?.value ?? {}) as {
                template?: unknown;
                fields?: { groupUntil?: unknown };
            };
            const isOpenShare =
                row?.type === SHARE_TYPE ||
                value.template === LEGACY_SHARE_TEMPLATE;
            if (!isOpenShare || !row?.uid) continue;

            // Newest first, so the first share notification is the only
            // candidate: if its group has closed, every older one's has too.
            const groupUntil = Number(value.fields?.groupUntil);
            if (!Number.isFinite(groupUntil) || groupUntil <= Date.now()) {
                return null;
            }
            return {
                uid: String(row.uid),
                senders: shareSendersFromFields(value.fields),
                groupUntil,
            };
        }
        return null;
    }

    /**
     * Whether this share may interrupt the recipient at all. The pair budget
     * stops one person nagging; the recipient budget bounds the total noise.
     * Fails open — one notification too many beats going silent.
     *
     * Order matters because `checkRateLimit` records on allow with no refund:
     * budgets after the refusing one stay unspent. The pair window leads (it
     * refuses most, and its token self-expires in minutes); pair-day goes last
     * so a saturated recipient can't burn a sender's day-scale budget.
     */
    async #claimInterruption(
        issuerId: number,
        holderId: number,
    ): Promise<boolean> {
        const limits = this.#limits();
        return this.#withinBudget([
            [
                `share:notify:pair:${issuerId}:${holderId}`,
                1,
                limits.pairWindowSeconds * 1000,
            ],
            [`share:notify:to:${holderId}`, limits.recipientHourly, HOUR_MS],
            [`share:notify:to-day:${holderId}`, limits.recipientDaily, DAY_MS],
            [
                `share:notify:pair-day:${issuerId}:${holderId}`,
                limits.pairDaily,
                DAY_MS,
            ],
        ]);
    }

    /**
     * The same question for an address with no account, in the same order for
     * the same reasons. Keyed on the canonical form, so `foo+1@` and `foo+2@`
     * can't each buy a budget, and hashed to keep addresses out of cache keys.
     */
    async #claimInviteEmail(issuerId: number, email: string): Promise<boolean> {
        const limits = this.#limits();
        const to = this.#addressKey(email);
        return this.#withinBudget([
            [
                `share:notify:invite:${issuerId}:${to}`,
                1,
                limits.pairWindowSeconds * 1000,
            ],
            [`share:notify:to-addr:${to}`, limits.recipientHourly, HOUR_MS],
            [`share:notify:to-addr-day:${to}`, limits.recipientDaily, DAY_MS],
            [
                `share:notify:invite-day:${issuerId}:${to}`,
                limits.pairDaily,
                DAY_MS,
            ],
        ]);
    }

    /** All bounds hold. A non-positive limit removes its bound, as elsewhere. */
    async #withinBudget(budgets: Budget[]): Promise<boolean> {
        for (const [key, limit, windowMs] of budgets) {
            if (limit <= 0) continue;
            if (!(await checkRateLimit(key, limit, windowMs))) return false;
        }
        return true;
    }

    #addressKey(email: string): string {
        return createHash('sha256')
            .update(abuseKey(email.trim()))
            .digest('hex')
            .slice(0, 32);
    }

    #limits(): {
        pairWindowSeconds: number;
        pairDaily: number;
        recipientHourly: number;
        recipientDaily: number;
        emailBatchSeconds: number;
    } {
        const configured = this.config.share_notify_limits ?? {};
        return {
            pairWindowSeconds:
                configured.pairWindowSeconds ?? SHARE_NOTIFY_WINDOW_SECONDS,
            pairDaily: configured.pairDaily ?? SHARE_NOTIFY_PAIR_DAILY_LIMIT,
            recipientHourly:
                configured.recipientHourly ??
                SHARE_NOTIFY_RECIPIENT_HOURLY_LIMIT,
            recipientDaily:
                configured.recipientDaily ?? SHARE_NOTIFY_RECIPIENT_DAILY_LIMIT,
            emailBatchSeconds:
                configured.emailBatchSeconds ?? SHARE_EMAIL_BATCH_SECONDS,
        };
    }

    /**
     * Email a recipient who already has an account. On unless configuration
     * says otherwise: they decline with the unsubscribe link the mail carries,
     * or by blocking the sender.
     */
    async #emailHolder(
        holderId: number,
        issuer: string | undefined,
        count: number,
        items: DigestItem[],
        mayOpen: boolean,
        app: IssuingApp | null,
    ): Promise<void> {
        // Explicitly false, not falsy: unset means on.
        if (this.config.share_email_notifications === false) {
            skipped('share_email_notifications is off', { holderId });
            return;
        }
        if (!this.config.email) {
            skipped('no email transport configured', { holderId });
            return;
        }

        const holder = await this.stores.user.getById(holderId);
        const to = holder?.email;
        if (!to || !holder?.email_confirmed) {
            skipped('recipient has no confirmed address', {
                holderId,
                hasAddress: Boolean(to),
                confirmed: Boolean(holder?.email_confirmed),
            });
            return;
        }
        // The account-wide opt-out every other transactional sender honors.
        if (holder.unsubscribed) {
            skipped('recipient has unsubscribed', { holderId });
            return;
        }
        if (isBlockedEmail(to, this.config.blockedEmailDomains)) {
            skipped('address is on a blocked domain', { holderId });
            return;
        }

        // Items are built per share before the holder is loaded; the links
        // also name the holder, so the GUI can offer this account.
        const linked = items.map((item) =>
            item.path
                ? {
                      ...item,
                      link: shareDeepLink(
                          this.config.origin,
                          item.path,
                          app?.match,
                          holder.uuid,
                      ),
                  }
                : item,
        );
        await this.#queueDigest(
            `user:${holderId}`,
            {
                kind: 'holder',
                to,
                recipient: holder.username,
                recipientUuid: holder.uuid,
            },
            issuer,
            count,
            linked,
            mayOpen,
            app,
        );
    }

    /** The app this call shares through (label: title, then name, then host). */
    async #issuingApp(actor: Actor): Promise<IssuingApp | null> {
        const uid = actor.effectiveApp?.uid;
        if (!uid) return null;
        try {
            const app = (await this.stores.app.getByUid(uid)) as {
                name?: string | null;
                title?: string | null;
                index_url?: string | null;
            } | null;
            if (!app) return { label: null, match: uid };
            return {
                label:
                    app.title ||
                    app.name ||
                    this.#originOf(app.index_url) ||
                    null,
                match: app.name || uid,
            };
        } catch (err) {
            // The mail still goes; it just can't name the app.
            console.warn('[share-notify] could not resolve issuing app:', err);
            return { label: null, match: uid };
        }
    }

    /** `https://draw.example.com/v2/` → `draw.example.com`. */
    #originOf(indexUrl: string | null | undefined): string | null {
        if (!indexUrl) return null;
        try {
            return new URL(indexUrl).host || null;
        } catch {
            return null;
        }
    }

    /**
     * One named, linked item for the digest. Built from the uuid and owner, not
     * `share.path` — that is the owner's real path here, not the recipient's to
     * see. Both forms name the owner first, which is where it comes from.
     */
    #digestItem(
        share: ResolvedShare,
        app: IssuingApp | null,
    ): DigestItem | null {
        if (!share.name) return null;
        const path = this.#targetPath(share);
        if (!path) return { name: share.name };
        return {
            name: share.name,
            link: shareDeepLink(this.config.origin, path, app?.match),
            path,
        };
    }

    /** The masked path for a share, or `null` when it isn't addressable. */
    #targetPath(share: ResolvedShare): string | null {
        if (!share.name) return null;
        const ownerUsername =
            share.owner?.username ?? ownerFromSharePath(share.path);
        if (!ownerUsername) return null;
        return maskedSharePath({
            name: share.name,
            uid: share.entryUid,
            ownerUsername,
        });
    }

    /** A record's items, or its names alone when it predates the links. */
    #recordItems(record: DigestEntryRecord): DigestItem[] {
        if (record.items?.length) return record.items;
        return (record.names ?? []).map((name) => ({ name }));
    }

    /**
     * Queue a send into the recipient's digest and arm the window. The entry
     * goes to durable KV first, so nothing rides on this process surviving; the
     * timer is only the alarm clock, and the flush arbitrates who sends.
     */
    async #queueDigest(
        key: string,
        seed: Pick<
            DigestEntryRecord,
            'kind' | 'to' | 'recipient' | 'recipientUuid'
        >,
        sender: string | undefined,
        count: number,
        items: DigestItem[],
        mayOpen: boolean,
        app: IssuingApp | null,
    ): Promise<void> {
        // A digest is one email, so the budget is spent opening one, not per
        // share — anything arriving while one collects joins it for free.
        if (!mayOpen && !(await this.#digestIsOpen(key))) {
            skipped('interruption budget spent, no digest open', { key });
            return;
        }

        const record: DigestEntryRecord = {
            ...seed,
            sender,
            count,
            // `names` stays written so a node still running the previous build
            // can flush this entry; `items` is what this one reads.
            names: items.map((item) => item.name),
            items,
            app,
            queuedAt: Date.now(),
        };
        await this.stores.kv.set({
            key: `share:digest:${key}:${randomUUID()}`,
            value: record as unknown as Record<string, unknown>,
            expireAt: digestExpiry(record.queuedAt),
        });

        if (this.#digestTimers.has(key)) {
            console.log('[share-notify] queued into an open digest:', { key });
            return;
        }
        const seconds = this.#limits().emailBatchSeconds;
        if (seconds > 0) {
            console.log('[share-notify] digest window opened:', {
                key,
                seconds,
            });
            const timer = setTimeout(() => {
                this.#digestTimers.delete(key);
                void this.#flushDigest(key);
            }, seconds * 1000);
            // A pending email must not keep the process alive on its own;
            // shutdown drains the timers explicitly.
            timer.unref?.();
            this.#digestTimers.set(key, timer);
        } else {
            await this.#flushDigest(key);
        }
    }

    /**
     * Whether a digest is already collecting for this recipient. Falls back to
     * KV, since another node or region may have opened it.
     */
    async #digestIsOpen(key: string): Promise<boolean> {
        if (this.#digestTimers.has(key)) return true;
        try {
            const { res } = await this.stores.kv.list({
                as: 'keys',
                pattern: `share:digest:${key}:`,
                limit: 1,
            });
            return listedItems(res).length > 0;
        } catch {
            // Fail closed: a broken read must not become unlimited joins.
            return false;
        }
    }

    /**
     * Send one recipient's digest: everything queued for them, from any node,
     * as one message. Two arbiters keep it to one email: the region-local Redis
     * lock stops same-region stampedes (losers just leave — the winner sends
     * everything queued), and across regions the KV `take` is the real claim,
     * handing each entry to exactly one flusher.
     */
    #flushDigest(key: string): Promise<void> {
        const active = this.#digestFlushes.get(key);
        if (active) return active;
        const flushing = this.#sendDigest(key);
        this.#digestFlushes.set(key, flushing);
        return flushing;
    }

    async #sendDigest(key: string): Promise<void> {
        try {
            await withRedisLock(
                this.clients.redis,
                `share:digest:lock:${key}`,
                () => this.#flushDigestLocked(key),
                {
                    ttlMs: DIGEST_LOCK_SECONDS * 1000,
                    // No lock beats no mail; `take` still prevents double sends.
                    onUnavailable: 'run',
                    onBusy: () => {
                        console.log(
                            '[share-notify] another flush holds the lock:',
                            { key },
                        );
                    },
                },
            );
        } catch (err) {
            console.warn('[share-notify] digest flush failed:', err);
        } finally {
            this.#digestFlushes.delete(key);
        }
    }

    async #flushDigestLocked(key: string): Promise<void> {
        try {
            const prefix = `share:digest:${key}:`;
            const { res } = await this.stores.kv.list({
                as: 'keys',
                pattern: prefix,
                limit: DIGEST_LIST_LIMIT,
            });
            const keys = listedItems(res).filter(
                (entry): entry is string => typeof entry === 'string',
            );
            if (keys.length >= DIGEST_LIST_LIMIT) {
                // The rest keep their TTL and go in a later flush; say so,
                // because the digest that goes out now undercounts.
                console.log('[share-notify] digest listing hit its cap:', {
                    key,
                    limit: DIGEST_LIST_LIMIT,
                });
            }

            const takes = await runWithConcurrencyLimitSettled(
                keys,
                DIGEST_TAKE_CONCURRENCY,
                (entryKey) => this.stores.kv.take({ key: entryKey }),
            );
            const failedTakes = takes.filter((t) => t.status === 'rejected');
            if (failedTakes.length > 0) {
                // A failed take left its entry queued for a later flush; the
                // ones already taken exist only here now, so send them.
                console.warn('[share-notify] digest take failed:', {
                    key,
                    failed: failedTakes.length,
                    err: (failedTakes[0] as PromiseRejectedResult).reason,
                });
            }
            const claimed: Array<{ key: string; record: DigestEntryRecord }> =
                [];
            keys.forEach((entryKey, i) => {
                const taken = takes[i];
                // Null: another flush won this one.
                if (taken?.status !== 'fulfilled' || taken.value.res == null)
                    return;
                claimed.push({
                    key: entryKey,
                    record: taken.value.res as DigestEntryRecord,
                });
            });
            if (claimed.length === 0) {
                // Listed nothing, or every entry went to another flusher.
                console.log('[share-notify] nothing to send:', {
                    key,
                    listed: keys.length,
                });
                return;
            }

            // Arrival order, so "alice and bob" reads in the order they
            // actually shared rather than however the keys happened to sort.
            claimed.sort(
                (a, b) => (a.record.queuedAt ?? 0) - (b.record.queuedAt ?? 0),
            );
            let entries: DigestEntry[] = [];
            for (const { record } of claimed) {
                entries = mergeDigestEntry(
                    entries,
                    record.sender,
                    record.count,
                    this.#recordItems(record),
                    record.app?.label,
                );
            }
            // Name the app on the button only when the whole mail is its doing.
            const matches = new Set(
                claimed.map(({ record }) => record.app?.match ?? null),
            );
            const linkApp =
                matches.size === 1
                    ? (matches.values().next().value ?? null)
                    : null;
            const [{ record: first }] = claimed;
            const template =
                first.kind === 'holder'
                    ? 'file_shared_with_you'
                    : 'file_shared_invite';
            // Asked at send: an entry may have waited out a window or a retry.
            const asked = await mayEmailNotify(this.clients.event, template, [
                first.to,
            ]);
            if (!asked.has(first.to)) {
                skipped('a listener declined the address', { key });
                return;
            }
            console.log('[share-notify] sending digest:', {
                key,
                kind: first.kind,
                to: first.to,
                entries: claimed.length,
                senders: entries.length,
            });

            try {
                if (first.kind === 'holder') {
                    await this.clients.email.send(
                        first.to,
                        'file_shared_with_you',
                        {
                            recipient: first.recipient,
                            subject_line: digestSubject(entries),
                            shares: digestLines(entries),
                            // "Open Puter" lands on Shared with everything
                            // in this mail picked out, not just one item.
                            link: sharedViewLink(
                                this.config.origin,
                                digestItemPaths(entries),
                                linkApp,
                                first.recipientUuid,
                            ),
                            // No signing secret: send without the link.
                            unsubscribe_url:
                                first.recipientUuid && this.config.jwt_secret_v2
                                    ? unsubscribeUrl(
                                          this.config.origin,
                                          first.recipientUuid,
                                          this.config.jwt_secret_v2,
                                      )
                                    : null,
                        },
                        { stream: 'notify' },
                    );
                } else {
                    await this.clients.email.send(
                        first.to,
                        'file_shared_invite',
                        {
                            email: first.to,
                            subject_line: digestSubject(entries, {
                                suffix: 'on Puter',
                            }),
                            shares: digestLines(entries),
                            link: this.config.origin,
                        },
                        { stream: 'notify' },
                    );
                }
                console.log('[share-notify] digest sent:', {
                    key,
                    to: first.to,
                });
            } catch (err) {
                if (isPermanentRejection(err)) {
                    console.warn('[share-notify] digest email refused:', {
                        key,
                        dropped: claimed.length,
                        err,
                    });
                    return;
                }
                // The entries are claimed but unsent — put them back so a
                // later flush retries, instead of losing the notification.
                console.warn('[share-notify] digest email failed:', err);
                await this.#requeue(key, claimed);
            }
        } catch (err) {
            console.warn('[share-notify] digest flush failed:', err);
        }
    }

    /** Put claimed entries back, each until the deadline it was queued with. */
    async #requeue(
        key: string,
        claimed: Array<{ key: string; record: DigestEntryRecord }>,
    ): Promise<void> {
        const now = Math.floor(Date.now() / 1000);
        const live = claimed.filter(
            ({ record }) => digestExpiry(record.queuedAt) > now,
        );
        if (live.length < claimed.length) {
            console.warn('[share-notify] digest entries expired unsent:', {
                key,
                dropped: claimed.length - live.length,
            });
        }
        await Promise.allSettled(
            live.map(({ key: entryKey, record }) =>
                this.stores.kv.set({
                    key: entryKey,
                    value: record as unknown as Record<string, unknown>,
                    expireAt: digestExpiry(record.queuedAt),
                }),
            ),
        );
    }

    /**
     * Email an address with no account. Sent whatever
     * `share_email_notifications` says — there is no Puter inbox to use instead
     * — but still budgeted: an invite reaches someone who never asked for it.
     */
    async #emailInvites(
        actor: Actor,
        shares: ResolvedShare[],
        app: IssuingApp | null,
    ): Promise<void> {
        if (!this.config.email) return;
        const issuerId = actor.user?.id;
        if (typeof issuerId !== 'number') return;

        const byEmail = new Map<
            string,
            { count: number; items: DigestItem[] }
        >();
        for (const share of shares) {
            if (!share.pending || !share.isNew || !share.recipientEmail) {
                continue;
            }
            const seen = byEmail.get(share.recipientEmail) ?? {
                count: 0,
                items: [] as DigestItem[],
            };
            seen.count += 1;
            if (share.name && seen.items.length < DIGEST_NAMES_PER_SENDER) {
                // Named but not linked: there is no account to route yet, and
                // the invite's own call to action is to create one.
                seen.items.push({ name: share.name });
            }
            byEmail.set(share.recipientEmail, seen);
        }
        if (byEmail.size === 0) return;

        const issuer = actor.user?.username;
        const unblocked = [...byEmail.keys()].filter((to) => {
            const blocked = isBlockedEmail(to, this.config.blockedEmailDomains);
            if (blocked) {
                skipped('invite address is on a blocked domain', { to });
            }
            return !blocked;
        });
        // One ask for every address, before any of them claims budget.
        const allowed = await mayEmailNotify(
            this.clients.event,
            'file_shared_invite',
            unblocked,
        );
        for (const to of unblocked) {
            const { count, items } = byEmail.get(to)!;
            // Each address fails alone — one refused send must not cost the
            // next invitee their only channel.
            try {
                if (!allowed.has(to)) {
                    skipped('a listener declined the invite address', { to });
                    continue;
                }
                const mayOpen = await this.#claimInviteEmail(issuerId, to);
                // Canonical, so a later share typed in another case or alias
                // joins this digest instead of losing to the spent budget.
                await this.#queueDigest(
                    `invite:${cleanEmail(to)}`,
                    { kind: 'invite', to },
                    issuer,
                    count,
                    items,
                    mayOpen,
                    app,
                );
            } catch (err) {
                console.warn('[share-notify] invite email failed:', err);
            }
        }
    }

    /**
     * What was waiting once they confirmed their address — one notification for
     * the lot, since several people may have shared with it.
     */
    async notifyClaimed(
        holderId: number,
        shares: ResolvedShare[],
    ): Promise<void> {
        if (shares.length === 0) return;
        try {
            const count = shares.length;
            await this.services.notification.notify(
                [holderId],
                {
                    title: `${count === 1 ? 'An item was' : `${count} items were`} shared with you before you joined`,
                    fields: { count },
                },
                { type: 'share.claimed' },
            );
        } catch {
            // Best-effort by design; see the class comment.
        }
    }
}
