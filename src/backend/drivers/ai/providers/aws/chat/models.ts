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
import { usdPerMToken } from '../../../interfaces/chat/utils/pricing.js';

export const BEDROCK_DEFAULT_MODEL = 'bedrock:amazon.nova-micro-v1:0';

// Standard on-demand prices from https://aws.amazon.com/bedrock/pricing/. The
// last column is the model's id at its own vendor, which puts both routes in
// one bucket so a failed Bedrock call falls back to the vendor.
const entries: [
    string,
    string,
    number,
    number,
    number,
    number,
    boolean,
    string?,
][] = [
    [
        'amazon.nova-micro-v1:0',
        'Nova Micro',
        128_000,
        10_000,
        0.035,
        0.14,
        false,
    ],
    ['amazon.nova-lite-v1:0', 'Nova Lite', 300_000, 10_000, 0.06, 0.24, true],
    ['amazon.nova-pro-v1:0', 'Nova Pro', 300_000, 10_000, 0.8, 3.2, true],
    [
        'anthropic.claude-haiku-4-5-20251001-v1:0',
        'Claude Haiku 4.5',
        200_000,
        64_000,
        1,
        5,
        true,
        'claude-haiku-4-5-20251001',
    ],
    [
        'anthropic.claude-sonnet-4-5-20250929-v1:0',
        'Claude Sonnet 4.5',
        200_000,
        64_000,
        3,
        15,
        true,
    ],
];

export const BEDROCK_MODELS: IChatModel[] = entries.map(
    ([id, name, context, maxTokens, input, output, vision, vendorId]) => ({
        id: `bedrock:${id}`,
        name: `${name} (Bedrock)`,
        aliases: [id, `bedrock/${id}`, ...(vendorId ? [vendorId] : [])],
        context: context,
        max_tokens: maxTokens,
        costs_currency: 'usd-cents',
        input_cost_key: 'prompt_tokens',
        output_cost_key: 'completion_tokens',
        costs: usdPerMToken(input, output),
        modalities: {
            input: vision ? ['text', 'image'] : ['text'],
            output: ['text'],
        },
        tool_call: true,
        serviceSpeeds: ['standard'],
    }),
);
