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
import type { Actor } from '../actor.js';
import { BoundedTtlMap } from '../../util/boundedTtlMap.js';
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

/**
 * Who a presented token authenticates as: the uuid the visitor is counted
 * under, the account id, and the ids of the sessions and access token behind
 * it, so revoking any of them forgets the answer.
 */
export interface VisitorUser {
    uuid: string;
    userId?: number;
    credentialIds: string[];
}

/** Resolves a presented token to the user it is counted as, or null. */
export type VisitorUserResolver = (
    token: string,
) => Promise<VisitorUser | null>;

// Per process, so a miss costs one resolve. Refusals are kept too: a token that
// doesn't authenticate is not resolved again on every call. A user is kept no
// longer than the token's own `exp`, and is forgotten when its account is
// suspended or one of its credentials revoked.
const USER_TTL_MS = 60_000;
const USER_MAX_ENTRIES = 10_000;
interface CachedUser {
    user: Promise<string | null>;
    until: number;
    userId?: number;
    credentialIds?: string[];
}
const users = new BoundedTtlMap<string, CachedUser>({
    maxEntries: USER_MAX_ENTRIES,
    ttlMs: USER_TTL_MS,
});
const userOfRequest = new WeakMap<VisitorRequest, Promise<string | null>>();
// Bumped by every forget, so a resolve that was in flight across one isn't kept.
let forgets = 0;

/**
 * Drop cached users for these accounts or credentials (session or access token
 * ids) on this process.
 */
export function forgetWorkerVisitorUsers({
    userIds = [],
    credentialIds = [],
}: {
    userIds?: number[];
    credentialIds?: string[];
}): void {
    forgets++;
    const accounts = new Set(userIds);
    const credentials = new Set(credentialIds);
    users.deleteWhere(
        (entry) =>
            (entry.userId !== undefined && accounts.has(entry.userId)) ||
            !!entry.credentialIds?.some((id) => credentials.has(id)),
    );
}

/** The token's `exp` in ms, or Infinity when it has none. */
function tokenExpiry(token: string): number {
    try {
        const payload = JSON.parse(
            Buffer.from(token.split('.')[1] ?? '', 'base64url').toString(),
        ) as { exp?: unknown };
        return typeof payload?.exp === 'number' ? payload.exp * 1000 : Infinity;
    } catch {
        return Infinity;
    }
}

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
    const { token, digest } = presented;
    const cached = users.get(digest);
    if (cached && cached.until > Date.now()) return cached.user;
    const startedAt = forgets;
    const entry = { until: Infinity } as CachedUser;
    entry.user = (async () => {
        let resolved: VisitorUser | null;
        try {
            resolved = await resolve(token);
        } catch {
            // Not kept: the next call resolves again.
            if (users.get(digest) === entry) users.delete(digest);
            return null;
        }
        if (resolved) {
            entry.until = tokenExpiry(token);
            entry.userId = resolved.userId;
            entry.credentialIds = resolved.credentialIds;
        }
        if (forgets !== startedAt && users.get(digest) === entry) {
            users.delete(digest);
        }
        return resolved?.uuid ?? null;
    })();
    users.set(digest, entry);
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

/** The {@link VisitorUser} an authenticated token's actor is counted as. */
export function visitorUserOf(
    actor: Actor | null | undefined,
): VisitorUser | null {
    const uuid = attributableVisitorUser(actor?.user);
    if (!actor || !uuid) return null;
    const credentialIds = [
        actor.session?.uid,
        actor.session?.parentUid,
        actor.accessToken?.uid,
        actor.accessToken?.sessionUid,
    ].filter((id): id is string => typeof id === 'string' && id !== '');
    const userId = Number(actor.user.id);
    return {
        uuid,
        ...(Number.isInteger(userId) && userId > 0 ? { userId } : {}),
        credentialIds,
    };
}
