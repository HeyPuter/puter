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

export const DEFAULT_MODEL = 'minimax-h3-image';

// USD cents per million tokens. The per-image examples are credit hold
// estimates; settlement uses reported tokens and the delivered resolution.
// https://platform.minimax.io/docs/pricing/overview#image
export const MINIMAX_IMAGE_MODELS = [
    {
        wireId: 'MiniMax-H3-Image',
        name: 'MiniMax H3 Image',
        output: 380,
        estimate: [2.179, 2.333, 6.879],
    },
    {
        wireId: 'MiniMax-H3-Image-Highspeed',
        name: 'MiniMax H3 Image Highspeed',
        output: 760,
        estimate: [3.529, 3.622, 13.001],
    },
].map(
    ({ wireId, name, output, estimate }) =>
        ({
            id: wireId.toLowerCase(),
            puterId: `minimax:minimax/${wireId.toLowerCase()}`,
            name,
            costs_currency: 'usd-cents',
            index_cost_key: '1K',
            allowedQualityLevels: ['1K', '2K', '4K'],
            costs: {
                text_input: 230,
                image_output: output,
                '1K': estimate[0],
                '2K': estimate[1],
                '4K': estimate[2],
            },
            wireId,
        }) satisfies IImageModel & { wireId: string },
);
