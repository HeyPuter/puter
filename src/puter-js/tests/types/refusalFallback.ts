import type {
    ChatResponse,
    ChatResponseChunk,
    RefusalFallback,
    UsageDetails,
} from '../../index.js';

export const handoffs = (response: ChatResponse): string[] =>
    (response.refusalFallbacks ?? []).map((entry: RefusalFallback) => {
        const kind: 'fallback' = entry.type;
        const reason: 'refusal' = entry.trigger.type;
        return `${kind}:${reason}:${entry.from.model}->${entry.to.model}`;
    });

export const answeredBy = (response: ChatResponse): string | undefined => {
    const usage: UsageDetails | undefined = response.usageDetails;
    return usage?.fallbackModel;
};

export const streamedReason = (
    chunk: ChatResponseChunk,
): 'refusal' | undefined => chunk.trigger?.type;

export const entry: RefusalFallback = {
    type: 'fallback',
    from: { model: 'claude-opus-5-5' },
    to: { model: 'claude-opus-5' },
    trigger: { type: 'refusal', category: null },
};

// @ts-expect-error Missing `type`.
export const untyped: RefusalFallback = {
    from: { model: 'claude-opus-5-5' },
    to: { model: 'claude-opus-5' },
    trigger: { type: 'refusal', category: 'cyber' },
};
