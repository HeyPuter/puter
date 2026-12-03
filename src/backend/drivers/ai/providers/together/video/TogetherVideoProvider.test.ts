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
 * Offline unit tests for TogetherVideoProvider.
 *
 * Boots a real PuterServer (in-memory sqlite + dynamo + s3 + mock
 * redis) and constructs TogetherVideoProvider directly against the
 * live wired `MeteringService`. The Together SDK is mocked at the
 * module boundary — that's the real network egress point. Covers
 * parameter mapping (durations, dimensions, frame_images, etc.),
 * polling/long-running job state, error paths, and cost reporting.
 */

import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
    type MockInstance,
} from 'vitest';
import { v4 as uuidv4 } from 'uuid';

import { type Actor, makeActor } from '../../../../../core/actor.js';
import { Context } from '../../../../../core/context.js';
import type { MeteringService } from '../../../../../services/metering/MeteringService.js';
import { PuterServer } from '../../../../../server.js';
import { setupTestServer } from '../../../../../testUtil.js';
import { generateDefaultFsentries } from '../../../../../util/userProvisioning.js';
import { withTestActor } from '../../../shared/integrationTestUtil.js';
import { withAiCostFactor } from '../../../../../util/aiCostFactor.js';
import { VIDEO_POLL_WINDOW_MS } from '../../../shared/polling.js';
import { TogetherVideoProvider } from './TogetherVideoProvider.js';
import { TOGETHER_VIDEO_GENERATION_MODELS } from './models.js';

// ── Together SDK mock ───────────────────────────────────────────────

const { videosCreateMock, videosRetrieveMock, togetherCtor } = vi.hoisted(
    () => ({
        videosCreateMock: vi.fn(),
        videosRetrieveMock: vi.fn(),
        togetherCtor: vi.fn(),
    }),
);

vi.mock('together-ai', () => {
    const TogetherCtor = vi.fn().mockImplementation(function (
        this: Record<string, unknown>,
        opts: unknown,
    ) {
        togetherCtor(opts);
        this.videos = {
            create: videosCreateMock,
            retrieve: videosRetrieveMock,
        };
        // Sibling Together-backed providers also boot during PuterServer
        // start — keep their namespaces happy.
        this.images = { generate: vi.fn() };
        this.chat = { completions: { create: vi.fn() } };
        this.models = { list: vi.fn() };
    });
    return { Together: TogetherCtor, default: TogetherCtor };
});

// ── Test harness ────────────────────────────────────────────────────

let server: PuterServer;
let admitSpy: MockInstance<MeteringService['reserveCreditsIfAffordable']>;
let remainingUsageSpy: MockInstance<MeteringService['getRemainingUsage']>;
let incrementUsageSpy: MockInstance<MeteringService['incrementUsage']>;

// Plenty of credit for every per-second test that isn't about the cap.
const AMPLE_CREDIT = 100_000_000_000;

beforeAll(async () => {
    server = await setupTestServer();
});

afterAll(async () => {
    await server?.shutdown();
});

/** Metering as the driver hands it to its providers. */
const aiMetering = () =>
    withAiCostFactor(
        server.services.metering,
        server.clients.event,
        'ai-video',
    );

const fileDeps = () => ({ stores: server.stores, fs: server.services.fs });

const makeProvider = () =>
    new TogetherVideoProvider({ apiKey: 'test-key' }, aiMetering(), fileDeps());

beforeEach(() => {
    videosCreateMock.mockReset();
    videosRetrieveMock.mockReset();
    togetherCtor.mockReset();
    admitSpy = vi.spyOn(server.services.metering, 'reserveCreditsIfAffordable');
    // Default to "has credits" so per-test setup only needs to override
    // for the explicit credit-gate scenarios. SYSTEM_ACTOR has no uuid,
    // so the live `getRemainingUsage` path can short-circuit to 0.
    admitSpy.mockImplementation((who, amount, opts) =>
            server.services.metering.reserveCredits(who, amount, opts),
        );
    remainingUsageSpy = vi.spyOn(server.services.metering, 'getRemainingUsage');
    remainingUsageSpy.mockResolvedValue(AMPLE_CREDIT);
    incrementUsageSpy = vi.spyOn(server.services.metering, 'incrementUsage');
});

afterEach(() => {
    vi.restoreAllMocks();
});

// ── Construction ────────────────────────────────────────────────────

describe('TogetherVideoProvider construction', () => {
    it('constructs the Together SDK with the configured api key', () => {
        makeProvider();
        expect(togetherCtor).toHaveBeenCalledTimes(1);
        expect(togetherCtor).toHaveBeenCalledWith({
            apiKey: 'test-key',
            timeout: 60_000,
            fetch: expect.any(Function),
        });
    });

    it('throws when no apiKey is supplied', () => {
        expect(
            () =>
                new TogetherVideoProvider(
                    { apiKey: '' },
                    aiMetering(),
                    fileDeps(),
                ),
        ).toThrow(/API key/i);
    });
});

// ── Model catalog ───────────────────────────────────────────────────

describe('TogetherVideoProvider model catalog', () => {
    it('getDefaultModel() returns the togetherai-prefixed Wan 2.7 T2V model', () => {
        const provider = makeProvider();
        expect(provider.getDefaultModel()).toBe('togetherai:wan-ai/wan2.7-t2v');
    });

    it('drops the models Together no longer serves', () => {
        const ids = TOGETHER_VIDEO_GENERATION_MODELS.map((m) => m.model);
        for (const retired of [
            'google/veo-2.0',
            'kwaivgI/kling-2.1-master',
            'kwaivgI/kling-2.1-standard',
            'kwaivgI/kling-2.1-pro',
            'kwaivgI/kling-1.6-standard',
        ]) {
            expect(ids).not.toContain(retired);
        }
    });

    it('models() lists every catalog entry with togetherai- aliases populated', async () => {
        const provider = makeProvider();
        const models = await provider.models();
        expect(models.length).toBe(TOGETHER_VIDEO_GENERATION_MODELS.length);
        for (const m of models) {
            // Provider attaches `aliases: [model]` — the bare model id
            // (no togetherai: prefix) should be there.
            expect(m.aliases?.length ?? 0).toBeGreaterThan(0);
        }
    });
});

