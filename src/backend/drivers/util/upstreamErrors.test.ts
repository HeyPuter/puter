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

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { APIConnectionError as AnthropicConnectionError } from '@anthropic-ai/sdk';
import { ConnectionError as MistralConnectionError } from '@mistralai/mistralai/models/errors/httpclienterrors.js';
import { APIConnectionError, APIConnectionTimeoutError } from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { translateProviderError } from '../../controllers/drivers/DriverController.js';
import { HttpError } from '../../core/http/HttpError.js';
import {
    inputFetchError,
    CONTENT_FILTER_PATTERN,
    CREDIT_EXHAUSTION_PATTERN,
    fetchBoundedJson,
    isCreditExhaustion,
    isTransientUpstreamError,
    isUpstreamConnectionError,
    isUpstreamTimeoutError,
    sanitizeUpstreamMessage,
    upstreamBodyStream,
    upstreamFetch,
    upstreamJson,
    UpstreamResponseError,
    withUpstreamConnection,
} from './upstreamErrors.js';

const withStatus = (status: number) =>
    Object.assign(new Error(`status ${status}`), { status });

describe('isUpstreamTimeoutError', () => {
    it('recognises the Stainless SDK timeout class', () => {
        expect(isUpstreamTimeoutError(new APIConnectionTimeoutError())).toBe(
            true,
        );
    });

    it('recognises an undici timeout wrapped in a fetch failed TypeError', () => {
        const err = new TypeError('fetch failed', {
            cause: Object.assign(new Error('Headers Timeout Error'), {
                name: 'HeadersTimeoutError',
                code: 'UND_ERR_HEADERS_TIMEOUT',
            }),
        });
        expect(isUpstreamTimeoutError(err)).toBe(true);
    });

    it('recognises an AbortSignal.timeout rejection by name', () => {
        expect(isUpstreamTimeoutError({ name: 'TimeoutError' })).toBe(true);
    });

    it('ignores ordinary errors, non-objects, and status-bearing failures', () => {
        expect(isUpstreamTimeoutError(new Error('boom'))).toBe(false);
        expect(isUpstreamTimeoutError('timed out')).toBe(false);
        expect(isUpstreamTimeoutError(withStatus(504))).toBe(false);
    });
});

describe('isUpstreamConnectionError', () => {
    const fetchFailed = () =>
        new TypeError('fetch failed', {
            cause: Object.assign(new Error('read ECONNRESET'), {
                code: 'ECONNRESET',
            }),
        });

    it("recognises the SDKs' connection error classes", () => {
        expect(
            isUpstreamConnectionError(
                new APIConnectionError({ cause: fetchFailed() }),
            ),
        ).toBe(true);
        expect(
            isUpstreamConnectionError(
                new AnthropicConnectionError({ cause: fetchFailed() }),
            ),
        ).toBe(true);
        expect(
            isUpstreamConnectionError(
                new MistralConnectionError('Unable to make request', {
                    cause: fetchFailed(),
                }),
            ),
        ).toBe(true);
    });

    it('recognises a reset wrapped in a fetch failed TypeError', () => {
        expect(isUpstreamConnectionError(fetchFailed())).toBe(true);
    });

    it('does not count timeouts or ordinary errors as dropped connections', () => {
        expect(isUpstreamConnectionError(new APIConnectionTimeoutError())).toBe(
            false,
        );
        expect(isUpstreamConnectionError(new Error('boom'))).toBe(false);
        expect(isUpstreamConnectionError(withStatus(503))).toBe(false);
    });
});

