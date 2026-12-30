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
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Context, runWithContext } from '../../core/context.js';
import { PuterServer } from '../../server.js';
import { setupTestServer } from '../../testUtil.js';
import type { JobRunContext } from '../jobs/JobScheduler.js';
import {
    type BackgroundTaskService,
    PostponeTask,
    postponeRun,
    type PostponedState,
} from './BackgroundTaskService.js';
import { databaseNow, passTaskTime } from './backgroundTasksTestUtil.js';

// The test server polls for no jobs, so `invoke` only queues and each test
// runs the queue itself with `sweep`.
describe('BackgroundTaskService', () => {
    let server: PuterServer;
    let tasks: BackgroundTaskService;

    beforeAll(async () => {
        server = await setupTestServer();
        tasks = server.services.backgroundTasks;
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    type Run = (payload: unknown, ctx: JobRunContext) => Promise<void>;
    const registerKind = (
        run: Run,
        options: { leaseMs?: number; runBudgetMs?: number } = {},
    ) => {
        const kind = `test.${randomUUID()}`;
        tasks.register(kind, { run, ...options });
        return kind;
    };
    const rowOf = async (kind: string, subject: string) =>
        (
            await server.clients.db.pread(
                'SELECT * FROM `background_tasks` WHERE `kind` = ? AND `subject` = ?',
                [kind, subject],
            )
        )[0];
    /** Skip a failed task's wait. */
    const makeDue = (kind: string) =>
        server.clients.db.write(
            'UPDATE `background_tasks` SET `next_attempt_at` = 0 WHERE `kind` = ?',
            [kind],
        );
    const quietErrors = () =>
        vi.spyOn(console, 'error').mockImplementation(() => {});

    it('runs a queued task with its payload and drops it when done', async () => {
        const seen: unknown[] = [];
        const kind = registerKind(async (payload) => {
            seen.push(payload);
        });

        await tasks.invoke(kind, 'a', { userId: 7 });
        expect(seen).toEqual([]);
        await tasks.sweep();

        expect(seen).toEqual([{ userId: 7 }]);
        expect(await rowOf(kind, 'a')).toBeUndefined();
    });

    it('runs a task apart from the request that starts it', async () => {
        const seen: unknown[] = [];
        const kind = registerKind(async () => {
            seen.push(Context.get('req'), Context.get('requestId'));
        });

        await tasks.invoke(kind, 'a', null);
        await runWithContext({ req: {} as never, requestId: 'r' }, () =>
            tasks.sweep(kind),
        );

        expect(seen).toEqual([undefined, 'r']);
    });

    it('runs a task invoked twice once', async () => {
        let runs = 0;
        const kind = registerKind(async () => {
            runs += 1;
        });

        await tasks.invoke(kind, 'a', null);
        await tasks.invoke(kind, 'a', null);
        await tasks.sweep();
        await tasks.sweep();

        expect(runs).toBe(1);
    });

    it('refuses a kind nobody registered and a subject it cannot key', async () => {
        const kind = registerKind(async () => {});

        await expect(tasks.invoke('test.unknown', 'a', null)).rejects.toThrow(
            'not registered',
        );
        await expect(tasks.invoke(kind, 'a b', null)).rejects.toThrow(
            'invalid background task subject',
        );
    });

    it('keeps a failed task, waits out its backoff, then retries it', async () => {
        let runs = 0;
        const kind = registerKind(async () => {
            runs += 1;
            if (runs === 1) throw new Error('storage down');
        });
        const errors = quietErrors();

        await tasks.invoke(kind, 'a', null);
        await tasks.sweep();
        expect(await rowOf(kind, 'a')).toMatchObject({
            attempts: 1,
            last_error: 'storage down',
            lease_token: null,
        });

        // Not due yet.
        await tasks.sweep();
        expect(runs).toBe(1);

        await makeDue(kind);
        await tasks.sweep();
        errors.mockRestore();
        expect(runs).toBe(2);
        expect(await rowOf(kind, 'a')).toBeUndefined();
    });

    it('hands the state one attempt saved to the next', async () => {
        const states: unknown[] = [];
        const kind = registerKind(async (_payload, ctx) => {
            states.push(ctx.state);
            if (ctx.state === null) {
                await ctx.saveState({ rowDeleted: true });
                throw new Error('stopped short');
            }
        });
        const errors = quietErrors();

        await tasks.invoke(kind, 'a', null);
        await tasks.sweep();
        await makeDue(kind);
        await tasks.sweep();
        errors.mockRestore();

        expect(states).toEqual([null, { rowDeleted: true }]);
    });

    it('runs a task again later when its run postpones it', async () => {
        const errors = quietErrors();
        const seen: unknown[] = [];
        const kind = registerKind(async (_payload, ctx) => {
            seen.push(ctx.state);
            if (seen.length > 1) return;
            await ctx.saveState({ step: 1 });
            throw new PostponeTask(60_000);
        });
        await tasks.invoke(kind, 'a', null);
        const before = await databaseNow(server);
        await tasks.sweep();
        await tasks.sweep();
        const row = await rowOf(kind, 'a');
        expect(row).toMatchObject({
            attempts: 0,
            last_error: 'postponed',
            lease_token: null,
        });
        expect(Number(row!.next_attempt_at)).toBeGreaterThan(before + 50_000);
        expect(errors).not.toHaveBeenCalled();
        errors.mockRestore();

        await makeDue(kind);
        await tasks.sweep();
        expect(seen).toEqual([null, { step: 1 }]);
        expect(await rowOf(kind, 'a')).toBeUndefined();
    });

    it('puts a task off for a week, however often it is queued meanwhile', async () => {
        const warnings = vi.spyOn(console, 'warn').mockReturnValue();
        let runs = 0;
        const kind = registerKind(async (_payload, ctx) => {
            runs += 1;
            const state = (ctx.state ?? {}) as PostponedState;
            await postponeRun(ctx, state, 'test', 'storage down');
        });
        const pass = async (ms: number) => {
            await passTaskTime(server, { kind, ms });
            await tasks.sweep(kind);
        };
        for (let minute = 0; minute < 60; minute++) {
            await tasks.invoke(kind, 'a', null, { delayMs: 60_000 });
            await pass(60_000);
        }
        expect(runs).toBeLessThan(8);

        runs = 0;
        await tasks.invoke(kind, 'a', null, { wake: true });
        await tasks.sweep(kind);
        expect(runs).toBe(1);
        await pass(6 * 24 * 60 * 60_000);
        expect(runs).toBe(2);
        const { next_attempt_at: dueAt } = (await rowOf(kind, 'a'))!;
        const waitMs = Number(dueAt) - (await databaseNow(server));
        expect(waitMs).toBeGreaterThan(55 * 60_000);
        expect(waitMs).toBeLessThanOrEqual(60 * 60_000);
        await pass(24 * 60 * 60_000);
        expect(runs).toBe(3);
        expect(await rowOf(kind, 'a')).toBeUndefined();
        warnings.mockRestore();
    });

    it('alarms on a task that keeps failing and still retries it', async () => {
        const kind = registerKind(async () => {
            throw new Error('still down');
        });
        const errors = quietErrors();
        const alarm = vi
            .spyOn(server.clients.alarm, 'create')
            .mockImplementation(() => undefined as never);

        await tasks.invoke(kind, 'a', null);
        for (let attempt = 1; attempt <= 5; attempt++) {
            await makeDue(kind);
            await tasks.sweep();
            expect(alarm.mock.calls.length).toBe(attempt < 5 ? 0 : 1);
        }
        const [id, , fields] = alarm.mock.calls[0]!;
        alarm.mockRestore();
        errors.mockRestore();

        expect(id).toBe(`background_task_failing:${tasks.namespace}:${kind}`);
        expect(fields).toMatchObject({ kind, subject: 'a', attempts: 5 });
        expect(await rowOf(kind, 'a')).toMatchObject({ attempts: 5 });
    });

    it('runs at most two tasks at a time and still gets through them all', async () => {
        let running = 0;
        let peak = 0;
        const done: string[] = [];
        const kind = registerKind(async (payload) => {
            running += 1;
            peak = Math.max(peak, running);
            await new Promise((resolve) => setTimeout(resolve, 20));
            running -= 1;
            done.push(payload as string);
        });

        for (const subject of ['a', 'b', 'c', 'd', 'e']) {
            await tasks.invoke(kind, subject, subject);
        }
        await tasks.sweep();

        expect(peak).toBe(2);
        expect(done.sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    });

    it('registers a scheduled sweep job for each kind, which sweeps only that kind', async () => {
        const register = vi.spyOn(server.services.jobs, 'register');
        const ran: string[] = [];
        const first = registerKind(async () => {
            ran.push('first');
        });
        const second = registerKind(async () => {
            ran.push('second');
        });
        const jobs = new Map(register.mock.calls);
        register.mockRestore();

        expect([...jobs.keys()]).toEqual([
            `backgroundTasks.sweep.${first}`,
            `backgroundTasks.sweep.${second}`,
        ]);
        expect(jobs.get(`backgroundTasks.sweep.${first}`)).toMatchObject({
            every: 60_000,
            scope: 'fleet',
            nearPrimary: true,
        });

        await tasks.invoke(first, 'a', null);
        await tasks.invoke(second, 'a', null);
        // The job's run is one pass over its kind.
        await jobs.get(`backgroundTasks.sweep.${first}`)!.run({
            signal: new AbortController().signal,
            state: null,
            saveState: async () => {},
        });

        expect(ran).toEqual(['first']);
        expect(await rowOf(second, 'a')).toMatchObject({ attempts: 0 });
        await tasks.sweep(second);
        expect(ran).toEqual(['first', 'second']);
    });

    it('keeps running one kind while another kind fills its own slots', async () => {
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        let slowRunning = 0;
        const slow = registerKind(async () => {
            slowRunning += 1;
            await held;
        });
        const quick: string[] = [];
        const fast = registerKind(async (payload) => {
            quick.push(payload as string);
        });
        for (const subject of ['a', 'b', 'c']) {
            await tasks.invoke(slow, subject, subject);
        }
        await tasks.invoke(fast, 'a', 'a');

        const slowSweep = tasks.sweep(slow);
        await vi.waitFor(() => expect(slowRunning).toBe(2));
        await tasks.sweep(fast);

        expect(quick).toEqual(['a']);
        release();
        await slowSweep;
        expect(slowRunning).toBe(3);
    });

    it('claims nothing more once the sweep job is told to stop', async () => {
        const stop = new AbortController();
        const ran: string[] = [];
        const kind = registerKind(async (payload) => {
            ran.push(payload as string);
            stop.abort();
        });
        for (const subject of ['a', 'b', 'c', 'd']) {
            await tasks.invoke(kind, subject, subject);
        }

        await tasks.sweep(kind, { signal: stop.signal });

        // The two it had started; the rest wait for the job's next run.
        expect(ran).toHaveLength(2);
        await tasks.sweep(kind, { signal: AbortSignal.abort() });
        expect(ran).toHaveLength(2);
        await tasks.sweep(kind);
        expect(ran.sort()).toEqual(['a', 'b', 'c', 'd']);
    });

    it('ends a pass when its time is up and carries on in the next one', async () => {
        const done: string[] = [];
        const kind = registerKind(async (payload) => {
            await new Promise((resolve) => setTimeout(resolve, 40));
            done.push(payload as string);
        });
        const subjects = ['a', 'b', 'c', 'd', 'e', 'f'];
        for (const subject of subjects) {
            await tasks.invoke(kind, subject, subject);
        }

        await tasks.sweep(kind, { budgetMs: 60 });
        const left = await server.clients.db.pread(
            'SELECT `subject` FROM `background_tasks` WHERE `kind` = ?',
            [kind],
        );
        expect(left.length).toBeGreaterThan(0);
        expect(left.length).toBeLessThan(subjects.length);

        await tasks.sweep(kind);
        expect(done.sort()).toEqual(subjects);
    });

    it('stops a run that used up its time and queues the task again, unfailed', async () => {
        const attemptsSeen: number[] = [];
        const kind: string = registerKind(
            async (_payload, ctx) => {
                attemptsSeen.push(Number((await rowOf(kind, 'a'))?.attempts));
                if (attemptsSeen.length > 1) return;
                // Work that checks its signal between batches.
                await new Promise((resolve) =>
                    ctx.signal.addEventListener('abort', resolve),
                );
                ctx.signal.throwIfAborted();
            },
            { runBudgetMs: 30 },
        );
        const errors = quietErrors();

        await tasks.invoke(kind, 'a', null);
        await tasks.sweep(kind);

        // Ran twice in one pass, and the stop was not counted as a failure.
        expect(attemptsSeen).toEqual([0, 0]);
        expect(errors).not.toHaveBeenCalled();
        errors.mockRestore();
        expect(await rowOf(kind, 'a')).toBeUndefined();
    });

    it('gives up the task and the slot of a run that ignores its stop', async () => {
        let calls = 0;
        const stop = new AbortController();
        const kind = registerKind(
            async (_payload, ctx) => {
                calls += 1;
                if (calls === 1) {
                    ctx.signal.addEventListener('abort', () => stop.abort(), {
                        once: true,
                    });
                    await new Promise(() => {});
                }
            },
            { runBudgetMs: 20, leaseMs: 60 },
        );
        const errors = quietErrors();

        try {
            await tasks.invoke(kind, 'a', null);
            await tasks.sweep(kind, { signal: stop.signal });
            expect(calls).toBe(1);
            await vi.waitFor(() =>
                expect(errors).toHaveBeenCalledWith(
                    expect.stringContaining('did not stop when told to'),
                ),
            );
            await vi.waitFor(async () =>
                expect(
                    await server.stores.backgroundTask.listDue(
                        tasks.namespace,
                        [kind],
                        1,
                    ),
                ).toEqual([{ kind, subject: 'a' }]),
            );

            await tasks.sweep(kind);
            expect(calls).toBe(2);
            expect(await rowOf(kind, 'a')).toBeUndefined();
        } finally {
            errors.mockRestore();
        }
    });

    it('starts only the invoked task on a node that runs jobs, and leaves the queue to the sweep', async () => {
        const config = (
            tasks as unknown as { config: { jobs?: { enabled?: boolean } } }
        ).config;
        const saved = config.jobs;
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        const started: string[] = [];
        const kind = registerKind(async (payload) => {
            started.push(payload as string);
            await held;
        });
        config.jobs = { ...saved, enabled: true };
        try {
            for (const subject of ['a', 'b', 'c']) {
                await tasks.invoke(kind, subject, subject);
            }
            await vi.waitFor(() => expect(started).toHaveLength(2));
        } finally {
            config.jobs = saved;
        }
        release();
        await vi.waitFor(async () =>
            expect(await rowOf(kind, 'a')).toBeUndefined(),
        );

        // No slot was free for the third, and nothing drains on its own.
        expect(started.sort()).toEqual(['a', 'b']);
        expect(await rowOf(kind, 'c')).toMatchObject({ attempts: 0 });
        await tasks.sweep(kind);
        expect(started).toHaveLength(3);
    });

    it('holds a delayed task until it is invoked again', async () => {
        let runs = 0;
        const kind = registerKind(async () => {
            runs += 1;
        });

        await tasks.invoke(kind, 'a', null, { delayMs: 60_000 });
        await tasks.sweep(kind);
        expect(runs).toBe(0);

        await tasks.invoke(kind, 'a', null);
        await tasks.sweep(kind);
        expect(runs).toBe(1);
    });

    it('does not let a repeat invoke skip a failed task’s backoff', async () => {
        let runs = 0;
        const kind = registerKind(async () => {
            runs += 1;
            throw new Error('still down');
        });
        const errors = quietErrors();

        await tasks.invoke(kind, 'a', null);
        await tasks.sweep(kind);
        await tasks.invoke(kind, 'a', null);
        await tasks.sweep(kind);
        errors.mockRestore();

        expect(runs).toBe(1);
    });

    it('leaves a task of a kind this node does not know alone', async () => {
        const subject = randomUUID();
        await server.stores.backgroundTask.enqueue(
            tasks.namespace,
            'test.fromNewerNode',
            subject,
            'null',
        );

        await tasks.sweep();

        expect(await rowOf('test.fromNewerNode', subject)).toMatchObject({
            attempts: 0,
            lease_token: null,
        });
    });

    it('picks up a task whose node died holding it', async () => {
        let runs = 0;
        const kind = registerKind(async () => {
            runs += 1;
        });
        await tasks.invoke(kind, 'a', null);
        await server.stores.backgroundTask.claim(tasks.namespace, kind, 'a', {
            token: 'dead-node',
            owner: 'dead',
            leaseMs: 60_000,
        });

        await tasks.sweep();
        expect(runs).toBe(0);

        await server.clients.db.write(
            'UPDATE `background_tasks` SET `lease_until` = 1 WHERE `kind` = ?',
            [kind],
        );
        await tasks.sweep();
        expect(runs).toBe(1);
        expect(await rowOf(kind, 'a')).toBeUndefined();
    });

    it('stops a run that lost its task and leaves the task to its new holder', async () => {
        let aborted = false;
        const kind = registerKind(async (_payload, ctx) => {
            // Another node takes the task over mid-run.
            await server.clients.db.write(
                'UPDATE `background_tasks` SET `lease_token` = ? WHERE `kind` = ?',
                ['other-node', kind],
            );
            await ctx.saveState({ step: 1 }).catch(() => {});
            aborted = ctx.signal.aborted;
            ctx.signal.throwIfAborted();
        });

        await tasks.invoke(kind, 'a', null);
        await tasks.sweep();

        expect(aborted).toBe(true);
        expect(await rowOf(kind, 'a')).toMatchObject({
            lease_token: 'other-node',
            attempts: 0,
            state: null,
        });
    });
});
