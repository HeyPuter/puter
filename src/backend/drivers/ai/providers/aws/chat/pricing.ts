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
import { fetchAwsPriceList, onDemandRates } from '../priceList.js';
import { BEDROCK_MODELS } from './models.js';

const NOVA_NAMES = new Set(['Nova Micro', 'Nova Lite', 'Nova Pro']);

export const parseBedrockPriceList = (
    doc: unknown,
    region: string,
): IChatModel[] => {
    const rates = onDemandRates(doc, {
        service: 'Bedrock',
        region,
        unit: '1K tokens',
        now: Date.now(),
        group: (_product, attrs) => {
            if (
                attrs.feature !== 'On-demand Inference' ||
                !NOVA_NAMES.has(String(attrs.model))
            )
                return undefined;
            const key =
                attrs.inferenceType === 'Input tokens'
                    ? 'prompt_tokens'
                    : attrs.inferenceType === 'Output tokens'
                      ? 'completion_tokens'
                      : undefined;
            return key ? `${attrs.model}:${key}` : undefined;
        },
        dimension: (dimensions) =>
            dimensions.length === 1 &&
            dimensions[0]!.beginRange === '0' &&
            dimensions[0]!.endRange === 'Inf'
                ? dimensions[0]
                : undefined,
    });
    return BEDROCK_MODELS.flatMap((model) => {
        const name = String(model.name).replace(' (Bedrock)', '');
        const input = rates.get(`${name}:prompt_tokens`);
        const output = rates.get(`${name}:completion_tokens`);
        if (input === undefined || output === undefined) return [];
        return [
            {
                ...model,
                costs: {
                    tokens: 1_000_000,
                    prompt_tokens: input / 1000,
                    completion_tokens: output / 1000,
                },
            },
        ];
    });
};

export const fetchBedrockModels = async (
    region: string,
    signal: AbortSignal,
): Promise<IChatModel[]> => {
    const doc = await fetchAwsPriceList(
        'Bedrock',
        region,
        16 * 1024 * 1024,
        signal,
    );
    if (doc === null)
        throw new Error('AWS publishes no Bedrock price list for this region');
    return parseBedrockPriceList(doc, region);
};
