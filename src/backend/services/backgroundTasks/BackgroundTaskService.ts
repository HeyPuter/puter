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

import { randomUUID } from 'node:crypto';
import { runApartFromRequest } from '../../core/context.js';
import { resolveJobsNamespace } from '../../util/jobsNamespace.js';
import { doublingBackoffMs } from '../../util/retryBackoff.js';
import type { JobRunContext } from '../jobs/JobScheduler.js';
import {
    JobLeaseLostError,
    asError,
    errorText,
    parseState,
    runOutcome,
} from '../jobs/jobRun.js';
import { PuterService } from '../types';

/** How often a node looks for tasks nobody is running. */
const TASK_SWEEP_MS = 60_000;
/** Each kind's sweep is its own scheduled job, named this plus the kind. */
const TASK_SWEEP_JOB_PREFIX = 'backgroundTasks.sweep.';
/** Tasks of one kind a node runs at a time; the rest wait in the table. */
const TASK_CONCURRENCY = 2;
const TASK_DEFAULT_LEASE_MS = 5 * 60_000;
const TASK_RETRY_BASE_MS = 2_000;
/** A task that keeps failing is still retried this often. */
const TASK_RETRY_MAX_MS = 24 * 60 * 60_000;
/**
 * How long one pass of a kind's sweep job claims new tasks; the job's next run
 * carries on. Under the job's cadence, and under the lease it runs on.
 */
const TASK_SWEEP_BUDGET_MS = 45_000;
/** How long one run works before it is stopped and the task queued again. */
const TASK_DEFAULT_RUN_BUDGET_MS = 10 * 60_000;
/** Failed attempts that raise `background_task_failing`. */
const TASK_FAILING_ALARM_AT = 5;
/** Pauses of `postponeRun`, and for how long it puts a task off in all. */
const TASK_POSTPONE_MIN_MS = 60_000;
const TASK_POSTPONE_MAX_MS = 60 * 60_000;
const TASK_POSTPONE_FOR_MS = 7 * 24 * 60 * 60_000;
const TASK_SHUTDOWN_WAIT_MS = 10_000;
const TASK_STATE_MAX_BYTES = 1024 * 1024;
/** Short enough that the kind's sweep job name fits a job name. */
const TASK_KIND_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const TASK_SUBJECT_PATTERN = /^[A-Za-z0-9._-]{1,191}$/;

/** A run stopped on purpose; its task is queued again, not failed. */
class TaskRunStopped extends Error {}

/**
 * Thrown by a run that can't do its work yet, or not on this node: the task
 * waits `delayMs` and runs again with what it saved. Doesn't count as failed.
 */
export class PostponeTask extends Error {
    constructor(readonly delayMs: number) {
        super(`postponed for ${delayMs} ms`);
    }
}

export interface PostponedState {
    /** When the task was first put off, until a run gets on with it. */
    putOffSince?: number;
}

/**
 * Has a run that can't go on here go on later with `state`, wherever it is
 * taken up then: after a minute, then twice as long each time in a row, up to
 * an hour. Returns a week after the first of them, for the task to end.
 */
export const postponeRun = async (
    ctx: JobRunContext,
    state: PostponedState,
    task: string,
    reason: unknown,
): Promise<void> => {
    const now = Date.now();
    const { putOffSince = now } = state;
    const waited = Math.max(0, now - putOffSince);
    if (waited >= TASK_POSTPONE_FOR_MS) {
        console.warn(`${task} given up`, reason);
        return;
    }
    console.warn(`${task} put off`, reason);
    await ctx.saveState({ ...state, putOffSince });
    throw new PostponeTask(
        Math.min(TASK_POSTPONE_MAX_MS, waited + TASK_POSTPONE_MIN_MS),
    );
};

export interface BackgroundTaskDefinition {
    /** How long a run holds the task between renewals. Default 5 min. */
    leaseMs?: number;
    /**
     * How long one run may work. Past it `ctx.signal` aborts and the task is
     * queued again behind the others, so long work is spread over many runs.
     * Default 10 min.
     */
    runBudgetMs?: number;
    /**
     * Do the work for `payload`, checking `ctx.signal` between batches. Runs
     * again from the start after a failure or an interruption, so every step
     * must tolerate having already happened. `ctx.state` is what an earlier
     * attempt saved.
     */
    run: (payload: unknown, ctx: JobRunContext) => Promise<void>;
}

