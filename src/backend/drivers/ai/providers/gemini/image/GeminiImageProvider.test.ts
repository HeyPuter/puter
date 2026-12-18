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
 * Offline unit tests for GeminiImageProvider.
 *
 * Boots a real PuterServer (in-memory sqlite + dynamo + s3 + mock redis) and
 * constructs GeminiImageProvider directly against the live wired
 * `MeteringService` so the recording side runs end-to-end. The Google GenAI SDK
 * is mocked at the module boundary — that's the real network egress point.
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

import { makeActor } from '../../../../../core/actor.js';
import type { MeteringService } from '../../../../../services/metering/MeteringService.js';
import { PuterServer } from '../../../../../server.js';
import { setupTestServer } from '../../../../../testUtil.js';
import { withTestActor } from '../../../shared/integrationTestUtil.js';
import { withAiCostFactor } from '../../../../../util/aiCostFactor.js';
import { unreadUsageWarnings } from '../../../../../util/aiUnreadUsageTestUtil.js';
import {
    GEMINI_IMAGE_TIMEOUT_MS,
    GeminiImageProvider,
} from './GeminiImageProvider.js';

// ── Google GenAI SDK mock ───────────────────────────────────────────

const { generateContentMock, googleAICtor } = vi.hoisted(
    () => ({
        generateContentMock: vi.fn(),
        googleAICtor: vi.fn(),
    }),
);

vi.mock('@google/genai', () => {
    const GoogleGenAI = vi.fn().mockImplementation(function (
        this: Record<string, unknown>,
        opts: unknown,
    ) {
        googleAICtor(opts);
        this.models = {
            generateContent: generateContentMock,
        };
    });
    return { GoogleGenAI };
});

// Stub the URL→data-URI normalizer so URL inputs stay offline; keep the rest real.
const { toBase64DataUriMock } = vi.hoisted(() => ({
    toBase64DataUriMock: vi.fn(),
}));

vi.mock('../../../interfaces/image/inputImage.js', async (orig) => ({
    ...(await orig<typeof import('../../../interfaces/image/inputImage.js')>()),
    toBase64DataUri: toBase64DataUriMock,
}));

// ── Test harness ────────────────────────────────────────────────────

let server: PuterServer;
let admitSpy: MockInstance<MeteringService['reserveCreditsIfAffordable']>;
let incrementUsageSpy: MockInstance<MeteringService['incrementUsage']>;
let batchIncrementUsagesSpy: MockInstance<
    MeteringService['batchIncrementUsages']
>;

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
        'ai-image',
    );

const makeProvider = () =>
    new GeminiImageProvider({ apiKey: 'test-key' }, aiMetering());

beforeEach(() => {
    generateContentMock.mockReset();
    toBase64DataUriMock.mockReset();
    googleAICtor.mockReset();
    admitSpy = vi.spyOn(server.services.metering, 'reserveCreditsIfAffordable');
    incrementUsageSpy = vi.spyOn(server.services.metering, 'incrementUsage');
    batchIncrementUsagesSpy = vi.spyOn(
        server.services.metering,
        'batchIncrementUsages',
    );
});

afterEach(() => {
    vi.restoreAllMocks();
});

// ── Construction ────────────────────────────────────────────────────

describe('GeminiImageProvider construction', () => {
    it('constructs the GoogleGenAI SDK with the configured api key', () => {
        makeProvider();
        expect(googleAICtor).toHaveBeenCalledTimes(1);
        expect(googleAICtor).toHaveBeenCalledWith({ apiKey: 'test-key' });
    });

    it('throws when no apiKey is supplied', () => {
        expect(
            () => new GeminiImageProvider({ apiKey: '' }, aiMetering()),
        ).toThrow(/API key/i);
    });
});

// ── Model catalog ───────────────────────────────────────────────────

