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
import { HttpError } from '../../../../../core/http/HttpError.js';
import type { MeteringService } from '../../../../../services/metering/MeteringService.js';
import type {
    IChatModel,
    ICompleteArguments,
    PuterMessage,
} from '../../../interfaces/chat/types.js';
import { sdkClientOptions } from '../../../interfaces/chat/utils/sdkClient.js';
import {
    type ChatProviderConfig,
    OpenAICompatProvider,
} from '../../../protocols/openaiCompatible/OpenAICompatProvider.js';
import {
    replayedReasoningTokens,
    restoreReasoningContent,
} from '../../../protocols/openaiCompatible/replayReasoning.js';
import { MINIMAX_MODELS } from './models.js';

const supportsEffort = (model: IChatModel) =>
    model.id === 'minimax-m4' || model.id === 'minimax-m3.1-flash';
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];

export class MiniMaxProvider extends OpenAICompatProvider {
    constructor(config: ChatProviderConfig, meteringService: MeteringService) {
        super(meteringService, {
            client: new OpenAI({
                apiKey: config.apiKey,
                baseURL: config.apiBaseUrl ?? 'https://api.minimax.io/v1',
                ...sdkClientOptions(),
            }),
            defaultModel: 'minimax-m2.7',
            models: () => MINIMAX_MODELS,
            meteringPrefix: 'minimax',
            passthrough: ['temperature', 'top_p'],
            stripAnthropicShape: true,
            compatParams: { only: ['tool_choice'] },
        });
    }

    requestPricing(args: ICompleteArguments, model: IChatModel) {
        if (!supportsEffort(model)) return {};
        return {
            additionalPromptTokens: replayedReasoningTokens(
                args.messages ?? [],
            ),
        };
    }

    protected override preservesToolCallOrder(model: IChatModel) {
        return supportsEffort(model);
    }

    protected override preservesAssistantContent(model: IChatModel) {
        return supportsEffort(model);
    }

    protected override prepareMessages(
        messages: PuterMessage[],
        model: IChatModel,
    ) {
        return supportsEffort(model)
            ? restoreReasoningContent(messages)
            : messages;
    }

    protected override vendorParams(
        params: Record<string, unknown>,
        args: ICompleteArguments,
        model: IChatModel,
    ) {
        const effort = supportsEffort(model)
            ? (args.reasoning_effort ?? args.reasoning?.effort)
            : undefined;
        if (effort !== undefined && !efforts.includes(effort)) {
            throw new HttpError(
                400,
                `reasoning_effort must be one of ${efforts.join(', ')} for ${model.id}`,
                {
                    legacyCode: 'bad_request',
                },
            );
        }
        return {
            ...params,
            ...(effort !== undefined && { reasoning_effort: effort }),
            // MiniMax names its models in mixed case on the wire.
            model: model.apiModel,
            max_tokens: Math.min(args.max_tokens ?? 1000, model.max_tokens),
        };
    }
}
