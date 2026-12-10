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

import {
    DEFAULT_FREE_SUBSCRIPTION,
    DEFAULT_TEMP_SUBSCRIPTION,
} from '../../../services/metering/consts.js';
import type {
    DriverConcurrentConfig,
    DriverRateLimitConfig,
} from '../../meta.js';

// -- Shared AI driver limits -----------------------------------------
//
// Every AI driver — chat, image, video, TTS, speech↔speech, speech→text,
// OCR — shares this policy envelope. Tuning the numbers in one place
// keeps the tiers consistent across modalities; if any single driver
// needs to diverge later it can shadow these fields locally.
//
// The base `limit` is what subscribed (paid / unlimited) tiers see —
// `bySubscription` only carves out tighter caps for the free tiers, so
// any plan id that isn't enumerated (a Stripe plan, the dev-only
// `unlimited`, etc.) automatically falls through to the generous base.
//
// Concurrency is enforced *across* the AI surface per user — the key
// includes the interface name, so a user generating an image can still
// kick off a chat completion in parallel. The caps below apply
// per-(iface, method, user) bucket.

export const AI_RATE_LIMIT: DriverRateLimitConfig = {
    default: {
        limit: 200, // subscribed / paid tier
        window: 10_000,
        workerScale: true,
        bySubscription: {
            [DEFAULT_FREE_SUBSCRIPTION]: 30, // verified registered user
            [DEFAULT_TEMP_SUBSCRIPTION]: 20, // temp / anonymous-email user
        },
    },
};

export const AI_CONCURRENT: DriverConcurrentConfig = {
    default: {
        limit: 20, // subscribed / paid tier
        workerScale: true,
        bySubscription: {
            [DEFAULT_FREE_SUBSCRIPTION]: 3, // verified registered user
            [DEFAULT_TEMP_SUBSCRIPTION]: 2, // temp / anonymous-email user
        },
    },
};

// -- Text-to-speech input caps ----------------------------------------
//
// Counted in UTF-16 code units, as puter.js counts them before sending.

/** Longest Gemini TTS `text`. Other providers enforce their own limits. */
export const AI_TTS_MAX_GEMINI_TEXT_CHARS = 3000;

/** Longest Gemini TTS `instructions`, which are billed as input with `text`. */
export const AI_TTS_MAX_GEMINI_INSTRUCTIONS_CHARS = 3000;

/**
 * Tokens a Gemini TTS request holds credit for: both models' published input
 * and output limits; `audio` is also sent as `max_output_tokens`. Characters
 * don't predict tokens or audio length across scripts and delivery, so the hold
 * covers the published token budget.
 */
export const AI_TTS_GEMINI_RESERVED_TOKENS = { input: 8192, audio: 16_384 };

// -- Claude server-tool clamps ----------------------------------------
//
// Applied both when ClaudeProvider builds the request (so Anthropic never
// sees an unbounded `max_uses`/`max_tokens`) and when it sizes the credit
// hold (`requestPricing`), so the two always agree on what a tool could cost.

export const AI_WEB_SEARCH_MAX_USES = { default: 10, cap: 20 };

export const AI_ADVISOR = {
    maxUsesDefault: 3,
    maxUsesCap: 10,
    maxTokensDefault: 16_384,
    maxTokensCap: 32_768,
};

// -- Chat file parts --------------------------------------------------

/** Most content parts one chat request may name as Puter files. */
export const AI_CHAT_MAX_PUTER_FILE_PARTS = 1500;

/** Stored size of all of one chat request's Puter file parts together. */
export const AI_CHAT_MAX_PUTER_FILE_BYTES = 128 * 1024 * 1024;

// -- Chat token count ---------------------------------------------------

/**
 * How long the credit gate waits for a vendor's prompt token count before it
 * prices the request on its own estimate.
 */
export const AI_CHAT_TOKEN_COUNT_TIMEOUT_MS = 5000;
