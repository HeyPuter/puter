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

import { InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { Context } from '../../../../../core/context.js';
import { HttpError } from '../../../../../core/http/HttpError.js';
import {
    withAiCreditHold,
    type AiMeteringService,
} from '../../../../../util/aiCostFactor.js';
import { malformedUpstreamResponse } from '../../../../util/upstreamErrors.js';
import {
    closestAspectRatio,
    formatAspectRatio,
} from '../../../interfaces/image/imageDimensions.js';
import { resolveSingleInputImage } from '../../../interfaces/image/inputImage.js';
import { imageDataUri } from '../../../interfaces/image/imageOutput.js';
import { assertImagePrompt } from '../../../interfaces/image/imageValidation.js';
import type {
    IGenerateParams,
    IImageProvider,
} from '../../../interfaces/image/types.js';
import { inputImageBytes } from '../../../shared/imageInput.js';
import { SAMPLE_IMAGE_URL } from '../../../shared/testMode.js';
import {
    bedrockClient,
    rethrowBedrockError,
    type BedrockConfig,
} from '../bedrockClient.js';
import { sendWithDeadline } from '../sendWithDeadline.js';
import { BEDROCK_IMAGE_MODELS } from './models.js';

const TIMEOUT_MS = 5 * 60 * 1000;
const badRequest = (message: string) =>
    new HttpError(400, message, { legacyCode: 'bad_request' });

export class BedrockImageProvider implements IImageProvider {
    readonly #client;
    readonly #region;

    constructor(
        config: BedrockConfig,
        private readonly metering: AiMeteringService,
    ) {
        this.#region = config.region ?? 'us-east-1';
        this.#client = bedrockClient(config, TIMEOUT_MS);
    }

    models() {
        return this.#region === 'us-west-2' ? BEDROCK_IMAGE_MODELS : [];
    }

    getDefaultModel() {
        return BEDROCK_IMAGE_MODELS[0].id;
    }

    async generate(params: IGenerateParams): Promise<string> {
        const model = this.models().find(
            (entry) =>
                entry.id === (params.model ?? this.getDefaultModel()) ||
                entry.aliases?.includes(params.model!),
        );
        if (!model)
            throw badRequest(
                'Bedrock Stability image generation requires a model in us-west-2',
            );
        if (params.test_mode) return SAMPLE_IMAGE_URL;
        assertImagePrompt(params.prompt);
        if (params.prompt.length > 10_000)
            throw badRequest(
                'Bedrock image prompts are limited to 10000 characters',
            );
        const negativePrompt = params.negative_prompt;
        if (
            negativePrompt !== undefined &&
            (typeof negativePrompt !== 'string' ||
                negativePrompt.length > 10_000)
        )
            throw badRequest(
                'negative_prompt must be a string of at most 10000 characters',
            );
        const outputFormat = params.response_format ?? 'png';
        if (!['png', 'jpeg', 'webp'].includes(String(outputFormat)))
            throw badRequest('response_format must be png, jpeg, or webp');
        if (
            params.seed !== undefined &&
            (!Number.isInteger(params.seed) ||
                Number(params.seed) < 0 ||
                Number(params.seed) > 4_294_967_294)
        )
            throw badRequest(
                'seed must be an integer between 0 and 4294967294',
            );
        const body: Record<string, unknown> = {
            prompt: params.prompt,
            output_format: outputFormat,
            ...(params.seed !== undefined ? { seed: params.seed } : {}),
            ...(negativePrompt !== undefined
                ? { negative_prompt: negativePrompt }
                : {}),
        };
        const reference = resolveSingleInputImage(params, 'Bedrock');
        if (reference) {
            if (!model.id.includes('sd3-5-large'))
                throw badRequest('This Bedrock image model accepts text only');
            const image = await inputImageBytes(
                reference,
                params.input_image_mime_type,
            );
            if (
                !image.bytes.length ||
                image.bytes.length > 10 * 1024 * 1024 ||
                !['image/png', 'image/jpeg', 'image/webp'].includes(image.mime)
            )
                throw badRequest(
                    'Bedrock input images must be PNG, JPEG, or WebP and at most 10 MiB',
                );
            const strength = params.strength ?? 0.7;
            if (
                typeof strength !== 'number' ||
                !Number.isFinite(strength) ||
                strength < 0 ||
                strength > 1
            )
                throw badRequest('strength must be a number between 0 and 1');
            Object.assign(body, {
                mode: 'image-to-image',
                image: image.bytes.toString('base64'),
                strength,
            });
        } else {
            body.aspect_ratio = formatAspectRatio(
                closestAspectRatio(
                    params.imageSize ?? params.ratio ?? { w: 1, h: 1 },
                    model.allowedRatios!,
                ),
            );
        }
        const actor = Context.get('actor');
        if (!actor)
            throw new HttpError(401, 'Authentication required', {
                legacyCode: 'unauthorized',
            });
        const cost = model.costs['per-image'] * 1_000_000;
        return withAiCreditHold(
            this.metering,
            actor,
            model.id,
            cost,
            async () => {
                let response;
                try {
                    response = await sendWithDeadline(
                        TIMEOUT_MS,
                        (abortSignal) =>
                            this.#client.send(
                                new InvokeModelCommand({
                                    modelId: model.id.slice('bedrock:'.length),
                                    contentType: 'application/json',
                                    accept: 'application/json',
                                    body: JSON.stringify(body),
                                }),
                                { abortSignal },
                            ),
                    );
                } catch (error) {
                    rethrowBedrockError(error);
                }
                let result: {
                    images?: string[];
                    finish_reasons?: Array<string | null>;
                };
                try {
                    result = JSON.parse(
                        Buffer.from(response.body).toString('utf8'),
                    );
                } catch {
                    throw malformedUpstreamResponse('bedrock', 'Bedrock');
                }
                const reason = result?.finish_reasons?.[0];
                if (
                    typeof reason === 'string' &&
                    reason.startsWith('Filter reason:')
                )
                    throw new HttpError(
                        422,
                        'Image generation was blocked by the model safety filter',
                        { legacyCode: 'content_filter' },
                    );
                if (
                    reason ||
                    typeof result?.images?.[0] !== 'string' ||
                    !result.images[0]
                )
                    throw malformedUpstreamResponse('bedrock', 'Bedrock');
                await this.metering.batchIncrementUsages(actor, [
                    {
                        usageType: `${model.id}:image`,
                        usageAmount: 1,
                        costOverride: cost,
                    },
                ]);
                return imageDataUri(result.images[0], `image/${outputFormat}`);
            },
        );
    }
}
