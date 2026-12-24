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
 * Offline unit tests for OpenAiImageProvider.
 *
 * Boots a real PuterServer (in-memory sqlite + dynamo + s3 + mock redis) and
 * constructs OpenAiImageProvider directly against the live wired
 * `MeteringService`. The OpenAI SDK is mocked at the module boundary; that's
 * the real network egress point. Covers the gpt-image-* models (token-priced),
 * gpt-image-2 (open-ended size with the runtime-clamping normalizer), and
 * image-to-image editing via `input_images` (the `images.edit` endpoint).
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

import type { MeteringService } from '../../../../../services/metering/MeteringService.js';
import { SYSTEM_ACTOR, makeActor } from '../../../../../core/actor.js';
import { PuterServer } from '../../../../../server.js';
import { setupTestServer } from '../../../../../testUtil.js';
import {
    expectedIdentifierFields,
    makeActorMatrix,
    sentIdentifierFields,
    withTestActor,
} from '../../../shared/integrationTestUtil.js';
import { withAiCostFactor } from '../../../../../util/aiCostFactor.js';
import { unreadUsageWarnings } from '../../../../../util/aiUnreadUsageTestUtil.js';
import { OpenAiImageProvider } from './OpenAiImageProvider.js';

// ── OpenAI SDK mock ─────────────────────────────────────────────────

const { generateMock, editMock, toFileMock, openAICtor } = vi.hoisted(() => ({
    generateMock: vi.fn(),
    editMock: vi.fn(),
    toFileMock: vi.fn(async (data: unknown, name: unknown, opts: unknown) => ({
        __file: true,
        name,
        type: (opts as { type?: string } | undefined)?.type,
        data,
    })),
    openAICtor: vi.fn(),
}));

vi.mock('openai', () => {
    const OpenAICtor = vi.fn().mockImplementation(function (
        this: Record<string, unknown>,
        opts: unknown,
    ) {
        openAICtor(opts);
        this.images = { generate: generateMock, edit: editMock };
        this.chat = { completions: { create: vi.fn() } };
    });
    return {
        OpenAI: OpenAICtor,
        default: { OpenAI: OpenAICtor },
        toFile: toFileMock,
    };
});

// Keep URL inputs offline at the network boundary; the rest stays real.
const { secureFetchMock } = vi.hoisted(() => ({
    secureFetchMock: vi.fn(),
}));

vi.mock('../../../../../util/secureHttp.js', async (orig) => ({
    ...(await orig<typeof import('../../../../../util/secureHttp.js')>()),
    secureFetch: secureFetchMock,
}));

// ── Test harness ────────────────────────────────────────────────────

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

const makeProvider = () =>
    new OpenAiImageProvider({ apiKey: 'test-key' }, aiMetering());

