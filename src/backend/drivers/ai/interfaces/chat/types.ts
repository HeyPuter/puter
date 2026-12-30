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

/**
 * Types for the `puter-chat-completion` driver interface.
 *
 * No openai SDK type dependency. The PuterMessage type is intentionally loose;
 * each provider normalises internally.
 */

export type ModelCost = Record<string, number>;

export type ServiceSpeed = 'standard' | 'fast' | 'ultrafast';

export interface ModelModalities {
    input: string[];
    output: string[];
}

export interface ModelPricingOverride {
    /** Applies above this many input tokens, or at it too when inclusive. */
    minPromptTokens?: number;
    minPromptTokensInclusive?: boolean;
    utcStart?: number;
    utcEnd?: number;
    utcDays?: number[];
    /** ISO instant from which this override applies, e.g. a list-price change. */
    startsAt?: string;
    costs: ModelCost;
}

export interface IChatModel<T extends ModelCost = ModelCost> extends Record<
    string,
    unknown
> {
    id: string;
    provider?: string;
    puterId?: string;
    aliases?: string[];
    costs_currency: string;
    input_cost_key?: keyof T;
    output_cost_key?: keyof T;
    costs: T;
    /**
     * A request whose input exceeds `threshold` tokens is billed at raised
     * rates for the whole request, not only the tokens past the threshold:
     * every input-side rate (uncached, cached, cache writes) is multiplied by
     * `input_multiplier` and every output-side rate by `output_multiplier`.
     */
    long_context_pricing?: {
        threshold: number;
        input_multiplier: number;
        output_multiplier: number;
    };
    pricingOverrides?: ModelPricingOverride[];
    /**
     * A token-rate multiplier or explicit per-key rates merged with standard
     * costs.
     */
    serviceSpeedRates?: Partial<
        Record<'fast' | 'ultrafast', number | ModelCost>
    >;
    serviceSpeedVariants?: { fast?: string };
    /** Request-local pricing snapshot; never part of the model catalog. */
    serviceSpeedPricing?: {
        speed: ServiceSpeed;
        standardCosts: ModelCost;
        standardOverrides?: ModelPricingOverride[];
        fastCosts?: ModelCost;
        ultrafastCosts?: ModelCost;
    };
    context?: number;
    max_tokens: number;
    subscriberOnly?: boolean;
    minimumCredits?: number;
    modalities?: ModelModalities;
    open_weights?: boolean;
    tool_call?: boolean;
    responses_api?: boolean;
    responses_api_only?: boolean;
    /** Restricts service speeds for deployments with a limited API dialect. */
    serviceSpeeds?: ServiceSpeed[];
    /**
     * Omitted preserves sampling; reasoningDisabled requires explicit effort
     * none.
     */
    responsesSampling?: 'never' | 'reasoningDisabled';
    knowledge?: string;
    release_date?: string;
    /**
     * Claude only: this model accepts `role:'system'` messages after the first
     * non-system message (live-verified per model). Unsupported models 400 on a
     * mid-conversation system message, so ClaudeProvider folds one into the
     * leading `system` blocks instead.
     */
    midConversationSystem?: boolean;
    /**
     * The same provider's models a request this model declines is rerun on, in
     * the order tried.
     */
    refusalFallbackModels?: string[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PuterMessage = any;

/**
 * `reasoning_effort` vocabulary, widened to cover Claude's
 * `output_config.effort`.
 */
export type ReasoningEffort =
    'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Normalized tool choice, Anthropic vocabulary. */
export type ToolChoice =
    | { type: 'auto' }
    | { type: 'any' }
    | { type: 'none' }
    | { type: 'tool'; name: string };

export interface ThinkingConfig {
    type: 'adaptive' | 'enabled' | 'disabled' | 'between_tools';
    /** `enabled` only; Claude clamps it below `max_tokens`. */
    budgetTokens?: number;
    display?: 'summarized' | 'omitted' | 'updates';
    /** Claude only (`thinking.block_binding`). */
    blockBinding?: { prefixMismatchBehavior: 'error' | 'drop_block' };
}

export interface OutputFormat {
    type: 'json_schema';
    schema: Record<string, unknown>;
    name?: string;
    strict?: boolean;
}

export interface CacheControl {
    type: 'ephemeral';
    ttl?: '5m' | '1h';
}

export interface SafeguardRequest {
    type: 'dangerous_tool_use';
    classifier_context: Record<string, unknown>;
}

export type StopReason =
    | 'end_turn'
    | 'max_tokens'
    | 'stop_sequence'
    | 'tool_use'
    | 'pause_turn'
    | 'refusal'
    | 'model_context_window_exceeded'
    | (string & {});

/**
 * Provider-neutral usage breakdown. `inputTokens` excludes cache reads/writes.
 * Cache writes are keyed by the lifetime the entry was written with: Claude and
 * Moonshot write 5m and 1h entries, OpenAI writes 30m and 12h entries.
 */
export interface UsageDetails {
    inputTokens: number;
    outputTokens: number; // includes reasoning
    cacheReadTokens?: number;
    cacheWrite5mTokens?: number;
    cacheWrite30mTokens?: number;
    cacheWrite1hTokens?: number;
    cacheWrite12hTokens?: number;
    reasoningTokens?: number;
    webSearchRequests?: number;
    webFetchRequests?: number;
    speed?: 'fast' | 'standard';
    serviceTier?: string;
    serviceSpeed?: ServiceSpeed;
    /**
     * The model that produced the response, set when a declined request was
     * rerun on a model other than the requested one.
     */
    fallbackModel?: string;
    /**
     * Per-pass breakdown when the upstream ran several passes (compaction,
     * advisor).
     */
    iterations?: Array<{
        type: string;
        model?: string;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens?: number;
        cacheWrite5mTokens?: number;
        cacheWrite30mTokens?: number;
        cacheWrite1hTokens?: number;
        cacheWrite12hTokens?: number;
    }>;
}

/**
 * OpenAI `prompt_cache_options`, GPT-5.6 and later. `ttl` is the minimum
 * lifetime of every cache entry the request writes; `12h` entries cost twice
 * what `30m` entries do to write and only the Responses API writes them.
 */
export interface PromptCacheOptions {
    mode?: 'implicit' | 'explicit';
    ttl?: '30m' | '12h';
}

export interface ICompleteArguments {
    messages: PuterMessage[];
    provider?: string;
    /**
     * `false` makes the first route's failure final instead of retrying the
     * request on another provider that serves the same model.
     */
    fallback?: boolean;
    serviceSpeed?: ServiceSpeed;
    stream?: boolean;
    model: string;
    /** Original name before routing, or an empty string for a default. */
    requestedModel?: string;
    test_mode?: boolean;
    tools?: unknown[];
    /** Normalized tool choice; providers map it to their own wire shape. */
    tool_choice?: ToolChoice;
    parallel_tool_calls?: boolean;
    /**
     * `null` sends no `thinking` field at all (model default). `undefined`
     * falls back to the legacy derivation from `reasoning_effort`.
     */
    thinking?: ThinkingConfig | null;
    outputFormat?: OutputFormat;
    stopSequences?: string[];
    topK?: number;
    /** Claude only (`output_config.task_budget`). */
    taskBudget?: { total: number; remaining?: number };
    /** Claude only: top-level automatic `cache_control`. */
    cacheControl?: CacheControl;
    /** Claude only; fast is forwarded when the catalog declares fast rates. */
    speed?: 'fast' | 'standard';
    /** Claude only. */
    safeguards?: SafeguardRequest[];
    /**
     * Claude only: the raw `anthropic-beta` header, intersected with an
     * allowlist.
     */
    anthropicBetas?: string[];
    /**
     * `false` returns a declined request's refusal as it is instead of
     * rerunning the request on the model's `refusalFallbackModels`.
     */
    refusalFallback?: boolean;
    /**
     * One of the requested model's fallback models, sent by a caller whose
     * conversation that model already answered for a declined turn. The request
     * runs on it and is presented as the requested model.
     */
    refusalFallbackModel?: string;
    /** Emit `tool_use_start` / `tool_input_delta` chunks while streaming. */
    streamToolInput?: boolean;
    include?: unknown[];
    conversation?: unknown;
    /**
     * Provider-neutral inline-compaction opt-in. `true` enables compaction with
     * provider defaults; `{ trigger_tokens }` sets the token threshold at which
     * the upstream summarizes earlier context. Each provider translates this to
     * its own SDK shape (OpenAI `context_management:[{type:'compaction',...}]`,
     * Anthropic `context_management:{edits:[{type:'compact_20260112'}]}`).
     */
    compaction?: boolean | { trigger_tokens?: number };
    /**
     * Escape hatch: provider-native `context_management` payload, passed
     * through untouched (used by `/responses` callers sending the OpenAI-native
     * array).
     */
    context_management?: unknown;
    previous_response_id?: string;
    instructions?: string | PuterMessage[];
    metadata?: Record<string, string>;
    prompt?: unknown;
    prompt_cache_key?: string;
    /** `in-memory` is accepted as a spelling of OpenAI's `in_memory`. */
    prompt_cache_retention?: 'in-memory' | 'in_memory' | '24h' | undefined;
    prompt_cache_options?: PromptCacheOptions;
    store?: boolean;
    top_p?: number;
    truncation?: 'auto' | 'disabled' | undefined;
    background?: boolean;
    service_tier?:
        | 'auto'
        | 'default'
        | 'flex'
        | 'scale'
        | 'priority'
        | 'fast'
        | 'ultrafast'
        | 'standard'
        | undefined;
    max_tokens?: number;
    temperature?: number;
    reasoning?: { effort: ReasoningEffort } | undefined;
    text?: { verbosity?: 'low' | 'medium' | 'high' | undefined } | undefined;
    reasoning_effort?: ReasoningEffort | undefined;
    verbosity?: 'low' | 'medium' | 'high' | undefined;
    moderation?: boolean;
    custom?: unknown;
    /**
     * Response-format control for non-streaming results. `true` coerces the
     * result to the OpenAI `choices[0]` shape (string `message.content`,
     * `message.tool_calls`, mapped `finish_reason`); `false` forces the
     * provider-native shape. Left undefined, the legacy `response.normalize`
     * flag applies if set; otherwise models released on or after
     * [[OPENAI_SHAPE_CUTOFF]] (2026-09-01) are coerced by default.
     */
    normalize?: boolean;
    response?: {
        normalize?: boolean;
    };
    customLimitMessage?: string;
}

export interface IChatStreamResult {
    init_chat_stream: (params: { chatStream: unknown }) => Promise<void>;
    stream: true;
    finally_fn: () => Promise<void>;
    message?: never;
    usage?: never;
    finish_reason?: never;
}

/** A declined request handed from the model that declined it to the next. */
export interface RefusalFallback {
    type: 'fallback';
    from: { model: string };
    to: { model: string };
    trigger: { type: 'refusal'; category: string | null };
}

export interface IChatMessageResult {
    message: PuterMessage;
    usage: Record<string, number>;
    finish_reason: string;
    init_chat_stream?: never;
    stream?: never;
    finally_fn?: never;
    normalized?: boolean;
    via_ai_chat_service?: boolean;
    /**
     * Inline-compaction artifact, present when the upstream compacted earlier
     * context during this (non-streaming) response. Carries `type:'compaction'`
     * so it's a drop-in `messages` item — the caller resends it on the next
     * turn in place of the summarized history. See [[ICompleteArguments]].
     */
    compaction?: { type: 'compaction'; id?: string; encrypted_content: string };
    stopReason?: StopReason;
    stopSequence?: string | null;
    stopDetails?: Record<string, unknown> | null;
    usageDetails?: UsageDetails;
    /** Claude only. */
    safeguardResults?: unknown[];
    /** Claude only. */
    contextManagement?: Record<string, unknown>;
    /**
     * One `fallback` block per rerun of a declined request on another model, in
     * order.
     */
    refusalFallbacks?: RefusalFallback[];
    /**
     * Internal: per-usage-key cost (µ¢) the provider already metered with, so
     * the driver's reported cost matches the ledger exactly. Stripped before
     * the result reaches the caller.
     */
    usageCosts?: Record<string, number>;
}

export type IChatCompleteResult = IChatStreamResult | IChatMessageResult;

export interface IChatProvider {
    /** Account/catalog-specific speed offerings, fetched before the credit hold. */
    serviceSpeedModels?(
        model: IChatModel,
    ): Promise<Partial<Record<'fast' | 'ultrafast', IChatModel>>>;
    models(extra_params?: unknown): IChatModel[] | Promise<IChatModel[]>;
    getDefaultModel(): string;
    /**
     * `model` is this provider's own catalog entry for `arg.model`, as the
     * driver resolved it; a provider resolves `arg.model` itself without it.
     * `pricingTime` is the instant the driver's credit gate priced this attempt
     * at; usage metered for the attempt is priced at the same instant.
     */
    complete(
        arg: ICompleteArguments,
        model?: IChatModel,
        pricingTime?: Date,
    ): Promise<IChatCompleteResult>;
    checkModeration(
        text: string,
    ): Promise<{ flagged: boolean; categories?: string[] }> | void;
    /**
     * Set when the provider uploads `puter_path` parts itself (Anthropic's
     * Files API); otherwise the driver inlines them as data URLs before each
     * attempt.
     */
    readonly resolvesPuterPaths?: boolean;
    /**
     * Prompt tokens the `puter_path` parts this provider uploads come to, past
     * the `UNMEASURED_ATTACHMENT_TOKENS` each is already estimated at.
     */
    puterFileTokens?(args: ICompleteArguments): Promise<number>;
    /**
     * The model key usage is recorded under, which is also what the AI cost
     * factor is looked up by. The driver assumes `<provider>:<model id>` when
     * absent.
     */
    meteringModelKey?(modelId: string): string;
    /**
     * Request-specific pricing the credit gate must reserve for (web search,
     * fast mode, the advisor tool), in µ¢, before the AI cost factor.
     * `maxTokens` is an output cap the provider holds this request to; the gate
     * caps `max_tokens` and sizes the hold to it as well.
     */
    requestPricing?(
        args: ICompleteArguments,
        model: IChatModel,
    ): {
        inputKey?: string;
        outputKey?: string;
        extraCost?: number;
        /** Charged on each prompt token, for a tool that reads the prompt. */
        extraCostPerPromptToken?: number;
        /** Provider-specific prompt tokens outside message.content. */
        additionalPromptTokens?: number;
        maxTokens?: number;
    };
    /**
     * Prompt tokens as the vendor counts them (e.g. Claude's `count_tokens`).
     * `preflight` is the credit gate asking ahead of a request: `args` is left
     * as it is, the call isn't retried, and a part the counter can't read (a
     * remote URL, a Puter file) counts as `UNMEASURED_ATTACHMENT_TOKENS`.
     */
    countTokens?(
        args: ICompleteArguments,
        opts?: { preflight?: boolean; signal?: AbortSignal },
    ): Promise<number>;
}
