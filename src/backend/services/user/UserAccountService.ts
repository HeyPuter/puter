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

import type {
    FlatPermRef,
    GroupMember,
} from '../../stores/permission/PermissionStore.js';
import type { EventMetadata } from '../../clients/event/types.js';
import type { CascadeRow } from '../../stores/subdomain/SubdomainStore.js';
import {
    PENDING_DELETION_REASON,
    type UserRow,
} from '../../stores/user/UserStore.js';
import type { JobRunContext } from '../jobs/JobScheduler.js';
import { PuterService } from '../types.js';

/** Background task that deletes an account `requestDelete` retired. */
const DELETE_TASK = 'user.delete';

/**
 * What the steps after the row delete act on. The row and everything that
 * cascades from it are gone by then, so a retry can only get these from here.
 */
interface Teardown {
    userUuid?: string;
    stripeCustomerId: string | null;
    /** As `captureSeatForBilling` returned it. */
    seat: unknown;
    appUids: string[];
    appSites: CascadeRow[];
    issuedRefs: FlatPermRef[];
    granted: GroupMember[];
    holderUuids: string[];
    /** Subscriptions were cancelled before the files went. */
    billingStopped?: boolean;
    /** The seat was closed then too; not again after the row. */
    seatClosed?: boolean;
}

/** Apps read per page when listing the ones an account owns. */
const OWNED_APPS_PAGE = 500;

/**
 * Account deletion that more than one caller needs: the account and everything
 * hanging off it.
 *
 * Most `user_id` foreign keys cascade, but only inside the database: S3
 * objects, sites, flat permission entries and caches outlive a bare row delete.
 * Audit and analytics tables are `ON DELETE SET NULL`, so their history stays.
 * Go through `requestDelete`, or `cascadeDelete` for an account that has to be
 * gone before the caller carries on.
 */
export class UserAccountService extends PuterService {
    override onServerStart(): void {
        this.services.backgroundTasks.register(DELETE_TASK, {
            run: (payload, task) =>
                this.cascadeDelete(
                    (payload as { userId: number }).userId,
                    task,
                ),
        });
    }

    /**
     * Retire an account now and delete it in the background: on return it is
     * suspended, signed out everywhere, and queued for `cascadeDelete`.
     * Irreversible, and a no-op for an account already retired or gone.
     */
    async requestDelete(userId: number): Promise<void> {
        const user = await this.stores.user.getById(userId, {
            cached: false,
            force: true,
        });
        if (!user) return;
        // Queued first: the task retires the account itself, so a request
        // that dies here leaves nothing half done.
        await this.services.backgroundTasks.invoke(
            DELETE_TASK,
            String(userId),
            { userId },
        );
        await this.#retire(user);
    }