beforeEach(() => {
    generateMock.mockReset();
    editMock.mockReset();
    secureFetchMock.mockReset();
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

// ── Construction ────────────────────────────────────────────────────

describe('OpenAiImageProvider construction', () => {
    it('constructs the OpenAI SDK with the configured api key', () => {
        makeProvider();
        expect(openAICtor).toHaveBeenCalledTimes(1);
        expect(openAICtor).toHaveBeenCalledWith({
            apiKey: 'test-key',
            fetch: expect.any(Function),
            maxRetries: 0,
        });
    });
});

// ── Model catalog ───────────────────────────────────────────────────

describe('OpenAiImageProvider model catalog', () => {
    it('returns gpt-image-2.6-flare as the default', () => {
        const provider = makeProvider();
        expect(provider.getDefaultModel()).toBe('gpt-image-2.6-flare');
    });

    it('drops the deprecated gpt-image-1 family and chatgpt-image-latest', () => {
        const provider = makeProvider();
        const names = provider
            .models()
            .flatMap((m) => [m.id, ...(m.aliases ?? [])]);
        for (const id of [
            'gpt-image-1',
            'gpt-image-1-mini',
            'gpt-image-1.5',
            'chatgpt-image-latest',
        ]) {
            expect(names).not.toContain(id);
            expect(names).not.toContain(`openai/${id}`);
        }
    });

    it('no longer exposes any dall-e models', () => {
        const provider = makeProvider();
        expect(provider.models().some((m) => m.id.startsWith('dall-e'))).toBe(
            false,
        );
    });
});

// ── test_mode bypass ────────────────────────────────────────────────

describe('OpenAiImageProvider.generate test_mode', () => {
    it('returns the canned sample URL without hitting credits or the SDK', async () => {
        const provider = makeProvider();
        const result = await withTestActor(() =>
            provider.generate({ prompt: 'something', test_mode: true }),
        );
        expect(result).toBe(
            'https://puter-sample-data.puter.site/image_example.png',
        );
        expect(admitSpy).not.toHaveBeenCalled();
        expect(generateMock).not.toHaveBeenCalled();
    });
});

// ── Credit gate ─────────────────────────────────────────────────────

describe('OpenAiImageProvider.generate credit gate', () => {
    it('waits for the real usage write before returning an image', async () => {
        const actor = makeActor({
            user: {
                id: 62,
                uuid: `image-write-${Date.now()}`,
                username: 'metered',
            },
        });
        const redis = server.clients.redis as unknown as {
            meterIncr: (...args: string[]) => Promise<unknown>;
        };
        const realIncr = redis.meterIncr.bind(redis);
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        let blocked = false;
        vi.spyOn(redis, 'meterIncr').mockImplementation(async (...args) => {
            const actorKey = `:actor:${actor.user!.uuid}:`;
            if (!blocked && args.some((arg) => arg.includes(actorKey))) {
                blocked = true;
                await held;
            }
            return realIncr(...args);
        });
        generateMock.mockResolvedValueOnce({
            data: [{ url: 'https://image.example/result.png' }],
        });
        const provider = makeProvider();
        let finished = false;
        const generating = withTestActor(
            () =>
                provider.generate({
                    model: 'gpt-image-2',
                    prompt: 'an image',
                    ratio: { w: 1024, h: 1024 },
                }),
            actor,
        ).then((result) => {
            finished = true;
            return result;
        });
        try {
            await vi.waitFor(() => expect(blocked).toBe(true));
            expect(finished).toBe(false);
        } finally {
            release();
            await generating;
        }
    });

    it('throws 402 BEFORE hitting OpenAI when actor lacks credits', async () => {
        const provider = makeProvider();
        admitSpy.mockResolvedValueOnce(null);
        await expect(
            withTestActor(() =>
                provider.generate({
                    model: 'gpt-image-2',
                    prompt: 'hi',
                    ratio: { w: 1024, h: 1024 },
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 402 });
        expect(generateMock).not.toHaveBeenCalled();
    });

    it('holds the estimate while OpenAI runs and releases it afterwards', async () => {
        const provider = makeProvider();
        const actor = makeActor({
            user: { id: 61, uuid: `oai-hold-${Date.now()}`, username: 'hold' },
        });
        let heldDuringCall = -1;
        generateMock.mockImplementationOnce(async () => {
            heldDuringCall = await server.stores.creditHold.outstanding(
                actor.user!.uuid,
            );
            return { data: [{ url: 'https://oai.example/img.png' }] };
        });

        await withTestActor(
            () =>
                provider.generate({
                    model: 'gpt-image-2',
                    prompt: 'hi',
                    ratio: { w: 1024, h: 1024 },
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
});

// ── Output extraction ──────────────────────────────────────────────

describe('OpenAiImageProvider.generate output extraction', () => {
    const gptResponse = (data: unknown) => ({
        data,
        usage: {
            input_tokens: 100,
            output_tokens: 800,
            input_tokens_details: {
                text_tokens: 100,
                image_tokens: 0,
                cached_tokens: 0,
            },
        },
    });

    it('returns response.data[0].url when the SDK returns a url', async () => {
        const provider = makeProvider();
        generateMock.mockResolvedValueOnce(
            gptResponse([{ url: 'https://oai.example/img.png' }]),
        );

        const result = await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2',
                prompt: 'hi',
                ratio: { w: 1024, h: 1024 },
            }),
        );

        expect(result).toBe('https://oai.example/img.png');
    });

    it('falls back to a base64 data URL when SDK returns b64_json instead of url', async () => {
        const provider = makeProvider();
        generateMock.mockResolvedValueOnce(gptResponse([{ b64_json: 'AAAA' }]));

        const result = await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2',
                prompt: 'hi',
                ratio: { w: 1024, h: 1024 },
            }),
        );

        expect(result).toBe('data:image/png;base64,AAAA');
    });
});

describe('OpenAiImageProvider.generate user identifier', () => {
    it('sends the actor uuid and effective app uid as the user field', async () => {
        const provider = makeProvider();
        generateMock.mockResolvedValue({
            data: [{ url: 'https://oai.example/img.png' }],
        });

        for (const actor of makeActorMatrix()) {
            await withTestActor(
                () =>
                    provider.generate({
                        model: 'gpt-image-2',
                        prompt: 'hi',
                        ratio: { w: 1024, h: 1024 },
                    }),
                actor,
            );
        }

        const fields = ['user'];
        expect(sentIdentifierFields(generateMock.mock.calls, fields)).toEqual(
            expectedIdentifierFields(fields),
        );
    });
});

// ── input_images / edit endpoint ───────────────────────────────────

describe('OpenAiImageProvider.generate input_images (edit endpoint)', () => {
    const editResponse = {
        data: [{ b64_json: 'AAAA' }],
        usage: {
            input_tokens: 600,
            output_tokens: 800,
            input_tokens_details: {
                text_tokens: 40,
                image_tokens: 560,
                cached_tokens: 0,
            },
        },
    };

    const PNG = 'data:image/png;base64,iVBORw0KGgo=';

    it('routes input_images to images.edit (not generate) with image files set', async () => {
        const provider = makeProvider();
        editMock.mockResolvedValueOnce(editResponse);

        await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2',
                prompt: 'add a hat',
                ratio: { w: 1024, h: 1024 },
                input_images: [PNG, PNG],
            }),
        );

        expect(generateMock).not.toHaveBeenCalled();
        expect(editMock).toHaveBeenCalledTimes(1);
        const sent = editMock.mock.calls[0]![0];
        expect(sent.model).toBe('gpt-image-2');
        expect(sent.prompt).toBe('add a hat');
        // Two input images → array of uploadables.
        expect(Array.isArray(sent.image)).toBe(true);
        expect(sent.image).toHaveLength(2);
    });

    it('sends the actor user identifier on the edit request like generation does', async () => {
        const provider = makeProvider();
        editMock.mockResolvedValueOnce(editResponse);

        await withTestActor(
            () =>
                provider.generate({
                    model: 'gpt-image-2',
                    prompt: 'add a hat',
                    ratio: { w: 1024, h: 1024 },
                    input_images: [PNG],
                }),
            makeActorMatrix()[1],
        );

        const sent = editMock.mock.calls[0]![0];
        expect(sent.user).toBe('puter-u42-app-abc');
    });

    it('meters an :input line at the image_input token rate when the edit response reports image tokens', async () => {
        const provider = makeProvider();
        editMock.mockResolvedValueOnce(editResponse);

        await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2',
                prompt: 'add a hat',
                ratio: { w: 1024, h: 1024 },
                input_images: [PNG],
            }),
        );

        const [, entries] = batchIncrementUsagesSpy.mock.calls[0]!;
        const inputEntry = (
            entries as Array<{ usageType: string; costOverride: number }>
        ).find((e) => e.usageType.endsWith(':input'));
        expect(inputEntry?.usageType).toBe(
            'openai:gpt-image-2:low:1024x1024:input',
        );
        // gpt-image-2: text_input=500, image_input=800 (cents/1M tokens).
        // 40 text + 560 image tokens → (40*500 + 560*800)/1e6 cents.
        const expectedCents = (40 * 500 + 560 * 800) / 1_000_000;
        expect(inputEntry?.costOverride).toBe(
            Math.ceil(expectedCents * 1_000_000),
        );
    });

    it('folds singular input_image into the edit path with a single uploadable', async () => {
        const provider = makeProvider();
        editMock.mockResolvedValueOnce(editResponse);

        await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2',
                prompt: 'add a hat',
                ratio: { w: 1024, h: 1024 },
                input_image: PNG,
            }),
        );

        expect(editMock).toHaveBeenCalledTimes(1);
        const sent = editMock.mock.calls[0]![0];
        // Single image → not wrapped in an array.
        expect(Array.isArray(sent.image)).toBe(false);
        expect((sent.image as { __file?: boolean }).__file).toBe(true);
    });

    it('fetches an http(s) URL input and sends the bytes to images.edit', async () => {
        const provider = makeProvider();
        editMock.mockResolvedValueOnce(editResponse);
        secureFetchMock.mockResolvedValueOnce(
            new Response(Buffer.from('iVBORw0KGgo=', 'base64'), {
                headers: { 'content-type': 'image/png' },
            }),
        );

        await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2',
                prompt: 'add a hat',
                ratio: { w: 1024, h: 1024 },
                input_images: ['https://example.com/in.png'],
            }),
        );

        expect(secureFetchMock).toHaveBeenCalledWith(
            'https://example.com/in.png',
            { signal: expect.any(AbortSignal) },
        );
        expect(generateMock).not.toHaveBeenCalled();
        expect(editMock).toHaveBeenCalledTimes(1);
        const sent = editMock.mock.calls[0]![0];
        expect((sent.image as { __file?: boolean }).__file).toBe(true);
    });
});

