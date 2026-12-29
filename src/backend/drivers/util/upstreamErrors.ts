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

import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

import { HttpError } from '../../core/http/HttpError.js';
import { readBoundedBody } from './fileInput.js';

// -- Transport failures --

// Transport timeouts carry no HTTP status. The Stainless SDKs (OpenAI,
// Together, Gemini) throw `APIConnectionTimeoutError`; undici wraps its own
// in a `fetch failed` TypeError whose cause carries the code.
const TIMEOUT_ERROR_NAMES = new Set([
    'APIConnectionTimeoutError',
    'TimeoutError',
    'ConnectTimeoutError',
    'HeadersTimeoutError',
    'BodyTimeoutError',
]);
const TIMEOUT_ERROR_CODES = new Set([
    'ETIMEDOUT',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
]);
// `ConnectionError` is Mistral's (Speakeasy) wrapper for a failed fetch.
const CONNECTION_ERROR_NAMES = new Set([
    'APIConnectionError',
    'ConnectionError',
    'SocketError',
]);
const CONNECTION_ERROR_CODES = new Set([
    'ECONNRESET',
    'ECONNREFUSED',
    'EPIPE',
    'EAI_AGAIN',
    'UND_ERR_SOCKET',
]);
// This machine is out of file handles or memory, whatever the URL was.
const LOCAL_FAULT_CODES = new Set(['EMFILE', 'ENFILE', 'ENOBUFS', 'ENOMEM']);
const TRANSIENT_STATUSES = new Set([408, 429]);

interface ErrorShape {
    name?: unknown;
    code?: unknown;
    cause?: unknown;
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
    constructor?: { name?: string };
}

const asShape = (e: unknown): ErrorShape | undefined =>
    e && typeof e === 'object' ? (e as ErrorShape) : undefined;

const matches = (
    e: ErrorShape,
    names: Set<string>,
    codes: Set<string>,
): boolean =>
    (typeof e.name === 'string' && names.has(e.name)) ||
    names.has(e.constructor?.name ?? '') ||
    (typeof e.code === 'string' && codes.has(e.code));

const MAX_CAUSE_DEPTH = 5;

// A multi-address connect reports its per-address errors inside an
// AggregateError, several causes down.
const someCause = (
    err: unknown,
    test: (e: ErrorShape) => boolean,
    depth = 0,
): boolean => {
    const e = asShape(err);
    if (!e || depth > MAX_CAUSE_DEPTH) return false;
    if (test(e)) return true;
    const nested = err instanceof AggregateError ? err.errors : [];
    return [e.cause, ...nested].some((c) => someCause(c, test, depth + 1));
};

const isLocalFault = (err: unknown): boolean =>
    someCause(
        err,
        ({ code }) => typeof code === 'string' && LOCAL_FAULT_CODES.has(code),
    );

const upstreamStatus = (e: ErrorShape): number | undefined => {
    const s = e.status ?? e.statusCode ?? e.response?.status;
    return typeof s === 'number' ? s : undefined;
};

/**
 * What fetching a URL the caller sent throws, as the caller's to fix: a host
 * that can't be resolved or reached is a bad input, not a fault of ours. A
 * request the caller gave up on keeps its own reason, and a fault of this
 * machine is passed on as it is.
 */
export const inputFetchError = (
    err: unknown,
    what: string,
    timeoutMs: number,
    callerSignal?: AbortSignal,
): unknown => {
    if (callerSignal?.aborted) return callerSignal.reason;
    if (err instanceof HttpError || isLocalFault(err)) return err;
    return new HttpError(
        400,
        isUpstreamTimeoutError(err)
            ? `Timed out fetching ${what} after ${timeoutMs} ms`
            : `Failed to fetch ${what}`,
        { legacyCode: 'bad_request', cause: err },
    );
};

/** A request to an upstream provider ran out of time before it answered. */
export const isUpstreamTimeoutError = (err: unknown): boolean => {
    const e = asShape(err);
    if (!e) return false;
    if (matches(e, TIMEOUT_ERROR_NAMES, TIMEOUT_ERROR_CODES)) return true;
    const cause = asShape(e.cause);
    return (
        cause !== undefined &&
        matches(cause, TIMEOUT_ERROR_NAMES, TIMEOUT_ERROR_CODES)
    );
};

/**
 * A request ran past its overall deadline. It reads as a timeout, but it means
 * the request was long, not that the route is down.
 */
export class UpstreamDeadlineError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = 'TimeoutError';
    }
}

/** The connection to an upstream provider dropped or never opened. */
export const isUpstreamConnectionError = (err: unknown): boolean => {
    const e = asShape(err);
    if (!e) return false;
    if (matches(e, CONNECTION_ERROR_NAMES, CONNECTION_ERROR_CODES)) return true;
    const cause = asShape(e.cause);
    return (
        cause !== undefined &&
        matches(cause, CONNECTION_ERROR_NAMES, CONNECTION_ERROR_CODES)
    );
};

