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

import { assertImagePrompt } from '../../../interfaces/image/imageValidation.js';
import { closestAspectRatio } from '../../../interfaces/image/imageDimensions.js';
import { jsonCheckedFetch } from '../../../shared/jsonCheckedFetch.js';
import { imageEntryUrl } from '../../../interfaces/image/imageOutput.js';
import openai, { OpenAI, toFile } from 'openai';
import {
    ImageEditParamsNonStreaming,
    ImageGenerateParamsNonStreaming,
    ImagesResponse,
} from 'openai/resources/images.js';
import { Context } from '../../../../../core/context.js';
import type {
    IGenerateParams,
    IImageModel,
    IImageProvider,
} from '../../../interfaces/image/types.js';
import { OPEN_AI_IMAGE_GENERATION_MODELS } from './models.js';
import { inputImageBytes } from '../../../shared/imageInput.js';
import { withUpstreamConnection } from '../../../../util/upstreamErrors.js';
import {
    estimateImagePromptTokens,
    reportedTokenCount,
} from '../../../interfaces/image/imageTokens.js';
import { HttpError } from '@heyputer/backend/src/core/http/HttpError.js';
import { upstreamUserIdentifier } from '../../../shared/upstreamIdentifier.js';
import {
    type AiMeteringService,
    withAiCreditHold,
} from '../../../../../util/aiCostFactor.js';
import { warnUnreadUsageFields } from '../../../../../util/aiUnreadUsage.js';
import { SAMPLE_IMAGE_URL } from '../../../shared/testMode.js';

interface OpenAIImageUsage {
    inputTokens: number;
    outputTokens: number;
    inputTextTokens: number;
    inputImageTokens: number;
    cachedInputTokens: number;
    cachedInputTextTokens: number;
    cachedInputImageTokens: number;
}

const OPENAI_IMAGE_USAGE_FIELDS: ReadonlySet<string> = new Set([
    'input_tokens',
    'output_tokens',
    'input_tokens_details.text_tokens',
    'input_tokens_details.image_tokens',
    'cached_input_tokens',
    'input_tokens_details.cached_tokens',
    'input_tokens_details.cached_tokens_details.text_tokens',
    'input_tokens_details.cached_tokens_details.image_tokens',
    'input_tokens_details.cache_tokens_details.text_tokens',
    'input_tokens_details.cache_tokens_details.image_tokens',
]);

/**
 * OpenAI image generation provider for v2. Supports the GPT Image models
 * (gpt-image-2 and the 2.5/2.6 Sunburst and Flare models), including
 * image-to-image editing via `input_images` (the `images.edit` endpoint).
 */
export class OpenAiImageProvider implements IImageProvider {
    #meteringService: AiMeteringService;
    #openai: OpenAI;