// ── gpt-image (token-priced) request shape & metering ──────────────

describe('OpenAiImageProvider.generate gpt-image-* request shape', () => {
    const gptResponse = {
        data: [{ b64_json: 'AAAA' }],
        usage: {
            input_tokens: 100,
            output_tokens: 800,
            input_tokens_details: {
                text_tokens: 100,
                image_tokens: 0,
                cached_tokens: 0,
            },
        },
    };

    it('uses quality:size pricing key and defaults quality to "low" on the wire', async () => {
        const provider = makeProvider();
        generateMock.mockResolvedValueOnce(gptResponse);

        await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2',
                prompt: 'hi',
                ratio: { w: 1024, h: 1024 },
            }),
        );

        const sent = generateMock.mock.calls[0]![0];
        expect(sent.model).toBe('gpt-image-2');
        expect(sent.size).toBe('1024x1024');
        // No caller-supplied quality → provider sends 'low'.
        expect(sent.quality).toBe('low');
    });

    it('matches quality tiers case-insensitively, like the other providers', async () => {
        const provider = makeProvider();
        generateMock.mockResolvedValueOnce(gptResponse);

        await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2',
                prompt: 'hi',
                quality: ' HIGH ',
                ratio: { w: 1024, h: 1024 },
            }),
        );

        expect(generateMock.mock.calls[0]![0].quality).toBe('high');
    });

    it('meters input + output as two batched line items at token rates', async () => {
        const provider = makeProvider();
        generateMock.mockResolvedValueOnce(gptResponse);

        await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2',
                prompt: 'hi',
                ratio: { w: 1024, h: 1024 },
            }),
        );

        // gpt-image-2 rates: text_input=500, image_output=3000 (cents/1M tokens).
        expect(batchIncrementUsagesSpy).toHaveBeenCalledTimes(1);
        const [, entries] = batchIncrementUsagesSpy.mock.calls[0]!;
        const types = (entries as Array<{ usageType: string }>).map(
            (e) => e.usageType,
        );
        expect(types).toEqual(
            expect.arrayContaining([
                'openai:gpt-image-2:low:1024x1024:input',
                'openai:gpt-image-2:low:1024x1024:output',
            ]),
        );
    });
});

