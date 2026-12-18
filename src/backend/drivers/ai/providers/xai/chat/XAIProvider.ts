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
import { ChatCompletionCreateParams } from 'openai/resources/index.js';
import { catalogPrice } from '../../../shared/catalogPrice.js';
import { servedServiceSpeed } from '../../../interfaces/chat/utils/serviceSpeed.js';
import { Context } from '../../../../../core/context.js';
import type { MeteringService } from '../../../../../services/metering/MeteringService.js';
import * as OpenAIUtil from '../../../protocols/openaiCompatible/OpenAIUtil.js';
import type {
    IChatModel,
    IChatProvider,
    ICompleteArguments,
    IChatCompleteResult,
} from '../../../interfaces/chat/types.js';
import { XAI_BASE_URL, XAI_CHAT_MODELS, fetchXaiCatalog } from './catalog.js';
import { cachedRemoteCatalog } from '../../../shared/cachedRemoteCatalog.js';
import { meterChatUsage } from '../../../interfaces/chat/utils/meterChatUsage.js';
import { warnUnreadUsageFields } from '../../../../../util/aiUnreadUsage.js';
import { modelLookupNames } from '../../../interfaces/chat/utils/modelRouting.js';
import { sdkClientOptions } from '../../../interfaces/chat/utils/sdkClient.js';
import { toolsToWire } from '../../../protocols/openaiCompatible/openaiParams.js';

/** The raw usage fields xAI's metering reads. */
const XAI_USAGE_FIELDS: ReadonlySet<string> = new Set([
    ...OpenAIUtil.OPENAI_USAGE_FIELDS,
    'cost_in_usd_ticks',
    // The prompt's text and image tokens, billed as the prompt.
    'prompt_tokens_details.text_tokens',
    'prompt_tokens_details.image_tokens',
]);

export class XAIProvider implements IChatProvider {
    #openai: OpenAI;

    #meteringService: MeteringService;

    #catalog: () => Promise<IChatModel[]>;

    constructor(
        config: { apiKey: string; apiBaseUrl?: string },
        meteringService: MeteringService,
    ) {
        const baseUrl = config.apiBaseUrl ?? XAI_BASE_URL;
        this.#openai = new OpenAI({
            apiKey: config.apiKey,
            baseURL: baseUrl,
            ...sdkClientOptions(),
        });
        this.#meteringService = meteringService;
        this.#catalog = cachedRemoteCatalog({
            name: 'xAI catalog',
            fallback: XAI_CHAT_MODELS,
            fetch: (signal, previous) =>
                fetchXaiCatalog(config.apiKey, signal, previous, baseUrl),
        });
    }

    getDefaultModel() {
        return 'grok-4.5';
    }

    async models(): Promise<IChatModel[]> {
        return this.#catalog();
    }

    async list() {
        return modelLookupNames(await this.models());
    }

    /** The model key this provider records usage under. */
    meteringModelKey(modelId: string): string {
        return `xai:${modelId}`;
    }

    async complete(
        {
            messages,
            stream,
            model,
            tools,
            max_tokens,
            service_tier,
            serviceSpeed: requestedServiceSpeed,
        }: ICompleteArguments,
        resolved?: IChatModel,
    ): Promise<IChatCompleteResult> {
        const actor = Context.get('actor');
        // The driver's snapshot is what its credit hold was priced against, so
        // a catalog refresh mid-request can't change what this call bills.
        const modelUsed = resolved ?? (await this.#resolveModel(model));
        messages = await OpenAIUtil.process_input_messages(messages);
        const wireTools = tools ? toolsToWire(tools, 'chat') : undefined;
        const completion = await this.#openai.chat.completions.create(
            {
                messages,
                model: modelUsed.id,
                ...(service_tier !== undefined ? { service_tier } : {}),
                ...(wireTools?.length ? { tools: wireTools } : {}),
                ...(max_tokens !== undefined ? { max_tokens } : {}),
                stream,
                ...(stream
                    ? {
                          stream_options: { include_usage: true },
                      }
                    : {}),
            } as unknown as ChatCompletionCreateParams,
            { signal: Context.get('upstreamSignal') },
        );

        return OpenAIUtil.handle_completion_output({
            usage_calculator: ({
                usage,
                service_tier: servedTier,
                setUsageCosts,
                setUsageDetails,
            }) => {
                if (!usage) return undefined;
                const serviceSpeed = servedServiceSpeed({
                    service_tier: servedTier,
                });
                // xAI reports cached reads inside `prompt_tokens`; bill them
                // only at the cached rate.
                const metered = OpenAIUtil.extractMeteredUsage(usage);
                const reasoningTokens =
                    usage.completion_tokens_details?.reasoning_tokens ?? 0;
                const trackedUsage = OpenAIUtil.splitCachedPrompt(usage);
                trackedUsage.completion_tokens += reasoningTokens;
                const reportedTicks = catalogPrice(
                    (usage as typeof usage & { cost_in_usd_ticks?: number })
                        .cost_in_usd_ticks,
                );
                const { costs } = meterChatUsage(
                    this.#meteringService,
                    actor,
                    this.meteringModelKey(modelUsed.id),
                    modelUsed,
                    trackedUsage,
                    {
                        serviceSpeed,
                        authoritativeUsd:
                            reportedTicks === undefined
                                ? undefined
                                : reportedTicks / 10_000_000_000,
                    },
                );
                // xAI's own bill already covers whatever it reports.
                if (reportedTicks === undefined)
                    warnUnreadUsageFields(
                        this.meteringModelKey(modelUsed.id),
                        usage,
                        XAI_USAGE_FIELDS,
                    );
                setUsageCosts(costs);
                if (requestedServiceSpeed !== undefined)
                    setUsageDetails?.({
                        ...OpenAIUtil.usageDetailsFromTrackedUsage(
                            trackedUsage,
                        )!,
                        serviceSpeed,
                        ...(reasoningTokens ? { reasoningTokens } : {}),
                    });
                return metered;
            },
            stream,
            completion,
        });
    }

    async #resolveModel(model: string): Promise<IChatModel> {
        const availableModels = await this.models();
        return (
            availableModels.find((m) =>
                [m.id, ...(m.aliases || [])].includes(model),
            ) || availableModels.find((m) => m.id === this.getDefaultModel())!
        );
    }

    checkModeration(
        _text: string,
    ): ReturnType<IChatProvider['checkModeration']> {
        throw new Error('Method not implemented.');
    }
}
