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

import { createHash, createHmac } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { secretsEqual } from '../../util/secureCompare.js';
import { isTemporaryAccount } from '../../util/userDetails.js';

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

/**
 * Set beside the visitor header when the visitor's request carried a Puter
 * token: `<visitor>.<expiry>.<signature>.<token>`. The signature says which
 * token the visitor presented, not that the token is valid.
 */
export const WORKER_VISITOR_USER_HEADER = 'x-puter-worker-visitor-user';

// The token is last because it has dots of its own.
const USER_TOKEN_PATTERN =
    /^([A-Za-z0-9_-]{8,64})\.(\d{1,12})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;
const USER_TOKEN_MAX_LENGTH = 2304;

const tokenDigest = (token: string): string =>
    createHash('sha256').update(token).digest('base64url');

const userSignature = (
    secret: string,
    visitor: string,
    expiresAt: number,
    digest: string,
): string =>
    createHmac('sha256', secret)
        .update(`v2.${visitor}.${expiresAt}.${digest}`)
        .digest('base64url');

/** Signs that `visitor` presented `token`, until `expiresAt` (unix seconds). */
export const signWorkerVisitorUser = (
    secret: string,
    visitor: string,
    expiresAt: number,
    token: string,
): string =>
    `${visitor}.${expiresAt}.${userSignature(secret, visitor, expiresAt, tokenDigest(token))}.${token}`;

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

/** The Puter token `visitor` presented, with its digest, or null. */
function presentedToken(
    header: unknown,
    secret: string,
    visitor: string,
): { token: string; digest: string } | null {
    if (typeof header !== 'string' || header.length > USER_TOKEN_MAX_LENGTH) {
        return null;
    }
    const match = USER_TOKEN_PATTERN.exec(header);
    if (!match || match[1] !== visitor) return null;
    const [, , expiry, signature, token] = match;
    const expiresAt = Number(expiry);
    if (expiresAt * 1000 <= Date.now()) return null;
    const digest = tokenDigest(token);
    return secretsEqual(
        signature,
        userSignature(secret, visitor, expiresAt, digest),
    )
        ? { token, digest }
        : null;
}

/** Resolves a presented token to the user it authenticates, or null. */
export type VisitorUserResolver = (token: string) => Promise<string | null>;

// Per process, so a miss costs one resolve. Refusals are kept too: a token that
// doesn't authenticate is not resolved again on every call.
const USER_TTL_MS = 60_000;
const USER_MAX_ENTRIES = 10_000;
const users = new Map<
    string,
    { user: Promise<string | null>; expires: number }
>();
const userOfRequest = new WeakMap<VisitorRequest, Promise<string | null>>();

/**
 * The user behind `visitor` (already verified for `req`): the account whose
 * token the visitor presented, once `resolve` accepts that token. Null when no
 * token was presented, it isn't signed for this visitor, or it doesn't
 * resolve.
 */
export function workerVisitorUserOf(
    req: VisitorRequest,
    secret: string,
    visitor: string,
    resolve: VisitorUserResolver,
): Promise<string | null> {
    const known = userOfRequest.get(req);
    if (known) return known;
    const user = lookUpUser(
        req.headers?.[WORKER_VISITOR_USER_HEADER],
        secret,
        visitor,
        resolve,
    );
    userOfRequest.set(req, user);
    return user;
}

async function lookUpUser(
    header: unknown,
    secret: string,
    visitor: string,
    resolve: VisitorUserResolver,
): Promise<string | null> {
    const presented = presentedToken(header, secret, visitor);
    if (!presented) return null;
    const now = Date.now();
    const cached = users.get(presented.digest);
    if (cached && cached.expires > now) return cached.user;
    users.delete(presented.digest);
    if (users.size >= USER_MAX_ENTRIES) {
        users.delete(users.keys().next().value as string);
    }
    const entry = {
        user: (async () => {
            try {
                return await resolve(presented.token);
            } catch {
                // Not kept: the next call resolves again.
                if (users.get(presented.digest) === entry) {
                    users.delete(presented.digest);
                }
                return null;
            }
        })(),
        expires: now + USER_TTL_MS,
    };
    users.set(presented.digest, entry);
    return entry.user;
}

/**
 * The uuid a visitor's calls are counted under when their token authenticates
 * as `user`, or null for an account that costs nothing to create: a temporary
 * one, or one whose email is unconfirmed.
 */
export function attributableVisitorUser(
    user:
        | {
              uuid?: unknown;
              suspended?: unknown;
              email_confirmed?: unknown;
              hasPassword?: boolean;
              password?: unknown;
              email?: unknown;
          }
        | null
        | undefined,
): string | null {
    if (!user || typeof user.uuid !== 'string' || !user.uuid) return null;
    if (user.suspended || !user.email_confirmed) return null;
    return isTemporaryAccount(user, { blankIsMissing: true })
        ? null
        : user.uuid;
}