// -- gpt-image-2.5 family --

describe('OpenAiImageProvider gpt-image-2.5 models', () => {
    const gptResponse = {
        data: [{ b64_json: 'AAAA' }],
        usage: {
            input_tokens: 100,
            output_tokens: 800,
            input_tokens_details: {
                text_tokens: 100,
                image_tokens: 0,
                cached_tokens: 0,
            },
        },
    };

    it.each(['gpt-image-2.5-sunburst', 'gpt-image-2.5-flare'])(
        '%s takes open-ended sizes and the xhigh/max quality tiers',
        (id) => {
            const model = makeProvider()
                .models()
                .find((m) => m.id === id);
            expect(model).toBeDefined();
            expect(model!.allowedQualityLevels).toEqual([
                'low',
                'medium',
                'high',
                'xhigh',
                'max',
                'auto',
            ]);
            expect(model!.allowedRatios).toBeUndefined();
        },
    );

    it('sends the xhigh tier upstream and meters it under that price key', async () => {
        const provider = makeProvider();
        generateMock.mockResolvedValueOnce(gptResponse);

        await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2.5-sunburst',
                prompt: 'hi',
                quality: 'xhigh',
                ratio: { w: 1024, h: 1024 },
            }),
        );

        expect(generateMock.mock.calls[0]![0].quality).toBe('xhigh');
        const [, entries] = batchIncrementUsagesSpy.mock.calls[0]!;
        const types = (entries as Array<{ usageType: string }>).map(
            (e) => e.usageType,
        );
        expect(types).toEqual(
            expect.arrayContaining([
                'openai:gpt-image-2.5-sunburst:xhigh:1024x1024:input',
                'openai:gpt-image-2.5-sunburst:xhigh:1024x1024:output',
            ]),
        );
    });

    it('bills output at the reported token count, not the estimate', async () => {
        const provider = makeProvider();
        generateMock.mockResolvedValueOnce(gptResponse);

        await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2.5-flare',
                prompt: 'hi',
                quality: 'max',
                ratio: { w: 1024, h: 1024 },
            }),
        );

        const [, entries] = batchIncrementUsagesSpy.mock.calls[0]!;
        const output = (
            entries as Array<{ usageType: string; costOverride: number }>
        ).find((e) => e.usageType.endsWith(':output'))!;
        // 800 output tokens at image_output=3000 cents/1M = 2.4 cents.
        expect(output.costOverride).toBe(2_400_000);
    });

    it('estimates fewer output tokens per quality tier than gpt-image-2', async () => {
        const provider = makeProvider();
        generateMock.mockResolvedValue(gptResponse);

        await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2',
                prompt: 'hi',
                quality: 'medium',
                ratio: { w: 1024, h: 1024 },
            }),
        );
        await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2.5-sunburst',
                prompt: 'hi',
                quality: 'medium',
                ratio: { w: 1024, h: 1024 },
            }),
        );

        // Latent factor 48 vs 24 at the medium tier.
        const gptImage2Estimate = admitSpy.mock.calls[0]![1];
        const gptImage25Estimate = admitSpy.mock.calls[1]![1];
        expect(gptImage25Estimate).toBeLessThan(gptImage2Estimate);
    });

    it('scales the credit gate up for the max tier', async () => {
        const provider = makeProvider();
        generateMock.mockResolvedValue(gptResponse);

        await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2.5-sunburst',
                prompt: 'hi',
                quality: 'high',
                ratio: { w: 1024, h: 1024 },
            }),
        );
        await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2.5-sunburst',
                prompt: 'hi',
                quality: 'max',
                ratio: { w: 1024, h: 1024 },
            }),
        );

        const highEstimate = admitSpy.mock.calls[0]![1];
        const maxEstimate = admitSpy.mock.calls[1]![1];
        expect(maxEstimate).toBeGreaterThan(highEstimate);
    });
});

