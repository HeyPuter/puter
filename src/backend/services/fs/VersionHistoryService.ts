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
import { makeActor } from '../../core/actor.js';
import { HttpError } from '../../core/http/HttpError.js';
import type { UserRow } from '../../stores/user/UserStore.js';
import { BoundedTtlMap } from '../../util/boundedTtlMap.js';
import { runWithConcurrencyLimitSettled } from '../../util/concurrency.js';
import { fileLibraryFor, fileLibrarySwitches } from '../../util/fileLibrary.js';
import { PostponeTask } from '../backgroundTasks/BackgroundTaskService.js';
import { isFreeSubscription } from '../metering/consts.js';
import { PuterService } from '../types.js';

/** Account settings, in the user's `metadata`. */
const KEPT = 'versionsKept';
const KEPT_UNTIL = 'versionsKeptUntil';

/** Earlier versions a paid plan keeps unless another number is chosen. */
const PAID_DEFAULT = 2;
/** The most a free plan keeps. It keeps none unless they are chosen. */
export const FREE_MAX_KEPT = 2;
/** The most a paid plan keeps. */
export const PAID_MAX_KEPT = 1000;

/**
 * How long nothing is deleted after a plan change, for a plan that ends by
 * mistake or to take a copy of what the next one doesn't keep.
 */
export const PLAN_CHANGE_GRACE_MS = 30 * 24 * 60 * 60_000;
/** When to ask again for a plan that could not be looked up. */
const UNKNOWN_PLAN_WAIT_MS = 60 * 60_000;
/** Waits between attempts to hold an account's versions for a plan change. */
export const PLAN_CHANGE_RETRIES_MS = [1_000, 10_000, 60_000];
/** How long each node deletes nothing of the account by itself meanwhile. */
const PLAN_CHANGE_HOLD_MS = 5 * 60_000;
/** An account's clean-up is queued no more often than this. */
const TRIM_QUEUE_INTERVAL_MS = 5 * 60_000;

export const TRIM_TASK = 'fs.trim-versions';
/** Files the clean-up of an account reads, and works on, at a time. */
const TRIM_PAGE_SIZE = 200;
const TRIM_CONCURRENCY = 4;

export interface VersionHistorySettings {
    /** Earlier versions kept of each file, 0 for none. */
    keep: number;
    /** The most the plan keeps. */
    maxKeep: number;
    /** Epoch seconds. Until then, more are kept than `keep` says. */
    keptUntil?: number;
}

interface Kept {
    keep: number;
    /** Set while more is kept than that: when it ends, in epoch ms. */
    until?: number;
    /** That is for not being sure of the plan yet. */
    isPlanUnknown?: boolean;
}

/**
 * How many earlier versions of its files each account keeps: what it chose, as
 * far as its plan goes. `FileVersionService` keeps to it with every write, and
 * a task does for the files of an account whose number went down.
 */
