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
 * Offline unit tests for BytePlusImageProvider.
 *
 * Boots a real PuterServer (in-memory sqlite + dynamo + s3 + mock redis) and
 * constructs BytePlusImageProvider directly against the live wired
 * `MeteringService` so the recording side is exercised end-to-end. Ark's image
 * API is OpenAI-compatible so the OpenAI SDK is mocked at the module boundary;
 * that's the real network egress point.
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
import { BYTEPLUS_IMAGE_GENERATION_MODELS } from './models.js';
import { BytePlusImageProvider } from './BytePlusImageProvider.js';

// -- OpenAI SDK mock -------------------------------------------------

const { generateMock, openAICtor } = vi.hoisted(() => ({
    generateMock: vi.fn(),
    openAICtor: vi.fn(),
}));

vi.mock('openai', () => {
    const OpenAICtor = vi.fn().mockImplementation(function (
        this: Record<string, unknown>,
        opts: unknown,
    ) {
        openAICtor(opts);
        this.images = { generate: generateMock };
        // Some sibling providers boot through the same SDK module.
        this.chat = { completions: { create: vi.fn() } };
        this.post = vi.fn();
    });
    return { OpenAI: OpenAICtor, default: { OpenAI: OpenAICtor } };
});

// -- Test harness ----------------------------------------------------

let server: PuterServer;
let admitSpy: MockInstance<MeteringService['reserveCreditsIfAffordable']>;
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

const makeProvider = (
    config: { apiKey?: string; apiBaseUrl?: string } = {},
) =>
    new BytePlusImageProvider(
        {
            apiKey: config.apiKey ?? 'test-key',
            ...(config.apiBaseUrl ? { apiBaseUrl: config.apiBaseUrl } : {}),
        },
        aiMetering(),
    );

beforeEach(() => {
    generateMock.mockReset();
    openAICtor.mockReset();
    admitSpy = vi.spyOn(server.services.metering, 'reserveCreditsIfAffordable');
    batchIncrementUsagesSpy = vi.spyOn(
        server.services.metering,
        'batchIncrementUsages',
    );
});

afterEach(() => {
    vi.restoreAllMocks();
});

const sampleResponse = { data: [{ url: 'https://ark.example/img/1' }] };

const findModel = (id: string) =>
    BYTEPLUS_IMAGE_GENERATION_MODELS.find((m) => m.id === id)!;

// -- Construction ----------------------------------------------------

describe('BytePlusImageProvider construction', () => {
    it('defaults the OpenAI SDK to the ap-southeast ModelArk base URL', () => {
        makeProvider();
        expect(openAICtor).toHaveBeenCalledWith({
            apiKey: 'test-key',
            fetch: expect.any(Function),
            baseURL: 'https://ark.ap-southeast.bytepluses.com/api/v3',
            maxRetries: 0,
        });
    });

    it('honors a configured apiBaseUrl (region selection)', () => {
        makeProvider({
            apiBaseUrl: 'https://ark.eu-west.bytepluses.com/api/v3',
        });
        expect(openAICtor).toHaveBeenCalledWith({
            apiKey: 'test-key',
            fetch: expect.any(Function),
            baseURL: 'https://ark.eu-west.bytepluses.com/api/v3',
            maxRetries: 0,
        });
    });

    it('throws when no apiKey is supplied', () => {
        expect(
            () => new BytePlusImageProvider({ apiKey: '' }, aiMetering()),
        ).toThrow(/API key/i);
    });
});

// -- Model catalog ---------------------------------------------------

describe('BytePlusImageProvider model catalog', () => {
    it('returns seedream-5-0-lite as the default', () => {
        expect(makeProvider().getDefaultModel()).toBe(
            'seedream-5-0-lite-260128',
        );
    });

    it('exposes the static catalog verbatim', () => {
        expect(makeProvider().models()).toBe(
            BYTEPLUS_IMAGE_GENERATION_MODELS,
        );
    });
});

// -- test_mode / validation / credit gate ----------------------------

