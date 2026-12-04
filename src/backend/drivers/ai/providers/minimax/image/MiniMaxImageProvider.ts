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

import { Context } from '../../../../../core/context.js';
import { HttpError } from '../../../../../core/http/HttpError.js';
import {
    withAiCreditHold,
    type AiMeteringService,
} from '../../../../../util/aiCostFactor.js';
import {
    fetchBoundedJson,
    malformedUpstreamResponse,
    withUpstreamConnection,
} from '../../../../util/upstreamErrors.js';
import { formatAspectRatio } from '../../../interfaces/image/imageDimensions.js';
import { imageEntryUrl } from '../../../interfaces/image/imageOutput.js';
import { estimateImagePromptTokens } from '../../../interfaces/image/imageTokens.js';
import type {
    IGenerateParams,
    IImageProvider,
    ImageSize,
} from '../../../interfaces/image/types.js';
import { SAMPLE_IMAGE_URL } from '../../../shared/testMode.js';
import { minimaxError, parseCode } from '../errors.js';
import { DEFAULT_MODEL, MINIMAX_IMAGE_MODELS } from './models.js';

interface ImageReply {
    error?: { message?: string };
    data?: {
        url?: string;
        b64_json?: string;
        size?: string;
        error?: { code?: string; message?: string };
    }[];
    usage?: { input_tokens?: number; output_tokens?: number };
}

const TIMEOUT_MS = 600_000;
const badRequest = (message: string) =>
    new HttpError(400, message, { legacyCode: 'bad_request' });
const malformed = () => malformedUpstreamResponse('minimax', 'MiniMax');

function generationSize(imageSize?: ImageSize, quality?: string) {
    if (
        imageSize &&
        (imageSize.w / imageSize.h < 1 / 3 || imageSize.w / imageSize.h > 3)
    ) {
        throw badRequest(
            'MiniMax image aspect ratio must be within 1:3 and 3:1',
        );
    }
    if (imageSize?.kind === 'pixels') {
        const { w, h } = imageSize;
        const pixels = w * h;
        if (
            !Number.isInteger(w) ||
            !Number.isInteger(h) ||
            pixels < 655_360 ||
            pixels > 20_000_000
        ) {
            throw badRequest(
                'MiniMax image dimensions must be integers covering 655360 to 20000000 pixels',
            );
        }
        const tier =
            pixels <= 1024 ** 2 ? '1K' : pixels <= 2048 ** 2 ? '2K' : '4K';
        return { tier, sizeOptions: { size: `${w}x${h}` } } as const;
    }
    const area = quality?.trim().toUpperCase() || '1K';
    if (area !== '1K' && area !== '2K' && area !== '4K') {
        throw badRequest('MiniMax image quality must be 1K, 2K or 4K');
    }
    const aspect = formatAspectRatio(imageSize);
    if (
        imageSize &&
        (!aspect || aspect.split(':').some((value) => Number(value) > 300))
    ) {
        throw badRequest(
            'MiniMax aspect ratio terms must be integers from 1 to 300',
        );
    }
    return { tier: area, sizeOptions: { area, aspect_ratio: aspect } } as const;
}

export class MiniMaxImageProvider implements IImageProvider {
    readonly #url: string;

    constructor(
        private readonly apiKey: string,
        baseUrl: string | undefined,
        private readonly metering: AiMeteringService,
    ) {
        const base = (baseUrl ?? 'https://api.minimax.io/v1')
            .replace(/\/+$/, '')
            .replace(/\/v1$/, '');
        this.#url = `${base}/v1/images/generations`;
    }

    getDefaultModel() {
        return DEFAULT_MODEL;
    }
    models() {
        return MINIMAX_IMAGE_MODELS;
    }

