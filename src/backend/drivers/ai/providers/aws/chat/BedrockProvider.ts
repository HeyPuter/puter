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

import type { MeteringService } from '../../../../../services/metering/MeteringService.js';
import type { IChatModel } from '../../../interfaces/chat/types.js';
import { SDK_TIMEOUT_MS } from '../../../interfaces/chat/utils/sdkClient.js';
import { cachedRemoteCatalog } from '../../../shared/cachedRemoteCatalog.js';
import { OpenAICompatProvider } from '../../../protocols/openaiCompatible/OpenAICompatProvider.js';
import { bedrockClient, type BedrockConfig } from '../bedrockClient.js';
import { converseCompletion } from './converse.js';
import { BEDROCK_DEFAULT_MODEL, BEDROCK_MODELS } from './models.js';
import { fetchBedrockModels } from './pricing.js';

export class BedrockProvider extends OpenAICompatProvider {
    constructor(config: BedrockConfig, metering: MeteringService) {
        const region = config.region ?? 'us-east-1';
        const profilePrefix =
            config.inferenceProfilePrefix ??
            (region.startsWith('us-')
                ? 'us'
                : region.startsWith('eu-')
                  ? 'eu'
                  : '');
        const client = bedrockClient(config, SDK_TIMEOUT_MS);
        // Marketplace Claude rates are published by Anthropic. Geographic
        // profiles and in-region inference carry a 10% premium over global.
        const claudeModels = BEDROCK_MODELS.filter((model) =>
            model.id.includes('anthropic.'),
        ).map((model) => ({
            ...model,
            costs: Object.fromEntries(
                Object.entries(model.costs).map(([key, value]) => [
                    key,
                    key === 'tokens' ? value : value * 1.1,
                ]),
            ),
        }));
        const models = cachedRemoteCatalog({
            name: 'Bedrock regional pricing',
            fallback: claudeModels,
            fetch: async (signal) => [
                ...(await fetchBedrockModels(region, signal)),
                ...claudeModels,
            ],
        });
        super(metering, {
            client: {
                chat: {
                    completions: {
                        create: (params, options) =>
                            converseCompletion(client, params, options.signal),
                    },
                },
            },
            defaultModel: BEDROCK_DEFAULT_MODEL,
            idPrefix: 'bedrock:',
            requireTokenPrices: true,
            stripAnthropicShape: true,
            inlineImages: 'vision',
            passthrough: ['temperature', 'top_p'],
            compatParams: { only: ['tool_choice', 'stop'] },
        });
        this.#profilePrefix = profilePrefix;
        this.#models = models;
        this.#currentModels = claudeModels;
    }

    readonly #profilePrefix: string;
    readonly #models: () => Promise<IChatModel[]>;

    #currentModels: IChatModel[];

    override async models() {
        this.#currentModels = await this.#models();
        return this.#currentModels;
    }

    override getDefaultModel() {
        return this.#currentModels[0]?.id ?? BEDROCK_DEFAULT_MODEL;
    }

    protected override vendorParams(params: Record<string, unknown>) {
        return {
            ...params,
            model: `${this.#profilePrefix ? `${this.#profilePrefix}.` : ''}${params.model}`,
        };
    }

    protected override preservesAssistantContent(_model: IChatModel) {
        return true;
    }

    protected override preservesToolCallOrder(_model: IChatModel) {
        return true;
    }
}