describe('withUpstreamConnection', () => {
    const failWith = (err: unknown) => () => Promise.reject(err);

    it('turns a dropped connection into a 502 upstream_failed', async () => {
        const reset = new APIConnectionError({
            cause: new TypeError('fetch failed', {
                cause: Object.assign(new Error('read ECONNRESET'), {
                    code: 'ECONNRESET',
                }),
            }),
        });
        await expect(
            withUpstreamConnection('vendor', 'Vendor', failWith(reset)),
        ).rejects.toMatchObject({
            statusCode: 502,
            legacyCode: 'upstream_failed',
            fields: { provider: 'vendor' },
        });
    });

    it('passes timeouts and other errors through unchanged', async () => {
        const timedOut = new APIConnectionError({
            cause: Object.assign(new Error('connect ETIMEDOUT'), {
                code: 'ETIMEDOUT',
            }),
        });
        const rejected = withStatus(503);
        await expect(
            withUpstreamConnection('vendor', 'Vendor', failWith(timedOut)),
        ).rejects.toBe(timedOut);
        await expect(
            withUpstreamConnection('vendor', 'Vendor', failWith(rejected)),
        ).rejects.toBe(rejected);
    });

    it('passes through a vendor status whose body names a connection code', async () => {
        const answered = Object.assign(withStatus(503), {
            code: 'ECONNRESET',
        });
        await expect(
            withUpstreamConnection('vendor', 'Vendor', failWith(answered)),
        ).rejects.toBe(answered);
    });

    it('passes through a multi-address connect timeout', async () => {
        const perAddress = (address: string) =>
            Object.assign(new Error(`connect ETIMEDOUT ${address}`), {
                code: 'ETIMEDOUT',
            });
        const timedOut = new APIConnectionError({
            cause: new TypeError('fetch failed', {
                cause: new AggregateError([
                    perAddress('192.0.2.1:443'),
                    perAddress('[2001:db8::1]:443'),
                ]),
            }),
        });
        await expect(
            withUpstreamConnection('vendor', 'Vendor', failWith(timedOut)),
        ).rejects.toBe(timedOut);
    });
});

describe('isTransientUpstreamError', () => {
    it('treats timeouts and dropped connections as transient', () => {
        expect(isTransientUpstreamError(new APIConnectionTimeoutError())).toBe(
            true,
        );
        expect(
            isTransientUpstreamError(new APIConnectionError({ message: 'x' })),
        ).toBe(true);
        expect(
            isTransientUpstreamError(
                Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
            ),
        ).toBe(true);
    });

    it('treats 5xx, 408 and 429 statuses as transient, however they are carried', () => {
        expect(isTransientUpstreamError(withStatus(503))).toBe(true);
        expect(isTransientUpstreamError(withStatus(429))).toBe(true);
        expect(isTransientUpstreamError(withStatus(408))).toBe(true);
        expect(isTransientUpstreamError(new HttpError(502, 'x'))).toBe(true);
        expect(
            isTransientUpstreamError({ response: { status: 500 } }),
        ).toBe(true);
    });

    it('does not treat other 4xx responses or plain errors as transient', () => {
        expect(isTransientUpstreamError(withStatus(404))).toBe(false);
        expect(isTransientUpstreamError(withStatus(400))).toBe(false);
        expect(isTransientUpstreamError(new HttpError(400, 'x'))).toBe(false);
        expect(isTransientUpstreamError(new Error('boom'))).toBe(false);
    });
});

describe('CONTENT_FILTER_PATTERN', () => {
    it('matches the wording providers use for refusals', () => {
        for (const text of [
            'Error generating image: NSFW content detected.',
            'OutputVideoSensitiveContentDetected',
            'content policy violation',
            'blocked by our safety filters',
            'The input or output was flagged as sensitive. (E005)',
        ]) {
            expect(text).toMatch(CONTENT_FILTER_PATTERN);
        }
    });

    it('does not match ordinary failures', () => {
        expect('q_descale must have shape (batch_size, num_heads_k)').not.toMatch(
            CONTENT_FILTER_PATTERN,
        );
        expect('internal server issue').not.toMatch(CONTENT_FILTER_PATTERN);
    });
});