// ── gpt-image-2 size normalizer ────────────────────────────────────

describe('OpenAiImageProvider.generate gpt-image-2 size normalizer', () => {
    const gptResponse = {
        data: [{ b64_json: 'AAAA' }],
        usage: {
            input_tokens: 1,
            output_tokens: 1,
            input_tokens_details: {
                text_tokens: 1,
                image_tokens: 0,
                cached_tokens: 0,
            },
        },
    };

    it('snaps undersized ratios into the [655360, 8294400] pixel budget on multiples of 16', async () => {
        const provider = makeProvider();
        generateMock.mockResolvedValueOnce(gptResponse);

        await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2',
                prompt: 'hi',
                ratio: { w: 64, h: 64 }, // way under MIN_PIXELS
            }),
        );

        const sent = generateMock.mock.calls[0]![0];
        const [w, h] = (sent.size as string).split('x').map(Number);
        // multiples of 16
        expect(w % 16).toBe(0);
        expect(h % 16).toBe(0);
        // edges within bounds and inside the pixel budget
        expect(w).toBeGreaterThanOrEqual(16);
        expect(h).toBeGreaterThanOrEqual(16);
        const pixels = w * h;
        expect(pixels).toBeGreaterThanOrEqual(655_360);
        expect(pixels).toBeLessThanOrEqual(8_294_400);
    });

    it('clamps long:short ratio to <= 3:1', async () => {
        const provider = makeProvider();
        generateMock.mockResolvedValueOnce(gptResponse);

        await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2',
                prompt: 'hi',
                ratio: { w: 4000, h: 200 }, // 20:1
            }),
        );

        const sent = generateMock.mock.calls[0]![0];
        const [w, h] = (sent.size as string).split('x').map(Number);
        const ratio = Math.max(w, h) / Math.min(w, h);
        expect(ratio).toBeLessThanOrEqual(3);
    });

    it('caps each edge at 3840', async () => {
        const provider = makeProvider();
        generateMock.mockResolvedValueOnce(gptResponse);

        await withTestActor(() =>
            provider.generate({
                model: 'gpt-image-2',
                prompt: 'hi',
                ratio: { w: 99999, h: 1024 },
            }),
        );

        const sent = generateMock.mock.calls[0]![0];
        const [w, h] = (sent.size as string).split('x').map(Number);
        expect(w).toBeLessThanOrEqual(3840);
        expect(h).toBeLessThanOrEqual(3840);
    });
});

