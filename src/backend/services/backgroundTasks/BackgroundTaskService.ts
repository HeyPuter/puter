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
const TASK_RETRY_MAX_MS = 60 * 60_000;
/** Failed attempts that raise `background_task_failing`. */
const TASK_FAILING_ALARM_AT = 5;
const TASK_SHUTDOWN_WAIT_MS = 10_000;
const TASK_STATE_MAX_BYTES = 1024 * 1024;
/** Short enough that the kind's sweep job name fits a job name. */
const TASK_KIND_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const TASK_SUBJECT_PATTERN = /^[A-Za-z0-9._-]{1,191}$/;

export interface BackgroundTaskDefinition {
    /** How long a run holds the task between renewals. Default 5 min. */
    leaseMs?: number;
    /**
     * Do the work for `payload`. Runs again from the start after a failure or
     * an interruption, so every step must tolerate having already happened.
     * `ctx.state` is what an earlier attempt saved.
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
        this.#kinds.set(kind, {
            leaseMs,
            run: definition.run,
            running: new Map(),
            sweeping: null,
        });
        // One job per kind, so each kind is swept on its own schedule.
        this.services.jobs.register(`${TASK_SWEEP_JOB_PREFIX}${kind}`, {
            every: TASK_SWEEP_MS,
            scope: 'fleet',
            nearPrimary: true,
            // Not awaited: tasks hold their own leases and outlast this job's.
            run: async () => {
                void this.sweep(kind);
            },
        });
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
     * pair again while it waits or runs is a no-op, payload included.
     */
    async invoke(
        kind: string,
        subject: string,
        payload: unknown,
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
        );
        // A node that polls for no jobs starts no tasks either.
        if (this.config.jobs?.enabled === false) return;
        this.dispatch(kind, subject);
    }

    /**
     * Get a queued task running somewhere. Here: in this process, if it has
     * room for another of its kind.
     */
    protected dispatch(kind: string, subject: string): void {
        if (this.#draining) return;
        this.#start(kind, subject);
        void this.sweep(kind);
    }

    /**
     * Run the due tasks of `kind`, or of every kind registered here, a few of
     * each kind at a time, until none is left to claim. Resolves once the runs
     * have finished.
     */
    async sweep(kind?: string): Promise<void> {
        const kinds = kind === undefined ? [...this.#kinds.keys()] : [kind];
        await Promise.all(
            kinds.map((name) => {
                const registered = this.#kinds.get(name);
                if (!registered) return undefined;
                return (registered.sweeping ??= this.#sweep(name, registered));
            }),
        );
    }

    async #sweep(kind: string, registered: RegisteredKind): Promise<void> {
        const { running } = registered;
        try {
            for (;;) {
                if (this.#draining) return;
                const free = TASK_CONCURRENCY - running.size;
                const due = await this.stores.backgroundTask.listDue(
                    this.namespace,
                    [kind],
                    // Rows running here may still read as due on the replica.
                    free > 0 ? free + running.size : 0,
                );
                for (const task of due) this.#start(kind, task.subject);
                if (running.size === 0) return;
                const held = await Promise.all(running.values());
                // Nothing claimed: the rest is held elsewhere or not due yet.
                if (!held.some(Boolean)) return;
            }
        } catch (err) {
            console.error(`[background-tasks] ${kind} sweep failed`, err);
        } finally {
            registered.sweeping = null;
        }
    }

    /** Start a run here unless the kind's slots are full or it already runs. */
    #start(kind: string, subject: string): void {
        const running = this.#kinds.get(kind)?.running;
        if (!running || this.#draining) return;
        if (running.size >= TASK_CONCURRENCY || running.has(subject)) return;
        const run = (async () => {
            try {
                return await this.#run(kind, subject);
            } catch (err) {
                console.error(
                    `[background-tasks] ${kind}:${subject} errored`,
                    err,
                );
                return false;
            } finally {
                running.delete(subject);
            }
        })();
        running.set(subject, run);
    }

    /** One attempt at the task. False if this node could not take it. */
    async #run(kind: string, subject: string): Promise<boolean> {
        const definition = this.#kinds.get(kind);
        if (!definition) return false;
        const store = this.stores.backgroundTask;
        const at = [this.namespace, kind, subject] as const;
        const token = randomUUID();
        const { leaseMs } = definition;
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
        if (this.#stopping) lose('server shutting down');
        const renewal = setInterval(() => {
            store.renew(...at, token, leaseMs).then(
                (renewed) => renewed || lose('lease lost'),
                (err) => lose('lease renewal failed', err),
            );
        }, leaseMs / 3);
        renewal.unref?.();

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
            this.#aborts.delete(controller);
        }

        const outcome = runOutcome(signal, error);
        if (outcome === 'success') {
            await store.complete(...at, token);
        } else if (outcome === 'interrupted') {
            await store.release(...at, token, { delayMs: 0, error: null });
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
            { dedup: true, channel: 'platform' },
        );
    }
}
