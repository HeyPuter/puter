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

import { createHmac } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { secretsEqual } from '../../util/secureCompare.js';

/**
 * Set on a worker's API calls by the edge in front of it, naming the visitor
 * whose request the worker is serving: `<visitor>.<expiry>.<signature>`.
 */
export const WORKER_VISITOR_HEADER = 'x-puter-worker-visitor';

// `<visitor>.<unix seconds>.<HMAC-SHA256, base64url>`
const TOKEN_PATTERN = /^([A-Za-z0-9_-]{8,64})\.(\d{1,12})\.[A-Za-z0-9_-]{43}$/;
const TOKEN_MAX_LENGTH = 128;

/** Signs `visitor` until `expiresAt` (unix seconds). */
export const signWorkerVisitor = (
    secret: string,
    visitor: string,
    expiresAt: number,
): string => {
    const signature = createHmac('sha256', secret)
        .update(`v1.${visitor}.${expiresAt}`)
        .digest('base64url');
    return `${visitor}.${expiresAt}.${signature}`;
};

type VisitorRequest = { headers?: IncomingHttpHeaders };
const verified = new WeakMap<VisitorRequest, string | null>();

/**
 * The visitor a worker's call was made for, or null when the header is missing,
 * expired or not signed with `secret`. Verified once per request.
 */
export function workerVisitorOf(
    req: VisitorRequest | undefined,
    secret: string,
): string | null {
    if (!req) return null;
    const known = verified.get(req);
    if (known !== undefined) return known;
    const visitor = verify(req.headers?.[WORKER_VISITOR_HEADER], secret);
    verified.set(req, visitor);
    return visitor;
}

function verify(header: unknown, secret: string): string | null {
    if (typeof header !== 'string' || header.length > TOKEN_MAX_LENGTH) {
        return null;
    }
    const match = TOKEN_PATTERN.exec(header);
    if (!match) return null;
    const [, visitor, expiry] = match;
    const expiresAt = Number(expiry);
    if (expiresAt * 1000 <= Date.now()) return null;
    return secretsEqual(header, signWorkerVisitor(secret, visitor, expiresAt))
        ? visitor
        : null;
}
