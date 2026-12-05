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

import type { PuterMessage } from '../../interfaces/chat/types.js';
import { estimateTextTokens } from '../../interfaces/chat/utils/usageEstimate.js';

const replayedReasoning = (message: PuterMessage): string | undefined => {
    const reasoning = message.reasoning_content ?? message.reasoning;
    return typeof reasoning === 'string' ? reasoning : undefined;
};

// The credit gate estimates message.content separately.
export const replayedReasoningTokens = (messages: PuterMessage[]) =>
    messages.reduce((tokens, message) => {
        if (message.role !== 'assistant') return tokens;
        const reasoning = replayedReasoning(message);
        return tokens + (reasoning ? estimateTextTokens(reasoning) : 0);
    }, 0);

export const restoreReasoningContent = (messages: PuterMessage[]) =>
    messages.map((message) => {
        if (message.role !== 'assistant') return message;
        const { reasoning, normalized: _normalized, ...rest } = message;
        const replayed = replayedReasoning(message);
        return replayed === undefined
            ? rest
            : { ...rest, reasoning_content: replayed };
    });