describe('Gemini image response errors', () => {
    it.each([new SyntaxError('Invalid JSON'), new TypeError('Invalid response')])(
        'classifies an unreadable SDK response as an upstream failure',
        async (error) => {
            generateContentMock.mockRejectedValueOnce(error);
            await expect(
                withTestActor(() =>
                    makeProvider().generate({
                        model: 'gemini-3.1-flash-image',
                        prompt: 'A cup',
                    }),
                ),
            ).rejects.toMatchObject({
                statusCode: 502,
                legacyCode: 'upstream_failed',
            });
            expect(incrementUsageSpy).not.toHaveBeenCalled();
        },
    );

    it('gives up at its deadline with a TimeoutError and charges nothing', async () => {
        const realTimeout = AbortSignal.timeout.bind(AbortSignal);
        vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
            ms === GEMINI_IMAGE_TIMEOUT_MS
                ? AbortSignal.abort(new DOMException('late', 'TimeoutError'))
                : realTimeout(ms),
        );
        generateContentMock.mockImplementationOnce(
            async ({ config }: { config: { abortSignal: AbortSignal } }) => {
                config.abortSignal.throwIfAborted();
                return {};
            },
        );
        await expect(
            withTestActor(() =>
                makeProvider().generate({
                    model: 'gemini-3.1-flash-image',
                    prompt: 'A cup',
                }),
            ),
        ).rejects.toMatchObject({
            name: 'TimeoutError',
            message: 'Gemini request timed out',
        });
        expect(incrementUsageSpy).not.toHaveBeenCalled();
    });

    it('preserves a transport failure with a socket cause', async () => {
        const error = new TypeError('fetch failed', {
            cause: Object.assign(new Error('Connection reset'), {
                code: 'ECONNRESET',
            }),
        });
        generateContentMock.mockRejectedValueOnce(error);
        await expect(
            withTestActor(() =>
                makeProvider().generate({
                    model: 'gemini-3.1-flash-image',
                    prompt: 'A cup',
                }),
            ),
        ).rejects.toBe(error);
    });
});

// ── test_mode bypass ────────────────────────────────────────────────

describe('GeminiImageProvider.generate test_mode', () => {
    it('returns the canned sample URL without hitting credits or the SDK', async () => {
        const provider = makeProvider();
        const result = await withTestActor(() =>
            provider.generate({ prompt: 'something', test_mode: true }),
        );

        expect(result).toBe(
            'https://puter-sample-data.puter.site/image_example.png',
        );
        expect(admitSpy).not.toHaveBeenCalled();
        expect(generateContentMock).not.toHaveBeenCalled();
    });
});

// ── Argument validation ─────────────────────────────────────────────

