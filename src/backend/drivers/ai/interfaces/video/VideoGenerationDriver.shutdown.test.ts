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

/**
 * A video job still running when the process stops. Boots a real PuterServer
 * with the Together provider, mocks only the Together SDK, and runs the
 * process's shutdown sequence (drain, then teardown) against a job that has not
 * settled.
 */

import MockRedis from 'ioredis-mock';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { runWithContext } from '../../../../core/context.js';
import type { Actor } from '../../../../core/actor.js';
import type { PuterServer } from '../../../../server.js';
import type {
    UsageByType,
    UsageInput,
} from '../../../../services/metering/types.js';
import { setupTestServer } from '../../../../testUtil.js';
import { createGracefulShutdown } from '../../../../util/gracefulShutdown.js';
import type { VideoGenerationDriver } from './VideoGenerationDriver.js';

const { togetherVideosCreateMock, togetherVideosRetrieveMock } = vi.hoisted(
    () => ({
        togetherVideosCreateMock: vi.fn(),
        togetherVideosRetrieveMock: vi.fn(),
    }),
);

vi.mock('together-ai', () => {
    const Together = vi.fn().mockImplementation(function (
        this: Record<string, unknown>,
    ) {
        this.videos = {
            create: togetherVideosCreateMock,
            retrieve: togetherVideosRetrieveMock,
        };
        this.images = { generate: vi.fn() };
        this.chat = { completions: { create: vi.fn() } };
        this.models = { list: vi.fn() };
    });
    return { Together, default: Together };
});

const MODEL = 'togetherai:wan-ai/wan2.7-t2v';
const USAGE_TYPE = 'together-video:Wan-AI/wan2.7-t2v';
const VIDEO_URL = 'https://together/out.mp4';
// Wan 2.7 T2V's catalog rate, 2¢ a second, for the 5 seconds asked for.
const ESTIMATE_UCENTS = 2 * 5 * 1_000_000;

const togetherJob = (
    status: 'in_progress' | 'completed',
    cost?: number,
): Record<string, unknown> => ({
    id: 'tg-job',
    object: 'video',
    created_at: 1_764_350_000,
    model: 'Wan-AI/wan2.7-t2v',
    seconds: '5',
    size: '1280x720',
    status,
    ...(status === 'completed'
        ? {
              completed_at: 1_764_350_090,
              outputs: { cost, video_url: VIDEO_URL },
          }
        : {}),
});

const deferred = <T>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
        resolve = r;
    });
    return { promise, resolve };
};

let server: PuterServer | undefined;
let tornDown = false;

afterEach(async () => {
    vi.restoreAllMocks();
    togetherVideosCreateMock.mockReset();
    togetherVideosRetrieveMock.mockReset();
    if (server && !tornDown) await server.shutdown();
    server = undefined;
});

const makeUser = async (puter: PuterServer): Promise<Actor> => {
    const username = `video-stop-${Math.random().toString(36).slice(2, 10)}`;
    const created = await puter.stores.user.create({
        username,
        uuid: uuidv4(),
        password: null,
        email: `${username}@test.local`,
        free_storage: 100 * 1024 * 1024,
        requires_email_confirmation: false,
    });
    const user = (await puter.stores.user.getById(created.id))!;
    return {
        user: {
            id: user.id,
            uuid: user.uuid,
            username: user.username,
            email: user.email ?? null,
            email_confirmed: true,
        } as Actor['user'],
    };
};

const boot = async () => {
    // Every mock Redis client shares one store, so a previous test's server
    // would leave its metering claims behind.
    const redis = new MockRedis();
    await redis.flushall();
    redis.disconnect();

    tornDown = false;
    server = await setupTestServer({
        providers: { 'together-video-generation': { apiKey: 'tg-key' } },
    } as never);
    const puter = server;
    const driver = puter.drivers.aiVideo as unknown as VideoGenerationDriver;
    const actor = await makeUser(puter);
    const metering = puter.services.metering;

    const recorded = vi.spyOn(metering, 'batchIncrementUsages');
    const charges = (): UsageInput[] =>
        recorded.mock.calls
            .filter(([who]) => who?.user?.uuid === actor.user!.uuid)
            .flatMap(([, usages]) => usages);

    const ledger: { atFinalFlush?: UsageByType } = {};
    const finalFlush = metering.onServerShutdown.bind(metering);
    vi.spyOn(metering, 'onServerShutdown').mockImplementation(async () => {
        ledger.atFinalFlush = (
            await metering.getActorCurrentMonthUsageDetails(actor)
        ).usage;
        await finalFlush();
    });

    const generate = () =>
        Promise.resolve(
            runWithContext({ actor }, () =>
                driver.generate({
                    prompt: 'A lighthouse at dusk, waves breaking.',
                    model: MODEL,
                    seconds: 5,
                } as never),
            ),
        ).then(
            (value) => ({ value, error: undefined }),
            (error: unknown) => ({ value: undefined, error }),
        );

    const shutDown = (drainMs = 100) => {
        tornDown = true;
        return createGracefulShutdown(puter, {
            drainMs,
            exit: () => {},
        })('SIGTERM');
    };

    const polled = () =>
        vi.waitFor(() => expect(togetherVideosRetrieveMock).toHaveBeenCalled());

    // Resolves once the video driver's teardown hook has started.
    const teardown = new Promise<void>((resolve) => {
        const stop = driver.onServerShutdown.bind(driver);
        vi.spyOn(driver, 'onServerShutdown').mockImplementation(() => {
            const stopping = stop();
            resolve();
            return stopping;
        });
    });

    togetherVideosCreateMock.mockResolvedValue({ id: 'tg-job' });
    return { generate, shutDown, polled, charges, ledger, teardown };
};