const hasTimeoutCause = (err: unknown): boolean =>
    someCause(err, (e) =>
        matches(e, TIMEOUT_ERROR_NAMES, TIMEOUT_ERROR_CODES),
    );

/**
 * Runs one vendor call. A connection that drops or never opens, with no HTTP
 * status, becomes a 502 the caller can read; timeouts and every other error
 * pass through unchanged.
 */
export const withUpstreamConnection = async <T>(
    provider: string,
    providerLabel: string,
    call: () => Promise<T>,
): Promise<T> => {
    try {
        return await call();
    } catch (err) {
        const e = asShape(err);
        if (
            !e ||
            upstreamStatus(e) !== undefined ||
            hasTimeoutCause(err) ||
            !isUpstreamConnectionError(err)
        ) {
            throw err;
        }
        throw new HttpError(502, `Lost contact with ${providerLabel}`, {
            legacyCode: 'upstream_failed',
            fields: { provider },
            cause: err,
        });
    }
};

/**
 * A failure worth retrying on the next poll: a timeout, a dropped connection,
 * or a status the provider itself treats as temporary (408, 429, 5xx). Any
 * other 4xx is the provider's verdict on the request and is not transient.
 */
export const isTransientUpstreamError = (err: unknown): boolean => {
    if (isUpstreamTimeoutError(err)) return true;
    const e = asShape(err);
    if (!e) return false;
    const status = upstreamStatus(e);
    if (status !== undefined) {
        return status >= 500 || TRANSIENT_STATUSES.has(status);
    }
    return isUpstreamConnectionError(err);
};

/** An upstream's HTTP status for a failed request, if the error carries one. */
export const upstreamErrorStatus = (err: unknown): number | undefined => {
    const e = asShape(err);
    return e ? upstreamStatus(e) : undefined;
};

// -- Upstream messages --

const MAX_UPSTREAM_MESSAGE_LENGTH = 300;

/** Model-side content filters, as worded in provider failure payloads. */
export const CONTENT_FILTER_PATTERN =
    /\bnsfw\b|sensitive|content[\s_-]?policy|moderation|safety|\bunsafe\b|\bflagged\b|prohibited|risk[\s_-]?control|\bE005\b/i;

/** Provider messages that indicate the account cannot fund another request. */
export const CREDIT_EXHAUSTION_PATTERN =
    /insufficient[\s_-]?(credits?|quota|funds|balance)|credits? (have been|are) used up|out of credits|(team )?balance (greater than|below|too low)|billing hard limit/i;

/** A provider account has exhausted its credits or billing allowance. */
export const isCreditExhaustion = (
    status: number | undefined,
    code: string | undefined,
    message: string,
): boolean =>
    status === 402 ||
    (code !== undefined &&
        /insufficient_(user_)?quota|insufficient_credits|billing/i.test(
            code,
        )) ||
    CREDIT_EXHAUSTION_PATTERN.test(message);

/**
 * Strips markup, URLs and request ids, then bounds length so provider details
 * never ride through into a response body or an alarm signature. The fallback
 * bound fits a user-facing error; callers that keep the message only in
 * `fields.attempts` (never serialized to the client on the vendor-compatible
 * routes) can ask for more room.
 */
export const sanitizeUpstreamMessage = (
    raw: unknown,
    maxLength: number = MAX_UPSTREAM_MESSAGE_LENGTH,
): string => {
    // A provider can put an object where its docs promise a message.
    const text = (typeof raw === 'string' ? raw : '')
        .replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/https?:\/\/\S+/gi, ' ')
        .replace(/\(\s*request[\s_-]?id\s*:\s*[^)]*\)/gi, ' ')
        .replace(/\brequest[\s_-]?id\s*:\s*\S+/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return text.length > maxLength
        ? `${text.slice(0, maxLength - 3)}...`
        : text;
};

// -- Provider HTTP calls --

/** Longest provider error body kept as the message; the boundary trims further. */
const MAX_ERROR_BODY_CHARS = 2000;

/**
 * A provider API answered with a non-2xx status. The driver boundary maps it
 * like any SDK error: by `status`, with `code` and a sanitized message.
 */
export class UpstreamResponseError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly provider: string,
        readonly code?: string,
    ) {
        super(message);
        this.name = 'UpstreamResponseError';
    }
}

const stringOr = (...values: unknown[]): string | undefined =>
    values.find((v): v is string => typeof v === 'string' && v !== '');