// ── Output extraction error ────────────────────────────────────────

describe('OpenAiImageProvider.generate output extraction error', () => {
    it('throws 400 when SDK returns no usable image data', async () => {
        const provider = makeProvider();
        generateMock.mockResolvedValueOnce({ data: [{}] });

        await expect(
            withTestActor(() =>
                provider.generate({
                    model: 'gpt-image-2',
                    prompt: 'hi',
                    ratio: { w: 1024, h: 1024 },
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });
});

const sentSize = () => {
    const [w, h] = String(generateMock.mock.calls[0]![0].size)
        .split('x')
        .map(Number);
    return { w, h };
};

it('expands a portrait aspect hint into the gpt-image-2 pixel budget', async () => {
    generateMock.mockResolvedValueOnce({
        data: [{ url: 'https://example.com/image.png' }],
    });
    await withTestActor(() =>
        makeProvider().generate({
            model: 'gpt-image-2',
            prompt: 'a landscape',
            ratio: { w: 2, h: 3 },
        }),
    );
    const { w, h } = sentSize();
    expect(h).toBeGreaterThan(w);
    expect(w % 16).toBe(0);
    expect(h % 16).toBe(0);
    expect(w * h).toBeGreaterThanOrEqual(655_360);
});

describe('generated image MIME labels', () => {
    it('labels JPEG bytes from a base64 response as JPEG', async () => {
        const base64 = '/9j/4AAQSkZJRgABAQ';
        generateMock.mockResolvedValueOnce({ data: [{ b64_json: base64 }] });
        const result = await withTestActor(() =>
            makeProvider().generate({ prompt: 'hi' }),
        );
        expect(result).toBe(`data:image/jpeg;base64,${base64}`);
    });
});

it('keeps a landscape aspect hint landscape at gpt-image-2 sizes', async () => {
    generateMock.mockResolvedValueOnce({
        data: [{ url: 'https://example.com/out.jpg' }],
    });
    await withTestActor(() =>
        makeProvider().generate({
            prompt: 'hi',
            model: 'gpt-image-2',
            ratio: { w: 17, h: 10 },
        }),
    );
    const { w, h } = sentSize();
    expect(w).toBeGreaterThan(h);
    expect(Math.abs(w / h - 1.7)).toBeLessThan(0.1);
});


describe('OpenAiImageProvider GPT Image 2.6', () => {
    it.each(['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'])(
        '%s generates and edits with token-based billing', async (model) => {
            const provider = makeProvider();
            const response = {
                data: [{ b64_json: 'AAAA' }],
                usage: {
                    input_tokens: 100,
                    output_tokens: 800,
                    input_tokens_details: { text_tokens: 100, image_tokens: 0 },
                },
            };
            generateMock.mockResolvedValue(response);
            editMock.mockResolvedValue(response);
            for (const input_image of [undefined, 'data:image/png;base64,AAAA']) {
                const result = await withTestActor(() => provider.generate({
                    model, prompt: 'hi', quality: 'xhigh',
                    ratio: { w: 1024, h: 1024 }, input_image,
                }));
                expect(result).toBe('data:image/png;base64,AAAA');
            }
            for (const mock of [generateMock, editMock]) {
                expect(mock.mock.calls[0]![0]).toMatchObject({
                    model, quality: 'xhigh', size: '1024x1024',
                });
            }
            const [, entries] = batchIncrementUsagesSpy.mock.calls[0]!;
            expect(entries).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    usageType: `openai:${model}:xhigh:1024x1024:output`,
                    costOverride: 2_400_000,
                }),
            ]));
        },
    );

    it.each([
        ['low', 1024, 1024, 823],
        ['medium', 1024, 1024, 1449],
        ['high', 1024, 1024, 1756],
        ['xhigh', 1024, 1024, 3122],
        ['max', 1024, 1024, 7024],
        ['auto', 1024, 1024, 1449],
        ['low', 2048, 1088, 571],
    ])('estimates %s at %sx%s from the 2.6 calculator', async (quality, w, h, tokens) => {
        generateMock.mockResolvedValue({ data: [{ b64_json: 'AAAA' }] });
        await withTestActor(() => makeProvider().generate({
            model: 'gpt-image-2.6-flare', prompt: 'hi', quality: String(quality),
            ratio: { w: Number(w), h: Number(h) },
        }));
        const [, entries] = batchIncrementUsagesSpy.mock.calls[0]!;
        const output = (entries as Array<{ usageType: string; costOverride: number }>)
            .find((entry) => entry.usageType.endsWith(':output'))!;
        expect(output.usageType).toBe(`openai:gpt-image-2.6-flare:${quality}:${w}x${h}:output`);
        // The metering conversion rounds fractional microcents upward.
        expect(output.costOverride).toBeGreaterThanOrEqual(Number(tokens) * 3000);
        expect(output.costOverride).toBeLessThanOrEqual(Number(tokens) * 3000 + 1);
    });
});