// ── test_mode bypass ────────────────────────────────────────────────

describe('TogetherVideoProvider.generate test_mode', () => {
    it('returns the canned sample URL without hitting credits or the SDK', async () => {
        const provider = makeProvider();
        const result = await withTestActor(() =>
            provider.generate({ prompt: 'hi', test_mode: true }),
        );
        expect(result).toBe('https://assets.puter.site/txt2vid.mp4');
        expect(admitSpy).not.toHaveBeenCalled();
        expect(videosCreateMock).not.toHaveBeenCalled();
    });
});

// ── Argument validation ─────────────────────────────────────────────

describe('TogetherVideoProvider.generate argument validation', () => {
    it('throws 400 when prompt is missing or blank', async () => {
        const provider = makeProvider();
        await expect(
            withTestActor(() => provider.generate({ prompt: '' })),
        ).rejects.toMatchObject({ statusCode: 400 });
        await expect(
            withTestActor(() => provider.generate({ prompt: '  ' })),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(videosCreateMock).not.toHaveBeenCalled();
    });

    it('throws when no pricing exists for the resolved model', async () => {
        const provider = makeProvider();
        // Passing an unknown id falls back to the bare model string,
        // which has no entry in the cost table — provider should throw
        // before calling the SDK.
        await expect(
            withTestActor(() =>
                provider.generate({ prompt: 'hi', model: 'nonexistent/model' }),
            ),
        ).rejects.toThrow(/No pricing configured/);
        expect(videosCreateMock).not.toHaveBeenCalled();
    });
});

// ── Credit gate ─────────────────────────────────────────────────────

// Flat per-clip, pixel-sized model for tests that exercise that path.
const DIRECTOR = 'togetherai:minimax/video-01-director';

describe('TogetherVideoProvider.generate credit gate', () => {
    it('throws 402 BEFORE hitting Together when actor lacks credits', async () => {
        const provider = makeProvider();
        admitSpy.mockResolvedValueOnce(null);

        await expect(
            withTestActor(() =>
                provider.generate({ prompt: 'hi', model: DIRECTOR }),
            ),
        ).rejects.toMatchObject({ statusCode: 402 });
        expect(videosCreateMock).not.toHaveBeenCalled();
    });
});

// ── Request shape & parameter mapping ──────────────────────────────

describe('TogetherVideoProvider.generate parameter mapping', () => {
    it('strips the togetherai: prefix from the model id on the wire', async () => {
        const provider = makeProvider();
        videosCreateMock.mockResolvedValueOnce({ id: 'job-1' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-1',
            status: 'completed',
            outputs: { video_url: 'https://together/out.mp4' },
        });

        await withTestActor(() =>
            provider.generate({
                prompt: 'hi',
                model: 'togetherai:minimax/video-01-director',
            }),
        );

        const sent = videosCreateMock.mock.calls[0]![0];
        expect(sent.model).toBe('minimax/video-01-director');
        expect(sent.prompt).toBe('hi');
    });

    it('defaults seconds to 6 when no_extra_params is unset and no value is supplied', async () => {
        const provider = makeProvider();
        videosCreateMock.mockResolvedValueOnce({ id: 'job-1' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-1',
            status: 'completed',
            outputs: { video_url: 'https://together/out.mp4' },
        });

        await withTestActor(() => provider.generate({ prompt: 'hi' }));

        const sent = videosCreateMock.mock.calls[0]![0];
        // String-encoded per the SDK contract.
        expect(sent.seconds).toBe('6');
    });

    it('omits seconds when no_extra_params is set and no value is supplied', async () => {
        const provider = makeProvider();
        videosCreateMock.mockResolvedValueOnce({ id: 'job-1' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-1',
            status: 'completed',
            outputs: { video_url: 'https://together/out.mp4' },
        });

        await withTestActor(() =>
            provider.generate({
                prompt: 'hi',
                model: DIRECTOR,
                no_extra_params: true,
            }),
        );

        const sent = videosCreateMock.mock.calls[0]![0];
        expect('seconds' in sent).toBe(false);
    });

    it('forwards width/height/fps/steps/guidance_scale/seed/negative_prompt verbatim', async () => {
        const provider = makeProvider();
        videosCreateMock.mockResolvedValueOnce({ id: 'job-1' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-1',
            status: 'completed',
            outputs: { video_url: 'https://together/out.mp4' },
        });

        await withTestActor(() =>
            provider.generate({
                prompt: 'hi',
                model: DIRECTOR,
                width: 1280,
                height: 720,
                fps: 24,
                steps: 30,
                guidance_scale: 7.5,
                seed: 42,
                negative_prompt: 'no rain',
                output_format: 'mp4',
                output_quality: 90,
            }),
        );

        const sent = videosCreateMock.mock.calls[0]![0];
        expect(sent.width).toBe(1280);
        expect(sent.height).toBe(720);
        expect(sent.fps).toBe(24);
        expect(sent.steps).toBe(30);
        expect(sent.guidance_scale).toBe(7.5);
        expect(sent.seed).toBe(42);
        expect(sent.negative_prompt).toBe('no rain');
        expect(sent.output_format).toBe('mp4');
        expect(sent.output_quality).toBe(90);
    });

    it('filters reference_images and frame_images to valid shapes', async () => {
        const provider = makeProvider();
        videosCreateMock.mockResolvedValueOnce({ id: 'job-1' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-1',
            status: 'completed',
            outputs: { video_url: 'https://together/out.mp4' },
        });

        await withTestActor(() =>
            provider.generate({
                prompt: 'hi',
                reference_images: [
                    'https://example/a.png',
                    '  ',
                    '',
                    'https://example/b.png',
                ] as never,
                frame_images: [
                    { input_image: 'https://example/keyframe.png' },
                    { input_image: 123 }, // non-string → filtered
                    {} as never, // missing → filtered
                ] as never,
            }),
        );

        const sent = videosCreateMock.mock.calls[0]![0];
        expect(sent.reference_images).toEqual([
            'https://example/a.png',
            'https://example/b.png',
        ]);
        expect(sent.frame_images).toEqual([
            { input_image: 'https://example/keyframe.png' },
        ]);
    });

    it('forwards metadata when it is an object', async () => {
        const provider = makeProvider();
        videosCreateMock.mockResolvedValueOnce({ id: 'job-1' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-1',
            status: 'completed',
            outputs: { video_url: 'https://together/out.mp4' },
        });

        await withTestActor(() =>
            provider.generate({
                prompt: 'hi',
                metadata: { traceId: 'abc-123' },
            }),
        );

        const sent = videosCreateMock.mock.calls[0]![0];
        expect(sent.metadata).toEqual({ traceId: 'abc-123' });
    });
});

// ── Polling / long-running job state ───────────────────────────────

describe('TogetherVideoProvider.generate polling', () => {
    it('returns the video_url from a job that completes on first poll', async () => {
        const provider = makeProvider();
        videosCreateMock.mockResolvedValueOnce({ id: 'job-1' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-1',
            status: 'completed',
            outputs: { video_url: 'https://together/out.mp4' },
        });

        const result = await withTestActor(() =>
            provider.generate({ prompt: 'hi' }),
        );
        expect(result).toBe('https://together/out.mp4');
        // No retries needed.
        expect(videosRetrieveMock).toHaveBeenCalledTimes(1);
    });

    it('polls past queued → in_progress states until completion', async () => {
        vi.useFakeTimers();
        try {
            const provider = makeProvider();
            videosCreateMock.mockResolvedValueOnce({ id: 'job-2' });
            videosRetrieveMock
                .mockResolvedValueOnce({ id: 'job-2', status: 'queued' })
                .mockResolvedValueOnce({ id: 'job-2', status: 'in_progress' })
                .mockResolvedValueOnce({
                    id: 'job-2',
                    status: 'completed',
                    outputs: { video_url: 'https://together/done.mp4' },
                });

            const promise = withTestActor(() =>
                provider.generate({ prompt: 'hi' }),
            );

            // Advance through two 5s poll intervals to reach completion.
            await vi.advanceTimersByTimeAsync(5_000);
            await vi.advanceTimersByTimeAsync(5_000);

            expect(await promise).toBe('https://together/done.mp4');
            expect(videosRetrieveMock).toHaveBeenCalledTimes(3);
        } finally {
            vi.useRealTimers();
        }
    });

    /** Starts a job that is still running when the wait window closes. */
    const outliveWindow = async () => {
        const provider = makeProvider();
        videosCreateMock.mockResolvedValueOnce({ id: 'job-slow' });
        videosRetrieveMock.mockResolvedValue({
            id: 'job-slow',
            status: 'in_progress',
        });

        const rejection = (async () => {
            try {
                await withTestActor(() =>
                    provider.generate({
                        prompt: 'hi',
                        model: 'togetherai:minimax/video-01-director',
                    }),
                );
            } catch (e) {
                return e;
            }
        })();

        // Ten-minute wait window, polled every 5s.
        await vi.advanceTimersByTimeAsync(VIDEO_POLL_WINDOW_MS + 5_000);

        expect(await rejection).toMatchObject({
            statusCode: 504,
            legacyCode: 'upstream_timeout',
            message:
                'Timed out waiting for Together AI video generation to complete',
            fields: { provider: 'together' },
        });
        // Together still renders and bills the job past the window.
        expect(incrementUsageSpy).not.toHaveBeenCalled();
    };

    it('passes through what Together charged for a job that fails after the window', async () => {
        vi.useFakeTimers();
        try {
            await outliveWindow();
            videosRetrieveMock.mockResolvedValue({
                id: 'job-slow',
                status: 'failed',
                outputs: { cost: 0.5 },
            });
            await vi.advanceTimersByTimeAsync(10_000);

            expect(incrementUsageSpy).toHaveBeenCalledTimes(1);
            const [, usageType, count, cost] = incrementUsageSpy.mock.calls[0]!;
            expect(usageType).toBe('together-video:minimax/video-01-director');
            expect(count).toBe(1);
            expect(cost).toBe(50 * 1_000_000);
        } finally {
            vi.useRealTimers();
        }
    });

    it('charges the held estimate when Together loses track of a late job', async () => {
        vi.useFakeTimers();
        try {
            await outliveWindow();
            videosRetrieveMock.mockRejectedValue(
                Object.assign(new Error('no such job'), { status: 404 }),
            );
            await vi.advanceTimersByTimeAsync(10_000);

            expect(incrementUsageSpy).toHaveBeenCalledTimes(1);
            const [, , count, cost] = incrementUsageSpy.mock.calls[0]!;
            expect(count).toBe(1);
            expect(cost).toBe(28 * 1_000_000);
        } finally {
            vi.useRealTimers();
        }
    });

    it('treats a failed poll as a missed poll rather than a failed job', async () => {
        vi.useFakeTimers();
        try {
            const provider = makeProvider();
            videosCreateMock.mockResolvedValueOnce({ id: 'job-flaky' });
            videosRetrieveMock
                .mockRejectedValueOnce(
                    Object.assign(new Error('bad gateway'), { status: 502 }),
                )
                .mockResolvedValueOnce({
                    id: 'job-flaky',
                    status: 'completed',
                    outputs: { video_url: 'https://together/flaky.mp4' },
                });

            const promise = withTestActor(() =>
                provider.generate({ prompt: 'hi' }),
            );
            await vi.advanceTimersByTimeAsync(5_000);

            expect(await promise).toBe('https://together/flaky.mp4');
            expect(videosRetrieveMock).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('keeps polling and meters the finished job after the client disconnects', async () => {
        vi.useFakeTimers();
        try {
            const provider = makeProvider();
            videosCreateMock.mockResolvedValueOnce({ id: 'job-gone' });
            videosRetrieveMock
                .mockResolvedValueOnce({
                    id: 'job-gone',
                    status: 'in_progress',
                })
                .mockResolvedValueOnce({
                    id: 'job-gone',
                    status: 'completed',
                    outputs: { video_url: 'https://together/gone.mp4' },
                });
            const abort = new AbortController();

            const result = withTestActor(() => {
                Context.set('abortSignal', abort.signal);
                return provider.generate({ prompt: 'hi' });
            });

            await vi.advanceTimersByTimeAsync(0);
            abort.abort();
            await vi.advanceTimersByTimeAsync(5_000);

            expect(await result).toBe('https://together/gone.mp4');
            expect(videosRetrieveMock).toHaveBeenCalledTimes(2);
            expect(incrementUsageSpy).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('surfaces a content-policy refusal as 400 moderation_flagged', async () => {
        const provider = makeProvider();
        videosCreateMock.mockResolvedValueOnce({ id: 'job-3' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-3',
            status: 'failed',
            error: { message: 'content policy violation' },
        });

        await expect(
            withTestActor(() => provider.generate({ prompt: 'hi' })),
        ).rejects.toMatchObject({
            statusCode: 400,
            legacyCode: 'bad_request',
            code: 'moderation_flagged',
            message: 'content policy violation',
            fields: { provider: 'together' },
        });
        expect(incrementUsageSpy).not.toHaveBeenCalled();
    });

    it('surfaces a rejected parameter as 400 upstream_bad_request', async () => {
        const provider = makeProvider();
        videosCreateMock.mockResolvedValueOnce({ id: 'job-4' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-4',
            status: 'failed',
            error: {
                code: 'unsupportedParameter',
                message: 'fps is not supported by this model',
            },
        });

        await expect(
            withTestActor(() => provider.generate({ prompt: 'hi' })),
        ).rejects.toMatchObject({
            statusCode: 400,
            legacyCode: 'upstream_bad_request',
            message: 'fps is not supported by this model',
            fields: { provider: 'together', upstreamCode: 'unsupportedParameter' },
        });
    });

    it('surfaces any other failed job as 502 upstream_failed, without metering', async () => {
        const provider = makeProvider();
        videosCreateMock.mockResolvedValueOnce({ id: 'job-5' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-5',
            status: 'failed',
            error: { message: 'worker crashed' },
        });

        await expect(
            withTestActor(() => provider.generate({ prompt: 'hi' })),
        ).rejects.toMatchObject({
            statusCode: 502,
            legacyCode: 'upstream_failed',
            message: 'worker crashed',
            fields: { provider: 'together' },
        });
        expect(incrementUsageSpy).not.toHaveBeenCalled();
    });

    it('throws when a finished job has no video_url', async () => {
        const provider = makeProvider();
        videosCreateMock.mockResolvedValueOnce({ id: 'job-4' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-4',
            status: 'completed',
            outputs: {},
        });

        await expect(
            withTestActor(() => provider.generate({ prompt: 'hi' })),
        ).rejects.toThrow(/unexpected response/);
    });

    it('throws when a job is cancelled mid-flight', async () => {
        const provider = makeProvider();
        videosCreateMock.mockResolvedValueOnce({ id: 'job-5' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-5',
            status: 'cancelled',
        });

        await expect(
            withTestActor(() => provider.generate({ prompt: 'hi' })),
        ).rejects.toThrow(/cancelled/);
    });
});

// ── Per-second models ───────────────────────────────────────────────

describe('TogetherVideoProvider.generate per-second models', () => {
    const completeJob = (outputs: Record<string, unknown> = {}) => {
        videosCreateMock.mockResolvedValueOnce({ id: 'job-ps' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-ps',
            status: 'completed',
            outputs: { video_url: 'https://together/ps.mp4', ...outputs },
        });
    };

    it('sends a resolution tier instead of width/height and estimates from the requested duration', async () => {
        const provider = makeProvider();
        completeJob();

        await withTestActor(() =>
            provider.generate({
                prompt: 'hi',
                model: 'togetherai:bytedance/seedance-2.5',
                seconds: 10,
                size: '480p',
                width: 1280,
                height: 720,
            }),
        );

        const sent = videosCreateMock.mock.calls[0]![0];
        expect(sent.model).toBe('ByteDance/Seedance-2.5');
        expect(sent.resolution).toBe('480p');
        expect(sent.seconds).toBe('10');
        expect('width' in sent).toBe(false);
        expect('height' in sent).toBe(false);
        expect('ratio' in sent).toBe(false);
        // The flat-rate gate is not consulted for per-second models.
        expect(admitSpy).toHaveBeenCalledTimes(1);

        const seedance = TOGETHER_VIDEO_GENERATION_MODELS.find(
            (m) => m.model === 'ByteDance/Seedance-2.5',
        )!;
        const [, usageType, count, cost] = incrementUsageSpy.mock.calls[0]!;
        expect(usageType).toBe('together-video:ByteDance/Seedance-2.5');
        expect(count).toBe(10);
        expect(cost).toBe(
            Math.round(seedance.costs!['per-second-480p'] * 10 * 1_000_000),
        );
    });

    it('defaults to the first tier and derives ratio from width/height on Wan 2.7', async () => {
        const provider = makeProvider();
        completeJob();

        await withTestActor(() =>
            provider.generate({
                prompt: 'hi',
                model: 'togetherai:wan-ai/wan2.7-t2v',
                seconds: 5,
                width: 1920,
                height: 1080,
            }),
        );
        let sent = videosCreateMock.mock.calls[0]![0];
        expect(sent.model).toBe('Wan-AI/wan2.7-t2v');
        expect(sent.resolution).toBe('720P');
        expect(sent.ratio).toBe('16:9');
        expect('width' in sent).toBe(false);

        completeJob();
        await withTestActor(() =>
            provider.generate({
                prompt: 'hi',
                model: 'togetherai:wan-ai/wan2.7-t2v',
                size: '1080p',
                width: 999,
                height: 100,
            }),
        );
        sent = videosCreateMock.mock.calls[1]![0];
        // A case-insensitive tier match forwards the catalog spelling; an
        // unsupported ratio is left to the model.
        expect(sent.resolution).toBe('1080P');
        expect('ratio' in sent).toBe(false);
    });

    it('meters Wan 2.7 at $0.10/s for 720P and $0.15/s for 1080P', async () => {
        const provider = makeProvider();
        completeJob();
        await withTestActor(() =>
            provider.generate({
                prompt: 'hi',
                model: 'togetherai:wan-ai/wan2.7-i2v',
                seconds: 5,
                input_reference: 'https://example.com/first.png',
            }),
        );
        completeJob();
        await withTestActor(() =>
            provider.generate({
                prompt: 'hi',
                model: 'togetherai:wan-ai/wan2.7-t2v',
                seconds: 10,
                size: '1080P',
            }),
        );

        const [, usageType, count, cost] = incrementUsageSpy.mock.calls[0]!;
        expect(usageType).toBe('together-video:Wan-AI/wan2.7-i2v');
        expect(count).toBe(5);
        expect(cost).toBe(10 * 5 * 1_000_000);
        const [, , count1080, cost1080] = incrementUsageSpy.mock.calls[1]!;
        expect(count1080).toBe(10);
        expect(cost1080).toBe(15 * 10 * 1_000_000);
    });

    it('forwards generate_audio when set', async () => {
        const provider = makeProvider();
        completeJob();

        await withTestActor(() =>
            provider.generate({
                prompt: 'hi',
                model: 'togetherai:bytedance/seedance-2.0',
                generate_audio: false,
            }),
        );

        expect(videosCreateMock.mock.calls[0]![0].generate_audio).toBe(false);
    });

    it('routes MiniMax H3 by its lowercased id and meters its 2k per-second rate', async () => {
        const provider = makeProvider();
        completeJob();

        await withTestActor(() =>
            provider.generate({
                prompt: 'hi',
                model: 'togetherai:minimaxai/minimax-h3',
                seconds: 5,
            }),
        );

        const sent = videosCreateMock.mock.calls[0]![0];
        expect(sent.model).toBe('MiniMaxAI/MiniMax-H3');
        expect(sent.seconds).toBe('5');
        const [, usageType, count, cost] = incrementUsageSpy.mock.calls[0]!;
        expect(usageType).toBe('together-video:MiniMaxAI/MiniMax-H3');
        expect(count).toBe(5);
        expect(cost).toBe(Math.round(13.91 * 5 * 1_000_000));
    });

    // Seedance 2.5 at its default 720p tier is 24.9 usd-cents/second and
    // accepts any whole number of seconds from 4 to 30.
    it('caps the clip to the longest supported duration the credit buys', async () => {
        const provider = makeProvider();
        const perSecondMicroCents = 24.9 * 1_000_000;
        remainingUsageSpy.mockResolvedValueOnce(7.5 * perSecondMicroCents);
        completeJob();

        await withTestActor(() =>
            provider.generate({
                prompt: 'hi',
                model: 'togetherai:bytedance/seedance-2.5',
                seconds: 10,
            }),
        );

        expect(videosCreateMock.mock.calls[0]![0].seconds).toBe('7');
        const [, , count, cost] = incrementUsageSpy.mock.calls[0]!;
        expect(count).toBe(7);
        expect(cost).toBe(Math.round(7 * perSecondMicroCents));
    });

    it('throws 402 BEFORE hitting Together when the balance cannot buy the shortest clip', async () => {
        const provider = makeProvider();
        remainingUsageSpy.mockResolvedValueOnce(3.5 * 24.9 * 1_000_000);

        await expect(
            withTestActor(() =>
                provider.generate({
                    prompt: 'hi',
                    model: 'togetherai:bytedance/seedance-2.5',
                    seconds: 10,
                }),
            ),
        ).rejects.toMatchObject({
            statusCode: 402,
            legacyCode: 'insufficient_funds',
        });
        expect(videosCreateMock).not.toHaveBeenCalled();
    });
});

// ── Credit holds ────────────────────────────────────────────────────

describe('TogetherVideoProvider.generate credit holds', () => {
    // Seedance 2.5 at its default 720p tier: 24.9 usd-cents/second, 4-30s.
    const SEEDANCE = 'togetherai:bytedance/seedance-2.5';
    const perSecond = 24.9 * 1_000_000;
    const holdUser = (name: string) =>
        makeActor({
            user: {
                id: 101,
                uuid: `together-video-${name}-${Date.now()}`,
                username: name,
            },
        });
    const outstanding = (actor: Actor) =>
        server.stores.creditHold.outstanding(actor.user!.uuid);
    const completed = (id: string) => ({
        id,
        status: 'completed',
        outputs: { video_url: `https://together/${id}.mp4` },
    });

    it('holds the clamped clip for the whole job and releases it once metered', async () => {
        const provider = makeProvider();
        const actor = holdUser('hold');
        let heldWhilePolling = -1;
        videosCreateMock.mockResolvedValueOnce({ id: 'job-held' });
        videosRetrieveMock.mockImplementationOnce(async () => {
            heldWhilePolling = await outstanding(actor);
            return completed('job-held');
        });

        await withTestActor(
            () =>
                provider.generate({
                    prompt: 'hi',
                    model: SEEDANCE,
                    seconds: 10,
                }),
            actor,
        );

        expect(heldWhilePolling).toBe(Math.round(10 * perSecond));
        expect(await outstanding(actor)).toBe(0);
    });

    // Usage is recorded only when a job finishes, minutes later, so a job
    // started meanwhile must be clamped to what the first leaves uncommitted.
    it('clamps a concurrent job to the balance the first one leaves', async () => {
        const provider = makeProvider();
        const actor = holdUser('concurrent');
        // A balance that buys 15.5 seconds, with holds subtracted for real.
        remainingUsageSpy.mockRestore();
        vi.spyOn(server.services.metering, 'getAllowedUsage').mockResolvedValue(
            {
                remaining: 15.5 * perSecond,
                monthUsageAllowance: 15.5 * perSecond,
                addons: {},
            } as never,
        );
        let finishFirst: () => void = () => {};
        videosCreateMock
            .mockResolvedValueOnce({ id: 'job-first' })
            .mockResolvedValueOnce({ id: 'job-second' });
        videosRetrieveMock
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        finishFirst = () => resolve(completed('job-first'));
                    }),
            )
            .mockResolvedValueOnce(completed('job-second'));

        const first = withTestActor(
            () =>
                provider.generate({
                    prompt: 'first',
                    model: SEEDANCE,
                    seconds: 10,
                }),
            actor,
        );
        await vi.waitFor(() =>
            expect(videosRetrieveMock).toHaveBeenCalledTimes(1),
        );
        await withTestActor(
            () =>
                provider.generate({
                    prompt: 'second',
                    model: SEEDANCE,
                    seconds: 10,
                }),
            actor,
        );
        finishFirst();
        await first;

        const sent = videosCreateMock.mock.calls.map(([body]) => body.seconds);
        expect(sent).toEqual(['10', '5']);
        expect(await outstanding(actor)).toBe(0);
    });

    it('prices the clamp and the hold at the model cost factor', async () => {
        const provider = makeProvider();
        const actor = holdUser('factor');
        // 10.5 seconds at list price; doubled, it buys 5.
        remainingUsageSpy.mockResolvedValue(10.5 * perSecond);
        const doubled = (_key: string, event: { factor: number }) => {
            event.factor = 2;
        };
        let heldWhilePolling = -1;
        videosCreateMock.mockResolvedValueOnce({ id: 'job-factor' });
        videosRetrieveMock.mockImplementationOnce(async () => {
            heldWhilePolling = await outstanding(actor);
            return completed('job-factor');
        });

        server.clients.event.on('ai.cost.factor.*', doubled);
        try {
            await withTestActor(
                () =>
                    provider.generate({
                        prompt: 'hi',
                        model: SEEDANCE,
                        seconds: 10,
                    }),
                actor,
            );
        } finally {
            server.clients.event.off('ai.cost.factor.*', doubled);
        }

        expect(videosCreateMock.mock.calls[0]![0].seconds).toBe('5');
        expect(heldWhilePolling).toBe(Math.round(5 * perSecond * 2));
    });

    it("holds a per-clip model's price for the job", async () => {
        const provider = makeProvider();
        const actor = holdUser('per-clip');
        let heldWhilePolling = -1;
        videosCreateMock.mockResolvedValueOnce({ id: 'job-clip' });
        videosRetrieveMock.mockImplementationOnce(async () => {
            heldWhilePolling = await outstanding(actor);
            return completed('job-clip');
        });

        await withTestActor(
            () => provider.generate({ prompt: 'hi', model: DIRECTOR }),
            actor,
        );

        // The director model is 28 cents per video.
        expect(heldWhilePolling).toBe(28 * 1_000_000);
        expect(await outstanding(actor)).toBe(0);
    });

    it('holds through a disconnected job and releases it once metered', async () => {
        const provider = makeProvider();
        const actor = holdUser('abort');
        const abort = new AbortController();
        abort.abort();
        let heldWhilePolling = -1;
        videosCreateMock.mockResolvedValueOnce({ id: 'job-gone' });
        videosRetrieveMock.mockImplementationOnce(async () => {
            heldWhilePolling = await outstanding(actor);
            return completed('job-gone');
        });

        await withTestActor(() => {
            Context.set('abortSignal', abort.signal);
            return provider.generate({ prompt: 'hi', model: SEEDANCE });
        }, actor);
        expect(heldWhilePolling).toBeGreaterThan(0);
        expect(incrementUsageSpy).toHaveBeenCalledTimes(1);
        expect(await outstanding(actor)).toBe(0);
    });
});

// ── Cost reporting & metering ───────────────────────────────────────

describe('TogetherVideoProvider.generate metering', () => {
    it('meters one usage line per video at the per-video cents × 1e6 rate', async () => {
        const provider = makeProvider();
        videosCreateMock.mockResolvedValueOnce({ id: 'job-1' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-1',
            status: 'completed',
            outputs: { video_url: 'https://together/out.mp4' },
        });

        await withTestActor(() =>
            provider.generate({
                prompt: 'hi',
                model: 'togetherai:minimax/video-01-director',
            }),
        );

        // The director model is 28 cents per video → 28_000_000 microcents.
        const directorModel = TOGETHER_VIDEO_GENERATION_MODELS.find(
            (m) => m.model === 'minimax/video-01-director',
        )!;
        const expectedCost = directorModel.costs['per-video'] * 1_000_000;

        expect(incrementUsageSpy).toHaveBeenCalledTimes(1);
        const [, usageType, count, cost] = incrementUsageSpy.mock.calls[0]!;
        expect(usageType).toBe('together-video:minimax/video-01-director');
        expect(count).toBe(1);
        expect(cost).toBe(expectedCost);
    });

    it('bills the cost Together reports on the finished job when present', async () => {
        const provider = makeProvider();
        videosCreateMock.mockResolvedValueOnce({ id: 'job-1' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-1',
            status: 'completed',
            outputs: { cost: 0.31, video_url: 'https://together/out.mp4' },
        });

        await withTestActor(() =>
            provider.generate({
                prompt: 'hi',
                model: 'togetherai:minimax/video-01-director',
            }),
        );

        const [, , count, cost] = incrementUsageSpy.mock.calls[0]!;
        expect(count).toBe(1);
        // $0.31 → 31 cents → 31,000,000 microcents, not the 28-cent catalog rate.
        expect(cost).toBe(31_000_000);
    });

    it('does NOT meter when the job fails', async () => {
        const provider = makeProvider();
        videosCreateMock.mockResolvedValueOnce({ id: 'job-fail' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-fail',
            status: 'failed',
            error: { message: 'boom' },
        });

        await expect(
            withTestActor(() => provider.generate({ prompt: 'hi' })),
        ).rejects.toThrow();
        expect(incrementUsageSpy).not.toHaveBeenCalled();
    });
});

// ── Error paths ─────────────────────────────────────────────────────

describe('TogetherVideoProvider.generate error paths', () => {
    it('propagates SDK errors thrown from videos.create and does not meter', async () => {
        const provider = makeProvider();
        const apiError = new Error('upstream blew up');
        videosCreateMock.mockRejectedValueOnce(apiError);

        await expect(
            withTestActor(() => provider.generate({ prompt: 'hi' })),
        ).rejects.toBe(apiError);
        expect(incrementUsageSpy).not.toHaveBeenCalled();
    });
});

// ── Unified keyframe names ─────────────────────────────────────────

describe('TogetherVideoProvider.generate input_reference / last_frame', () => {
    const completeJob = () => {
        videosCreateMock.mockResolvedValueOnce({ id: 'job-kf' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-kf',
            status: 'completed',
            outputs: { video_url: 'https://together/kf.mp4' },
        });
    };

    it('maps input_reference and last_frame onto first/last frame_images', async () => {
        const provider = makeProvider();
        completeJob();

        await withTestActor(() =>
            provider.generate({
                prompt: 'hi',
                model: 'togetherai:bytedance/seedance-2.5',
                input_reference: 'https://example.com/first.png',
                last_frame: 'https://example.com/last.png',
            }),
        );

        expect(videosCreateMock.mock.calls[0]![0].frame_images).toEqual([
            { input_image: 'https://example.com/first.png', frame: 'first' },
            { input_image: 'https://example.com/last.png', frame: 'last' },
        ]);
    });

    it('lets an explicit frame_images win over input_reference', async () => {
        const provider = makeProvider();
        completeJob();

        await withTestActor(() =>
            provider.generate({
                prompt: 'hi',
                input_reference: 'https://example.com/ignored.png',
                frame_images: [
                    { input_image: 'https://example.com/keyframe.png', frame: 0 },
                ] as never,
            }),
        );

        expect(videosCreateMock.mock.calls[0]![0].frame_images).toEqual([
            { input_image: 'https://example.com/keyframe.png', frame: 0 },
        ]);
    });
});

describe('TogetherVideoProvider.generate input_video', () => {
    const FLUX = 'togetherai:black-forest-labs/flux-3';
    // The head of an MP4: an `ftyp` box with an `isom` brand.
    const MP4 = Buffer.concat([
        Buffer.from([0, 0, 0, 0x18]),
        Buffer.from('ftypisom', 'latin1'),
        Buffer.from([0, 0, 2, 0]),
        Buffer.from('isomiso2', 'latin1'),
        Buffer.from('mdat-frames', 'latin1'),
    ]);
    const mp4DataUri = `data:video/mp4;base64,${MP4.toString('base64')}`;

    const completeJob = () => {
        videosCreateMock.mockResolvedValueOnce({ id: 'job-v2v' });
        videosRetrieveMock.mockResolvedValueOnce({
            id: 'job-v2v',
            status: 'completed',
            outputs: { video_url: 'https://together/v2v.mp4' },
        });
    };

    const makeUser = async (): Promise<{ actor: Actor; userId: number }> => {
        const username = `together-v2v-${Math.random().toString(36).slice(2, 10)}`;
        const created = await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
            free_storage: 100 * 1024 * 1024,
            requires_email_confirmation: false,
        });
        await generateDefaultFsentries(
            server.clients.db,
            server.stores.user,
            created,
        );
        const user = (await server.stores.user.getById(created.id))!;
        return {
            userId: user.id,
            actor: {
                user: {
                    id: user.id,
                    uuid: user.uuid,
                    username: user.username,
                    email: user.email ?? null,
                    email_confirmed: true,
                } as Actor['user'],
            },
        };
    };

    it('passes a URL through as the source video and bills the editing rate', async () => {
        const provider = makeProvider();
        completeJob();

        await withTestActor(() =>
            provider.generate({
                prompt: 'Make this dog a dinosaur.',
                model: FLUX,
                seconds: 6,
                input_video: 'https://example.com/dog.mp4',
            }),
        );

        const sent = videosCreateMock.mock.calls[0]![0];
        expect(sent.model).toBe('black-forest-labs/FLUX-3');
        expect(sent.media).toEqual({
            source_video: 'https://example.com/dog.mp4',
        });
        const [, , count, cost] = incrementUsageSpy.mock.calls[0]!;
        expect(count).toBe(6);
        expect(cost).toBe(43 * 6 * 1_000_000);
    });

    it.each([1, 2, 3, 4, 4.99])(
        'rejects an editing balance covering only %s seconds before creating a job',
        async (affordableSeconds) => {
            remainingUsageSpy.mockResolvedValueOnce(
                affordableSeconds * 43 * 1_000_000,
            );

            await expect(
                withTestActor(() =>
                    makeProvider().generate({
                        prompt: 'Make this dog a dinosaur.',
                        model: FLUX,
                        seconds: 10,
                        input_video: 'https://example.com/dog.mp4',
                    }),
                ),
            ).rejects.toMatchObject({
                statusCode: 402,
                legacyCode: 'insufficient_funds',
            });
            expect(videosCreateMock).not.toHaveBeenCalled();
            expect(incrementUsageSpy).not.toHaveBeenCalled();
        },
    );

    it.each([
        [10, 5, 5],
        [10, 7.5, 7],
        [2, 30, 5],
        [25, 30, 20],
    ])(
        'bounds a %s-second edit with credit for %s seconds to %s seconds',
        async (requestedSeconds, affordableSeconds, expectedSeconds) => {
            remainingUsageSpy.mockResolvedValueOnce(
                affordableSeconds * 43 * 1_000_000,
            );
            completeJob();

            await withTestActor(() =>
                makeProvider().generate({
                    prompt: 'Make this dog a dinosaur.',
                    model: FLUX,
                    seconds: requestedSeconds,
                    input_video: 'https://example.com/dog.mp4',
                }),
            );

            expect(videosCreateMock.mock.calls[0]![0].seconds).toBe(
                String(expectedSeconds),
            );
            const [, , count, cost] = incrementUsageSpy.mock.calls[0]!;
            expect(count).toBe(expectedSeconds);
            expect(cost).toBe(expectedSeconds * 43 * 1_000_000);
        },
    );

    it.each([2, 25])(
        'keeps the text-only duration behavior for %s seconds',
        async (seconds) => {
            remainingUsageSpy.mockResolvedValueOnce(seconds * 29 * 1_000_000);
            completeJob();

            await withTestActor(() =>
                makeProvider().generate({
                    prompt: 'A dinosaur.',
                    model: FLUX,
                    seconds,
                }),
            );

            const sent = videosCreateMock.mock.calls[0]![0];
            expect(sent.seconds).toBe(String(seconds));
            expect(sent.media).toBeUndefined();
            const [, , count, cost] = incrementUsageSpy.mock.calls[0]!;
            expect(count).toBe(seconds);
            expect(cost).toBe(seconds * 29 * 1_000_000);
        },
    );

    it('sends a small data URI inline, typed by its bytes', async () => {
        const provider = makeProvider();
        const { actor } = await makeUser();
        completeJob();
        await withTestActor(
            () =>
                provider.generate({
                    prompt: 'Make this dog a dinosaur.',
                    model: FLUX,
                    input_video: `data:application/octet-stream;base64,${MP4.toString('base64')}`,
                }),
            actor,
        );
        expect(videosCreateMock.mock.calls[0]![0].media).toEqual({
            source_video: mp4DataUri,
        });
    });

    it("hands Together a short-lived signed URL to the caller's own Puter file", async () => {
        const provider = makeProvider();
        const { actor, userId } = await makeUser();
        const path = `/${actor.user.username}/dog.tmp`;
        await server.services.fs.write(userId, {
            fileMetadata: {
                path,
                size: MP4.byteLength,
                contentType: 'application/octet-stream',
            },
            fileContent: MP4,
        });
        completeJob();
        await withTestActor(
            () =>
                provider.generate({
                    prompt: 'Make this dog a dinosaur.',
                    model: FLUX,
                    input_video: path,
                }),
            actor,
        );

        const url = videosCreateMock.mock.calls[0]![0].media.source_video;
        const params = new URL(url).searchParams;
        expect(params.get('X-Amz-Expires')).toBe('1140');
        expect(params.get('response-content-type')).toBe('video/mp4');
        const fetched = await fetch(url);
        expect(Buffer.from(await fetched.arrayBuffer())).toEqual(MP4);
    });

    it('reads a Puter file only once credit is held', async () => {
        const provider = makeProvider();
        const { actor, userId } = await makeUser();
        const path = `/${actor.user.username}/dog.mp4`;
        await server.services.fs.write(userId, {
            fileMetadata: {
                path,
                size: MP4.byteLength,
                contentType: 'video/mp4',
            },
            fileContent: MP4,
        });
        const read = vi.spyOn(server.stores.s3Object, 'getObjectStream');
        remainingUsageSpy.mockResolvedValueOnce(0);

        await expect(
            withTestActor(
                () =>
                    provider.generate({
                        prompt: 'Make this dog a dinosaur.',
                        model: FLUX,
                        input_video: path,
                    }),
                actor,
            ),
        ).rejects.toMatchObject({ statusCode: 402 });
        expect(read).not.toHaveBeenCalled();
        expect(videosCreateMock).not.toHaveBeenCalled();
    });

    it("refuses another user's Puter file before creating a job", async () => {
        const provider = makeProvider();
        const owner = await makeUser();
        const intruder = await makeUser();
        const path = `/${owner.actor.user.username}/private.mp4`;
        await server.services.fs.write(owner.userId, {
            fileMetadata: {
                path,
                size: MP4.byteLength,
                contentType: 'video/mp4',
            },
            fileContent: MP4,
        });

        const err = await withTestActor(
            () =>
                provider.generate({
                    prompt: 'hi',
                    model: FLUX,
                    input_video: path,
                }),
            intruder.actor,
        ).then(
            () => null,
            (e: unknown) => e,
        );
        expect([403, 404]).toContain(
            (err as { statusCode?: number } | null)?.statusCode,
        );
        expect(videosCreateMock).not.toHaveBeenCalled();
    });

    it.each([
        ['a non-string', { input_video: 42 }, 'input_video must be a video URL, data URI or Puter file path'],
        [
            'an image input alongside',
            { input_video: mp4DataUri, input_reference: 'https://example.com/a.png' },
            'input_video cannot be combined with image inputs',
        ],
        [
            'image bytes',
            { input_video: `data:image/png;base64,${Buffer.from('not a video').toString('base64')}` },
            'input_video must be an MP4, QuickTime, WebM or Matroska video',
        ],
    ])('refuses %s before creating a job', async (_label, args, message) => {
        const provider = makeProvider();
        const { actor } = await makeUser();
        await expect(
            withTestActor(
                () =>
                    provider.generate({
                        prompt: 'hi',
                        model: FLUX,
                        ...args,
                    } as never),
                actor,
            ),
        ).rejects.toMatchObject({ statusCode: 400, message });
        expect(videosCreateMock).not.toHaveBeenCalled();
        expect(incrementUsageSpy).not.toHaveBeenCalled();
    });
});