interface RegisteredKind extends Required<BackgroundTaskDefinition> {
    /** Runs in this process, by subject; each resolves true if it held the task. */
    running: Map<string, Promise<boolean>>;
    /** The kind's sweep, while one is going. */
    sweeping: Promise<void> | null;
}

/**
 * Work a request hands off instead of doing itself: `invoke` queues a task for
 * a registered kind and returns. A task is retried until its handler succeeds,
 * across restarts, and runs on one node at a time. Each kind has its own
 * scheduled sweep and its own slots, so one kind's backlog never holds up
 * another's.
 *
 * Tasks start in this process. A deployment with a message queue replaces this
 * service and overrides `dispatch`.
 */
export class BackgroundTaskService extends PuterService {
    #kinds = new Map<string, RegisteredKind>();
    #aborts = new Set<AbortController>();
    #draining = false;
    #stopping = false;
    #namespace: string | null = null;

    get namespace(): string {
        return (this.#namespace ??= resolveJobsNamespace(this.config));
    }

    register(kind: string, definition: BackgroundTaskDefinition): void {
        if (!TASK_KIND_PATTERN.test(kind)) {
            throw new Error(`invalid background task kind: ${kind}`);
        }
        if (this.#kinds.has(kind)) {
            throw new Error(`background task already registered: ${kind}`);
        }
        const leaseMs = definition.leaseMs ?? TASK_DEFAULT_LEASE_MS;
        if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
            throw new Error(`background task ${kind}: invalid leaseMs`);
        }
        const runBudgetMs =
            definition.runBudgetMs ?? TASK_DEFAULT_RUN_BUDGET_MS;
        if (!Number.isSafeInteger(runBudgetMs) || runBudgetMs <= 0) {
            throw new Error(`background task ${kind}: invalid runBudgetMs`);
        }
        this.#kinds.set(kind, {
            leaseMs,
            runBudgetMs,
            run: definition.run,
            running: new Map(),
            sweeping: null,
        });
        // One job per kind, so each kind is swept on its own schedule.
        this.services.jobs.register(`${TASK_SWEEP_JOB_PREFIX}${kind}`, {
            every: TASK_SWEEP_MS,
            scope: 'fleet',
            nearPrimary: true,
            // One bounded pass per run; tasks still going when it ends hold
            // their own leases.
            run: ({ signal }) => this.sweep(kind, { signal }),
        });
    }

    /** Whether this process can queue `kind`. */
    isRegistered(kind: string): boolean {
        return this.#kinds.has(kind);
    }

    /** Start nothing new while draining; running tasks carry on until prepare. */
    override onServerDrainStart(): void {
        this.#draining = true;
    }

    override onServerPrepareShutdown(): void {
        this.#draining = true;
        this.#stopping = true;
        for (const controller of this.#aborts) {
            controller.abort(new JobLeaseLostError('server shutting down'));
        }
    }

    /**
     * Give aborted runs a moment to release their tasks before the database
     * closes.
     */
    override async onServerShutdown(): Promise<void> {
        const running = [...this.#kinds.values()].flatMap((kind) => [
            ...kind.running.values(),
        ]);
        if (running.length === 0) return;
        let wait: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
            Promise.allSettled(running),
            new Promise((resolve) => {
                wait = setTimeout(resolve, TASK_SHUTDOWN_WAIT_MS);
            }),
        ]);
        clearTimeout(wait);
    }

    /**
     * Queue `kind` for `subject` and return once it is stored. Queuing the same
     * pair again while it waits or runs keeps the first payload. With `delayMs`
     * the task waits that long before it may start; queuing a task that is
     * still waiting for its first run moves it up to the new time. One put off
     * by its run waits as planned, unless `wake` says that it can go on now.
     */
    async invoke(
        kind: string,
        subject: string,
        payload: unknown,
        {
            delayMs = 0,
            wake = false,
        }: { delayMs?: number; wake?: boolean } = {},
    ): Promise<void> {
        if (!this.#kinds.has(kind)) {
            throw new Error(`background task not registered: ${kind}`);
        }
        if (!TASK_SUBJECT_PATTERN.test(subject)) {
            throw new Error(`invalid background task subject: ${subject}`);
        }
        await this.stores.backgroundTask.enqueue(
            this.namespace,
            kind,
            subject,
            JSON.stringify(payload ?? null),
            { delayMs, wake },
        );
        if (delayMs > 0) return;
        // A node that polls for no jobs starts no tasks either.
        if (this.config.jobs?.enabled === false) return;
        this.dispatch(kind, subject);
    }

    /** Drop a queued task whose work is done. One being run carries on. */
    async cancel(kind: string, subject: string): Promise<void> {
        await this.stores.backgroundTask.cancel(this.namespace, kind, subject);
    }

    /**
     * Get a queued task running somewhere. Here: in this process, if it has
     * room for another of its kind; otherwise the kind's sweep job finds it.
     */
    protected dispatch(kind: string, subject: string): void {
        this.#start(kind, subject);
    }

    /**
     * One pass over the due tasks of `kind`, or of every kind registered here:
     * runs them a few of each kind at a time until none is left to claim,
     * `signal` aborts, or `budgetMs` is up. A pass that ran out leaves the rest
     * queued, and tasks it started may still be running when it resolves.
     */
    async sweep(
        kind?: string,
        options: { signal?: AbortSignal; budgetMs?: number } = {},
    ): Promise<void> {
        const kinds = kind === undefined ? [...this.#kinds.keys()] : [kind];
        await Promise.all(
            kinds.map((name) => {
                const registered = this.#kinds.get(name);
                if (!registered) return undefined;
                // Cleared after the pass settles, never during the call: a
                // pass that ends at once would otherwise stay as the one going.
                registered.sweeping ??= this.#sweep(
                    name,
                    registered,
                    options,
                ).finally(() => {
                    registered.sweeping = null;
                });
                return registered.sweeping;
            }),
        );
    }

    async #sweep(
        kind: string,
        registered: RegisteredKind,
        {
            signal,
            budgetMs = TASK_SWEEP_BUDGET_MS,
        }: { signal?: AbortSignal; budgetMs?: number },
    ): Promise<void> {
        const { running } = registered;
        const deadline = Date.now() + budgetMs;
        const over = () =>
            this.#draining ||
            signal?.aborted === true ||
            Date.now() >= deadline;
        // Tasks this pass could not take: held elsewhere, whatever the
        // replica still says.
        const passed = new Set<string>();
        try {
            for (;;) {
                if (over()) return;
                const free = TASK_CONCURRENCY - running.size;
                const due = await this.stores.backgroundTask.listDue(
                    this.namespace,
                    [kind],
                    // Rows running here or passed over may still read as due.
                    free > 0 ? free + running.size + passed.size : 0,
                );
                for (const task of due) {
                    if (passed.has(task.subject)) continue;
                    const run = this.#start(kind, task.subject);
                    void run?.then((held) => {
                        if (!held) passed.add(task.subject);
                    });
                }
                if (running.size === 0) return;
                // Until a slot frees up, or the pass is over.
                await this.#firstOf([...running.values()], deadline, signal);
            }
        } catch (err) {
            console.error(`[background-tasks] ${kind} sweep failed`, err);
        }
    }

    /**
     * Resolves when one of `runs` settles, `deadline` passes or `signal`
     * aborts.
     */
    async #firstOf(
        runs: Promise<unknown>[],
        deadline: number,
        signal?: AbortSignal,
    ): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onAbort: (() => void) | undefined;
        try {
            await Promise.race([
                ...runs,
                new Promise<void>((resolve) => {
                    timer = setTimeout(
                        resolve,
                        Math.max(0, deadline - Date.now()),
                    );
                    timer.unref?.();
                    onAbort = () => resolve();
                    signal?.addEventListener('abort', onAbort, { once: true });
                }),
            ]);
        } finally {
            clearTimeout(timer);
            if (onAbort) signal?.removeEventListener('abort', onAbort);
        }
    }

    /**
     * Start a run here unless the kind's slots are full or it already runs. The
     * run resolves true if it held the task.
     */
    #start(kind: string, subject: string): Promise<boolean> | null {
        const running = this.#kinds.get(kind)?.running;
        if (!running || this.#draining) return null;
        if (running.size >= TASK_CONCURRENCY || running.has(subject)) {
            return null;
        }
        const free = () => {
            if (running.get(subject) === run) running.delete(subject);
        };
        const run: Promise<boolean> = (async () => {
            try {
                // A run that never returns gives its slot back with its lease.
                return await runApartFromRequest(() =>
                    this.#run(kind, subject, free),
                );
            } catch (err) {
                console.error(
                    `[background-tasks] ${kind}:${subject} errored`,
                    err,
                );
                return false;
            } finally {
                free();
            }
        })();
        running.set(subject, run);
        return run;
    }

    /**
     * One attempt at the task. False if this node could not take it. `onStuck`
     * is called if the run was told to stop and its lease ran out before it
     * did.
     */
    async #run(
        kind: string,
        subject: string,
        onStuck: () => void,
    ): Promise<boolean> {
        const definition = this.#kinds.get(kind);
        if (!definition) return false;
        const store = this.stores.backgroundTask;
        const at = [this.namespace, kind, subject] as const;
        const token = randomUUID();
        const { leaseMs, runBudgetMs } = definition;
        const claimed = await store.claim(...at, {
            token,
            owner: this.#owner(),
            leaseMs,
        });
        if (!claimed) return false;

        const controller = new AbortController();
        const { signal } = controller;
        const lose = (reason: string, cause?: unknown) => {
            if (signal.aborted) return;
            controller.abort(new JobLeaseLostError(reason, { cause }));
        };
        this.#aborts.add(controller);
        const renewal = setInterval(() => {
            store.renew(...at, token, leaseMs).then(
                (renewed) => renewed || lose('lease lost'),
                (err) => lose('lease renewal failed', err),
            );
        }, leaseMs / 3);
        renewal.unref?.();
        const budget = setTimeout(() => {
            if (signal.aborted) return;
            controller.abort(new TaskRunStopped('run budget spent'));
        }, runBudgetMs);
        budget.unref?.();
        // A stopped run keeps no lease: if it never returns, the task and
        // this slot are free again once the lease it has runs out.
        let stuck: ReturnType<typeof setTimeout> | undefined;
        signal.addEventListener(
            'abort',
            () => {
                clearInterval(renewal);
                stuck = setTimeout(() => {
                    console.error(
                        `[background-tasks] ${kind}:${subject} did not stop when told to; its lease has run out`,
                    );
                    onStuck();
                }, leaseMs);
                stuck.unref?.();
            },
            { once: true },
        );
        if (this.#stopping) lose('server shutting down');

        let attempts = 0;
        let error: unknown = null;
        try {
            const row = await store.readClaimed(...at, token);
            if (!row) lose('lease lost');
            signal.throwIfAborted();
            if (!row) return true;
            attempts = row.attempts;
            await definition.run(parseState(row.payload), {
                signal,
                state: parseState(row.state),
                saveState: async (state) => {
                    const json = JSON.stringify(state ?? null);
                    if (Buffer.byteLength(json) > TASK_STATE_MAX_BYTES) {
                        throw new Error(
                            `background task state is over ${TASK_STATE_MAX_BYTES} bytes`,
                        );
                    }
                    if (!(await store.saveState(...at, token, json))) {
                        lose('lease lost');
                        signal.throwIfAborted();
                    }
                },
            });
        } catch (err) {
            error = err ?? new Error('background task failed');
        } finally {
            clearInterval(renewal);
            clearTimeout(budget);
            clearTimeout(stuck);
            this.#aborts.delete(controller);
        }

        const outcome = runOutcome(signal, error);
        if (outcome === 'success') {
            await store.complete(...at, token);
        } else if (outcome === 'interrupted') {
            await store.release(...at, token, { delayMs: 0, error: null });
        } else if (error instanceof PostponeTask) {
            const { delayMs } = error;
            await store.release(...at, token, {
                delayMs,
                error: null,
                postponed: true,
            });
        } else {
            attempts += 1;
            await store.release(...at, token, {
                delayMs: doublingBackoffMs(attempts, {
                    baseMs: TASK_RETRY_BASE_MS,
                    maxMs: TASK_RETRY_MAX_MS,
                }),
                error: errorText(error),
            });
            this.#reportFailure(kind, subject, attempts, error);
        }
        return true;
    }

    #owner(): string {
        const region = this.services.broadcast.regionId;
        const server = this.config.serverId ?? 'local';
        return `${region}:${server}:${process.pid}`.slice(0, 128);
    }

    #reportFailure(
        kind: string,
        subject: string,
        attempts: number,
        error: unknown,
    ): void {
        console.error(
            `[background-tasks] ${kind}:${subject} failed (attempt ${attempts})`,
            error,
        );
        if (attempts < TASK_FAILING_ALARM_AT) return;
        this.clients.alarm.create(
            `background_task_failing:${this.namespace}:${kind}`,
            `Background task ${kind} keeps failing`,
            {
                namespace: this.namespace,
                kind,
                subject,
                attempts,
                error: asError(error),
            },
            'info',
            { channel: 'platform' },
        );
    }
}