describe('OpenAiImageProvider unread usage fields', () => {
    const unread = (path: string) =>
        `[ai-chat] usage field ${path} on openai:gpt-image-2 is not read by metering`;
    const READ_FIELDS = {
        input_tokens: 150,
        output_tokens: 800,
        input_tokens_details: {
            text_tokens: 100,
            image_tokens: 50,
            cached_tokens: 20,
            cached_tokens_details: { text_tokens: 10, image_tokens: 10 },
            cache_tokens_details: { text_tokens: 10, image_tokens: 10 },
        },
        cached_input_tokens: 20,
    };
    const generateWith = async (usage: Record<string, unknown>) => {
        generateMock.mockResolvedValueOnce({
            data: [{ b64_json: 'AAAA' }],
            usage,
        });
        await withTestActor(() =>
            makeProvider().generate({
                model: 'gpt-image-2',
                prompt: 'hi',
                ratio: { w: 1024, h: 1024 },
            }),
        );
    };

    it('stays quiet for a usage of only the fields metering reads', async () => {
        expect(
            await unreadUsageWarnings(() => generateWith(READ_FIELDS)),
        ).toEqual([]);
    });

    it('names the documented fields metering does not read', async () => {
        const documented = {
            input_tokens: 150,
            input_tokens_details: { image_tokens: 50, text_tokens: 100 },
            output_tokens: 800,
            total_tokens: 950,
            output_tokens_details: { image_tokens: 780, text_tokens: 20 },
        };
        expect(
            await unreadUsageWarnings(() => generateWith(documented)),
        ).toEqual([
            unread('total_tokens'),
            unread('output_tokens_details.image_tokens'),
            unread('output_tokens_details.text_tokens'),
        ]);
    });

    it('warns once about an unknown count and charges the same', async () => {
        await generateWith(READ_FIELDS);
        const plain = batchIncrementUsagesSpy.mock.calls[0];
        batchIncrementUsagesSpy.mockClear();
        const probe = {
            ...READ_FIELDS,
            input_tokens_details: {
                ...READ_FIELDS.input_tokens_details,
                probe_tokens: 5,
            },
        };
        const warnings = await unreadUsageWarnings(async () => {
            await generateWith(probe);
            await generateWith(probe);
        });
        expect(warnings).toEqual([unread('input_tokens_details.probe_tokens')]);
        expect(batchIncrementUsagesSpy.mock.calls).toEqual([plain, plain]);
    });
});