export class VersionHistoryService extends PuterService {
    /** Accounts whose clean-up waits for their plan to be known. */
    readonly #trimsQueued = new BoundedTtlMap<number, true>({
        maxEntries: 10_000,
        ttlMs: TRIM_QUEUE_INTERVAL_MS,
    });
    /** Uuids of accounts whose plan has just changed. */
    readonly #plansChanged = new BoundedTtlMap<string, true>({
        maxEntries: 10_000,
        ttlMs: PLAN_CHANGE_HOLD_MS,
    });

    override onServerStart(): void {
        if (!fileLibrarySwitches(this.config).versions) return;
        this.services.backgroundTasks.register(TRIM_TASK, {
            run: (payload, { signal }) =>
                this.#trimAccount(
                    (payload as { ownerId: number }).ownerId,
                    signal,
                ),
        });
        this.clients.event.on(
            'outer.pubsub.metering.subscription-changed',
            (_key, data, meta) => {
                if (!data?.userUuid) return;
                this.#plansChanged.set(data.userUuid, true);
                // The node it happened on sees to it.
                if (meta?.from_outside) return;
                void this.#onPlanChanged(data.userUuid);
            },
        );
    }

    /**
     * The number for each of these accounts. Infinity, for none to be deleted,
     * for one without versions and while a plan change is recent or the plan
     * isn't certain, as nothing brings back a deleted version.
     */
    async keptBy(ownerIds: number[]): Promise<Map<number, number>> {
        const ids = [...new Set(ownerIds)];
        const owners = await this.stores.user.getByIds(ids);
        return new Map(
            await Promise.all(
                ids.map(async (id) => {
                    const { keep, until, isPlanUnknown } = await this.#keptFor(
                        owners.get(id),
                    );
                    if (isPlanUnknown) void this.#trimOncePlanKnown(id);
                    return [id, until === undefined ? keep : Infinity] as const;
                }),
            ),
        );
    }

    async getSettings(userId: number): Promise<VersionHistorySettings> {
        const user = await this.#requireUser(userId);
        const { max } = await this.#planOf(user);
        const { keep, until, isPlanUnknown } = await this.#keptFor(user);
        return {
            keep,
            maxKeep: max,
            ...(until !== undefined && !isPlanUnknown
                ? { keptUntil: Math.ceil(until / 1000) }
                : {}),
        };
    }

    /**
     * Sets how many are kept from now on. Those beyond it are deleted for good,
     * soon after.
     */
    async setKept(
        userId: number,
        keep: number,
    ): Promise<VersionHistorySettings> {
        if (!Number.isInteger(keep) || keep < 0 || keep > PAID_MAX_KEPT) {
            throw new HttpError(
                400,
                `\`keep\` must be a whole number from 0 to ${PAID_MAX_KEPT}`,
                { legacyCode: 'bad_request' },
            );
        }
        const { max } = await this.#planOf(await this.#requireUser(userId));
        if (keep > max) {
            throw new HttpError(
                402,
                `Your plan keeps up to ${max} earlier versions of a file`,
                {
                    legacyCode: 'subscription_required',
                    fields: { maxKeep: max },
                },
            );
        }
        await this.stores.user.updateMetadata(userId, { [KEPT]: keep });
        await this.trimLater(userId);
        return this.getSettings(userId);
    }

    /** Has the account's files brought down to what it keeps. */
    async trimLater(ownerId: number, delayMs = 0): Promise<void> {
        await this.services.backgroundTasks.invoke(
            TRIM_TASK,
            String(ownerId),
            { ownerId },
            { delayMs, wake: true },
        );
    }

    /** What is written until then may be more than the plan keeps. */
    async #trimOncePlanKnown(ownerId: number): Promise<void> {
        if (!this.#trimsQueued.shouldEmit(ownerId)) return;
        try {
            await this.trimLater(ownerId, UNKNOWN_PLAN_WAIT_MS);
        } catch (err) {
            this.#trimsQueued.delete(ownerId);
            console.warn('[fs] version clean-up not queued', err);
        }
    }

    async #requireUser(userId: number): Promise<UserRow> {
        const user = await this.stores.user.getById(userId);
        if (!user) {
            throw new HttpError(404, 'User not found', {
                legacyCode: 'not_found',
            });
        }
        return user;
    }

    async #planOf(
        user: UserRow,
    ): Promise<{ byDefault: number; max: number; provisional: boolean }> {
        const { policy, provisional, unregistered } =
            await this.services.metering.getActorSubscriptionStatus(
                makeActor({ user }),
            );
        return isFreeSubscription(policy.id)
            ? {
                  byDefault: 0,
                  max: FREE_MAX_KEPT,
                  provisional: provisional || unregistered,
              }
            : {
                  byDefault: PAID_DEFAULT,
                  max: PAID_MAX_KEPT,
                  provisional: false,
              };
    }

    async #keptFor(user: UserRow | undefined): Promise<Kept> {
        if (!user || !fileLibraryFor(this.config, user.id).versions) {
            return { keep: Infinity };
        }
        const value = user.metadata?.[KEPT];
        const chosen = typeof value === 'number' ? value : undefined;
        // Within every plan.
        if (chosen !== undefined && chosen <= FREE_MAX_KEPT) {
            return { keep: chosen };
        }
        const { byDefault, max, provisional } = await this.#planOf(user);
        const keep = Math.min(chosen ?? byDefault, max);
        if (max === PAID_MAX_KEPT) return { keep };
        const now = Date.now();
        const graceEnds = Number(user.metadata?.[KEPT_UNTIL] ?? 0);
        if (graceEnds > now) return { keep, until: graceEnds };
        return provisional || this.#plansChanged.has(user.uuid)
            ? { keep, until: now + UNKNOWN_PLAN_WAIT_MS, isPlanUnknown: true }
            : { keep };
    }

    /**
     * Whatever the change was: how much the account keeps now is looked up once
     * the time is over.
     */
    async #onPlanChanged(userUuid: string, attempt = 0): Promise<void> {
        try {
            const user = await this.stores.user.getByUuid(userUuid);
            if (
                !user ||
                !fileLibraryFor(this.config, user.id).versions ||
                !(await this.stores.fileVersion.hasEarlier(user.id))
            ) {
                return;
            }
            await this.stores.user.updateMetadata(user.id, {
                [KEPT_UNTIL]: Date.now() + PLAN_CHANGE_GRACE_MS,
            });
            await this.trimLater(user.id, PLAN_CHANGE_GRACE_MS);
        } catch (err) {
            const retryMs = PLAN_CHANGE_RETRIES_MS[attempt];
            if (retryMs === undefined) {
                console.error('[fs] versions not held for a plan change', err);
                return;
            }
            setTimeout(
                () => void this.#onPlanChanged(userUuid, attempt + 1),
                retryMs,
            ).unref();
        }
    }

    /**
     * Files recorded as having more than the account keeps. Done with each page
     * for the number as it is then, which may have gone up again.
     */
    async #trimAccount(ownerId: number, signal: AbortSignal): Promise<void> {
        let after = 0;
        let failed = 0;
        let keptBefore = Infinity;
        for (;;) {
            signal.throwIfAborted();
            const owners = await this.stores.user.getByIdsFromPrimary([
                ownerId,
            ]);
            const { keep, until } = await this.#keptFor(owners.get(ownerId));
            if (until !== undefined) {
                throw new PostponeTask(Math.max(until - Date.now(), 1));
            }
            if (keep === Infinity) return;
            // Gone down since: the files so far have to be looked at again.
            if (keep < keptBefore) after = 0;
            keptBefore = keep;

            const ids = await this.stores.fileVersion.filesWithMoreThan(
                keep,
                ownerId,
                { after, limit: TRIM_PAGE_SIZE },
            );
            if (ids.length === 0) break;
            after = ids.at(-1)!;
            const found = await this.stores.fsEntry.getEntriesByIds(ids);
            // As the primary has them: one can have moved to another account.
            const entries =
                await this.stores.fsEntry.getEntriesByUuidsFromPrimary(
                    [...found.values()].map(({ uuid }) => uuid),
                );
            const trimmed = await runWithConcurrencyLimitSettled(
                entries.filter(({ userId }) => userId === ownerId),
                TRIM_CONCURRENCY,
                (entry) => this.services.fileVersion.trim(entry, keep, signal),
            );
            for (const result of trimmed) {
                if (result.status === 'fulfilled') continue;
                failed++;
                console.warn('[fs] versions not deleted', result.reason);
            }
        }
        if (failed > 0) {
            throw new Error(`${failed} files still have too many versions`);
        }
    }
}