    async generate({
        prompt,
        model,
        imageSize,
        quality,
        test_mode,
        input_image,
        input_images,
        maskImage,
    }: IGenerateParams) {
        if (test_mode) return SAMPLE_IMAGE_URL;
        if (input_image || input_images?.length || maskImage) {
            throw badRequest(
                'MiniMax text-to-image does not accept reference images or masks',
            );
        }
        const selected =
            MINIMAX_IMAGE_MODELS.find((entry) => entry.id === model) ??
            MINIMAX_IMAGE_MODELS[0];
        const { tier, sizeOptions } = generationSize(imageSize, quality);
        const actor = Context.get('actor');
        if (!actor)
            throw new HttpError(401, 'Authentication required', {
                legacyCode: 'unauthorized',
            });
        const { costs } = selected;
        const key = `minimax-image-generation:${selected.id}`;
        const estimated =
            costs[tier] * 1_000_000 +
            estimateImagePromptTokens(prompt) * costs.text_input;
        return withAiCreditHold(
            this.metering,
            actor,
            `${key}:${tier}`,
            estimated,
            async () => {
                // Generation is non-idempotent. Send one POST, even on timeout.
                const { response, payload } = await withUpstreamConnection(
                    'minimax',
                    'MiniMax',
                    () =>
                        fetchBoundedJson<ImageReply>(
                            this.#url,
                            {
                                method: 'POST',
                                redirect: 'error',
                                headers: {
                                    Authorization: `Bearer ${this.apiKey}`,
                                    'Content-Type': 'application/json',
                                },
                                body: JSON.stringify({
                                    model: selected.wireId,
                                    prompt,
                                    response_format: 'url',
                                    ...sizeOptions,
                                }),
                            },
                            {
                                timeoutMs: TIMEOUT_MS,
                                maxBytes: 1024 * 1024,
                                tooLarge: malformed,
                            },
                        ),
                );
                const image = Array.isArray(payload.data)
                    ? payload.data[0]
                    : undefined;
                if (!response.ok || payload.error || image?.error) {
                    const message =
                        image?.error?.message ?? payload.error?.message;
                    const detail =
                        typeof message === 'string'
                            ? message
                            : 'MiniMax image generation failed';
                    const code =
                        Number(image?.error?.code) || parseCode(detail);
                    const error = minimaxError(code, detail, response.status);
                    // The public SDK normally waits out a 429 and replays the call.
                    // Once H3 has received generation, a second POST can bill again.
                    if ('status' in error && error.status === 429) {
                        throw new HttpError(
                            429,
                            'MiniMax image generation is rate limited',
                            {
                                legacyCode: 'upstream_rate_limited',
                                fields: {
                                    provider: 'minimax',
                                    upstreamStatus: 429,
                                    upstreamCode: code,
                                    retryable: false,
                                },
                                cause: error,
                            },
                        );
                    }
                    throw error;
                }
                const url = imageEntryUrl(image, 'image/jpeg');
                const size =
                    typeof image?.size === 'string' &&
                    /^(\d+)x(\d+)$/.exec(image.size);
                const input = payload.usage?.input_tokens;
                const output = payload.usage?.output_tokens;
                if (
                    !url ||
                    !size ||
                    typeof input !== 'number' ||
                    !Number.isSafeInteger(input) ||
                    input < 0 ||
                    typeof output !== 'number' ||
                    !Number.isSafeInteger(output) ||
                    output <= 0
                )
                    throw malformed();
                // The 4K promotion discounts the entire request according to
                // delivered pixels, even when the requested aspect was automatic.
                const factor =
                    Number(size[1]) * Number(size[2]) >= 16_600_000 ? 0.5 : 1;
                await this.metering.batchIncrementUsages(actor, [
                    {
                        usageType: `${key}:text_input`,
                        usageAmount: input,
                        costOverride: Math.round(
                            input * costs.text_input * factor,
                        ),
                    },
                    {
                        usageType: `${key}:image_output`,
                        usageAmount: output,
                        costOverride: Math.round(
                            output * costs.image_output * factor,
                        ),
                    },
                ]);
                return url;
            },
            { ttlMs: TIMEOUT_MS + 60_000 },
        );
    }
}