describe('VideoGenerationDriver at process shutdown', () => {
    it('charges a job still pending when the drain ends as one given up on, before metering flushes', async () => {
        const { generate, shutDown, polled, charges, ledger } = await boot();
        togetherVideosRetrieveMock.mockResolvedValue(
            togetherJob('in_progress'),
        );

        const result = generate();
        await polled();
        await shutDown();

        expect(charges()).toEqual([
            {
                usageType: USAGE_TYPE,
                usageAmount: 5,
                costOverride: ESTIMATE_UCENTS,
            },
        ]);
        expect(ledger.atFinalFlush?.total).toBe(ESTIMATE_UCENTS);
        expect((await result).error).toMatchObject({
            statusCode: 504,
            legacyCode: 'upstream_timeout',
        });
    });

    it('charges a job past its poll window when the drain ends the same way', async () => {
        const { generate, shutDown, polled, charges, ledger } = await boot();
        const firstPoll = deferred<Record<string, unknown>>();
        togetherVideosRetrieveMock
            .mockReturnValueOnce(firstPoll.promise)
            .mockResolvedValue(togetherJob('in_progress'));

        const result = generate();
        await polled();
        const clock = vi
            .spyOn(Date, 'now')
            .mockReturnValue(Date.now() + 15 * 60 * 1000);
        firstPoll.resolve(togetherJob('in_progress'));
        expect((await result).error).toMatchObject({
            statusCode: 504,
            legacyCode: 'upstream_timeout',
        });
        clock.mockRestore();
        expect(charges()).toEqual([]);

        await shutDown();

        expect(charges()).toEqual([
            {
                usageType: USAGE_TYPE,
                usageAmount: 5,
                costOverride: ESTIMATE_UCENTS,
            },
        ]);
        expect(ledger.atFinalFlush?.total).toBe(ESTIMATE_UCENTS);
    });

    it('waits for a vendor poll in flight at teardown and charges the cost Together reports', async () => {
        const { generate, shutDown, polled, charges, ledger, teardown } =
            await boot();
        const inFlight = deferred<Record<string, unknown>>();
        togetherVideosRetrieveMock.mockReturnValueOnce(inFlight.promise);

        const result = generate();
        await polled();
        const stopping = shutDown();
        await teardown;
        // Past the polling window, so the answer arrives as the job's last poll.
        await new Promise((resolve) => setTimeout(resolve, 3_200));
        inFlight.resolve(togetherJob('completed', 0.12));
        await stopping;

        expect(charges()).toEqual([
            {
                usageType: USAGE_TYPE,
                usageAmount: 5,
                costOverride: 12_000_000,
            },
        ]);
        expect(ledger.atFinalFlush?.total).toBe(12_000_000);
        expect((await result).value).toBe(VIDEO_URL);
    });

    it('charges a job whose vendor poll never answers at the estimate, within the flush budget', async () => {
        const { generate, shutDown, polled, charges, ledger } = await boot();
        togetherVideosRetrieveMock.mockReturnValue(new Promise(() => {}));
        const warn = vi.spyOn(console, 'warn');

        const result = generate();
        await polled();
        await shutDown();

        expect(charges()).toEqual([
            {
                usageType: USAGE_TYPE,
                usageAmount: 5,
                costOverride: ESTIMATE_UCENTS,
            },
        ]);
        expect(ledger.atFinalFlush?.total).toBe(ESTIMATE_UCENTS);
        expect(warn).not.toHaveBeenCalledWith(
            expect.stringContaining('final flush timed out'),
        );
        expect((await result).error).toMatchObject({ statusCode: 504 });
    });

    it('charges a job that settles during the drain once, at the cost Together reports', async () => {
        const { generate, shutDown, polled, charges, ledger } = await boot();
        const firstPoll = deferred<Record<string, unknown>>();
        togetherVideosRetrieveMock.mockReturnValueOnce(firstPoll.promise);

        const result = generate();
        await polled();
        const stopping = shutDown(500);
        firstPoll.resolve(togetherJob('completed', 0.12));
        expect((await result).value).toBe(VIDEO_URL);
        await stopping;

        expect(charges()).toEqual([
            {
                usageType: USAGE_TYPE,
                usageAmount: 5,
                costOverride: 12_000_000,
            },
        ]);
        expect(ledger.atFinalFlush?.total).toBe(12_000_000);
    });
});