describe('BytePlusImageProvider.generate gates', () => {
    it('returns the canned sample URL in test_mode without side effects', async () => {
        const result = await withTestActor(() =>
            makeProvider().generate({ prompt: 'x', test_mode: true }),
        );
        expect(result).toBe(
            'https://puter-sample-data.puter.site/image_example.png',
        );
        expect(admitSpy).not.toHaveBeenCalled();
        expect(generateMock).not.toHaveBeenCalled();
    });

    it('throws 400 on a missing or blank prompt', async () => {
        await expect(
            withTestActor(() =>
                makeProvider().generate({
                    prompt: undefined as unknown as string,
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        await expect(
            withTestActor(() => makeProvider().generate({ prompt: '  ' })),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(generateMock).not.toHaveBeenCalled();
    });

    it('throws 402 BEFORE hitting ModelArk when the actor lacks credits', async () => {
        admitSpy.mockResolvedValueOnce(null);
        await expect(
            withTestActor(() => makeProvider().generate({ prompt: 'hi' })),
        ).rejects.toMatchObject({ statusCode: 402 });
        expect(generateMock).not.toHaveBeenCalled();
        expect(batchIncrementUsagesSpy).not.toHaveBeenCalled();
    });

    it('holds the image cost while ModelArk runs and releases it afterwards', async () => {
        const actor = makeActor({
            user: { id: 92, uuid: `ark-hold-${Date.now()}`, username: 'hold' },
        });
        let heldDuringCall = -1;
        generateMock.mockImplementationOnce(async () => {
            heldDuringCall = await server.stores.creditHold.outstanding(
                actor.user!.uuid,
            );
            return sampleResponse;
        });

        await withTestActor(
            () =>
                makeProvider().generate({
                    model: 'seedream-4-0',
                    prompt: 'hi',
                }),
            actor,
        );

        expect(heldDuringCall).toBe(
            findModel('seedream-4-0-250828').costs['per-image'] * 1_000_000,
        );
        // The hold stays until the usage write lands.
        await vi.waitFor(async () =>
            expect(
                await server.stores.creditHold.outstanding(actor.user!.uuid),
            ).toBe(0),
        );
    });
});

// -- Model resolution ------------------------------------------------

describe('BytePlusImageProvider.generate model resolution', () => {
    it('falls back to the default model for unknown ids', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        await withTestActor(() =>
            makeProvider().generate({ model: 'nope', prompt: 'hi' }),
        );
        expect(generateMock.mock.calls[0]![0].model).toBe(
            'seedream-5-0-lite-260128',
        );
    });

    it('resolves series and byteplus-prefixed aliases to the dated id', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        await withTestActor(() =>
            makeProvider().generate({
                model: 'byteplus/seedream-4-0',
                prompt: 'hi',
            }),
        );
        expect(generateMock.mock.calls[0]![0].model).toBe(
            'seedream-4-0-250828',
        );
    });

    it('resolves the undated seedream-5-0 alias to the lite snapshot', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        await withTestActor(() =>
            makeProvider().generate({ model: 'seedream-5-0', prompt: 'hi' }),
        );
        expect(generateMock.mock.calls[0]![0].model).toBe(
            'seedream-5-0-lite-260128',
        );
    });
});

// -- Request shape ---------------------------------------------------

describe('BytePlusImageProvider.generate request shape', () => {
    it('sends the tier keyword size (Ark default 2K), url format and no watermark', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        await withTestActor(() =>
            makeProvider().generate({ prompt: 'a red dot' }),
        );
        const sent = generateMock.mock.calls[0]![0];
        expect(sent.size).toBe('2K');
        expect(sent.response_format).toBe('url');
        expect(sent.watermark).toBe(false);
        expect(sent.image).toBeUndefined();
    });

    it('maps quality to the tier keyword case-insensitively', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        await withTestActor(() =>
            makeProvider().generate({
                model: 'seedream-4-0',
                prompt: 'hi',
                quality: '1.5K',
            }),
        );
        expect(generateMock.mock.calls[0]![0].size).toBe('2K');
    });

    it('resolves an aspect ratio + tier to the documented pixel size', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        await withTestActor(() =>
            makeProvider().generate({
                model: 'seedream-4-0',
                prompt: 'hi',
                quality: '1k',
                imageSize: { w: 16, h: 9, kind: 'aspect' },
            }),
        );
        expect(generateMock.mock.calls[0]![0].size).toBe('1424x800');
    });

    // seedream-4-5 and the 5.0 series reject anything under 3,686,400 pixels,
    // which rules out every 1K/1.5K size — both the tier keyword and the
    // aspect-ratio mapping have to land on 2K.
    it('snaps a sub-minimum tier up to the smallest the model accepts', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        await withTestActor(() =>
            makeProvider().generate({
                model: 'seedream-4-5',
                prompt: 'hi',
                quality: '1k',
            }),
        );
        expect(generateMock.mock.calls[0]![0].size).toBe('2K');

        generateMock.mockResolvedValueOnce(sampleResponse);
        await withTestActor(() =>
            makeProvider().generate({
                prompt: 'hi',
                quality: '1.5k',
                imageSize: { w: 16, h: 9, kind: 'aspect' },
            }),
        );
        expect(generateMock.mock.calls[1]![0].size).toBe('2848x1600');
    });

    it.each([
        ['seedream-4-0', 512, 512, '2048x2048'],
        ['seedream-5-0-lite', 640, 360, '2848x1600'],
        ['dola-seedream-5-0-pro', 640, 360, '2816x1584'],
    ])(
        'preserves small pixel pairs as aspect hints for %s',
        async (model, w, h, size) => {
            generateMock.mockResolvedValueOnce(sampleResponse);
            await withTestActor(() =>
                makeProvider().generate({
                    model: String(model),
                    prompt: 'hi',
                    imageSize: { w: Number(w), h: Number(h), kind: 'aspect' },
                }),
            );
            expect(generateMock.mock.calls[0][0].size).toBe(size);
        },
    );

    it('passes explicit pixel dimensions straight through', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        await withTestActor(() =>
            makeProvider().generate({
                model: 'seedream-4-0',
                prompt: 'hi',
                imageSize: { w: 2048, h: 1024, kind: 'pixels' },
            }),
        );
        expect(generateMock.mock.calls[0]![0].size).toBe('2048x1024');
    });

    it('rejects explicit pixel dimensions below a 2K-only model minimum', async () => {
        // The default model (seedream-5-0-lite) only accepts >= 3,686,400 px,
        // so a size that passes the generic floor still fails pre-flight
        // instead of round-tripping to Ark for a 400.
        await expect(
            withTestActor(() =>
                makeProvider().generate({
                    prompt: 'hi',
                    imageSize: { w: 2048, h: 1024, kind: 'pixels' },
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(generateMock).not.toHaveBeenCalled();
    });

    it('reduces w:h to lowest terms when mapping an aspect ratio', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        await withTestActor(() =>
            makeProvider().generate({
                model: 'seedream-4-0',
                prompt: 'hi',
                quality: '1k',
                imageSize: { w: 32, h: 18, kind: 'aspect' },
            }),
        );
        expect(generateMock.mock.calls[0]![0].size).toBe('1424x800');
    });

    it('rejects explicit pixel dimensions outside Ark limits', async () => {
        await expect(
            withTestActor(() =>
                makeProvider().generate({
                    prompt: 'hi',
                    imageSize: { w: 6000, h: 6000, kind: 'pixels' },
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(generateMock).not.toHaveBeenCalled();
    });

    it('sends a URL input image untouched', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        await withTestActor(() =>
            makeProvider().generate({
                model: 'seedream-4-0',
                prompt: 'add a hat',
                input_image: 'https://example.com/cat.png',
            }),
        );
        const sent = generateMock.mock.calls[0]![0];
        expect(sent.model).toBe('seedream-4-0-250828');
        expect(sent.image).toBe('https://example.com/cat.png');
    });
});

// -- Input images ----------------------------------------------------

describe('BytePlusImageProvider.generate input images', () => {
    const PNG = 'data:image/png;base64,iVBORw0KGgo=';

    it('sends a single input image as a string and multiple as an array', async () => {
        generateMock.mockResolvedValue(sampleResponse);

        await withTestActor(() =>
            makeProvider().generate({ prompt: 'hi', input_images: [PNG] }),
        );
        expect(generateMock.mock.calls[0]![0].image).toBe(PNG);

        await withTestActor(() =>
            makeProvider().generate({
                prompt: 'hi',
                input_images: [PNG, PNG],
            }),
        );
        expect(generateMock.mock.calls[1]![0].image).toEqual([PNG, PNG]);
    });

    it('wraps raw base64 into a data URI using the mime hint', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        await withTestActor(() =>
            makeProvider().generate({
                prompt: 'hi',
                input_image: 'AAAA',
                input_image_mime_type: 'image/webp',
            }),
        );
        expect(generateMock.mock.calls[0]![0].image).toBe(
            'data:image/webp;base64,AAAA',
        );
    });

    it.each(['dola-seedream-5-0-pro', 'dola-seedream-5-0-flash'])(
        'rejects more input images than %s accepts',
        async (model) => {
            await expect(
                withTestActor(() =>
                    makeProvider().generate({
                        model,
                        prompt: 'hi',
                        input_images: Array(11).fill(PNG),
                    }),
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
            expect(generateMock).not.toHaveBeenCalled();
        },
    );

    it('accepts up to 14 input images on the other seedream models', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        await withTestActor(() =>
            makeProvider().generate({
                model: 'seedream-5-0-lite',
                prompt: 'hi',
                input_images: Array(14).fill(PNG),
            }),
        );
        expect(generateMock).toHaveBeenCalledTimes(1);
    });
});

// -- Metering --------------------------------------------------------

describe('BytePlusImageProvider.generate metering', () => {
    it('meters flat per-image models at their catalog rate', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        await withTestActor(() =>
            makeProvider().generate({ model: 'seedream-4-0', prompt: 'hi' }),
        );
        const [, entries] = batchIncrementUsagesSpy.mock.calls[0]!;
        expect(entries).toEqual([
            {
                usageType:
                    'byteplus-image-generation:seedream-4-0-250828:per-image',
                usageAmount: 1,
                costOverride:
                    findModel('seedream-4-0-250828').costs['per-image'] *
                    1_000_000,
            },
        ]);
    });

    it('bills seedream 5.0 flash at its flat rate, even for 2K output and extra inputs', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        await withTestActor(() =>
            makeProvider().generate({
                model: 'dola-seedream-5-0-flash',
                prompt: 'hi',
                quality: '2k',
                input_images: Array(3).fill('data:image/png;base64,iVBORw0KGgo='),
            }),
        );
        const [, entries] = batchIncrementUsagesSpy.mock.calls[0]!;
        expect(entries).toEqual([
            {
                usageType:
                    'byteplus-image-generation:dola-seedream-5-0-flash-260915:per-image',
                usageAmount: 1,
                costOverride: 1.8 * 1_000_000,
            },
        ]);
    });

    it('bills the pro model at the high tier for 2K output', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        await withTestActor(() =>
            makeProvider().generate({
                model: 'dola-seedream-5-0-pro',
                prompt: 'hi',
            }),
        );
        const [, entries] = batchIncrementUsagesSpy.mock.calls[0]!;
        const pro = findModel('dola-seedream-5-0-pro-260628');
        expect(entries).toEqual([
            {
                usageType:
                    'byteplus-image-generation:dola-seedream-5-0-pro-260628:output:2k',
                usageAmount: 1,
                costOverride: pro.costs['output:2k'] * 1_000_000,
            },
        ]);
    });

    it('bills the pro model at the low tier for 1k/1.5k output', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        await withTestActor(() =>
            makeProvider().generate({
                model: 'dola-seedream-5-0-pro',
                prompt: 'hi',
                quality: '1.5k',
            }),
        );
        const [, entries] = batchIncrementUsagesSpy.mock.calls[0]!;
        expect(
            (entries as Array<{ usageType: string }>)[0].usageType,
        ).toBe(
            'byteplus-image-generation:dola-seedream-5-0-pro-260628:output:1.5k',
        );
    });

    it('bills pro input images from the second one on (first is free)', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        const PNG = 'data:image/png;base64,iVBORw0KGgo=';
        await withTestActor(() =>
            makeProvider().generate({
                model: 'dola-seedream-5-0-pro',
                prompt: 'hi',
                input_images: [PNG, PNG, PNG],
            }),
        );
        const pro = findModel('dola-seedream-5-0-pro-260628');
        const [, entries] = batchIncrementUsagesSpy.mock.calls[0]!;
        const inputEntry = (
            entries as Array<{
                usageType: string;
                usageAmount: number;
                costOverride: number;
            }>
        ).find((e) => e.usageType.endsWith(':input_image'))!;
        expect(inputEntry.usageAmount).toBe(2);
        expect(inputEntry.costOverride).toBe(
            2 * pro.costs.input_image * 1_000_000,
        );
    });

    it('does not bill input images on flat-rate models', async () => {
        generateMock.mockResolvedValueOnce(sampleResponse);
        const PNG = 'data:image/png;base64,iVBORw0KGgo=';
        await withTestActor(() =>
            makeProvider().generate({
                model: 'seedream-4-5',
                prompt: 'hi',
                input_images: [PNG, PNG, PNG],
            }),
        );
        const [, entries] = batchIncrementUsagesSpy.mock.calls[0]!;
        expect(entries).toHaveLength(1);
    });
});

