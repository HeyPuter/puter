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

import {
    afterAll,
    afterEach,
    beforeAll,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import type { PuterServer } from '../../../../../server.js';
import { setupTestServer } from '../../../../../testUtil.js';
import type { ImageGenerationDriver } from '../../../interfaces/image/ImageGenerationDriver.js';
import type { IGenerateParams } from '../../../interfaces/image/types.js';
import { withTestActor } from '../../../shared/integrationTestUtil.js';

describe('MiniMax image generation', () => {
    let server: PuterServer;
    let driver: ImageGenerationDriver;
    beforeAll(async () => {
        server = await setupTestServer({
            providers: {
                minimax: {
                    apiKey: 'test-key',
                    apiBaseUrl: 'https://api.minimax.cn/v1/',
                },
            },
        });
        driver = server.drivers.aiImage as unknown as ImageGenerationDriver;
    });
    afterAll(async () => {
        await server?.shutdown();
    });
    afterEach(() => {
        vi.restoreAllMocks();
    });
    const generate = (args: Partial<IGenerateParams> = {}) =>
        withTestActor(() =>
            driver.generate({
                provider: 'minimax',
                prompt: 'a clay bird',
                ...args,
            }),
        );

    it('routes a prompt to the configured region and settles the reported tokens', async () => {
        const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            Response.json({
                data: [
                    { url: 'https://example.com/bird.jpg', size: '2048x2048' },
                ],
                usage: { input_tokens: 1200, output_tokens: 4096 },
            }),
        );
        const deadline = vi.spyOn(AbortSignal, 'timeout');
        const bill = vi.spyOn(server.services.metering, 'batchIncrementUsages');
        await expect(
            generate({ quality: '2k', aspect_ratio: '1:1' }),
        ).resolves.toBe('https://example.com/bird.jpg');
        const [url, init] = fetch.mock.calls[0];
        expect(url).toBe('https://api.minimax.cn/v1/images/generations');
        expect(init?.method).toBe('POST');
        expect(init?.redirect).toBe('error');
        expect(new Headers(init?.headers).get('Authorization')).toBe(
            'Bearer test-key',
        );
        expect(JSON.parse(String(init?.body))).toEqual({
            model: 'MiniMax-H3-Image',
            prompt: 'a clay bird',
            area: '2K',
            aspect_ratio: '1:1',
            response_format: 'url',
        });
        expect(deadline).toHaveBeenCalledWith(600_000);
        expect(bill.mock.calls[0][1]).toEqual([
            {
                usageType:
                    'minimax-image-generation:minimax-h3-image:text_input',
                usageAmount: 1200,
                costOverride: 276000,
            },
            {
                usageType:
                    'minimax-image-generation:minimax-h3-image:image_output',
                usageAmount: 4096,
                costOverride: 1556480,
            },
        ]);
    });

    it('sends exact dimensions without an area and discounts a delivered 4K image', async () => {
        const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            Response.json({
                data: [{ b64_json: '/9j/AA==', size: '4096x4096' }],
                usage: { input_tokens: 200, output_tokens: 16384 },
            }),
        );
        const bill = vi.spyOn(server.services.metering, 'batchIncrementUsages');
        await expect(
            generate({
                model: 'MiniMax-H3-Image-Highspeed',
                width: 4096,
                height: 4096,
            }),
        ).resolves.toMatch(/^data:image\/jpeg;base64,/);
        expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
            model: 'MiniMax-H3-Image-Highspeed',
            prompt: 'a clay bird',
            size: '4096x4096',
            response_format: 'url',
        });
        expect(bill.mock.calls[0][1]).toEqual([
            expect.objectContaining({ costOverride: 23000 }),
            expect.objectContaining({ costOverride: 6225920 }),
        ]);
    });

    it.each([
        [
            422,
            { error: { message: 'content safety check (1026)' } },
            { code: 'moderation_flagged' },
        ],
        [
            200,
            {
                data: [
                    { error: { code: '1027', message: 'output image failed' } },
                ],
            },
            { code: 'moderation_flagged' },
        ],
        [
            429,
            { error: { message: 'rate limit exceeded (1002)' } },
            { statusCode: 429, fields: { retryable: false } },
        ],
        [500, { error: { message: 'internal error' } }, { status: 500 }],
        [200, { data: [] }, { statusCode: 502 }],
    ] as const)(
        'does not retry or bill an unsuccessful response (%i)',
        async (status, body, error) => {
            const fetch = vi
                .spyOn(globalThis, 'fetch')
                .mockResolvedValue(Response.json(body, { status }));
            const bill = vi.spyOn(
                server.services.metering,
                'batchIncrementUsages',
            );
            await expect(generate()).rejects.toMatchObject(error);
            expect(fetch).toHaveBeenCalledTimes(1);
            expect(bill).not.toHaveBeenCalled();
        },
    );

    it('does not dispatch when the caller cannot reserve the credits', async () => {
        const fetch = vi.spyOn(globalThis, 'fetch');
        const hold = vi
            .spyOn(server.services.metering, 'reserveCreditsIfAffordable')
            .mockResolvedValue(null);
        await expect(generate()).rejects.toMatchObject({ statusCode: 402 });
        expect(hold).toHaveBeenCalledWith(
            expect.anything(),
            expect.any(Number),
            { ttlMs: 660_000 },
        );
        expect(fetch).not.toHaveBeenCalled();
    });

    it('propagates a timeout without repeating generation', async () => {
        const fetch = vi
            .spyOn(globalThis, 'fetch')
            .mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
        const bill = vi.spyOn(server.services.metering, 'batchIncrementUsages');
        await expect(generate()).rejects.toMatchObject({
            name: 'TimeoutError',
        });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(bill).not.toHaveBeenCalled();
    });

    it('rejects image inputs and unsupported sizes before generation', async () => {
        const fetch = vi.spyOn(globalThis, 'fetch');
        for (const args of [
            { input_image: 'https://example.com/cat.png' },
            { width: 500, height: 500 },
            { aspect_ratio: '4:1' },
            { quality: '8K' },
        ]) {
            await expect(generate(args)).rejects.toMatchObject({
                statusCode: 400,
            });
        }
        expect(fetch).not.toHaveBeenCalled();
    });
});
