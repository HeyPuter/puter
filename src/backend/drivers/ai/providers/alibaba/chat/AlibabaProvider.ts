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

import { OpenAI } from 'openai';
import type { MeteringService } from '../../../../../services/metering/MeteringService.js';
import type {
    IChatModel,
    ICompleteArguments,
} from '../../../interfaces/chat/types.js';
import { cachedRemoteCatalog } from '../../../shared/cachedRemoteCatalog.js';
import { fetchAlibabaCatalog } from './catalog.js';
import { requiredInputModalities } from '../../../interfaces/chat/utils/mediaParts.js';
import { sdkClientOptions } from '../../../interfaces/chat/utils/sdkClient.js';
import {
    type ChatProviderConfig,
    OpenAICompatProvider,
    type UsageSource,
} from '../../../protocols/openaiCompatible/OpenAICompatProvider.js';
import * as OpenAIUtil from '../../../protocols/openaiCompatible/OpenAIUtil.js';
import { ALIBABA_MODELS } from './models.js';

/** The `prompt_tokens_details` counts a model can price apart from text. */
const MEDIA_USAGE_KEYS = [
    'audio_tokens',
    'image_tokens',
    'video_tokens',
] as const;

type AlibabaPromptTokensDetails = NonNullable<
    UsageSource['usage']['prompt_tokens_details']
> & { cache_creation_input_tokens?: number; cache_write_tokens?: number };

const withCacheWriteTokens = (
    source: UsageSource,
    model: IChatModel,
): UsageSource => {
    const details: AlibabaPromptTokensDetails | undefined =
        source.usage?.prompt_tokens_details;
    const written = details?.cache_creation_input_tokens;
    if (
        model.costs.cache_write_tokens === undefined ||
        typeof written !== 'number' ||
        !(written > 0)
    )
        return source;
    const promptTokensDetails: AlibabaPromptTokensDetails = {
        ...details,
        cache_write_tokens: written,
    };
    return {
        ...source,
        usage: { ...source.usage, prompt_tokens_details: promptTokensDetails },
    };
};

export class AlibabaProvider extends OpenAICompatProvider {
    #apiBaseUrl: string;
    #apiKey: string;
    constructor(config: ChatProviderConfig, meteringService: MeteringService) {
        super(meteringService, {
            client: new OpenAI({
                apiKey: config.apiKey,
                baseURL:
                    config.apiBaseUrl ??
                    'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
                ...sdkClientOptions(),
            }),
            requireTokenPrices: true,
            defaultModel: 'qwen-plus-latest',
            meteringPrefix: 'alibaba',
            defaultMaxTokens: 1000,
            passthrough: ['temperature'],
            usageFields: new Set([
                ...OpenAIUtil.OPENAI_USAGE_FIELDS,
                ...MEDIA_USAGE_KEYS.map(
                    (key) => `prompt_tokens_details.${key}`,
                ),
                // The prompt tokens other than media, billed as the prompt.
                'prompt_tokens_details.text_tokens',
                'completion_tokens_details.text_tokens',
                'prompt_tokens_details.cache_creation_input_tokens',
            ]),
        });
        this.#apiBaseUrl = (
            config.apiBaseUrl ??
            'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'
        )
            .replace(/\/(?:compatible-mode\/)?v1\/?$/, '')
            .replace(/\/$/, '');
        this.#apiKey = config.apiKey;
    }

    override async models(): Promise<IChatModel[]> {
        return this.#catalog();
    }

    /**
     * Prompt audio, image and video are billed at the model's rate for each
     * where it has one, and so is the output of a prompt that carries any.
     */
    protected override meteredUsage(source: UsageSource, model: IChatModel) {
        const metered = super.meteredUsage(
            withCacheWriteTokens(source, model),
            model,
        );
        if (!metered) return undefined;
        const base = metered.usage;
        const usage = { ...base };
        const details = source.usage?.prompt_tokens_details as
            Record<string, unknown> | undefined;
        let hasMedia = false;
        for (const key of MEDIA_USAGE_KEYS) {
            const reported = details?.[key];
            if (
                typeof reported !== 'number' ||
                !Number.isFinite(reported) ||
                reported <= 0
            )
                continue;
            hasMedia = true;
            if (model.costs[key] === undefined) continue;
            const tokens = Math.min(reported, Math.max(0, usage.prompt_tokens));
            usage.prompt_tokens -= tokens;
            usage[key] = tokens;
        }
        const mediaOutputRate = model.costs.multimodal_output_tokens;
        const outputCost =
            hasMedia && typeof mediaOutputRate === 'number'
                ? usage.completion_tokens * mediaOutputRate
                : undefined;
        if (model.costs.audio_tokens !== undefined) usage.audio_tokens ??= 0;
        else if (!hasMedia) return metered;
        return {
            ...metered,
            usage,
            ...(outputCost !== undefined
                ? {
                      meterOptions: {
                          costOverrides: { completion_tokens: outputCost },
                      },
                  }
                : {}),
            usageDetails: OpenAIUtil.usageDetailsFromTrackedUsage(base),
        };
    }

    /** The credit hold prices a media prompt's output at the multimodal rate. */
    requestPricing(args: ICompleteArguments, model: IChatModel) {
        return model.costs.multimodal_output_tokens !== undefined &&
            requiredInputModalities(args.messages).length > 0
            ? { outputKey: 'multimodal_output_tokens' }
            : {};
    }

    #catalog = cachedRemoteCatalog({
        name: 'Alibaba catalog',
        fallback: ALIBABA_MODELS,
        fetch: (signal, previous) =>
            fetchAlibabaCatalog(
                this.#apiBaseUrl,
                this.#apiKey,
                signal,
                previous,
            ),
    });
}