describe('credit exhaustion detection', () => {
    it('matches provider credit and billing failures', () => {
        for (const { status, code, message } of [
            {
                status: 403,
                code: undefined,
                message:
                    'Your current credits have been used up and we are unable to process further requests. Please visit https://openrouter.ai/settings/credits to add credits.',
            },
            {
                status: 402,
                code: undefined,
                message:
                    'Insufficient credits. Add more using https://openrouter.ai/settings/credits',
            },
            {
                status: 429,
                code: undefined,
                message:
                    'Free model requires Team balance greater than $4.999999. (request id: 20260921210512505339070jYB)',
            },
            {
                status: 403,
                code: 'insufficient_user_quota',
                message: 'request rejected',
            },
            {
                status: 429,
                code: 'insufficient_quota',
                message: 'request rejected',
            },
        ]) {
            if (message !== 'request rejected') {
                expect(message).toMatch(CREDIT_EXHAUSTION_PATTERN);
            }
            expect(isCreditExhaustion(status, code, message)).toBe(true);
        }
    });

    it('does not mistake ordinary rate limits for exhausted credits', () => {
        for (const message of [
            'Rate limit exceeded',
            'Too many requests',
            'Quota exceeded for this key',
        ]) {
            expect(message).not.toMatch(CREDIT_EXHAUSTION_PATTERN);
            expect(isCreditExhaustion(429, undefined, message)).toBe(false);
        }
    });
});

describe('sanitizeUpstreamMessage', () => {
    it('strips markup and collapses whitespace', () => {
        expect(
            sanitizeUpstreamMessage(
                '<html><style>body{color:red}</style><h1>Bad</h1>\n<p>gateway</p></html>',
            ),
        ).toBe('Bad gateway');
    });

    it('reads a message that is not text as empty', () => {
        for (const value of [undefined, null, 5, { message: 'x' }, ['x']]) {
            expect(sanitizeUpstreamMessage(value)).toBe('');
        }
    });

    it('bounds the length', () => {
        const out = sanitizeUpstreamMessage('x'.repeat(1000));
        expect(out.length).toBe(300);
        expect(out.endsWith('...')).toBe(true);
    });

    it('accepts a longer bound for callers that never serialize the result to a client', () => {
        const out = sanitizeUpstreamMessage('x'.repeat(2000), 1000);
        expect(out.length).toBe(1000);
        expect(out.endsWith('...')).toBe(true);
    });

    it('redacts URLs and request identifiers', () => {
        expect(
            sanitizeUpstreamMessage(
                'Add credits at https://vendor.test/billing (request id: req-parenthesized) request_id: req_standalone',
            ),
        ).toBe('Add credits at');
    });
});

describe('upstreamJson', () => {
    it('returns the parsed body', async () => {
        expect(
            await upstreamJson('acme', 'Acme', Response.json({ a: 1 }), 1024),
        ).toEqual({ a: 1 });
    });

    it('raises a 502 naming the provider when the body is not JSON', async () => {
        const error = await upstreamJson(
            'acme',
            'Acme',
            new Response('<html>Bad gateway</html>'),
            1024,
        ).catch((e) => e);
        expect(error).toBeInstanceOf(HttpError);
        expect(error.statusCode).toBe(502);
        expect(error.legacyCode).toBe('upstream_failed');
        expect(error.fields).toEqual({ provider: 'acme' });
    });

    it('raises a 502 for a body over the cap, declared or not', async () => {
        const big = JSON.stringify({ data: 'x'.repeat(2048) });
        for (const response of [
            new Response(big, {
                headers: { 'content-length': String(big.length) },
            }),
            new Response(
                new ReadableStream({
                    start(c) {
                        c.enqueue(new TextEncoder().encode(big));
                        c.close();
                    },
                }),
            ),
        ]) {
            await expect(
                upstreamJson('acme', 'Acme', response, 1024),
            ).rejects.toMatchObject({
                statusCode: 502,
                legacyCode: 'upstream_failed',
                fields: { provider: 'acme' },
            });
        }
    });
});

