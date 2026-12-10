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

import type { IImageModel } from '../../../interfaces/image/types.js';

const entries: [string, string, number][] = [
    ['stability.stable-image-core-v1:1', 'Stable Image Core', 3],
    ['stability.stable-image-ultra-v1:1', 'Stable Image Ultra', 14],
    ['stability.sd3-5-large-v1:0', 'Stable Diffusion 3.5 Large', 8],
];

export const BEDROCK_IMAGE_MODELS: IImageModel[] = entries.map(
    ([id, name, cost]) => ({
        id: `bedrock:${id}`,
        name: `${name} (Bedrock)`,
        aliases: [id, `bedrock/${id}`],
        costs_currency: 'usd-cents',
        pricing_unit: 'per-image',
        costs: { 'per-image': cost },
        allowedRatios: [
            '1:1',
            '16:9',
            '21:9',
            '2:3',
            '3:2',
            '4:5',
            '5:4',
            '9:16',
            '9:21',
        ].map((ratio) => {
            const [w, h] = ratio.split(':').map(Number);
            return { w, h };
        }),
    }),
);