// -- Response handling -----------------------------------------------

describe('BytePlusImageProvider.generate response handling', () => {
    it('falls back to a data URI when the response carries b64_json', async () => {
        generateMock.mockResolvedValueOnce({
            data: [{ b64_json: 'AAAA', output_format: 'png' }],
        });
        const result = await withTestActor(() =>
            makeProvider().generate({ prompt: 'hi' }),
        );
        expect(result).toBe('data:image/png;base64,AAAA');
    });

    it('surfaces a per-image upstream error as 400 without metering', async () => {
        generateMock.mockResolvedValueOnce({
            data: [{ error: { code: 'x', message: 'moderated' } }],
        });
        await expect(
            withTestActor(() => makeProvider().generate({ prompt: 'hi' })),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(batchIncrementUsagesSpy).not.toHaveBeenCalled();
    });

    it('throws when the response has no usable image data', async () => {
        generateMock.mockResolvedValueOnce({ data: [{}] });
        await expect(
            withTestActor(() => makeProvider().generate({ prompt: 'hi' })),
        ).rejects.toThrow(/unexpected response/);
        expect(batchIncrementUsagesSpy).not.toHaveBeenCalled();
    });
});

describe('BytePlusImageProvider model-specific output sizes', () => {
    it.each([
        ['seedream-5-0-lite-260128', '3k', '3072x3072'],
        ['seedream-5-0-lite-260128', '4k', '4096x4096'],
        ['seedream-4-5-251128', '4k', '4096x4096'],
        ['seedream-4-0-250828', '4k', '4096x4096'],
    ])('supports %s at %s', async (model, quality, size) => {
        generateMock.mockResolvedValueOnce({
            data: [{ url: 'https://example.com/image.png' }],
        });
        await withTestActor(() =>
            makeProvider().generate({
                model,
                quality,
                prompt: 'a landscape',
                imageSize: { w: 1, h: 1, kind: 'aspect' },
            }),
        );
        expect(generateMock).toHaveBeenCalledWith(
            expect.objectContaining({ size }),
        );
    });

    it('accepts explicit 4K pixels for Lite but rejects them for Pro', async () => {
        generateMock.mockResolvedValueOnce({
            data: [{ url: 'https://example.com/image.png' }],
        });
        await withTestActor(() =>
            makeProvider().generate({
                model: 'seedream-5-0-lite-260128',
                prompt: 'a landscape',
                imageSize: { w: 4096, h: 4096, kind: 'pixels' },
            }),
        );
        expect(generateMock).toHaveBeenCalledWith(
            expect.objectContaining({ size: '4096x4096' }),
        );
        await expect(
            withTestActor(() =>
                makeProvider().generate({
                    model: 'dola-seedream-5-0-pro-260628',
                    prompt: 'a landscape',
                    imageSize: { w: 4096, h: 4096, kind: 'pixels' },
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });
});

it('labels BytePlus base64 by its image signature', async () => {
    generateMock.mockResolvedValueOnce({
        data: [{ b64_json: 'iVBORw0KGgo=' }],
    });
        const result = await withTestActor(() =>
            makeProvider().generate({ prompt: 'hi' }),
        );
    expect(result).toBe('data:image/png;base64,iVBORw0KGgo=');
});

it.each([
    { w: 2048.5, h: 2048 },
    { w: 2048, h: 2048.5 },
])('rejects fractional pixel dimensions %j before billing', async (ratio) => {
    await expect(
        withTestActor(() =>
            makeProvider().generate({
                prompt: 'hi',
                model: 'seedream-4-5-251128',
                imageSize: { ...ratio, kind: 'pixels' },
            }),
        ),
    ).rejects.toMatchObject({ statusCode: 400, legacyCode: 'bad_request' });
    expect(admitSpy).not.toHaveBeenCalled();
    expect(generateMock).not.toHaveBeenCalled();
});

it('maps a nearby aspect hint to the closest supported BytePlus aspect', async () => {
    generateMock.mockResolvedValueOnce({
        data: [{ url: 'https://example.com/out.jpg' }],
    });
    await withTestActor(() =>
        makeProvider().generate({
            prompt: 'hi',
            model: 'dola-seedream-5-0-pro-260628',
            imageSize: { w: 17, h: 10, kind: 'aspect' },
        }),
    );
    expect(generateMock).toHaveBeenCalledWith(
        expect.objectContaining({ size: '2816x1584' }),
    );
});
