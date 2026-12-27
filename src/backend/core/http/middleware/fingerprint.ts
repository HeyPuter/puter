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

import type { Request, RequestHandler } from 'express';
import type { EventClient } from '../../../clients/event/EventClient.js';
import { redactLinkTokens } from '../../../util/publicLinkToken.js';
import { requestIp } from '../../../util/requestIp.js';
import { secretsEqual } from '../../../util/secureCompare.js';
import { onResponseClose } from '../onResponseClose.js';
import { computeNetworkFingerprint } from './rateLimit.js';
import '../expressAugmentation';

/**
 * Conservative charset/length for the client-supplied device fingerprint. It
 * becomes part of KV keys downstream (abuse extension), so anything outside
 * this shape is dropped to `undefined` rather than trusted. Kept in sync with
 * the abuse extension's `DEVICE_FINGERPRINT_SHAPE`; the core only enforces the
 * shape, never any abuse policy built on the value.
 */
const DEVICE_FINGERPRINT_SHAPE = /^[A-Za-z0-9._-]{8,128}$/;

/** Header the GUI may send the device fingerprint on for non-signup requests. */
const DEVICE_FINGERPRINT_HEADER = 'x-puter-device-fingerprint';

/** JA3 / JA4-style values; anything else is dropped. */
const TLS_FINGERPRINT_SHAPE = /^[A-Za-z0-9_]{10,64}$/;

function readTlsFingerprint(
    req: { headers?: Record<string, unknown> },
    header: string | undefined,
): string | undefined {
    if (!header) return undefined;
    const value = req.headers?.[header];
    return typeof value === 'string' && TLS_FINGERPRINT_SHAPE.test(value)
        ? value
        : undefined;
}

function readDeviceFingerprint(req: {
    body?: unknown;
    headers?: Record<string, unknown>;
}): string | undefined {
    // Body first (what /signup already sends), then a header fallback so
    // authenticated, bodyless-or-different-shape requests can still carry it.
    const body = req.body as { fingerprint?: unknown } | undefined;
    const candidate =
        (typeof body?.fingerprint === 'string'
            ? body.fingerprint
            : undefined) ??
        (typeof req.headers?.[DEVICE_FINGERPRINT_HEADER] === 'string'
            ? (req.headers[DEVICE_FINGERPRINT_HEADER] as string)
            : undefined);
    if (candidate && DEVICE_FINGERPRINT_SHAPE.test(candidate)) return candidate;
    return undefined;
}

const NO_SIGNALS: readonly string[] = Object.freeze([]);

/** `[header, signal]` pairs from `requestSignalHeaders`, header lowercased. */
const signalHeaderPairs = (
    headers: Record<string, string> | undefined,
): Array<[string, string]> =>
    Object.entries(headers ?? {}).flatMap(([header, signal]) =>
        typeof header === 'string' &&
        header &&
        typeof signal === 'string' &&
        signal
            ? [[header.toLowerCase(), signal] as [string, string]]
            : [],
    );

function readRequestSignals(
    req: { headers?: Record<string, unknown> },
    pairs: Array<[string, string]>,
    expectedValue: string,
): readonly string[] {
    let signals: string[] | null = null;
    for (const [header, signal] of pairs) {
        const value = req.headers?.[header];
        if (typeof value !== 'string' || !value) continue;
        if (!secretsEqual(value, expectedValue)) continue;
        signals ??= [];
        if (!signals.includes(signal)) signals.push(signal);
    }
    return signals ?? NO_SIGNALS;
}

/** Announce a flagged request once it is done, when it had an actor. */
function emitFlaggedOnClose(
    req: Request,
    res: Parameters<typeof onResponseClose>[0],
    events: EventClient,
): void {
    const path = redactLinkTokens(req.path);
    onResponseClose(res, () => {
        const actor = req.actor;
        if (!actor?.user) return;
        const route = req.route?.path;
        events.emit(
            'puter.request.flagged',
            {
                signals: req.requestSignals ?? NO_SIGNALS,
                user_id: actor.user.id ?? null,
                user_uuid: actor.user.uuid ?? null,
                username: actor.user.username ?? null,
                app_uid: actor.effectiveApp?.uid ?? null,
                method: req.method,
                route: typeof route === 'string' ? route : path,
                ip: requestIp(req),
                tls_fingerprint: req.tlsFingerprint ?? null,
            },
            {},
        );
    });
}

/**
 * Stamp request-scoped fingerprints onto `req` so any downstream gate, handler,
 * or service (via the ALS `Context.get('req')`) can read them without
 * recomputing:
 *
 * - `req.networkFingerprint` — always set; a coarse IP+headers hash (the anchor
 *   of the rate limiter's default key). Server-derived, so it can't be forged
 *   away, but it's coarse (shared behind NAT/VPN, rotates with UA).
 * - `req.deviceFingerprint` — set only when the client supplied a well-shaped
 *   device fingerprint (ThumbmarkJS hash) in the body or the
 *   `x-puter-device-fingerprint` header; `undefined` otherwise. Client-supplied
 *   and spoofable, but stable per real device across IP rotation. The rate
 *   limiter's 'fingerprint' strategy appends it to the network hash so each
 *   device behind a shared network gets its own bucket.
 * - `req.tlsFingerprint` — set only when `tlsFingerprintHeader` is configured and
 *   the request carries a well-shaped value in that header. It names the
 *   client's TLS stack, so every client on the same build shares it.
 * - `req.requestSignals` — the signals of the `requestSignalHeaders` the request
 *   carries holding `requestSignalValue`; always empty without that value. A
 *   flagged request with an actor emits `puter.request.flagged` once it closes;
 *   an unflagged one costs nothing more.
 *
 * Install AFTER the body parsers (so the body fingerprint is readable) and
 * before `requestContext` (so the snapshot into ALS already carries them).
 * Never rejects — a missing/invalid device fingerprint is simply absent.
 */
export const createFingerprintMiddleware = (
    opts: {
        tlsFingerprintHeader?: string;
        requestSignalHeaders?: Record<string, string>;
        requestSignalValue?: string;
        events?: EventClient;
    } = {},
): RequestHandler => {
    const tlsHeader = opts.tlsFingerprintHeader?.toLowerCase();
    const signalValue = opts.requestSignalValue || undefined;
    let signalPairs = signalHeaderPairs(opts.requestSignalHeaders);
    // Without the shared value any client could raise a signal itself.
    if (signalPairs.length > 0 && !signalValue) {
        console.warn(
            '[fingerprint] requestSignalHeaders is set without requestSignalValue; request signals are off',
        );
        signalPairs = [];
    }
    const { events } = opts;
    return (req, res, next) => {
        req.networkFingerprint = computeNetworkFingerprint(req);
        req.deviceFingerprint = readDeviceFingerprint(req);
        req.tlsFingerprint = readTlsFingerprint(req, tlsHeader);
        req.requestSignals =
            signalValue && signalPairs.length > 0
                ? readRequestSignals(req, signalPairs, signalValue)
                : NO_SIGNALS;
        if (req.requestSignals.length > 0 && events) {
            emitFlaggedOnClose(req, res, events);
        }
        next();
    };
};
