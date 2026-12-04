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

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, runWithContext } from '../../../core/context.js';
import { HttpError } from '../../../core/http/HttpError.js';
import {
    JobHold,
    LATE_JOB_WINDOW_MS,
    VIDEO_POLL_WINDOW_MS,
    abortableDelay,
    pollTimeoutError,
    pollUntilSettled,
    stopFollowingJobs,
    videoJobFailure,
} from './polling.js';
import { FINAL_FLUSH_TIMEOUT_MS } from '../../../util/gracefulShutdown.js';

afterEach(async () => {
    await stopFollowingJobs(Date.now());
    vi.useRealTimers();
});

describe('pollTimeoutError', () => {
    it('builds a 504 upstream_timeout that names the provider and keeps the cause', () => {
        const cause = new Error('last poll failed');
        const err = pollTimeoutError('together', 'Together AI', cause);
        expect(err).toBeInstanceOf(HttpError);
        expect(err).toMatchObject({
            statusCode: 504,
            legacyCode: 'upstream_timeout',
            message:
                'Timed out waiting for Together AI video generation to complete',
            fields: { provider: 'together' },
            cause,
        });
    });
});

describe('videoJobFailure', () => {
    it('maps content-filter wording to 400 moderation_flagged', () => {
        expect(
            videoJobFailure('together', 'content policy violation'),
        ).toMatchObject({
            statusCode: 400,
            legacyCode: 'bad_request',
            code: 'moderation_flagged',
            message: 'content policy violation',
            fields: { provider: 'together' },
        });
    });

    it('reads the filter from the code when the message does not say', () => {
        expect(
            videoJobFailure(
                'byteplus',
                'blocked',
                'OutputVideoSensitiveContentDetected',
            ),
        ).toMatchObject({
            statusCode: 400,
            code: 'moderation_flagged',
            fields: {
                provider: 'byteplus',
                upstreamCode: 'OutputVideoSensitiveContentDetected',
            },
        });
    });

    it('maps a rejected parameter to 400 upstream_bad_request', () => {
        expect(
            videoJobFailure(
                'together',
                'fps is not supported by this model',
                'unsupportedParameter',
            ),
        ).toMatchObject({
            statusCode: 400,
            legacyCode: 'upstream_bad_request',
        });
    });

    it('reads Together-style camelCase input codes as rejections', () => {
        for (const [code, message] of [
            ['invalidDuration', "Invalid value for 'seconds' parameter."],
            [
                'missingFrameImagesForImageToVideoModel',
                'Missing required parameter for Kling 2.1 Standard image-to-video model',
            ],
        ]) {
            expect(videoJobFailure('together', message, code)).toMatchObject({
                statusCode: 400,
                legacyCode: 'upstream_bad_request',
                fields: { upstreamCode: code },
            });
        }
    });

    it('maps anything else to 502 upstream_failed and strips markup', () => {
        const err = videoJobFailure(
            'gemini',
            '<html><body><h1>Bad gateway</h1></body></html>',
        );
        expect(err).toMatchObject({
            statusCode: 502,
            legacyCode: 'upstream_failed',
            message: 'Bad gateway',
        });
    });

    it('falls back to a generic message when the provider sent none', () => {
        expect(videoJobFailure('gemini', '').message).toBe(
            'Video generation failed',
        );
    });
});

describe('abortableDelay', () => {
    it('resolves early when the signal aborts', async () => {
        vi.useFakeTimers();
        const abort = new AbortController();
        const delay = abortableDelay(60_000, abort.signal);
        abort.abort();
        await expect(delay).resolves.toBeUndefined();
    });

    it('resolves after the delay otherwise', async () => {
        vi.useFakeTimers();
        let done = false;
        void abortableDelay(1_000).then(() => {
            done = true;
        });
        await vi.advanceTimersByTimeAsync(999);
        expect(done).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(done).toBe(true);
    });
});

