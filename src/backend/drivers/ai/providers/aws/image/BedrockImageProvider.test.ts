import {
    BedrockRuntimeClient,
    InvokeModelCommand,
} from '@aws-sdk/client-bedrock-runtime';
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import { withAiCostFactor } from '../../../../../util/aiCostFactor.js';
import { setupTestServer } from '../../../../../testUtil.js';
import { ImageGenerationDriver } from '../../../interfaces/image/ImageGenerationDriver.js';
import { withTestActor } from '../../../shared/integrationTestUtil.js';
import { BedrockImageProvider } from './BedrockImageProvider.js';

const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const config = { apiKey: 'bedrock-test-key', region: 'us-west-2' };
let server: Awaited<ReturnType<typeof setupTestServer>>;
const response = () => ({
    body: Buffer.from(
        JSON.stringify({ images: [png], finish_reasons: [null] }),
    ),
});

beforeAll(async () => {
    server = await setupTestServer();
});
afterAll(async () => {
    await server?.shutdown();
});
beforeEach(() => {
    vi.spyOn(BedrockRuntimeClient.prototype, 'send').mockResolvedValue(
        response() as never,
    );
});
afterEach(() => {
    vi.restoreAllMocks();
});

describe('Bedrock images', () => {
    it('generates through the real image driver and records one image', async () => {
        const driver = new ImageGenerationDriver(
            { providers: { 'bedrock-image-generation': config } } as never,
            server.clients,
            server.stores,
            server.services,
        );
        await driver.onServerStart();
        const usage = vi.spyOn(
            server.services.metering,
            'batchIncrementUsages',
        );
        try {
            expect(await driver.models()).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        provider: 'bedrock-image-generation',
                        id: 'bedrock:stability.stable-image-core-v1:1',
                    }),
                ]),
            );
            const result = await withTestActor(() =>
                driver.generate({
                    prompt: 'A red cube',
                    model: 'bedrock:stability.stable-image-core-v1:1',
                    ratio: { w: 16, h: 9 },
                    seed: 7,
                }),
            );
            expect(result).toBe(`data:image/png;base64,${png}`);
            const command = vi.mocked(BedrockRuntimeClient.prototype.send).mock
                .calls[0][0];
            expect(command).toBeInstanceOf(InvokeModelCommand);
            expect(command.input.modelId).toBe(
                'stability.stable-image-core-v1:1',
            );
            expect(JSON.parse(command.input.body as string)).toMatchObject({
                prompt: 'A red cube',
                aspect_ratio: '16:9',
                seed: 7,
            });
            expect(usage).toHaveBeenCalledWith(expect.anything(), [
                expect.objectContaining({
                    usageAmount: 1,
                    costOverride: 3_000_000,
                }),
            ]);
        } finally {
            driver.onServerShutdown();
        }
    });

    it('hides unavailable models in eu-north-1 and never sends a request', async () => {
        const provider = new BedrockImageProvider(
            { ...config, region: 'eu-north-1' },
            withAiCostFactor(
                server.services.metering,
                server.clients.event,
                'ai-image',
            ),
        );
        expect(provider.models()).toEqual([]);
        await expect(
            withTestActor(() => provider.generate({ prompt: 'cube' })),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(BedrockRuntimeClient.prototype.send).not.toHaveBeenCalled();
    });

    it('maps one input image to SD3.5 image-to-image and reserves its catalog price', async () => {
        const provider = new BedrockImageProvider(
            config,
            withAiCostFactor(
                server.services.metering,
                server.clients.event,
                'ai-image',
            ),
        );
        const usage = vi.spyOn(
            server.services.metering,
            'batchIncrementUsages',
        );
        await withTestActor(() =>
            provider.generate({
                prompt: 'cube',
                model: 'bedrock:stability.sd3-5-large-v1:0',
                input_image: `data:image/png;base64,${png}`,
                strength: 0.5,
                response_format: 'webp',
            }),
        );
        const body = JSON.parse(
            vi.mocked(BedrockRuntimeClient.prototype.send).mock.calls[0][0]
                .input.body as string,
        );
        expect(body).toMatchObject({
            image: png,
            mode: 'image-to-image',
            strength: 0.5,
            output_format: 'webp',
        });
        expect(body).not.toHaveProperty('aspect_ratio');
        expect(usage).toHaveBeenCalledWith(expect.anything(), [
            expect.objectContaining({ costOverride: 8_000_000 }),
        ]);
    });

    it.each([
        { prompt: '' },
        { prompt: 'a'.repeat(10_001) },
        { negative_prompt: [] },
        { response_format: 'svg' },
        { seed: -1 },
        { seed: 1.5 },
        { input_images: [png, png] },
        { input_image: png },
        {
            model: 'bedrock:stability.sd3-5-large-v1:0',
            input_image: png,
            strength: 2,
        },
    ])('rejects invalid options before inference %#', async (extra) => {
        const provider = new BedrockImageProvider(
            config,
            withAiCostFactor(
                server.services.metering,
                server.clients.event,
                'ai-image',
            ),
        );
        await expect(
            withTestActor(() =>
                provider.generate({ prompt: 'cube', ...extra }),
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(BedrockRuntimeClient.prototype.send).not.toHaveBeenCalled();
    });

    it.each([
        { images: [] },
        { finish_reasons: ['Filter reason: prompt'] },
        'invalid-json',
    ])(
        'rejects filtered or unreadable output without recording image usage %j',
        async (body) => {
            vi.mocked(
                BedrockRuntimeClient.prototype.send,
            ).mockResolvedValueOnce({
                body: Buffer.from(
                    typeof body === 'string' ? body : JSON.stringify(body),
                ),
            } as never);
            const usage = vi.spyOn(
                server.services.metering,
                'batchIncrementUsages',
            );
            const provider = new BedrockImageProvider(
                config,
                withAiCostFactor(
                    server.services.metering,
                    server.clients.event,
                    'ai-image',
                ),
            );
            await expect(
                withTestActor(() => provider.generate({ prompt: 'cube' })),
            ).rejects.toBeDefined();
            expect(usage).not.toHaveBeenCalled();
        },
    );

    it('preserves an AWS failure status without returning the upstream message', async () => {
        vi.mocked(BedrockRuntimeClient.prototype.send).mockRejectedValueOnce(
            Object.assign(new Error('private'), {
                name: 'AccessDeniedException',
                $metadata: { httpStatusCode: 403 },
            }),
        );
        const provider = new BedrockImageProvider(
            config,
            withAiCostFactor(
                server.services.metering,
                server.clients.event,
                'ai-image',
            ),
        );
        await expect(
            withTestActor(() => provider.generate({ prompt: 'cube' })),
        ).rejects.toMatchObject({
            status: 403,
            message: 'Bedrock request failed',
        });
    });

    it('serves test mode without invoking or charging AWS', async () => {
        const provider = new BedrockImageProvider(
            config,
            withAiCostFactor(
                server.services.metering,
                server.clients.event,
                'ai-image',
            ),
        );
        expect(
            await provider.generate({ prompt: 'cube', test_mode: true }),
        ).toMatch(/^https:/);
        expect(BedrockRuntimeClient.prototype.send).not.toHaveBeenCalled();
    });
});