    /** Suspend the account as being deleted and sign it out everywhere. */
    async #retire(user: UserRow): Promise<void> {
        if (user.suspended_reason !== PENDING_DELETION_REASON) {
            await this.stores.user.update(user.id, {
                suspended: 1,
                suspended_at: Math.floor(Date.now() / 1000),
                suspended_reason: PENDING_DELETION_REASON,
            });
        }
        await this.services.auth.revokeAllSessionsForUserId(user.id);
    }

    /**
     * Delete a user and the state that belongs to them: their files (S3 objects
     * included), their sites, their sessions, and the row itself.
     *
     * Irreversible, and safe to run again after a failure. The row goes only
     * once every file has: a file left behind keeps the account, suspended, for
     * the next attempt. As a background task (`task`), what the steps after the
     * row delete need is saved first, so a retry can finish them.
     */
    async cascadeDelete(userId: number, task?: JobRunContext): Promise<void> {
        // Capture the identifiers downstream teardown needs before the row is
        // gone — the marketplace extension cancels the user's Stripe
        // subscriptions off `user.delete`, keyed by uuid / customer id.
        let userUuid: string | undefined;
        let stripeCustomerId: string | null = null;
        // Cache keys the row answers under, captured while it still exists.
        let cachedIdentity: UserRow | null = null;
        let billingStopped = false;
        let seatClosed = false;
        // A stopped task goes no further; the steps below tolerate a rerun.
        const stopIfAborted = () => task?.signal.throwIfAborted();
        try {
            // Read from the primary, uncached; the row carries every column,
            // so a schema without `stripe_customer_id` still yields the rest.
            cachedIdentity = await this.stores.user.getById(userId, {
                cached: false,
                force: true,
            });
            userUuid = cachedIdentity?.uuid;
            stripeCustomerId =
                (cachedIdentity?.stripe_customer_id as string | null) ?? null;
            // An earlier attempt deleted the row and stopped short.
            const saved = (task?.state ?? null) as Partial<Teardown> | null;
            billingStopped = saved?.billingStopped === true;
            seatClosed = saved?.seatClosed === true;
            if (!cachedIdentity && Array.isArray(saved?.issuedRefs)) {
                await this.#afterRowDeleted(userId, saved as Teardown, true);
                return;
            }
            // The request that queued this may not have got as far.
            if (
                task &&
                cachedIdentity &&
                cachedIdentity.suspended_reason !== PENDING_DELETION_REASON
            ) {
                await this.#retire(cachedIdentity);
            }
        } catch (e) {
            if (task) throw e;
            console.warn('[cascade-delete-user] identifier lookup failed:', e);
        }

        // Same reason, one table over: the membership row cascades on delete.
        const seat =
            (await this.services.team?.captureSeatForBilling(userId)) ?? null;

        // Before the files: a file that can't be deleted holds the account back,
        // and it must not keep being charged meanwhile.
        if (task && cachedIdentity) {
            const stopping =
                !billingStopped &&
                (await this.#stopBilling(userId, userUuid, stripeCustomerId));
            // A seat that couldn't be read here is closed after the row.
            const closing = seat !== null && !seatClosed;
            if (closing) this.services.team?.emitSeatDeleted(seat);
            if (stopping || closing) {
                billingStopped ||= stopping;
                seatClosed ||= closing;
                await task.saveState({ billingStopped, seatClosed });
            }
        }

        // The SQL rows cascade with the user; the flat entries are keyed on the
        // holder, so without this the access outlives the issuer.
        let issuedRefs: FlatPermRef[] = [];
        try {
            issuedRefs =
                await this.stores.permission.listUserUserPermRefsIssuedBy(
                    userId,
                );
        } catch (e) {
            console.warn(
                '[cascade-delete-user] issued-grant lookup failed:',
                e,
            );
        }

        // Not stepped over: deleting the row would cascade over the entries
        // left, and their objects would have nothing pointing at them.
        await this.services.fs.removeAllForUser(userId, task?.signal);

        try {
            await this.#deleteSubdomains(userId, task?.signal);
        } catch (e) {
            console.warn('[cascade-delete-user] subdomain cleanup failed:', e);
        }

        stopIfAborted();

        // The user's apps cascade away with the row, with no `app.changed`, so
        // `user.delete` names them for what was tied to them.
        let appUids: string[] = [];
        try {
            appUids = await this.#ownedAppUids(userId, task?.signal);
        } catch (e) {
            console.warn('[cascade-delete-user] owned-app lookup failed:', e);
        }
        stopIfAborted();
        // Record them first so a hosted origin doesn't hand their uids to the
        // subdomain's next owner.
        await this.stores.app.recordDeletedForOwner(userId);
        // Other users' sites and workers tied to those apps cascade too.
        const appSites = await this.stores.subdomain.listAppCascade({
            ownerUserId: userId,
        });

        // Handles the account holds cascade with the row and nothing is told,
        // so what their owners subscribed to through them would stay active
        // and silent. Retiring them first ends those subscriptions.
        try {
            await this.services.kvShare.retireForDeletedHolder(userId);
        } catch (e) {
            console.warn('[cascade-delete-user] kv share retire failed:', e);
        }

        stopIfAborted();

        // Revoked first so open sockets and relays hear about it; the FK is
        // SET NULL, so the rows are then deleted explicitly.
        await this.services.auth.revokeAllSessionsForUserId(userId);
        await this.stores.session.deleteAllForUser(userId);
        // Its group grants cascade too, so their members' readings change.
        let granted: GroupMember[] = [];
        try {
            granted =
                await this.stores.permission.listIssuedGroupMembers(userId);
        } catch (e) {
            console.warn('[cascade-delete-user] granted-group read failed:', e);
        }
        let holderUuids: string[] = [];
        try {
            const holders = await this.stores.user.getByIds([
                ...new Set(issuedRefs.map((ref) => ref.holderUserId)),
            ]);
            holderUuids = [...holders.values()].map((user) => user.uuid);
        } catch (e) {
            console.warn('[cascade-delete-user] grant holder read failed:', e);
        }

        // Group reads go to the primary while the memberships cascade away.
        await this.stores.permission.markGroupMembershipChanged([
            userId,
            ...granted.map((member) => member.id),
        ]);
        const teardown: Teardown = {
            userUuid,
            stripeCustomerId,
            seat,
            appUids,
            appSites,
            issuedRefs,
            granted,
            holderUuids,
            billingStopped,
            seatClosed,
        };
        stopIfAborted();
        if (task) await this.#saveTeardown(task, teardown);
        await this.stores.user.deleteById(userId, cachedIdentity);
        await this.#afterRowDeleted(userId, teardown, Boolean(task));
    }

    /**
     * Cancel the account's subscriptions. False if a `user.deleting` listener
     * failed: the files still go, and `user.delete` retries once the row has.
     */
    async #stopBilling(
        userId: number,
        userUuid: string | undefined,
        stripeCustomerId: string | null,
    ): Promise<boolean> {
        const meta: EventMetadata = {};
        await this.clients.event.emitAndWaitConcurrently(
            'user.deleting',
            {
                user_id: userId,
                user_uuid: userUuid,
                stripe_customer_id: stripeCustomerId,
            },
            meta,
        );
        if (meta.listener_failed) {
            console.warn(
                '[cascade-delete-user] a user.deleting listener failed:',
                userId,
            );
            return false;
        }
        return true;
    }

    /** Falls back to the identifiers alone if the lists are too large to save. */
    async #saveTeardown(
        task: JobRunContext,
        teardown: Teardown,
    ): Promise<void> {
        try {
            await task.saveState(teardown);
        } catch (e) {
            task.signal.throwIfAborted();
            console.warn(
                '[cascade-delete-user] saving cleanup lists failed:',
                e,
            );
            await task.saveState({
                ...teardown,
                appUids: [],
                appSites: [],
                issuedRefs: [],
                granted: [],
                holderUuids: [],
            } satisfies Teardown);
        }
    }

    /**
     * Everything that follows the row delete. `awaitListeners` waits for the
     * `user.delete` listeners and throws if one failed, so a background task
     * retries them.
     */
    async #afterRowDeleted(
        userId: number,
        teardown: Teardown,
        awaitListeners: boolean,
    ): Promise<void> {
        const { userUuid, issuedRefs, granted, holderUuids, seat } = teardown;
        // Its issued grant rows cascaded; holders' cached copies still name it.
        await this.stores.permission.markUserUserPermsChanged(
            issuedRefs.map((ref) => ref.holderUserId),
        );
        await this.stores.subdomain.forgetCascadeDeleted(teardown.appSites);

        if (issuedRefs.length > 0) {
            try {
                await this.stores.permission.delFlatUserPerms(issuedRefs);
            } catch (e) {
                console.warn(
                    '[cascade-delete-user] issued-grant flat purge failed:',
                    e,
                );
            }
        }

        // Grants the account held live in the flat view under its id, which
        // nothing else removes.
        try {
            await this.stores.permission.purgeFlatUserPermsHeldBy(userId);
        } catch (e) {
            console.warn(
                '[cascade-delete-user] held-grant flat purge failed:',
                e,
            );
        }
        // Last: a check before the purges would cache the flat entries' answer.
        await this.stores.permission.bumpCacheGenerations(
            [userUuid, ...granted.map((m) => m.uuid), ...holderUuids]
                .filter((uuid): uuid is string => Boolean(uuid))
                .map((uuid) => `user:${uuid}`),
        );

        // Lets listeners purge external state tied to the account (Stripe
        // subscriptions are cancelled immediately, without proration). Emitted
        // after the row delete — listeners key off the payload, not the DB row.
        const deleted = {
            user_id: userId,
            user_uuid: userUuid,
            stripe_customer_id: teardown.stripeCustomerId,
            appUids: teardown.appUids,
        };
        if (awaitListeners) {
            const meta: EventMetadata = {};
            await this.clients.event.emitAndWaitConcurrently(
                'user.delete',
                deleted,
                meta,
            );
            if (meta.listener_failed) {
                throw new Error('a user.delete listener failed');
            }
        } else {
            try {
                this.clients.event?.emit('user.delete', deleted, {});
            } catch {
                // ignore — event emission shouldn't block deletion
            }
        }
        // Tells prod to stop charging the owner for this seat.
        if (!teardown.seatClosed) this.services.team?.emitSeatDeleted(seat);
        // The membership row cascaded away, so anything keyed on it is stale.
        if (seat) {
            try {
                await this.services.team?.forgetSeat(seat);
            } catch (e) {
                console.warn(
                    '[cascade-delete-user] seat cache cleanup failed:',
                    e,
                );
            }
        }
    }

    /** The uids of every app this user owns, a page at a time. */
    async #ownedAppUids(
        userId: number,
        signal?: AbortSignal,
    ): Promise<string[]> {
        const uids: string[] = [];
        let afterId: number | undefined;
        for (;;) {
            signal?.throwIfAborted();
            const apps = (await this.stores.app.list({
                ownerUserId: userId,
                afterId,
                limit: OWNED_APPS_PAGE,
            })) as Array<{ id: number; uid: string }>;
            uids.push(...apps.map((app) => app.uid));
            if (apps.length < OWNED_APPS_PAGE) return uids;
            afterId = apps[apps.length - 1]!.id;
        }
    }

    /**
     * Delete the user's sites one by one, emitting `subdomain.delete` for each
     * as the driver does. The FK cascade would drop the rows silently, leaving
     * cached lookups and deployed scripts behind.
     */
    async #deleteSubdomains(
        userId: number,
        signal?: AbortSignal,
    ): Promise<void> {
        let afterId: number | undefined;
        for (;;) {
            signal?.throwIfAborted();
            const rows = (await this.stores.subdomain.listByUserId(userId, {
                afterId,
            })) as Array<{ id: number; uuid: string; subdomain: string }>;
            if (rows.length === 0) return;
            for (const row of rows) {
                await this.stores.subdomain.deleteByUuid(String(row.uuid), {
                    userId,
                });
                try {
                    this.clients.event.emit(
                        'subdomain.delete',
                        {
                            subdomain: row.subdomain,
                            uid: String(row.uuid),
                            userId,
                        },
                        {},
                    );
                } catch {
                    // Non-critical.
                }
            }
            afterId = rows[rows.length - 1]!.id;
        }
    }
}