describe('pollUntilSettled', () => {
    type Job = { status: 'pending' | 'done' };
    const pending: Job = { status: 'pending' };
    const done: Job = { status: 'done' };

    const fakeHold = () => ({
        release: vi.fn(() => Promise.resolve()),
        extend: vi.fn(() => Promise.resolve()),
    });

    const poll = (
        fetch: (previous: Job | undefined) => Promise<Job>,
        extra: {
            initial?: Job;
            windowMs?: number;
            meter?: (job: Job | undefined, settled: boolean) => Promise<void>;
            hold?: JobHold;
        } = {},
    ) =>
        runWithContext({}, () =>
            pollUntilSettled<Job>({
                provider: 'together',
                providerLabel: 'Together AI',
                intervalMs: 5_000,
                fetch,
                isPending: (job) => job.status === 'pending',
                meter: () => Promise.resolve(),
                hold: new JobHold(fakeHold()),
                ...extra,
            }),
        );

    /** Settles a poll that is expected to reject, for later inspection. */
    const rejectionOf = (run: Promise<unknown>) =>
        (async () => {
            try {
                await run;
            } catch (e) {
                return e;
            }
            throw new Error('expected the poll to reject');
        })();

    it('fetches immediately, then on the interval, until the job settles', async () => {
        vi.useFakeTimers();
        const fetch = vi
            .fn<(p: Job | undefined) => Promise<Job>>()
            .mockResolvedValueOnce(pending)
            .mockResolvedValueOnce(pending)
            .mockResolvedValueOnce(done);

        const result = poll(fetch);
        await vi.advanceTimersByTimeAsync(0);
        expect(fetch).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(5_000);
        await vi.advanceTimersByTimeAsync(5_000);

        expect(await result).toBe(done);
        expect(fetch).toHaveBeenCalledTimes(3);
    });

    it('meters the settled job once before returning it', async () => {
        const meter = vi.fn(() => Promise.resolve());
        expect(await poll(() => Promise.resolve(done), { meter })).toBe(done);
        expect(meter).toHaveBeenCalledOnce();
        expect(meter).toHaveBeenCalledWith(done, true);
    });

    it('waits one interval before re-fetching a pending initial state', async () => {
        vi.useFakeTimers();
        const fetch = vi
            .fn<(p: Job | undefined) => Promise<Job>>()
            .mockResolvedValueOnce(done);

        const result = poll(fetch, { initial: pending });
        await vi.advanceTimersByTimeAsync(0);
        expect(fetch).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(5_000);

        expect(await result).toBe(done);
        expect(fetch).toHaveBeenCalledWith(pending);
    });

    it('treats a transient poll failure as a missed poll', async () => {
        vi.useFakeTimers();
        const fetch = vi
            .fn<(p: Job | undefined) => Promise<Job>>()
            .mockRejectedValueOnce(
                Object.assign(new Error('bad gateway'), { status: 502 }),
            )
            .mockResolvedValueOnce(done);

        const result = poll(fetch);
        await vi.advanceTimersByTimeAsync(5_000);

        expect(await result).toBe(done);
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("rethrows a poll failure that is the provider's verdict, metering the job as unsettled", async () => {
        const notFound = Object.assign(new Error('no such job'), {
            status: 404,
        });
        const meter = vi.fn(() => Promise.resolve());
        await expect(
            poll(() => Promise.reject(notFound), { meter }),
        ).rejects.toBe(notFound);
        expect(meter).toHaveBeenCalledOnce();
        expect(meter).toHaveBeenCalledWith(undefined, false);
    });

    it("meters nothing when a poll is refused as the provider's verdict on the job", async () => {
        const refused = Object.assign(new Error('sensitive content'), {
            status: 400,
        });
        const meter = vi.fn(() => Promise.resolve());
        await expect(
            poll(() => Promise.reject(refused), { meter }),
        ).rejects.toBe(refused);
        expect(meter).not.toHaveBeenCalled();
    });

    it('gives up after the window with a 504 carrying the last poll error', async () => {
        vi.useFakeTimers();
        const flaky = Object.assign(new Error('still down'), { status: 503 });
        const fetch = vi
            .fn<(p: Job | undefined) => Promise<Job>>()
            .mockRejectedValue(flaky);

        const rejection = rejectionOf(poll(fetch));
        await vi.advanceTimersByTimeAsync(VIDEO_POLL_WINDOW_MS + 5_000);

        expect(await rejection).toMatchObject({
            statusCode: 504,
            legacyCode: 'upstream_timeout',
            cause: flaky,
        });
    });

    it('honours a shorter window when one is given', async () => {
        vi.useFakeTimers();
        const rejection = rejectionOf(
            poll(() => Promise.resolve(pending), { windowMs: 20_000 }),
        );
        await vi.advanceTimersByTimeAsync(25_000);

        expect(await rejection).toMatchObject({ statusCode: 504 });
    });

    it('names the media in the timeout message', async () => {
        vi.useFakeTimers();
        const rejection = rejectionOf(
            runWithContext({}, () =>
                pollUntilSettled<Job>({
                    provider: 'kling',
                    providerLabel: 'Kling',
                    noun: 'image',
                    intervalMs: 5_000,
                    windowMs: 0,
                    initial: pending,
                    fetch: () => Promise.resolve(pending),
                    isPending: (job) => job.status === 'pending',
                    meter: () => Promise.resolve(),
                    hold: new JobHold(fakeHold()),
                }),
            ),
        );
        await vi.advanceTimersByTimeAsync(5_000);

        expect(await rejection).toMatchObject({
            message: 'Timed out waiting for Kling image generation to complete',
        });
    });

    it('keeps polling after a client abort, so the settled job is metered', async () => {
        vi.useFakeTimers();
        const abort = new AbortController();
        abort.abort();
        const meter = vi.fn(() => Promise.resolve());
        const fetch = vi
            .fn<(p: Job | undefined) => Promise<Job>>()
            .mockResolvedValueOnce(pending)
            .mockResolvedValueOnce(done);

        const result = runWithContext({}, () => {
            Context.set('abortSignal', abort.signal);
            return pollUntilSettled<Job>({
                provider: 'gemini',
                providerLabel: 'Gemini',
                intervalMs: 10_000,
                fetch,
                isPending: (job) => job.status === 'pending',
                meter,
                hold: new JobHold(fakeHold()),
            });
        });
        await vi.advanceTimersByTimeAsync(10_000);

        expect(await result).toBe(done);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(meter).toHaveBeenCalledWith(done, true);
    });

    describe('a job that outlives the window', () => {
        /** Times out on the first poll, then lets the test drive the job. */
        const lateJob = (fetch: (p: Job | undefined) => Promise<Job>) => {
            const hold = fakeHold();
            const jobHold = new JobHold(hold);
            const meter = vi.fn(() => Promise.resolve());
            const kept: Promise<unknown>[] = [];
            const rejection = rejectionOf(
                runWithContext({}, () => {
                    Context.set('keepConcurrencySlot', (work) => kept.push(work));
                    return pollUntilSettled<Job>({
                        provider: 'together',
                        providerLabel: 'Together AI',
                        intervalMs: 5_000,
                        windowMs: 0,
                        initial: pending,
                        fetch,
                        isPending: (job) => job.status === 'pending',
                        meter,
                        hold: jobHold,
                    });
                }),
            );
            return { hold, jobHold, meter, kept, rejection };
        };

        it('answers 504 and meters the job once it settles', async () => {
            vi.useFakeTimers();
            const fetch = vi
                .fn<(p: Job | undefined) => Promise<Job>>()
                .mockResolvedValueOnce(pending)
                .mockResolvedValueOnce(pending)
                .mockResolvedValueOnce(done);
            const { hold, jobHold, meter, kept, rejection } = lateJob(fetch);

            await vi.advanceTimersByTimeAsync(5_000);
            expect(await rejection).toMatchObject({ statusCode: 504 });
            // The request's own release leaves the hold to the late job.
            await jobHold.release();
            expect(hold.release).not.toHaveBeenCalled();
            expect(meter).not.toHaveBeenCalled();
            expect(kept).toHaveLength(1);

            await vi.advanceTimersByTimeAsync(10_000);
            await kept[0];
            expect(meter).toHaveBeenCalledOnce();
            expect(meter).toHaveBeenCalledWith(done, true);
            expect(hold.release).toHaveBeenCalledOnce();
        });

        it('renews the hold while it follows the job', async () => {
            vi.useFakeTimers();
            const { hold, rejection } = lateJob(() => Promise.resolve(pending));
            await vi.advanceTimersByTimeAsync(5_000);
            await rejection;

            expect(hold.extend).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
            expect(hold.extend).toHaveBeenCalledTimes(3);
            expect(hold.release).not.toHaveBeenCalled();
        });

        it('meters a job still pending at the late deadline as unsettled', async () => {
            vi.useFakeTimers();
            const { hold, meter, kept, rejection } = lateJob(() =>
                Promise.resolve(pending),
            );
            await vi.advanceTimersByTimeAsync(5_000);
            await rejection;

            vi.setSystemTime(Date.now() + LATE_JOB_WINDOW_MS);
            await vi.advanceTimersByTimeAsync(10_000);
            await kept[0];
            expect(meter).toHaveBeenCalledOnce();
            expect(meter).toHaveBeenCalledWith(pending, false);
            expect(hold.release).toHaveBeenCalledOnce();
        });

        it('meters nothing when a late poll is refused as a verdict', async () => {
            vi.useFakeTimers();
            const fetch = vi
                .fn<(p: Job | undefined) => Promise<Job>>()
                .mockResolvedValueOnce(pending)
                .mockRejectedValueOnce(
                    Object.assign(new Error('sensitive content'), {
                        status: 400,
                    }),
                );
            const { hold, meter, kept, rejection } = lateJob(fetch);
            await vi.advanceTimersByTimeAsync(5_000);
            await rejection;

            await vi.advanceTimersByTimeAsync(5_000);
            await kept[0];
            expect(meter).not.toHaveBeenCalled();
            expect(hold.release).toHaveBeenCalledOnce();
        });

        it('meters as unsettled when the provider loses track of the job', async () => {
            vi.useFakeTimers();
            const fetch = vi
                .fn<(p: Job | undefined) => Promise<Job>>()
                .mockResolvedValueOnce(pending)
                .mockRejectedValueOnce(
                    Object.assign(new Error('no such job'), { status: 404 }),
                );
            const { hold, meter, kept, rejection } = lateJob(fetch);
            await vi.advanceTimersByTimeAsync(5_000);
            await rejection;

            await vi.advanceTimersByTimeAsync(5_000);
            await kept[0];
            expect(meter).toHaveBeenCalledWith(pending, false);
            expect(hold.release).toHaveBeenCalledOnce();
        });
    });

    describe('when the process stops following jobs', () => {
        // Teardown's budget for the video hook. Jobs are polled as usual until
        // 2 s before the deadline; a last poll must answer 0.5 s before it.
        const stopWithinBudget = () =>
            stopFollowingJobs(Date.now() + FINAL_FLUSH_TIMEOUT_MS);

        const deferred = <T>() => {
            let resolve!: (value: T) => void;
            const promise = new Promise<T>((r) => {
                resolve = r;
            });
            return { promise, resolve };
        };

        it('keeps polling on the interval, so a job settling then is charged its reported cost', async () => {
            vi.useFakeTimers();
            const meter = vi.fn(() => Promise.resolve());
            const fetch = vi
                .fn<(p: Job | undefined) => Promise<Job>>()
                .mockResolvedValueOnce(pending)
                .mockResolvedValue(done);
            const started = Date.now();
            const result = poll(fetch, { meter });
            await vi.advanceTimersByTimeAsync(4_000);

            let stoppedAt: number | undefined;
            const stopping = stopWithinBudget().then(() => {
                stoppedAt = Date.now();
            });
            await vi.advanceTimersByTimeAsync(1_000);
            await stopping;

            expect(meter).toHaveBeenCalledOnce();
            expect(meter).toHaveBeenCalledWith(done, true);
            expect(await result).toBe(done);
            expect(stoppedAt! - started).toBe(5_000);
        });

        it('gives a job whose next poll falls past the deadline one last poll first', async () => {
            vi.useFakeTimers();
            const meter = vi.fn(() => Promise.resolve());
            const fetch = vi
                .fn<(p: Job | undefined) => Promise<Job>>()
                .mockResolvedValueOnce(pending)
                .mockResolvedValue(done);
            const result = poll(fetch, { meter });
            await vi.advanceTimersByTimeAsync(1_000);

            const stopping = stopWithinBudget();
            await vi.advanceTimersByTimeAsync(2_999);
            expect(fetch).toHaveBeenCalledOnce();
            await vi.advanceTimersByTimeAsync(1);
            await stopping;

            expect(fetch).toHaveBeenCalledTimes(2);
            expect(meter).toHaveBeenCalledOnce();
            expect(meter).toHaveBeenCalledWith(done, true);
            expect(await result).toBe(done);
        });

        it('waits for a poll in flight, charging the job at what it answers', async () => {
            vi.useFakeTimers();
            const meter = vi.fn(() => Promise.resolve());
            const answer = deferred<Job>();
            const result = poll(() => answer.promise, { meter });
            await vi.advanceTimersByTimeAsync(0);

            const stopping = stopWithinBudget();
            await vi.advanceTimersByTimeAsync(4_000);
            expect(meter).not.toHaveBeenCalled();
            answer.resolve(done);
            await stopping;

            expect(meter).toHaveBeenCalledOnce();
            expect(meter).toHaveBeenCalledWith(done, true);
            expect(await result).toBe(done);
            expect(vi.getTimerCount()).toBe(0);
        });

        it('charges a poll unanswered by its deadline as given up and ignores a later answer', async () => {
            vi.useFakeTimers();
            const meter = vi.fn(() => Promise.resolve());
            const answer = deferred<Job>();
            const rejection = rejectionOf(
                poll(() => answer.promise, { meter }),
            );
            await vi.advanceTimersByTimeAsync(0);

            const started = Date.now();
            let stoppedAt: number | undefined;
            const stopping = stopWithinBudget().then(() => {
                stoppedAt = Date.now();
            });
            await vi.advanceTimersByTimeAsync(4_500);
            await stopping;

            expect(stoppedAt! - started).toBe(4_500);
            expect(meter).toHaveBeenCalledOnce();
            expect(meter).toHaveBeenCalledWith(undefined, false);
            expect(await rejection).toMatchObject({
                statusCode: 504,
                legacyCode: 'upstream_timeout',
            });
            answer.resolve(done);
            await vi.advanceTimersByTimeAsync(10_000);
            expect(meter).toHaveBeenCalledOnce();
        });

        it('charges a job still pending at its last poll as given up and rejects with a 504', async () => {
            vi.useFakeTimers();
            const meter = vi.fn(() => Promise.resolve());
            const fetch = vi.fn(() => Promise.resolve(pending));
            const rejection = rejectionOf(poll(fetch, { meter }));
            await vi.advanceTimersByTimeAsync(0);

            const stopping = stopWithinBudget();
            await vi.advanceTimersByTimeAsync(3_000);
            await stopping;

            expect(fetch).toHaveBeenCalledTimes(2);
            expect(meter).toHaveBeenCalledOnce();
            expect(meter).toHaveBeenCalledWith(pending, false);
            expect(await rejection).toMatchObject({
                statusCode: 504,
                legacyCode: 'upstream_timeout',
            });
            await vi.advanceTimersByTimeAsync(60_000);
            expect(fetch).toHaveBeenCalledTimes(2);
        });

        it('keeps polling a job past its window, so one settling then is charged its reported cost', async () => {
            vi.useFakeTimers();
            const hold = fakeHold();
            const meter = vi.fn(() => Promise.resolve());
            const fetch = vi
                .fn<(p: Job | undefined) => Promise<Job>>()
                .mockResolvedValueOnce(pending)
                .mockResolvedValue(done);
            const rejection = rejectionOf(
                poll(fetch, {
                    windowMs: 0,
                    initial: pending,
                    meter,
                    hold: new JobHold(hold),
                }),
            );
            await vi.advanceTimersByTimeAsync(8_000);
            expect(await rejection).toMatchObject({ statusCode: 504 });
            expect(meter).not.toHaveBeenCalled();

            const stopping = stopWithinBudget();
            await vi.advanceTimersByTimeAsync(2_000);
            await stopping;

            expect(fetch).toHaveBeenCalledTimes(2);
            expect(meter).toHaveBeenCalledOnce();
            expect(meter).toHaveBeenCalledWith(done, true);
            expect(hold.release).toHaveBeenCalledOnce();
        });

        it('gives a job past its window one last poll and charges it as given up if still pending', async () => {
            vi.useFakeTimers();
            const hold = fakeHold();
            const meter = vi.fn(() => Promise.resolve());
            const fetch = vi.fn(() => Promise.resolve(pending));
            const rejection = rejectionOf(
                poll(fetch, {
                    windowMs: 0,
                    initial: pending,
                    meter,
                    hold: new JobHold(hold),
                }),
            );
            await vi.advanceTimersByTimeAsync(5_000);
            expect(await rejection).toMatchObject({ statusCode: 504 });

            const stopping = stopWithinBudget();
            await vi.advanceTimersByTimeAsync(3_000);
            await stopping;

            expect(fetch).toHaveBeenCalledTimes(2);
            expect(meter).toHaveBeenCalledOnce();
            expect(meter).toHaveBeenCalledWith(pending, false);
            expect(hold.release).toHaveBeenCalledOnce();
            await vi.advanceTimersByTimeAsync(60_000);
            expect(fetch).toHaveBeenCalledTimes(2);
        });

        it('keeps the polling window for a job that hands off to its late follow during it', async () => {
            vi.useFakeTimers();
            const started = Date.now();
            const meter = vi.fn(() => Promise.resolve());
            const fetch = vi.fn(() =>
                Promise.resolve(
                    Date.now() - started >= 11_000 ? done : pending,
                ),
            );
            const rejection = rejectionOf(
                poll(fetch, { meter, windowMs: 6_000 }),
            );
            await vi.advanceTimersByTimeAsync(9_000);

            const stopping = stopWithinBudget();
            await vi.advanceTimersByTimeAsync(1_000);
            expect(await rejection).toMatchObject({ statusCode: 504 });
            await vi.advanceTimersByTimeAsync(2_000);
            await stopping;

            expect(meter).toHaveBeenCalledOnce();
            expect(meter).toHaveBeenCalledWith(done, true);
        });

        it('charges a job whose last poll never answers as given up, by the answer deadline', async () => {
            vi.useFakeTimers();
            const meter = vi.fn(() => Promise.resolve());
            const fetch = vi
                .fn<(p: Job | undefined) => Promise<Job>>()
                .mockResolvedValueOnce(pending)
                .mockReturnValue(new Promise<Job>(() => {}));
            const rejection = rejectionOf(poll(fetch, { meter }));
            await vi.advanceTimersByTimeAsync(1_000);

            const stopping = stopWithinBudget();
            await vi.advanceTimersByTimeAsync(4_499);
            expect(fetch).toHaveBeenCalledTimes(2);
            expect(meter).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
            await stopping;

            expect(meter).toHaveBeenCalledOnce();
            expect(meter).toHaveBeenCalledWith(pending, false);
            expect(await rejection).toMatchObject({ statusCode: 504 });
        });

        it('charges a job whose last poll fails transiently as given up, keeping the error', async () => {
            vi.useFakeTimers();
            const meter = vi.fn(() => Promise.resolve());
            const blip = Object.assign(new Error('upstream 503'), {
                status: 503,
            });
            const fetch = vi
                .fn<(p: Job | undefined) => Promise<Job>>()
                .mockResolvedValueOnce(pending)
                .mockRejectedValue(blip);
            const rejection = rejectionOf(poll(fetch, { meter }));
            await vi.advanceTimersByTimeAsync(1_000);

            const stopping = stopWithinBudget();
            await vi.advanceTimersByTimeAsync(3_000);
            await stopping;

            expect(fetch).toHaveBeenCalledTimes(2);
            expect(meter).toHaveBeenCalledOnce();
            expect(meter).toHaveBeenCalledWith(pending, false);
            expect(await rejection).toMatchObject({
                statusCode: 504,
                cause: blip,
            });
        });

        it('charges a job past its window whose last poll fails transiently as given up', async () => {
            vi.useFakeTimers();
            const meter = vi.fn(() => Promise.resolve());
            const fetch = vi
                .fn<(p: Job | undefined) => Promise<Job>>()
                .mockResolvedValueOnce(pending)
                .mockRejectedValue(
                    Object.assign(new Error('upstream 503'), { status: 503 }),
                );
            const rejection = rejectionOf(
                poll(fetch, { windowMs: 0, initial: pending, meter }),
            );
            await vi.advanceTimersByTimeAsync(5_000);
            expect(await rejection).toMatchObject({ statusCode: 504 });

            const stopping = stopWithinBudget();
            await vi.advanceTimersByTimeAsync(3_000);
            await stopping;

            expect(fetch).toHaveBeenCalledTimes(2);
            expect(meter).toHaveBeenCalledOnce();
            expect(meter).toHaveBeenCalledWith(pending, false);
        });

        it('charges a job past its window whose last poll never answers as given up', async () => {
            vi.useFakeTimers();
            const hold = fakeHold();
            const meter = vi.fn(() => Promise.resolve());
            const fetch = vi
                .fn<(p: Job | undefined) => Promise<Job>>()
                .mockResolvedValueOnce(pending)
                .mockReturnValue(new Promise<Job>(() => {}));
            const rejection = rejectionOf(
                poll(fetch, {
                    windowMs: 0,
                    initial: pending,
                    meter,
                    hold: new JobHold(hold),
                }),
            );
            await vi.advanceTimersByTimeAsync(5_000);
            expect(await rejection).toMatchObject({ statusCode: 504 });

            const stopping = stopWithinBudget();
            await vi.advanceTimersByTimeAsync(4_500);
            await stopping;

            expect(meter).toHaveBeenCalledOnce();
            expect(meter).toHaveBeenCalledWith(pending, false);
            expect(hold.release).toHaveBeenCalledOnce();
        });

        it('leaves no abort listener behind for each poll a job makes', async () => {
            vi.useFakeTimers();
            const added = vi.spyOn(EventTarget.prototype, 'addEventListener');
            const removed = vi.spyOn(
                EventTarget.prototype,
                'removeEventListener',
            );
            const fetch = vi.fn<(p: Job | undefined) => Promise<Job>>();
            for (let i = 0; i < 11; i++) fetch.mockResolvedValueOnce(pending);
            fetch.mockResolvedValue(done);
            const result = poll(fetch);
            await vi.advanceTimersByTimeAsync(60_000);
            expect(await result).toBe(done);

            const abortCalls = (spy: typeof added) =>
                spy.mock.calls.filter(([type]) => type === 'abort').length;
            expect(fetch).toHaveBeenCalledTimes(12);
            expect(abortCalls(added) - abortCalls(removed)).toBe(0);
            added.mockRestore();
            removed.mockRestore();
        });

        it('waits for a settled job being metered and meters it only once', async () => {
            vi.useFakeTimers();
            let finishMetering!: () => void;
            const meter = vi.fn(
                () =>
                    new Promise<void>((resolve) => {
                        finishMetering = resolve;
                    }),
            );
            const result = poll(() => Promise.resolve(done), { meter });
            await vi.advanceTimersByTimeAsync(0);

            let stopped = false;
            const stopping = stopWithinBudget().then(() => {
                stopped = true;
            });
            await vi.advanceTimersByTimeAsync(3_000);
            expect(stopped).toBe(false);

            finishMetering();
            await stopping;
            expect(await result).toBe(done);
            expect(meter).toHaveBeenCalledOnce();
            expect(meter).toHaveBeenCalledWith(done, true);
        });

        it('gives every followed job its last poll at once', async () => {
            vi.useFakeTimers();
            const meter = vi.fn(() => Promise.resolve());
            const slowDone = () =>
                new Promise<Job>((resolve) =>
                    setTimeout(() => resolve(done), 1_200),
                );
            const fetch = vi
                .fn<(p: Job | undefined) => Promise<Job>>()
                .mockImplementation(slowDone);
            for (let i = 0; i < 25; i++) fetch.mockResolvedValueOnce(pending);
            const rejections = Array.from({ length: 25 }, () =>
                poll(fetch, { meter }),
            );
            await vi.advanceTimersByTimeAsync(0);

            const stopping = stopWithinBudget();
            await vi.advanceTimersByTimeAsync(4_500);
            await stopping;

            expect(meter).toHaveBeenCalledTimes(25);
            expect(meter.mock.calls.every(([job]) => job === done)).toBe(true);
            await Promise.all(rejections);
        });

        it('stops a job that starts following while the last polls are out', async () => {
            vi.useFakeTimers();
            const meter = vi.fn(() => Promise.resolve());
            const answer = deferred<Job>();
            const first = rejectionOf(poll(() => answer.promise, { meter }));
            await vi.advanceTimersByTimeAsync(0);

            const stopping = stopWithinBudget();
            await vi.advanceTimersByTimeAsync(3_500);
            const fetch = vi.fn(() => Promise.resolve(pending));
            const late = rejectionOf(poll(fetch, { meter }));
            answer.resolve(pending);
            await vi.advanceTimersByTimeAsync(1_000);
            await stopping;

            expect(meter).toHaveBeenCalledTimes(2);
            expect(meter).toHaveBeenNthCalledWith(2, pending, false);
            expect(await first).toMatchObject({ statusCode: 504 });
            expect(await late).toMatchObject({ statusCode: 504 });
            expect(fetch).toHaveBeenCalledTimes(2);
        });

        it('returns at once when no job is followed', async () => {
            expect(await poll(() => Promise.resolve(done))).toBe(done);
            await new Promise((resolve) => setTimeout(resolve, 0));

            const abort = vi.spyOn(AbortController.prototype, 'abort');
            const started = Date.now();
            await stopWithinBudget();
            expect(Date.now() - started).toBeLessThan(1_000);
            expect(abort).not.toHaveBeenCalled();
            abort.mockRestore();
        });
    });
});
