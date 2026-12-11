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

import type { IChatModel } from '../../../interfaces/chat/types.js';

type MiniMaxChatModel = IChatModel & {
    apiModel: string;
};

// Hardcoded from MiniMax OpenAI-compatible API docs and pay-as-you-go pricing:
// https://platform.minimax.io/docs/api-reference/text-openai-api
// https://platform.minimax.io/docs/guides/pricing-paygo
export const MINIMAX_MODELS: MiniMaxChatModel[] = [
    {
        puterId: 'minimax:minimax/minimax-m4',
        id: 'minimax-m4',
        apiModel: 'MiniMax-M4',
        name: 'MiniMax M4',
        aliases: ['minimax/minimax-m4', 'MiniMax-M4', 'minimax/MiniMax-M4'],
        modalities: { input: ['text', 'image', 'video'], output: ['text'] },
        open_weights: true,
        tool_call: true,
        release_date: '2026-12-03',
        context: 1_000_000,
        max_tokens: 262_144,
        costs_currency: 'usd-cents',
        input_cost_key: 'prompt_tokens',
        output_cost_key: 'completion_tokens',
        costs: {
            tokens: 1_000_000,
            prompt_tokens: 80,
            completion_tokens: 310,
            cached_tokens: 5,
        },
    },
    // -- MiniMax M3 (Flagship) --------------------------------------
    // MiniMax Sparse Attention, 1M context, native multimodal input.
    {
        puterId: 'minimax:minimax/minimax-m3.1-flash',
        id: 'minimax-m3.1-flash',
        apiModel: 'MiniMax-M3.1-Flash',
        name: 'MiniMax M3.1 Flash',
        aliases: [
            'minimax/minimax-m3.1-flash',
            'MiniMax-M3.1-Flash',
            'minimax/MiniMax-M3.1-Flash',
        ],
        modalities: { input: ['text', 'image', 'video'], output: ['text'] },
        open_weights: false,
        tool_call: true,
        context: 1_048_576,
        max_tokens: 512_000,
        costs_currency: 'usd-cents',
        input_cost_key: 'prompt_tokens',
        output_cost_key: 'completion_tokens',
        costs: {
            tokens: 1_000_000,
            prompt_tokens: 15,
            completion_tokens: 60,
            cached_tokens: 1.5,
        },
    },
    {
        puterId: 'minimax:minimax/minimax-m3',
        id: 'minimax-m3',
        apiModel: 'MiniMax-M3',
        name: 'MiniMax M3',
        aliases: ['minimax/minimax-m3', 'MiniMax-M3', 'minimax/MiniMax-M3'],
        modalities: { input: ['text', 'image', 'video'], output: ['text'] },
        open_weights: false,
        tool_call: true,
        context: 1_048_576,
        max_tokens: 512_000,
        costs_currency: 'usd-cents',
        input_cost_key: 'prompt_tokens',
        output_cost_key: 'completion_tokens',
        serviceSpeedRates: { fast: 1.5 },
        costs: {
            tokens: 1_000_000,
            prompt_tokens: 30, // $0.30 per 1M (input <= 512k tokens)
            completion_tokens: 120, // $1.20 per 1M
            cached_tokens: 6, // $0.06 per 1M
        },
        long_context_pricing: {
            threshold: 512_000,
            input_multiplier: 2,
            output_multiplier: 2,
        },
    },
];