describe('GeminiImageProvider.generate argument validation', () => {
    it('throws 400 on Flash path when an input image has no detectable mime type and no override', async () => {
        const provider = makeProvider();

        await expect(
            withTestActor(() =>
                provider.generate({
                    model: 'gemini-3.1-flash-lite-image',
                    prompt: 'edit',
                    input_images: ['NOT-A-DATA-URI-AND-NOT-RECOGNIZED'],
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(generateContentMock).not.toHaveBeenCalled();
    });

    it.each([
        ['gemini-3-pro-image', 'high'],
        ['gemini-3-pro-image', ' 8K '],
        ['gemini-3.1-flash-lite-image', '2K'],
    ])(
        'rejects an unsupported quality tier %s/%j before pricing',
        async (model, quality) => {
            await expect(
                withTestActor(() =>
                    makeProvider().generate({ model, prompt: 'hi', quality }),
                ),
            ).rejects.toMatchObject({
                statusCode: 400,
                legacyCode: 'bad_request',
                message: expect.stringContaining('Unsupported quality tier'),
            });
            expect(admitSpy).not.toHaveBeenCalled();
            expect(generateContentMock).not.toHaveBeenCalled();
        },
    );

    it('resolves quality case-insensitively to the catalog tier', async () => {
        generateContentMock.mockResolvedValueOnce({
            candidates: [
                {
                    content: {
                        parts: [
                            {
                                inlineData: {
                                    mimeType: 'image/png',
                                    data: 'BASE64IMG',
                                },
                            },
                        ],
                    },
                },
            ],
            usageMetadata: { promptTokenCount: 12 },
        });
        await withTestActor(() =>
            makeProvider().generate({
                model: 'gemini-3-pro-image',
                prompt: 'hi',
                quality: ' 2k ',
            }),
        );
        expect(generateContentMock).toHaveBeenCalledWith(
            expect.objectContaining({
                config: expect.objectContaining({
                    imageConfig: expect.objectContaining({ imageSize: '2K' }),
                }),
            }),
        );
    });
});

// ── generateContent (Flash) path ────────────────────────────────────

describe('GeminiImageProvider.generate Flash path (generateContent)', () => {
    const inlineImageResponse = {
        candidates: [
            {
                content: {
                    parts: [
                        {
                            inlineData: {
                                mimeType: 'image/png',
                                data: 'BASE64IMG',
                            },
                        },
                    ],
                },
            },
        ],
        usageMetadata: {
            promptTokenCount: 12,
            candidatesTokenCount: 1500,
            candidatesTokensDetails: [
                { modality: 'IMAGE', tokenCount: 1290 },
            ],
            thoughtsTokenCount: 0,
        },
    };

    it('normalizes the MIME hint of an input image whose type is not detectable', async () => {
        generateContentMock.mockResolvedValueOnce(inlineImageResponse);
        await withTestActor(() =>
            makeProvider().generate({
                model: 'gemini-3.1-flash-lite-image',
                prompt: 'edit',
                input_image: 'UNRECOGNIZED',
                input_image_mime_type: ' Image/PNG ',
            }),
        );
        expect(generateContentMock.mock.calls[0]![0].contents).toContainEqual({
            inlineData: { mimeType: 'image/png', data: 'UNRECOGNIZED' },
        });
    });

    it('ignores a MIME hint that is not an image type', async () => {
        await expect(
            withTestActor(() =>
                makeProvider().generate({
                    model: 'gemini-3.1-flash-lite-image',
                    prompt: 'edit',
                    input_image: 'UNRECOGNIZED',
                    input_image_mime_type: 'text/plain',
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(generateContentMock).not.toHaveBeenCalled();
    });

    it('takes a missing prompt count from the reported total', async () => {
        const charged = async (usageMetadata: Record<string, unknown>) => {
            batchIncrementUsagesSpy.mockClear();
            generateContentMock.mockResolvedValueOnce({
                ...inlineImageResponse,
                usageMetadata,
            });
            await withTestActor(() =>
                makeProvider().generate({
                    model: 'gemini-3.1-flash-lite-image',
                    prompt: 'edit',
                }),
            );
            return batchIncrementUsagesSpy.mock.calls.map((call) =>
                call.slice(1),
            );
        };
        const { promptTokenCount: _omitted, ...withoutPrompt } =
            inlineImageResponse.usageMetadata;

        const reported = await charged({
            ...withoutPrompt,
            promptTokenCount: 900,
        });
        expect(reported.length).toBeGreaterThan(0);
        expect(
            await charged({ ...withoutPrompt, totalTokenCount: 2400 }),
        ).toEqual(reported);
    });

    it.each(['gemini-3-pro-image-preview', 'gemini-3.1-flash-image-preview'])(
        'routes %s to its stable endpoint and accepts equivalent pixel ratios',
        async (model) => {
            generateContentMock.mockResolvedValueOnce(inlineImageResponse);
            await withTestActor(() =>
                makeProvider().generate({
                    model,
                    prompt: 'a landscape',
                    ratio: { w: 1600, h: 900 },
                }),
            );
            expect(generateContentMock).toHaveBeenCalledWith(
                expect.objectContaining({
                    model: model.replace('-preview', ''),
                    config: expect.objectContaining({
                        imageConfig: expect.objectContaining({
                            aspectRatio: '16:9',
                        }),
                    }),
                }),
            );
        },
    );

    it('routes nano-banana-pro-preview to gemini-3-pro-image', async () => {
        generateContentMock.mockResolvedValueOnce(inlineImageResponse);
        await withTestActor(() =>
            makeProvider().generate({ model: 'nano-banana-pro-preview', prompt: 'hi' }),
        );
        expect(generateContentMock.mock.calls[0]![0].model).toBe('gemini-3-pro-image');
    });

    it.each(['gemini-2.5-flash-image', 'gemini-2.5-flash-image-preview', 'nano-banana'])(
        'drops the deprecated %s instead of redirecting it',
        (model) => {
            const names = makeProvider()
                .models()
                .flatMap((m) => [m.id, ...(m.aliases ?? [])]);
            expect(names).not.toContain(model);
        },
    );

    it('forwards prompt + aspectRatio config and routes to generateContent', async () => {
        const provider = makeProvider();
        generateContentMock.mockResolvedValueOnce(inlineImageResponse);

        await withTestActor(() =>
            provider.generate({
                model: 'gemini-3.1-flash-lite-image',
                prompt: 'a tiny red dot',
                ratio: { w: 16, h: 9 },
            }),
        );

        const sent = generateContentMock.mock.calls[0]![0];
        expect(sent.model).toBe('gemini-3.1-flash-lite-image');
        expect(sent.contents[0]).toEqual({ text: 'a tiny red dot' });
        expect(sent.config.responseModalities).toEqual(['TEXT', 'IMAGE']);
        expect(sent.config.imageConfig.aspectRatio).toBe('16:9');
    });

    it('snaps an unlisted ratio to the nearest allowed aspect', async () => {
        const provider = makeProvider();
        generateContentMock.mockResolvedValueOnce(inlineImageResponse);

        await withTestActor(() =>
            provider.generate({
                model: 'gemini-3.1-flash-lite-image',
                prompt: 'hi',
                ratio: { w: 100, h: 99 }, // not in allowedRatios
            }),
        );

        const sent = generateContentMock.mock.calls[0]![0];
        // First allowedRatio is { w: 1, h: 1 }.
        expect(sent.config.imageConfig.aspectRatio).toBe('1:1');
    });

    it('returns a base64 data URL extracted from inlineData', async () => {
        const provider = makeProvider();
        generateContentMock.mockResolvedValueOnce(inlineImageResponse);

        const result = await withTestActor(() =>
            provider.generate({
                model: 'gemini-3.1-flash-lite-image',
                prompt: 'hi',
            }),
        );

        expect(result).toBe('data:image/png;base64,BASE64IMG');
    });

    it('fetches an http(s) URL input and sends it as an inlineData part', async () => {
        const provider = makeProvider();
        generateContentMock.mockResolvedValueOnce(inlineImageResponse);
        toBase64DataUriMock.mockResolvedValueOnce(
            'data:image/png;base64,URLBYTES',
        );

        await withTestActor(() =>
            provider.generate({
                model: 'gemini-3.1-flash-lite-image',
                prompt: 'add a hat',
                input_images: ['https://example.com/in.png'],
            }),
        );

        expect(toBase64DataUriMock).toHaveBeenCalledWith(
            'https://example.com/in.png',
            undefined,
        );
        const sent = generateContentMock.mock.calls[0]![0];
        expect(sent.contents).toContainEqual({
            inlineData: { mimeType: 'image/png', data: 'URLBYTES' },
        });
    });

    it('throws 400 when the SDK returns no inline image data', async () => {
        const provider = makeProvider();
        generateContentMock.mockResolvedValueOnce({
            candidates: [{ content: { parts: [{ text: 'no image here' }] } }],
            usageMetadata: {
                promptTokenCount: 5,
                candidatesTokenCount: 5,
                candidatesTokensDetails: [],
            },
        });

        await expect(
            withTestActor(() =>
                provider.generate({
                    model: 'gemini-3.1-flash-lite-image',
                    prompt: 'hi',
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('throws 402 BEFORE hitting Gemini when actor lacks credits', async () => {
        const provider = makeProvider();
        admitSpy.mockResolvedValueOnce(null);

        await expect(
            withTestActor(() =>
                provider.generate({
                    model: 'gemini-3.1-flash-lite-image',
                    prompt: 'hi',
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 402 });
        expect(generateContentMock).not.toHaveBeenCalled();
    });

    it('holds the estimate while Gemini runs and releases it afterwards', async () => {
        const provider = makeProvider();
        const actor = makeActor({
            user: {
                id: 71,
                uuid: `gemini-hold-${Date.now()}`,
                username: 'hold',
            },
        });
        let heldDuringCall = -1;
        generateContentMock.mockImplementationOnce(async () => {
            heldDuringCall = await server.stores.creditHold.outstanding(
                actor.user!.uuid,
            );
            return inlineImageResponse;
        });

        await withTestActor(
            () =>
                provider.generate({
                    model: 'gemini-3.1-flash-lite-image',
                    prompt: 'hi',
                }),
            actor,
        );

        const [, estimate] = admitSpy.mock.calls[0]!;
        expect(estimate).toBeGreaterThan(0);
        expect(heldDuringCall).toBe(Math.ceil(estimate));
        // The hold stays until the usage write lands.
        await vi.waitFor(async () =>
            expect(
                await server.stores.creditHold.outstanding(actor.user!.uuid),
            ).toBe(0),
        );
    });

    it('meters input + output:text + output:image as three batched line items at the model rates', async () => {
        const provider = makeProvider();
        generateContentMock.mockResolvedValueOnce(inlineImageResponse);

        await withTestActor(() =>
            provider.generate({
                model: 'gemini-3.1-flash-lite-image',
                prompt: 'hi',
            }),
        );

        // Flash-Lite Image costs: input=25, output=150, output_image=3000 (cents per 1M tokens).
        expect(batchIncrementUsagesSpy).toHaveBeenCalledTimes(1);
        const [, entries] = batchIncrementUsagesSpy.mock.calls[0]!;
        const types = (
            entries as Array<{ usageType: string; usageAmount: number }>
        ).map((e) => e.usageType);
        expect(types).toEqual([
            'gemini:gemini-3.1-flash-lite-image:input',
            'gemini:gemini-3.1-flash-lite-image:output:text',
            'gemini:gemini-3.1-flash-lite-image:output:image',
        ]);
        // Image-token amount comes from candidatesTokensDetails (modality=IMAGE).
        const imageEntry = (
            entries as Array<{ usageType: string; usageAmount: number }>
        ).find((e) => e.usageType.endsWith('output:image'));
        expect(imageEntry?.usageAmount).toBe(1290);
    });
});

it('maps a nearby aspect hint to the closest Gemini aspect', async () => {
    generateContentMock.mockResolvedValueOnce({
        candidates: [
            {
                content: {
                    parts: [
                        { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
                    ],
                },
            },
        ],
    });
    await withTestActor(() =>
        makeProvider().generate({
            prompt: 'hi',
            model: 'gemini-3.1-flash-lite-image',
            ratio: { w: 17, h: 10 },
        }),
    );
    expect(
        generateContentMock.mock.calls[0][0].config.imageConfig.aspectRatio,
    ).toBe('16:9');
});

describe('Gemini image standard pricing', () => {
    it('meters Flash Image 3.1 input and text at standard rather than batch rates', async () => {
        generateContentMock.mockResolvedValueOnce({
            candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }] } }],
            usageMetadata: {
                promptTokenCount: 100,
                candidatesTokenCount: 1200,
                candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 1120 }, { modality: 'TEXT', tokenCount: 80 }],
                thoughtsTokenCount: 20,
            },
        });
        await withTestActor(() => makeProvider().generate({ model: 'gemini-3.1-flash-image', prompt: 'A cup' }));
        expect(batchIncrementUsagesSpy).toHaveBeenCalledWith(expect.anything(), expect.arrayContaining([
            expect.objectContaining({ usageType: 'gemini:gemini-3.1-flash-image:input', costOverride: 5000 }),
            expect.objectContaining({ usageType: 'gemini:gemini-3.1-flash-image:output:text', costOverride: 30000 }),
            expect.objectContaining({ usageType: 'gemini:gemini-3.1-flash-image:output:image', costOverride: 6720000 }),
        ]));
    });
});

describe('Gemini Nano Banana image generation', () => {
    it.each([
        ['gemini-nano-banana-2.1', '1K', 1200, 'gemini-nano-banana-2.1'],
        ['google/gemini-nano-banana-2.1', '2K', 1680, 'gemini-nano-banana-2.1'],
        ['nano-banana-2.1', '4K', 3780, 'gemini-nano-banana-2.1'],
        ['gemini-nano-banana-3', '1K', 1120, 'gemini-nano-banana-3'],
        ['google/gemini-nano-banana-3', '2K', 1680, 'gemini-nano-banana-3'],
        ['nano-banana-3', '4K', 3780, 'gemini-nano-banana-3'],
        ['nano-banana-3', '8K', 11340, 'gemini-nano-banana-3'],
    ])(
        'routes %s and meters %s image output',
        async (model, quality, imageTokens, canonicalId) => {
            const actor = makeActor({
                user: { id: 95, uuid: `${canonicalId}-${quality}`, username: 'nano-test' },
            });
            await server.services.metering.updateAddonCredit(actor.user!.uuid!, 100_000_000);
            generateContentMock.mockResolvedValueOnce({
                candidates: [
                    {
                        content: {
                            parts: [
                                {
                                    inlineData: {
                                        mimeType: 'image/png',
                                        data: 'AAAA',
                                    },
                                },
                            ],
                        },
                    },
                ],
                usageMetadata: {
                    promptTokenCount: 100,
                    candidatesTokenCount: imageTokens + 80,
                    candidatesTokensDetails: [
                        { modality: 'IMAGE', tokenCount: imageTokens },
                        { modality: 'TEXT', tokenCount: 80 },
                    ],
                    thoughtsTokenCount: 20,
                },
            });
            const result = await withTestActor(() =>
                makeProvider().generate({ model, quality, prompt: 'A cup' }),
                actor,
            );
            expect(result).toBe('data:image/png;base64,AAAA');
            expect(generateContentMock).toHaveBeenCalledWith(
                expect.objectContaining({
                    model: canonicalId,
                    config: expect.objectContaining({
                        imageConfig: { aspectRatio: '1:1', imageSize: quality },
                    }),
                }),
            );
            expect(batchIncrementUsagesSpy).toHaveBeenCalledWith(
                expect.anything(),
                expect.arrayContaining([
                    expect.objectContaining({
                        usageType: `gemini:${canonicalId}:input`,
                        costOverride: 15000,
                    }),
                    expect.objectContaining({
                        usageType: `gemini:${canonicalId}:output:text`,
                        costOverride: 75000,
                    }),
                    expect.objectContaining({
                        usageType: `gemini:${canonicalId}:output:image`,
                        costOverride: imageTokens * 3000,
                    }),
                ]),
            );
        },
    );

    it('defaults to 1K and preserves input image editing', async () => {
        generateContentMock.mockResolvedValueOnce({
            candidates: [
                {
                    content: {
                        parts: [
                            {
                                inlineData: {
                                    mimeType: 'image/png',
                                    data: 'AAAA',
                                },
                            },
                        ],
                    },
                },
            ],
        });
        await withTestActor(() =>
            makeProvider().generate({
                model: 'gemini-nano-banana-2.1',
                prompt: 'Make it blue',
                input_image: 'data:image/png;base64,AAAA',
            }),
        );
        const request = generateContentMock.mock.calls[0][0];
        expect(request.config.imageConfig.imageSize).toBe('1K');
        // Input + 1120 image tokens at $30/1M + 1000 text tokens at $7.50/1M.
        expect(admitSpy).toHaveBeenCalledWith(expect.anything(), 4_194_450, undefined);
        expect(batchIncrementUsagesSpy).toHaveBeenCalledWith(
            expect.anything(),
            expect.arrayContaining([
                expect.objectContaining({
                    usageType: 'gemini:gemini-nano-banana-2.1:output:image',
                    usageAmount: 1120,
                    costOverride: 3_360_000,
                }),
            ]),
        );
        expect(request.contents).toContainEqual({
            inlineData: { mimeType: 'image/png', data: 'AAAA' },
        });
    });

    it('rejects 512px output before making a provider request', async () => {
        await expect(
            withTestActor(() =>
                makeProvider().generate({
                    model: 'gemini-nano-banana-2.1',
                    prompt: 'A cup',
                    quality: '512',
                }),
            ),
        ).rejects.toMatchObject({
            message: expect.stringContaining('Unsupported quality tier'),
        });
        expect(generateContentMock).not.toHaveBeenCalled();
    });

    it('keeps the existing provider default', () => {
        expect(makeProvider().getDefaultModel()).toBe('gemini-3.1-flash-image');
    });
});

describe('GeminiImageProvider unread usage fields', () => {
    const unread = (path: string) =>
        `[ai-chat] usage field ${path} on gemini:gemini-3.1-flash-lite-image is not read by metering`;
    const readFields = {
        promptTokenCount: 12,
        candidatesTokenCount: 1500,
        candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 1290 }],
        thoughtsTokenCount: 20,
    };
    const generate = async (usageMetadata: Record<string, unknown>) => {
        generateContentMock.mockResolvedValueOnce({
            candidates: [
                {
                    content: {
                        parts: [
                            {
                                inlineData: {
                                    mimeType: 'image/png',
                                    data: 'AAAA',
                                },
                            },
                        ],
                    },
                },
            ],
            usageMetadata,
        });
        await withTestActor(() =>
            makeProvider().generate({
                model: 'gemini-3.1-flash-lite-image',
                prompt: 'hi',
            }),
        );
    };

    it('stays quiet for a usage of only the fields metering reads', async () => {
        expect(await unreadUsageWarnings(() => generate(readFields))).toEqual(
            [],
        );
    });

    it('names the documented fields metering does not read', async () => {
        const documented = {
            promptTokenCount: 12,
            cachedContentTokenCount: 4,
            candidatesTokenCount: 1500,
            toolUsePromptTokenCount: 3,
            thoughtsTokenCount: 20,
            totalTokenCount: 1535,
            promptTokensDetails: [{ modality: 'TEXT', tokenCount: 12 }],
            cacheTokensDetails: [{ modality: 'TEXT', tokenCount: 4 }],
            candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 1290 }],
            toolUsePromptTokensDetails: [{ modality: 'TEXT', tokenCount: 3 }],
            serviceTier: 'STANDARD',
        };
        expect(await unreadUsageWarnings(() => generate(documented))).toEqual([
            unread('cachedContentTokenCount'),
            unread('toolUsePromptTokenCount'),
            unread('totalTokenCount'),
            unread('cacheTokensDetails[].tokenCount'),
            unread('toolUsePromptTokensDetails[].tokenCount'),
        ]);
    });

    it('warns once about an unknown count and charges the same', async () => {
        await generate(readFields);
        const plain = batchIncrementUsagesSpy.mock.calls[0];
        batchIncrementUsagesSpy.mockClear();
        const warnings = await unreadUsageWarnings(async () => {
            await generate({ ...readFields, probeImageTokenCount: 9 });
            await generate({ ...readFields, probeImageTokenCount: 9 });
        });
        expect(warnings).toEqual([unread('probeImageTokenCount')]);
        expect(batchIncrementUsagesSpy.mock.calls).toEqual([plain, plain]);
    });
});
