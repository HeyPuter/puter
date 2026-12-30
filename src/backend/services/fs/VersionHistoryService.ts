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
import { runWithConcurrencyLimitSettled } from '../../util/concurrency.js';
import { fileLibraryFor, fileLibrarySwitches } from '../../util/fileLibrary.js';
import { PostponeTask } from '../backgroundTasks/BackgroundTaskService.js';
import { isFreeSubscription } from '../metering/consts.js';
import { PuterService } from '../types.js';

/** Account settings, in the user's `metadata`. */
const KEPT = 'versionsKept';
const KEPT_UNTIL = 'versionsKeptUntil';
/** `KEPT` for every version. */
const ALL = -1;

/** Earlier versions a paid plan keeps unless another number is chosen. */
const PAID_DEFAULT = 2;
/** The most a free plan keeps. It keeps none unless they are chosen. */
export const FREE_MAX_KEPT = 2;
/** The highest number that can be chosen, other than all. */
const MAX_NUMBER = 1000;

/**
 * How long nothing is deleted after a plan change, for a plan that ends by
 * mistake or to take a copy of what the next one doesn't keep.
 */
export const PLAN_CHANGE_GRACE_MS = 30 * 24 * 60 * 60_000;
/** When to ask again for a plan that could not be looked up. */
const UNKNOWN_PLAN_WAIT_MS = 60 * 60_000;

export const TRIM_TASK = 'fs.trim-versions';
/** Files the clean-up of an account reads, and works on, at a time. */
const TRIM_PAGE_SIZE = 200;
const TRIM_CONCURRENCY = 4;

export interface VersionHistorySettings {
    /** Earlier versions kept of each file: 0 for none, null for all. */
    keep: number | null;
    /** The most the plan keeps, null without a maximum. */
    maxKeep: number | null;
    /** Epoch seconds. Until then, more are kept than `keep` says. */
    keptUntil?: number;
}

interface Kept {
    keep: number;
    /** Set while more is kept than that: when it ends, in epoch ms. */
    until?: number;
}

/**
 * How many earlier versions of its files each account keeps: what it chose, as
 * far as its plan goes. `FileVersionService` keeps to it with every write, and
 * a task does for the files of an account whose number went down.
 */
export class VersionHistoryService extends PuterService {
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
                // The node it happened on sees to it.
                if (meta?.from_outside || !data?.userUuid) return;
                void this.#onPlanChanged(data.userUuid);
            },
        );
    }

    /**
     * The number for each of these accounts, Infinity for all. That is also the
     * answer for one without versions, and while an account's plan isn't
     * certain, as nothing brings back a deleted version.
     */
    async keptBy(ownerIds: number[]): Promise<Map<number, number>> {
        const ids = [...new Set(ownerIds)];
        const owners = await this.stores.user.getByIds(ids);
        return new Map(
            await Promise.all(
                ids.map(async (id) => {
                    const { keep, until } = await this.#keptFor(owners.get(id));
                    return [id, until === undefined ? keep : Infinity] as const;
                }),
            ),
        );
    }

    async getSettings(userId: number): Promise<VersionHistorySettings> {
        const user = await this.#requireUser(userId);
        const { max, provisional } = await this.#planOf(user);
        const { keep, until } = await this.#keptFor(user);
        return {
            keep: numberOrNull(keep),
            maxKeep: numberOrNull(max),
            ...(until !== undefined && !provisional
                ? { keptUntil: Math.ceil(until / 1000) }
                : {}),
        };
    }

    /**
     * Sets how many are kept from now on, null for all. Those beyond it are
     * deleted for good, soon after.
     */
    async setKept(
        userId: number,
        keep: number | null,
    ): Promise<VersionHistorySettings> {
        if (
            keep !== null &&
            !(Number.isInteger(keep) && keep >= 0 && keep <= MAX_NUMBER)
        ) {
            throw new HttpError(
                400,
                `\`keep\` must be a whole number from 0 to ${MAX_NUMBER}, or null`,
                { legacyCode: 'bad_request' },
            );
        }
        const { max } = await this.#planOf(await this.#requireUser(userId));
        if ((keep ?? Infinity) > max) {
            throw new HttpError(
                402,
                `Your plan keeps up to ${max} earlier versions of a file`,
                {
                    legacyCode: 'subscription_required',
                    fields: { maxKeep: max },
                },
            );
        }
        await this.stores.user.updateMetadata(userId, { [KEPT]: keep ?? ALL });
        if (keep !== null) await this.trimLater(userId);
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
        const { policy, provisional } =
            await this.services.metering.getActorSubscriptionStatus(
                makeActor({ user }),
            );
        return isFreeSubscription(policy.id)
            ? { byDefault: 0, max: FREE_MAX_KEPT, provisional }
            : { byDefault: PAID_DEFAULT, max: Infinity, provisional: false };
    }

    async #keptFor(user: UserRow | undefined): Promise<Kept> {
        if (!user || !fileLibraryFor(this.config, user.id).versions) {
            return { keep: Infinity };
        }
        const value = user.metadata?.[KEPT];
        const chosen =
            typeof value !== 'number'
                ? undefined
                : value === ALL
                  ? Infinity
                  : value;
        // Within every plan.
        if (chosen !== undefined && chosen <= FREE_MAX_KEPT) {
            return { keep: chosen };
        }
        const { byDefault, max, provisional } = await this.#planOf(user);
        const keep = Math.min(chosen ?? byDefault, max);
        if (max === Infinity) return { keep };
        const now = Date.now();
        const graceEnds = Number(user.metadata?.[KEPT_UNTIL] ?? 0);
        if (graceEnds > now) return { keep, until: graceEnds };
        return provisional
            ? { keep, until: now + UNKNOWN_PLAN_WAIT_MS }
            : { keep };
    }

    /**
     * Whatever the change was: how much the account keeps now is looked up once
     * the time is over.
     */
    async #onPlanChanged(userUuid: string): Promise<void> {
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
            console.error('[fs] versions not held for a plan change', err);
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
            const entries = await this.stores.fsEntry.getEntriesByIds(ids);
            const trimmed = await runWithConcurrencyLimitSettled(
                [...entries.values()].filter(
                    ({ userId }) => userId === ownerId,
                ),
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

const numberOrNull = (count: number): number | null =>
    count === Infinity ? null : count;