    static #NON_SIZE_COST_KEYS = [
        'text_input',
        'text_cached_input',
        'text_output',
        'image_input',
        'image_cached_input',
        'image_output',
    ];

    // Rough per-image input token estimate for the up-front credit gate only.
    // Actual billing uses the real `image_tokens` reported in the response.
    // Mirrors the constant the Gemini image provider uses.
    static #ESTIMATED_IMAGE_INPUT_TOKENS = 560;

    // Latent-grid factors the output-token estimate is built from; the 2.5
    // family spends fewer tokens per quality tier and adds two tiers above
    // `high`.
    static #GPT_IMAGE_2_LATENT_FACTORS: Record<string, number> = {
        low: 16,
        medium: 48,
        high: 96,
    };

    static #GPT_IMAGE_2_5_LATENT_FACTORS: Record<string, number> = {
        low: 16,
        medium: 24,
        high: 48,
        xhigh: 64,
        max: 96,
    };

    constructor(
        config: { apiKey: string },
        meteringService: AiMeteringService,
    ) {
        this.#meteringService = meteringService;
        this.#openai = new openai.OpenAI({
            apiKey: config.apiKey,
            fetch: jsonCheckedFetch,
            maxRetries: 0,
        });
    }

    models() {
        return OPEN_AI_IMAGE_GENERATION_MODELS;
    }

    getDefaultModel(): string {
        return 'gpt-image-2.6-flare';
    }

    async generate({
        prompt,
        quality,
        test_mode,
        model,
        ratio,
        input_image,
        input_images,
        input_image_mime_type,
    }: IGenerateParams) {
        const selectedModel =
            this.models().find((m) => m.id === model) ||
            this.models().find((m) => m.id === this.getDefaultModel())!;

        if (test_mode) {
            return SAMPLE_IMAGE_URL;
        }

        // Backwards compat: fold singular `input_image` into `input_images`.
        if (input_image && (!input_images || input_images.length === 0)) {
            input_images = [input_image];
        }
        const hasInputImages = (input_images?.length ?? 0) > 0;

        assertImagePrompt(prompt);

        const validRatios = selectedModel?.allowedRatios;
        if (validRatios) {
            ratio = ratio
                ? closestAspectRatio(ratio, validRatios)
                : validRatios[0];
        } else {
            // Open-ended size models (gpt-image-2): conform to OpenAI's size
            // rules (16px multiples, 3840 cap, 3:1 ratio, pixel budget).
            ratio = this.#normalizeGptImage2Ratio(ratio);
        }

        if (!ratio) {
            ratio = { w: 1024, h: 1024 }; // Fallback ratio
        }

        // Tier names match case-insensitively, as on every other provider;
        // anything unrecognized falls back to the cheapest tier.
        const validQualities = selectedModel?.allowedQualityLevels;
        if (validQualities) {
            const wanted = quality?.trim().toLowerCase();
            quality =
                validQualities.find((tier) => tier.toLowerCase() === wanted) ??
                validQualities[0];
        }

        const size = `${ratio.w}x${ratio.h}`;
        const price_key = this.#buildPriceKey(selectedModel.id, quality!, size);
        let outputPriceInCents: number | undefined =
            selectedModel?.costs[price_key];
        if (outputPriceInCents === undefined) {
            outputPriceInCents = this.#estimateOutputCostFromTokens(
                selectedModel,
                ratio,
                quality,
            );
        }
        if (outputPriceInCents === undefined) {
            const availableSizes = Object.keys(selectedModel?.costs).filter(
                (key) => !OpenAiImageProvider.#NON_SIZE_COST_KEYS.includes(key),
            );
            throw new HttpError(
                400,
                `Invalid size/quality combination. Expected one of: ${availableSizes.join(', ')}. Got: ${price_key}`,
                { legacyCode: 'bad_request' },
            );
        }

        const actor = Context.get('actor');
        if (!actor) {
            throw new HttpError(401, 'actor not found in context', {
                legacyCode: 'unauthorized',
            });
        }
        const userIdentifier = upstreamUserIdentifier(actor);

        const estimatedPromptTokenCount = estimateImagePromptTokens(prompt);
        const estimatedImageInputTokens = hasInputImages
            ? (input_images?.length ?? 0) *
              OpenAiImageProvider.#ESTIMATED_IMAGE_INPUT_TOKENS
            : 0;
        const estimatedInputCostInCents = this.#calculateInputCostInCents(
            selectedModel,
            {
                inputTokens:
                    estimatedPromptTokenCount + estimatedImageInputTokens,
                inputTextTokens: estimatedPromptTokenCount,
                inputImageTokens: estimatedImageInputTokens,
                cachedInputTokens: 0,
                cachedInputTextTokens: 0,
                cachedInputImageTokens: 0,
            } as OpenAIImageUsage,
        );
        const estimatedOutputCostInCents = outputPriceInCents;
        const estimatedTotalCostInMicroCents = this.#toMicroCents(
            estimatedInputCostInCents + estimatedOutputCostInCents,
        );
        const usageType = `openai:${selectedModel.id}:${price_key}`;
        return withAiCreditHold(
            this.#meteringService,
            actor,
            usageType,
            estimatedTotalCostInMicroCents,
            async () => {
                // With input images we use the edit endpoint (gpt-image only);
                // otherwise the standard generate endpoint.
                const editParams = hasInputImages
                    ? await this.#buildEditParams(
                          selectedModel.id,
                          { user: userIdentifier, prompt, size, quality },
                          input_images!,
                          input_image_mime_type,
                      )
                    : undefined;
                const result = await withUpstreamConnection(
                    'openai',
                    'OpenAI',
                    () =>
                        editParams
                            ? this.#openai.images.edit(editParams)
                            : this.#openai.images.generate(
                                  this.#buildApiParams(selectedModel.id, {
                                      user: userIdentifier,
                                      prompt,
                                      size,
                                      quality,
                                  } as Partial<ImageGenerateParamsNonStreaming>),
                              ),
                );

                warnUnreadUsageFields(
                    `openai:${selectedModel.id}`,
                    result?.usage,
                    OPENAI_IMAGE_USAGE_FIELDS,
                );
                const usage = this.#extractUsage(result);
                const hasInputTokenUsage =
                    usage.inputTokens > 0 ||
                    usage.inputTextTokens > 0 ||
                    usage.inputImageTokens > 0;

                const billableUsage = hasInputTokenUsage
                    ? usage
                    : {
                          ...usage,
                          inputTokens: estimatedPromptTokenCount,
                          inputTextTokens: estimatedPromptTokenCount,
                      };

                const inputCostInCents = hasInputTokenUsage
                    ? this.#calculateInputCostInCents(
                          selectedModel,
                          billableUsage,
                      )
                    : estimatedInputCostInCents;
                const outputCostInCents = this.#calculateOutputCostInCents(
                    selectedModel,
                    usage,
                    outputPriceInCents,
                );

                const usageEntries: Array<{
                    usageType: string;
                    usageAmount: number;
                    costOverride: number;
                }> = [];
                if (inputCostInCents > 0) {
                    usageEntries.push({
                        usageType: `${usageType}:input`,
                        usageAmount: Math.max(
                            billableUsage.inputTokens ||
                                estimatedPromptTokenCount,
                            1,
                        ),
                        costOverride: this.#toMicroCents(inputCostInCents),
                    });
                }
                if (outputCostInCents > 0) {
                    usageEntries.push({
                        usageType: `${usageType}:output`,
                        usageAmount: Math.max(usage.outputTokens, 1),
                        costOverride: this.#toMicroCents(outputCostInCents),
                    });
                }
                if (usageEntries.length) {
                    await this.#meteringService.batchIncrementUsages(
                        actor,
                        usageEntries,
                    );
                }

                const url = imageEntryUrl(result?.data?.[0]);

                if (!url) {
                    throw new HttpError(
                        400,
                        'Failed to extract image URL from OpenAI response',
                        { legacyCode: 'unknown_error' },
                    );
                }

                return url;
            },
        );
    }

    #extractUsage(result: ImagesResponse): OpenAIImageUsage {
        const usage = (result?.usage ?? {}) as ImagesResponse.Usage &
            Record<string, unknown>;
        const inputTokens = reportedTokenCount(usage.input_tokens);
        const outputTokens = reportedTokenCount(usage.output_tokens);

        const inputDetails = (usage.input_tokens_details ??
            {}) as unknown as Record<string, unknown>;
        const inputTextTokens = reportedTokenCount(inputDetails.text_tokens);
        const inputImageTokens = reportedTokenCount(inputDetails.image_tokens);

        const cachedInputTokens = Math.max(
            reportedTokenCount(
                (usage as Record<string, unknown>).cached_input_tokens,
            ),
            reportedTokenCount(inputDetails.cached_tokens),
        );

        const cachedDetails = ((inputDetails.cached_tokens_details ||
            inputDetails.cache_tokens_details) ??
            {}) as Record<string, unknown>;
        const cachedInputTextTokens = reportedTokenCount(
            cachedDetails.text_tokens,
        );
        const cachedInputImageTokens = reportedTokenCount(
            cachedDetails.image_tokens,
        );

        return {
            inputTokens,
            outputTokens,
            inputTextTokens,
            inputImageTokens,
            cachedInputTokens,
            cachedInputTextTokens,
            cachedInputImageTokens,
        };
    }

    #calculateInputCostInCents(
        selectedModel: IImageModel,
        usage: OpenAIImageUsage,
    ): number {
        const textInputRate = this.#getCostRate(selectedModel, 'text_input');
        const textCachedInputRate =
            this.#getCostRate(selectedModel, 'text_cached_input') ??
            textInputRate;
        const imageInputRate = this.#getCostRate(selectedModel, 'image_input');
        const imageCachedInputRate =
            this.#getCostRate(selectedModel, 'image_cached_input') ??
            imageInputRate;

        if (textInputRate === undefined && imageInputRate === undefined) {
            return 0;
        }

        const totalInputTokens = Math.max(
            usage.inputTokens,
            usage.inputTextTokens + usage.inputImageTokens,
        );
        let textTokens = usage.inputTextTokens;
        const imageTokens = usage.inputImageTokens;

        // Current image generate calls are usually text-only prompts.
        if (textTokens + imageTokens === 0 && totalInputTokens > 0) {
            textTokens = totalInputTokens;
        }

        const knownInputTokens = textTokens + imageTokens;
        const cachedInputTokens = Math.min(
            usage.cachedInputTokens,
            knownInputTokens || totalInputTokens,
        );

        let cachedTextTokens = Math.min(
            usage.cachedInputTextTokens,
            textTokens,
        );
        let cachedImageTokens = Math.min(
            usage.cachedInputImageTokens,
            imageTokens,
        );

        let cachedRemaining = Math.max(
            0,
            cachedInputTokens - (cachedTextTokens + cachedImageTokens),
        );
        if (cachedRemaining > 0) {
            const availableText = Math.max(textTokens - cachedTextTokens, 0);
            const availableImage = Math.max(imageTokens - cachedImageTokens, 0);
            const availableTotal = availableText + availableImage;

            if (availableTotal > 0) {
                const proportionalText = Math.min(
                    availableText,
                    Math.round(
                        (availableText / availableTotal) * cachedRemaining,
                    ),
                );
                cachedTextTokens += proportionalText;
                cachedRemaining -= proportionalText;

                const proportionalImage = Math.min(
                    availableImage,
                    cachedRemaining,
                );
                cachedImageTokens += proportionalImage;
                cachedRemaining -= proportionalImage;
            }

            if (cachedRemaining > 0 && textTokens > cachedTextTokens) {
                const extraText = Math.min(
                    textTokens - cachedTextTokens,
                    cachedRemaining,
                );
                cachedTextTokens += extraText;
                cachedRemaining -= extraText;
            }

            if (cachedRemaining > 0 && imageTokens > cachedImageTokens) {
                const extraImage = Math.min(
                    imageTokens - cachedImageTokens,
                    cachedRemaining,
                );
                cachedImageTokens += extraImage;
                cachedRemaining -= extraImage;
            }
        }

        const uncachedTextTokens = Math.max(textTokens - cachedTextTokens, 0);
        const uncachedImageTokens = Math.max(
            imageTokens - cachedImageTokens,
            0,
        );

        return (
            this.#costForTokens(uncachedTextTokens, textInputRate) +
            this.#costForTokens(cachedTextTokens, textCachedInputRate) +
            this.#costForTokens(uncachedImageTokens, imageInputRate) +
            this.#costForTokens(cachedImageTokens, imageCachedInputRate)
        );
    }

    #calculateOutputCostInCents(
        selectedModel: IImageModel,
        usage: OpenAIImageUsage,
        fallbackPriceInCents: number,
    ): number {
        if (usage.outputTokens <= 0) {
            return fallbackPriceInCents;
        }

        const imageOutputRate = this.#getCostRate(
            selectedModel,
            'image_output',
        );
        if (imageOutputRate !== undefined) {
            return this.#costForTokens(usage.outputTokens, imageOutputRate);
        }

        const textOutputRate = this.#getCostRate(selectedModel, 'text_output');
        if (textOutputRate !== undefined) {
            return this.#costForTokens(usage.outputTokens, textOutputRate);
        }

        return fallbackPriceInCents;
    }

    #getCostRate(selectedModel: IImageModel, key: string): number | undefined {
        const value = selectedModel.costs[key];
        if (!Number.isFinite(value)) {
            return undefined;
        }
        return value;
    }

    #costForTokens(tokenCount: number, centsPerMillion?: number): number {
        if (!Number.isFinite(tokenCount) || tokenCount <= 0) return 0;
        if (!Number.isFinite(centsPerMillion) || (centsPerMillion ?? 0) <= 0)
            return 0;
        return (tokenCount / 1_000_000) * (centsPerMillion as number);
    }

    #toMicroCents(cents: number): number {
        if (!Number.isFinite(cents) || cents <= 0) return 1;
        return Math.ceil(cents * 1_000_000);
    }

    // gpt-image-2/2.5 size rules: each edge in [16, 3840] and a multiple of 16,
    // long:short ratio <= 3:1, pixel count in [655360, 8294400]. Silently
    // clamps/snaps rather than throwing so arbitrary user input is accepted.
    // https://developers.openai.com/api/docs/guides/image-generation
    #normalizeGptImage2Ratio(ratio?: { w: number; h: number }) {
        const MIN_EDGE = 16;
        const MAX_EDGE = 3840;
        const STEP = 16;
        const MAX_RATIO = 3;
        const MIN_PIXELS = 655_360;
        const MAX_PIXELS = 8_294_400;

        let w = Number(ratio?.w);
        let h = Number(ratio?.h);
        if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
            return { w: 1024, h: 1024 };
        }

        // 1. Clamp long:short ratio to MAX_RATIO by shrinking the longer edge.
        if (w / h > MAX_RATIO) w = h * MAX_RATIO;
        else if (h / w > MAX_RATIO) h = w * MAX_RATIO;

        // 2. Cap each edge at MAX_EDGE, preserving aspect ratio.
        if (w > MAX_EDGE) {
            const s = MAX_EDGE / w;
            w = MAX_EDGE;
            h *= s;
        }
        if (h > MAX_EDGE) {
            const s = MAX_EDGE / h;
            h = MAX_EDGE;
            w *= s;
        }

        // 3. Scale uniformly into the pixel budget.
        const prescaledPixels = w * h;
        if (prescaledPixels < MIN_PIXELS) {
            const s = Math.sqrt(MIN_PIXELS / prescaledPixels);
            w *= s;
            h *= s;
        } else if (prescaledPixels > MAX_PIXELS) {
            const s = Math.sqrt(MAX_PIXELS / prescaledPixels);
            w *= s;
            h *= s;
        }

        // 4. Snap to STEP. Bias rounding direction so snap doesn't push pixels
        //    back out of the budget.
        const dir =
            prescaledPixels < MIN_PIXELS
                ? 1
                : prescaledPixels > MAX_PIXELS
                  ? -1
                  : 0;
        const snap = (v: number) => {
            const snapped =
                dir > 0
                    ? Math.ceil(v / STEP) * STEP
                    : dir < 0
                      ? Math.floor(v / STEP) * STEP
                      : Math.round(v / STEP) * STEP;
            return Math.max(MIN_EDGE, Math.min(MAX_EDGE, snapped));
        };
        w = snap(w);
        h = snap(h);

        // 5. If snap rounding pushed ratio above MAX_RATIO, trim the longer
        //    edge by one STEP. Pixel budget had headroom from step 3 so this
        //    won't drop below MIN_PIXELS.
        if (Math.max(w, h) / Math.min(w, h) > MAX_RATIO) {
            if (w >= h) w = Math.max(MIN_EDGE, w - STEP);
            else h = Math.max(MIN_EDGE, h - STEP);
        }
        return { w, h };
    }

    // extracted from calculator at https://developers.openai.com/api/docs/guides/image-generation#cost-and-latency
    #estimateGptImage2OutputTokens(
        model: string,
        width: number,
        height: number,
        quality?: string,
    ): number {
        const isGptImage26 = model.startsWith('gpt-image-2.6');
        const factors =
            isGptImage26 || model.startsWith('gpt-image-2.5')
                ? OpenAiImageProvider.#GPT_IMAGE_2_5_LATENT_FACTORS
                : OpenAiImageProvider.#GPT_IMAGE_2_LATENT_FACTORS;
        const factor = factors[quality ?? ''] ?? factors.medium;
        const longEdge = Math.max(width, height);
        const shortEdge = Math.min(width, height);
        const shortGrid = (factor * shortEdge) / longEdge;
        const floorGrid = Math.floor(shortGrid);
        const shortLatent =
            isGptImage26 && shortGrid - floorGrid === 0.5
                ? floorGrid + (floorGrid % 2)
                : Math.round(shortGrid);
        const latentW = width >= height ? factor : shortLatent;
        const latentH = width >= height ? shortLatent : factor;
        const baseArea = latentW * latentH;
        const tokens = Math.ceil(
            (baseArea * (2_000_000 + width * height)) / 4_000_000,
        );
        // GPT Image 2.6 bills more tokens at low and medium quality.
        const estimatedQuality =
            quality && quality in factors ? quality : 'medium';
        const multiplier =
            estimatedQuality === 'low'
                ? 4.2
                : estimatedQuality === 'medium'
                  ? 3.3
                  : 1;
        return isGptImage26 ? Math.round(tokens * multiplier) : tokens;
    }

    #estimateOutputCostFromTokens(
        selectedModel: IImageModel,
        ratio: { w: number; h: number },
        quality?: string,
    ): number | undefined {
        if (!selectedModel.id.startsWith('gpt-image-2')) return undefined;
        const rate = this.#getCostRate(selectedModel, 'image_output');
        if (rate === undefined) return undefined;
        const tokens = this.#estimateGptImage2OutputTokens(
            selectedModel.id,
            ratio.w,
            ratio.h,
            quality,
        );
        return this.#costForTokens(tokens, rate);
    }

    #buildPriceKey(model: string, quality: string, size: string) {
        // All supported models are gpt-image-*, which price by "quality:size".
        const qualityLevel = quality || 'low';
        return `${qualityLevel}:${size}`;
    }

    #buildApiParams(
        model: string,
        baseParams: Partial<ImageGenerateParamsNonStreaming>,
    ): ImageGenerateParamsNonStreaming {
        return {
            model,
            user: baseParams.user,
            prompt: baseParams.prompt,
            size: baseParams.size,
            // Default to low quality if not specified, consistent with #buildPriceKey.
            quality: baseParams.quality || 'low',
        } as ImageGenerateParamsNonStreaming;
    }

    async #buildEditParams(
        model: string,
        baseParams: {
            user?: string;
            prompt?: string;
            size?: string;
            quality?: string;
        },
        input_images: string[],
        mimeHint?: string,
    ): Promise<ImageEditParamsNonStreaming> {
        const files = await Promise.all(
            input_images.map((img) => this.#toUploadable(img, mimeHint)),
        );
        return {
            model,
            user: baseParams.user,
            prompt: baseParams.prompt,
            size: baseParams.size,
            quality: baseParams.quality || 'low',
            // gpt-image accepts one image or an array of images.
            image: files.length === 1 ? files[0] : files,
        } as ImageEditParamsNonStreaming;
    }

    // Accepts a public URL, a `data:<mime>;base64,...` URI, or a raw base64
    // string and turns it into an uploadable file for the OpenAI edit endpoint.
    // URLs are fetched server-side via the SSRF-guarded secureFetch.
    async #toUploadable(img: string, mimeHint?: string) {
        const { bytes: buffer, mime } = await inputImageBytes(img, mimeHint);
        if (buffer.length === 0) {
            throw new HttpError(
                400,
                'Invalid input image (empty or not base64)',
                {
                    legacyCode: 'bad_request',
                },
            );
        }

        const ext = mime.split('/')[1]?.split('+')[0] || 'png';
        return toFile(buffer, `image.${ext}`, { type: mime });
    }
}