describe('upstreamFetch', () => {
    // A provider stand-in: `/status/<n>` answers with that status and the
    // request body echoed back as the response body; `/hang` never answers;
    // `/trickle` sends headers at once, then the body over ~500 ms.
    const trickleChunks = Array.from({ length: 10 }, (_, i) => `chunk${i};`);
    let server: Server;
    let base: string;
    beforeAll(async () => {
        server = createServer((req, res) => {
            if (req.url === '/hang') return;
            if (req.url === '/cut') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.write('{"id":', () => res.destroy());
                return;
            }
            if (req.url === '/trickle') {
                res.writeHead(200, { 'content-type': 'audio/mpeg' });
                let sent = 0;
                const tick = setInterval(() => {
                    res.write(trickleChunks[sent++]);
                    if (sent === trickleChunks.length) {
                        clearInterval(tick);
                        res.end();
                    }
                }, 50);
                res.on('close', () => clearInterval(tick));
                return;
            }
            const status = Number(req.url?.split('/')[2] ?? 200);
            const chunks: Buffer[] = [];
            req.on('data', (c: Buffer) => chunks.push(c));
            req.on('end', () => {
                res.writeHead(status, { 'content-type': 'application/json' });
                res.end(Buffer.concat(chunks));
            });
        });
        await new Promise<void>((resolve) => server.listen(0, resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    const fail = async (status: number, body: unknown): Promise<unknown> => {
        try {
            await upstreamFetch(
                'vendor',
                `${base}/status/${status}`,
                {
                    method: 'POST',
                    body:
                        typeof body === 'string' ? body : JSON.stringify(body),
                },
                { providerLabel: 'Vendor', timeoutMs: 5000 },
            );
        } catch (e) {
            return e;
        }
        throw new Error('expected upstreamFetch to reject');
    };

    it('returns a 2xx response untouched', async () => {
        const res = await upstreamFetch(
            'vendor',
            `${base}/status/200`,
            { method: 'POST', body: '{"ok":true}' },
            { providerLabel: 'Vendor', timeoutMs: 5000 },
        );
        expect(await res.json()).toEqual({ ok: true });
    });

    it.each([
        [
            { error: { message: 'openai-style', code: 'bad_voice' } },
            'openai-style',
            'bad_voice',
        ],
        [{ error: 'flat error', code: 'flat_code' }, 'flat error', 'flat_code'],
        [
            { detail: { message: 'nested detail', code: 'voice_not_found' } },
            'nested detail',
            'voice_not_found',
        ],
        [{ detail: 'string detail' }, 'string detail', undefined],
        [{ message: 'top-level message' }, 'top-level message', undefined],
        ['plain text body', 'plain text body', undefined],
        ['', 'Vendor request failed (status 422)', undefined],
    ])('reads the message and code out of %j', async (body, message, code) => {
        const err = await fail(422, body);
        expect(err).toBeInstanceOf(UpstreamResponseError);
        expect(err).toMatchObject({ status: 422, message, code });
    });

    it.each([
        [429, 429, 'upstream_rate_limited'],
        [401, 500, 'upstream_auth_failed'],
        [403, 500, 'upstream_auth_failed'],
        [402, 503, 'upstream_credits_exhausted'],
        [500, 400, 'upstream_provider_unavailable'],
        [422, 400, 'upstream_bad_request'],
    ])(
        'maps an upstream %i to %i %s at the driver boundary',
        async (upstreamStatus, statusCode, legacyCode) => {
            const err = await fail(upstreamStatus, {
                error: { message: 'nope', code: 'vendor_code' },
            });
            expect(translateProviderError(err)).toMatchObject({
                statusCode,
                legacyCode,
                fields: { provider: 'vendor', upstreamStatus },
            });
        },
    );

    it('keeps raw provider text out of what the caller sees', async () => {
        const err = await fail(400, {
            detail: {
                message:
                    '<b>Invalid</b> voice, see https://vendor.test/docs (request id: abc)',
            },
        });
        expect(translateProviderError(err)).toMatchObject({
            statusCode: 400,
            message: 'Invalid voice, see',
        });
    });

    it('gives up after timeoutMs and surfaces as a 504 upstream_timeout', async () => {
        let err: unknown;
        try {
            await upstreamFetch(
                'vendor',
                `${base}/hang`,
                {},
                { providerLabel: 'Vendor', timeoutMs: 50 },
            );
        } catch (e) {
            err = e;
        }
        expect(isUpstreamTimeoutError(err)).toBe(true);
        expect(translateProviderError(err)).toMatchObject({
            statusCode: 504,
            legacyCode: 'upstream_timeout',
        });
    });

    it('still honours a caller abort signal', async () => {
        const controller = new AbortController();
        const pending = upstreamFetch(
            'vendor',
            `${base}/hang`,
            { signal: controller.signal },
            { providerLabel: 'Vendor', timeoutMs: 5000 },
        );
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('lets a streamed body keep flowing past timeoutMs once headers arrive', async () => {
        const res = await upstreamFetch(
            'vendor',
            `${base}/trickle`,
            {},
            { providerLabel: 'Vendor', timeoutMs: 250, stream: true },
        );
        expect(await res.text()).toBe(trickleChunks.join(''));
    });

    it('times out a streamed call whose headers never arrive as a 504 upstream_timeout', async () => {
        let err: unknown;
        try {
            await upstreamFetch(
                'vendor',
                `${base}/hang`,
                {},
                { providerLabel: 'Vendor', timeoutMs: 50, stream: true },
            );
        } catch (e) {
            err = e;
        }
        expect(isUpstreamTimeoutError(err)).toBe(true);
        expect(translateProviderError(err)).toMatchObject({
            statusCode: 504,
            legacyCode: 'upstream_timeout',
        });
    });

    it('bounds a non-streamed call by the whole body', async () => {
        const res = await upstreamFetch(
            'vendor',
            `${base}/trickle`,
            {},
            { providerLabel: 'Vendor', timeoutMs: 250 },
        );
        let err: unknown;
        try {
            await res.text();
        } catch (e) {
            err = e;
        }
        expect(isUpstreamTimeoutError(err)).toBe(true);
    });

    it('aborts a streamed body when the caller aborts mid-stream', async () => {
        const controller = new AbortController();
        const res = await upstreamFetch(
            'vendor',
            `${base}/trickle`,
            { signal: controller.signal },
            { providerLabel: 'Vendor', timeoutMs: 5000, stream: true },
        );
        const reader = upstreamBodyStream(res)[Symbol.asyncIterator]();
        await reader.next();
        controller.abort();
        await expect(reader.next()).rejects.toMatchObject({
            name: 'AbortError',
        });
    });

    describe('fetchBoundedJson', () => {
        const tooLarge = (max: number) => new Error(`over ${max}`);
        /** A port nothing listens on any more. */
        let closedBase: string;
        beforeAll(async () => {
            const closed = createServer();
            await new Promise<void>((resolve) => closed.listen(0, resolve));
            closedBase = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
            await new Promise((resolve) => closed.close(resolve));
        });
        const post = (status: number, body: string, maxBytes = 1024) =>
            fetchBoundedJson<{ error?: { message?: string } }>(
                `${base}/status/${status}`,
                { method: 'POST', body },
                { timeoutMs: 5000, maxBytes, tooLarge },
            );

        it('parses the envelope whatever the status', async () => {
            const ok = await post(200, '{"data":{"id":"t1"}}');
            expect(ok.response.status).toBe(200);
            expect(ok.payload).toEqual({ data: { id: 't1' } });
            const failed = await post(429, '{"error":{"message":"slow"}}');
            expect(failed.response.status).toBe(429);
            expect(failed.payload.error?.message).toBe('slow');
        });

        it('gives `{}` for a body that is not a JSON object', async () => {
            expect((await post(502, '<html>bad gateway</html>')).payload).toEqual(
                {},
            );
            expect((await post(200, '"text"')).payload).toEqual({});
        });

        it('rejects a body over the cap', async () => {
            await expect(post(200, 'x'.repeat(64), 16)).rejects.toThrow(
                'over 16',
            );
        });

        it.each([
            ['drops mid-body', () => `${base}/cut`],
            ['never opens', () => closedBase],
        ])('gives a 502 when the connection %s', async (_label, url) => {
            await expect(
                withUpstreamConnection('vendor', 'Vendor', () =>
                    fetchBoundedJson(url(), {}, {
                        timeoutMs: 5000,
                        maxBytes: 1024,
                        tooLarge,
                    }),
                ),
            ).rejects.toMatchObject({
                statusCode: 502,
                legacyCode: 'upstream_failed',
            });
        });

        it('rejects with a TimeoutError when the provider never answers', async () => {
            await expect(
                fetchBoundedJson(`${base}/hang`, {}, {
                    timeoutMs: 100,
                    maxBytes: 1024,
                    tooLarge,
                }),
            ).rejects.toMatchObject({ name: 'TimeoutError' });
        });
    });
});

describe('upstreamBodyStream', () => {
    const controlled = () => {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
            start(c) {
                controller = c;
            },
        });
        return { response: new Response(body), controller };
    };

    it('hands bytes on as they arrive instead of waiting for the whole body', async () => {
        const { response, controller } = controlled();
        const stream = upstreamBodyStream(response);
        const reader = stream[Symbol.asyncIterator]();

        controller.enqueue(Buffer.from('first'));
        const first = await reader.next();
        expect(Buffer.from(first.value as Uint8Array).toString()).toBe('first');

        controller.enqueue(Buffer.from('second'));
        controller.close();
        const rest: Buffer[] = [];
        for (;;) {
            const next = await reader.next();
            if (next.done) break;
            rest.push(Buffer.from(next.value as Uint8Array));
        }
        expect(Buffer.concat(rest).toString()).toBe('second');
    });

    it('errors, rather than ending cleanly, when the body fails mid-stream', async () => {
        const { response, controller } = controlled();
        const stream = upstreamBodyStream(response);
        const reader = stream[Symbol.asyncIterator]();

        controller.enqueue(Buffer.from('partial'));
        const first = await reader.next();
        expect(Buffer.from(first.value as Uint8Array).toString()).toBe(
            'partial',
        );

        controller.error(new Error('connection reset'));
        await expect(reader.next()).rejects.toThrow('connection reset');
    });

    it('is an empty stream for a body-less response', async () => {
        const chunks: unknown[] = [];
        for await (const chunk of upstreamBodyStream(
            new Response(null, { status: 204 }),
        ))
            chunks.push(chunk);
        expect(chunks).toEqual([]);
    });
});

describe('inputFetchError', () => {
    const refused = new TypeError('fetch failed', {
        cause: Object.assign(new Error(), { code: 'ECONNREFUSED' }),
    });

    it('is a 400 that keeps its cause off the message', () => {
        expect(inputFetchError(refused, 'URL', 50)).toMatchObject({
            statusCode: 400,
            legacyCode: 'bad_request',
            message: 'Failed to fetch URL',
            cause: refused,
        });
    });

    it('passes on an error that already has a status', () => {
        const unavailable = new HttpError(502, 'unavailable');
        expect(inputFetchError(unavailable, 'URL', 50)).toBe(unavailable);
    });

    it('passes on a fault of this machine', () => {
        const exhausted = new TypeError('fetch failed', {
            cause: Object.assign(new Error(), { code: 'EMFILE' }),
        });
        expect(inputFetchError(exhausted, 'URL', 50)).toBe(exhausted);
        const nested = new TypeError('fetch failed', {
            cause: new Error('connect', {
                cause: new AggregateError([
                    Object.assign(new Error(), { code: 'ENOBUFS' }),
                ]),
            }),
        });
        expect(inputFetchError(nested, 'URL', 50)).toBe(nested);
    });

    it("keeps the caller's own reason for giving up", () => {
        const reason = new HttpError(499, 'Request aborted');
        const signal = AbortSignal.abort(reason);
        expect(inputFetchError(refused, 'URL', 50, signal)).toBe(reason);
    });
});