/** Reads the message and code out of the error shapes providers send. */
const upstreamResponseError = async (
    provider: string,
    providerLabel: string,
    response: Response,
): Promise<UpstreamResponseError> => {
    let text = '';
    try {
        text = (await response.text()).slice(0, MAX_ERROR_BODY_CHARS);
    } catch {
        // Body unreadable; the status alone decides.
    }
    let body: Record<string, unknown> = {};
    try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === 'object') {
            body = parsed as Record<string, unknown>;
        }
    } catch {
        // Not JSON; the raw text is the message.
    }
    const error = (body.error ?? {}) as Record<string, unknown>;
    const detail = (body.detail ?? {}) as Record<string, unknown>;
    const message =
        stringOr(
            error.message,
            body.error,
            detail.message,
            body.detail,
            body.message,
            text.trim(),
        ) ?? `${providerLabel} request failed (status ${response.status})`;
    const code = stringOr(error.code, detail.code, body.code);
    return new UpstreamResponseError(message, response.status, provider, code);
};

/**
 * `fetch` against a provider's own API, bounded by `timeoutMs` (body included).
 * With `stream`, the bound ends once the response is returned: the body drains
 * at the client's pace, and undici's body idle timeout catches a stall. A
 * non-2xx answer throws {@link UpstreamResponseError} carrying `provider` (the
 * id alarms name the vendor by); a timeout rejects with `TimeoutError`, which
 * the driver boundary maps to a 504.
 */
export async function upstreamFetch(
    provider: string,
    url: string | URL,
    init: RequestInit,
    {
        providerLabel,
        timeoutMs,
        stream = false,
    }: { providerLabel: string; timeoutMs: number; stream?: boolean },
): Promise<Response> {
    let timeout: AbortSignal;
    let streamDeadline: NodeJS.Timeout | undefined;
    if (stream) {
        const deadline = new AbortController();
        streamDeadline = setTimeout(
            () =>
                deadline.abort(
                    new DOMException(
                        'The operation was aborted due to timeout',
                        'TimeoutError',
                    ),
                ),
            timeoutMs,
        );
        timeout = deadline.signal;
    } else {
        timeout = AbortSignal.timeout(timeoutMs);
    }
    try {
        const response = await fetch(url, {
            ...init,
            signal: init.signal
                ? AbortSignal.any([init.signal, timeout])
                : timeout,
        });
        if (response.ok) return response;
        throw await upstreamResponseError(provider, providerLabel, response);
    } finally {
        clearTimeout(streamDeadline);
    }
}

/** A provider answered 2xx with a body the driver can't use. */
export const malformedUpstreamResponse = (
    provider: string,
    providerLabel: string,
): HttpError =>
    new HttpError(502, `${providerLabel} returned an unexpected response`, {
        legacyCode: 'upstream_failed',
        fields: { provider },
    });

/** A provider answered with more than the caller reads. */
const upstreamTooLarge = (
    provider: string,
    providerLabel: string,
    maxBytes: number,
): HttpError =>
    new HttpError(502, `${providerLabel} response exceeds ${maxBytes} bytes`, {
        legacyCode: 'upstream_failed',
        fields: { provider },
    });

/** The JSON body of a provider's 2xx answer, read up to `maxBytes`. */
export const upstreamJson = async (
    provider: string,
    providerLabel: string,
    response: Response,
    maxBytes: number,
): Promise<unknown> => {
    const body = await readBoundedBody(response, maxBytes, () =>
        upstreamTooLarge(provider, providerLabel, maxBytes),
    );
    try {
        // Decoded as `Response.json()` decodes, BOM dropped.
        return JSON.parse(new TextDecoder().decode(body));
    } catch {
        throw malformedUpstreamResponse(provider, providerLabel);
    }
};

/**
 * `fetch` against a provider API whose verdict is in its JSON envelope: the
 * body comes back parsed whatever the status, or as `{}` when it isn't a JSON
 * object or array. `timeoutMs` bounds the body read too; a body over `maxBytes`
 * rejects with `tooLarge`.
 */
export async function fetchBoundedJson<T extends object>(
    url: string | URL,
    init: RequestInit,
    {
        timeoutMs,
        maxBytes,
        tooLarge,
    }: {
        timeoutMs: number;
        maxBytes: number;
        tooLarge: (maxBytes: number) => Error;
    },
): Promise<{ response: Response; payload: Partial<T> }> {
    const response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await readBoundedBody(response, maxBytes, tooLarge);
    let payload: Partial<T> = {};
    try {
        const parsed: unknown = JSON.parse(raw.toString('utf8'));
        if (parsed && typeof parsed === 'object') payload = parsed as T;
    } catch {
        // Not JSON; the status alone decides.
    }
    return { response, payload };
}

/**
 * A provider's response body as a stream to hand straight to the caller. A
 * failure mid-body (a reset, or undici's body timeout) errors the stream, which
 * the driver response path turns into an aborted transfer.
 */
export function upstreamBodyStream(response: Response): Readable {
    return response.body
        ? Readable.fromWeb(response.body as WebReadableStream)
        : Readable.from([]);
}
