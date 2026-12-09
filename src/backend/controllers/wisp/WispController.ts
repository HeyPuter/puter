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

import type { Request, Response } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { validate as validateUuid } from 'uuid';
import { makeActor, type Actor } from '../../core/actor.js';
import { HttpError } from '../../core/http/HttpError.js';
import {
    assertNotSuspended,
    assertVerifiedAccount,
} from '../../core/http/middleware/gates.js';
import { consumeRouteRateLimit } from '../../core/http/middleware/rateLimit.js';
import type { PuterRouter } from '../../core/http/PuterRouter.js';
import type { RouteRateLimit } from '../../core/http/types.js';
import { PuterController } from '../types.js';
import {
    DEFAULT_FREE_SUBSCRIPTION,
    DEFAULT_TEMP_SUBSCRIPTION,
} from '../../services/metering/consts.js';
import type { UserRow } from '../../stores/user/UserStore.js';
import { runWithConcurrencyLimitSettled } from '../../util/concurrency.js';

// A relay resends an unacknowledged batch until it gets through, so its id
// has to be remembered for longer than any outage it would wait out.
const BATCH_CLAIM_TTL_SECONDS = 2 * 24 * 60 * 60;
const CHARGE_CONCURRENCY = 16;
// How long a relay keeps turning away a user it was told to disconnect, so a
// top-up takes effect within this long.
const BLOCKED_CACHE_SECONDS = 60;

type DisconnectReason = 'insufficient_funds' | 'forbidden';

interface Disconnect {
    user: string;
    reason: DisconnectReason;
    cache_secs: number;
}

/**
 * A relay user that is a Puter account. The relay knows it by the name verify
 * returned: the account's uuid, followed by `:` and the session's uid when the
 * token names one, so one session's connections can be closed on their own.
 */
interface RelayUser {
    name: string;
    uuid: string;
    sessionUid?: string;
}

/** One account's traffic in a batch, summed over its relay users. */
interface AccountUsage {
    uuid: string;
    up: number;
    down: number;
    relayUsers: RelayUser[];
}

const badRequest = (message: string) =>
    new HttpError(400, message, { legacyCode: 'bad_request' });

const relayUserName = (uuid: string, sessionUid: unknown): string =>
    typeof sessionUid === 'string' && validateUuid(sessionUid)
        ? `${uuid}:${sessionUid}`
        : uuid;

/**
 * The account a relay names. The other kinds it reports (addresses, anonymous
 * clients) have no account to bill.
 */
const parseRelayUser = (entry: unknown): RelayUser | null => {
    if (!entry || typeof entry !== 'object') return null;
    const { type, name } = entry as Record<string, unknown>;
    if (type !== 'password' || typeof name !== 'string') return null;
    const [uuid, sessionUid, ...rest] = name.split(':');
    if (rest.length > 0 || !validateUuid(uuid)) return null;
    if (sessionUid === undefined) return { name, uuid };
    return validateUuid(sessionUid) ? { name, uuid, sessionUid } : null;
};

const disconnect = (
    relayUsers: RelayUser[],
    reason: DisconnectReason,
): Disconnect[] =>
    relayUsers.map(({ name }) => ({
        user: `user:${name}`,
        reason,
        cache_secs: BLOCKED_CACHE_SECONDS,
    }));

const byteCount = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0
        ? Math.floor(value)
        : 0;

const parseUsageBatch = (
    body: unknown,
): {
    batchId: string;
    accounts: AccountUsage[];
    /** Traffic reported under users that are not accounts. */
    unbilled: { users: number; bytes: number };
} => {
    if (!body || typeof body !== 'object') throw badRequest('Missing body');
    const {
        version,
        batch_id: batchId,
        users,
    } = body as Record<string, unknown>;
    if (version !== 1) throw badRequest('Unsupported `version`');
    if (typeof batchId !== 'string' || !validateUuid(batchId)) {
        throw badRequest('Missing `batch_id`');
    }
    if (!Array.isArray(users)) throw badRequest('Missing `users` array');

    const accounts = new Map<string, AccountUsage>();
    const unbilled = { users: 0, bytes: 0 };
    for (const entry of users) {
        const { up: upRaw, down: downRaw } = (entry ?? {}) as Record<
            string,
            unknown
        >;
        const up = byteCount(upRaw);
        const down = byteCount(downRaw);
        if (up === 0 && down === 0) continue;

        const relayUser = parseRelayUser(entry);
        if (!relayUser) {
            unbilled.users += 1;
            unbilled.bytes += up + down;
            continue;
        }
        const account = accounts.get(relayUser.uuid) ?? {
            uuid: relayUser.uuid,
            up: 0,
            down: 0,
            relayUsers: [],
        };
        account.up += up;
        account.down += down;
        account.relayUsers.push(relayUser);
        accounts.set(relayUser.uuid, account);
    }
    return { batchId, accounts: [...accounts.values()], unbilled };
};

interface RelayPrice {
    up: number;
    down: number;
}

const isPriced = (price: RelayPrice): boolean => price.up > 0 || price.down > 0;

/** Which relay sent a batch, for an alarm. */
const relayOf = (body: unknown): Record<string, unknown> => {
    const { server, instance } = (body ?? {}) as Record<string, unknown>;
    return { server, instance };
};

/**
 * The relay checks once per connection. Leave room for reconnects across an
 * account's devices and give guests a separate budget per token.
 */
export const WISP_VERIFY_LIMIT: RouteRateLimit = {
    scope: 'wisp-token-verify',
    limit: 300,
    window: 60_000,
};

/**
 * WISP relay token controller — create and verify short-lived JWT tokens for
 * the WISP network proxy.
 *
 * Config: `config.wisp.server` — WISP relay server address;
 * `config.wisp.internal_auth_secret` — what relays authenticate with to report
 * usage and check quotas.
 */
export class WispController extends PuterController {
    registerRoutes(router: PuterRouter): void {
        router.post(
            '/wisp/relay-token/create',
            {
                subdomain: 'api',
                requireAuth: true,
                // Auth is optional in practice (the handler tolerates an
                // anonymous actor), so the key falls back to a fingerprint
                // when there is no user to key on.
                rateLimit: {
                    scope: 'wisp-token-create',
                    limit: 60,
                    window: 60_000,
                    key: 'user',
                    bySubscription: {
                        [DEFAULT_FREE_SUBSCRIPTION]: 30,
                        [DEFAULT_TEMP_SUBSCRIPTION]: 10,
                    },
                },
            },
            this.#create,
        );
        router.post(
            '/wisp/relay-token/verify',
            {
                subdomain: 'api',
                requireAuth: false,
            },
            this.#verify,
        );
        router.post(
            '/wisp/usage',
            {
                subdomain: 'api',
                internalAuth: (config) => config.wisp?.internal_auth_secret,
                // Per relay address: a relay sends one batch a minute, and a
                // second after one that failed.
                rateLimit: {
                    scope: 'wisp-usage',
                    limit: 60,
                    window: 60_000,
                    key: 'ip',
                },
            },
            this.#usage,
        );
        router.post(
            '/wisp/check',
            {
                subdomain: 'api',
                internalAuth: (config) => config.wisp?.internal_auth_secret,
                // Per relay address. A relay asks once per connecting user
                // it holds no answer for and keeps each answer a minute, so
                // this is that many users arriving at one relay in a minute.
                rateLimit: {
                    scope: 'wisp-check',
                    limit: 1200,
                    window: 60_000,
                    key: 'ip',
                },
            },
            this.#check,
        );
    }

    /** POST /wisp/relay-token/create — mint a relay token (auth optional). */
    #create = async (req: Request, res: Response): Promise<void> => {
        const actor = req.actor;
        const wispCfg = this.#wispConfig();

        if (actor?.user?.uuid) {
            const sessionUid = await this.#sessionUidFor(actor);
            const token = this.services.token.sign(
                'wisp',
                {
                    $: 'token:wisp',
                    $v: '0.0.0',
                    user_uid: actor.user.uuid,
                    ...(sessionUid ? { session_uid: sessionUid } : {}),
                },
                { expiresIn: '1d' },
            );
            res.json({ token, server: wispCfg.server ?? null });
        } else {
            const token = this.services.token.sign(
                'wisp',
                {
                    $: 'token:wisp',
                    $v: '0.0.0',
                    guest: true,
                },
                { expiresIn: '1d', jwtid: randomUUID() },
            );
            res.json({ token, server: wispCfg.server ?? null });
        }
    };

    /** POST /wisp/relay-token/verify — verify a relay token and apply policy. */
    #verify = async (req: Request, res: Response): Promise<void> => {
        const bodyToken = req.body?.token;
        if (!bodyToken || typeof bodyToken !== 'string') {
            throw new HttpError(400, 'Missing `token`', {
                legacyCode: 'token_missing',
            });
        }

        let decoded: Record<string, unknown>;
        try {
            decoded = this.services.token.verify<Record<string, unknown>>(
                'wisp',
                bodyToken,
            );
            if (decoded.$ !== 'token:wisp')
                throw new HttpError(403, 'wrong token type', {
                    legacyCode: 'invalid_token',
                });
        } catch {
            throw new HttpError(403, 'Forbidden', {
                legacyCode: 'invalid_token',
            });
        }

        const isGuest = Boolean(decoded.guest);
        // A token without an account gets a bucket of its own.
        const bucket =
            !isGuest && decoded.user_uid
                ? `user:${String(decoded.user_uid)}`
                : `token:${createHash('sha256').update(bodyToken).digest('base64url')}`;
        const allowed = await consumeRouteRateLimit(req, {
            ...WISP_VERIFY_LIMIT,
            key: () => bucket,
        });
        if (!allowed) {
            throw new HttpError(429, 'Too many requests.', {
                legacyCode: 'too_many_requests',
            });
        }

        const user = isGuest ? null : await this.#liveUserFor(decoded);

        // Build policy event — extensions can deny via extension.on('wisp.get-policy')
        const event: Record<string, unknown> = {
            allow: true,
            policy: { allow: true },
            guest: isGuest,
            user,
        };
        // emitAndWait so async listeners can fetch policy data before
        // mutating `event.allow` / `event.policy`; plain emit would return
        // control before any awaited work completed.
        await this.clients.event.emitAndWait('wisp.get-policy', event, {});

        if (!event.allow) {
            throw new HttpError(403, 'Forbidden', { legacyCode: 'forbidden' });
        }

        res.json({
            ...(event.policy as Record<string, unknown>),
            user: user
                ? relayUserName(String(user.uuid), decoded.session_uid)
                : null,
        });
    };

    /**
     * POST /wisp/usage — charge each account for the traffic a relay reports in
     * one batch, and name the relay users it should disconnect: those out of
     * credit, suspended or deleted, and those whose session has ended. Each
     * batch id is charged once.
     */
    #usage = async (req: Request, res: Response): Promise<void> => {
        let batch: ReturnType<typeof parseUsageBatch>;
        try {
            batch = parseUsageBatch(req.body);
        } catch (e) {
            // A relay drops a batch that is refused as malformed.
            this.clients.alarm.create(
                'wisp_usage_batch_refused',
                `Relay usage batch refused: ${(e as Error).message}`,
                relayOf(req.body),
                'info',
                { channel: 'billing' },
            );
            throw e;
        }
        const { batchId, accounts, unbilled } = batch;
        if (unbilled.bytes > 0) {
            this.clients.alarm.create(
                'wisp_usage_unbilled',
                'A relay reported traffic from users that are not accounts',
                { ...relayOf(req.body), batchId, ...unbilled },
                'info',
                { channel: 'billing' },
            );
        }
        if (accounts.length === 0) {
            res.json({ disconnect: [] });
            return;
        }

        // One conditional write, as metering claims a month's charges: two
        // regions taking the same resend in the same moment can both win.
        const claimKey = `wisp:batch:${batchId}`;
        const { res: claimed } = await this.stores.kv.set({
            key: claimKey,
            value: 1,
            expireAt: Math.floor(Date.now() / 1000) + BATCH_CLAIM_TTL_SECONDS,
            onlyIfAbsent: true,
        });
        if (!claimed) {
            res.status(409).json({ disconnect: [] });
            return;
        }

        let users: Map<string, UserRow>;
        let price: RelayPrice;
        try {
            [users, price] = await Promise.all([
                this.stores.user.getByUuids(accounts.map((x) => x.uuid)),
                this.#pricePerByte(),
            ]);
        } catch (e) {
            // Nothing is charged yet, so free the id for the relay's resend.
            await this.#releaseBatch(claimKey, req.body);
            throw e;
        }

        res.json({ disconnect: await this.#charge(accounts, users, price) });
    };

    /** Without the release the resend is taken for a repeat and never charged. */
    async #releaseBatch(claimKey: string, body: unknown): Promise<void> {
        try {
            await this.stores.kv.del({ key: claimKey });
        } catch (e) {
            this.clients.alarm.create(
                'wisp_usage_dropped',
                'A relay usage batch could not be released for its resend',
                { ...relayOf(body), claimKey, error: e as Error },
                'info',
                { channel: 'billing' },
            );
        }
    }

    /**
     * Charges each account. Past this point the batch is acknowledged whatever
     * happens: part of it is charged, and a resend would charge that part
     * again.
     */
    async #charge(
        accounts: AccountUsage[],
        users: Map<string, UserRow>,
        price: RelayPrice,
    ): Promise<Disconnect[]> {
        const results = await runWithConcurrencyLimitSettled(
            accounts,
            CHARGE_CONCURRENCY,
            (account) =>
                this.#settleAccount(account, users.get(account.uuid), price),
        );

        const failed = accounts.filter(
            (_, i) => results[i]?.status === 'rejected',
        );
        if (failed.length > 0) {
            console.warn(
                '[wisp] relay usage not charged:',
                results.find((x) => x.status === 'rejected'),
            );
            this.clients.alarm.create(
                'wisp_usage_dropped',
                'Relay usage was acknowledged without being charged',
                {
                    accounts: failed.length,
                    bytes: failed.reduce((sum, x) => sum + x.up + x.down, 0),
                },
                'info',
                { channel: 'billing' },
            );
        }
        return results.flatMap((x) =>
            x.status === 'fulfilled' ? x.value : [],
        );
    }

    /** Charges one account and returns the relay users of it to disconnect. */
    async #settleAccount(
        account: AccountUsage,
        user: UserRow | undefined,
        price: RelayPrice,
    ): Promise<Disconnect[]> {
        // Deleted since it connected: there is no one left to charge.
        if (!user) return disconnect(account.relayUsers, 'forbidden');

        const actor = this.#actorFor(user);
        // Metering reports its own failures and never throws.
        const [, ended] = await Promise.all([
            this.services.metering.batchIncrementUsages(actor, [
                {
                    usageType: 'wisp:upload-bytes',
                    usageAmount: account.up,
                    costOverride: account.up * price.up,
                },
                {
                    usageType: 'wisp:download-bytes',
                    usageAmount: account.down,
                    costOverride: account.down * price.down,
                },
            ]),
            this.#endedSessions(account.relayUsers),
        ]);

        if (user.suspended) return disconnect(account.relayUsers, 'forbidden');
        if (
            isPriced(price) &&
            !(await this.services.metering.hasAnyUsageCached(actor))
        ) {
            return disconnect(account.relayUsers, 'insufficient_funds');
        }
        return disconnect(ended, 'forbidden');
    }

    /** The relay users whose session was revoked or has lapsed. */
    async #endedSessions(relayUsers: RelayUser[]): Promise<RelayUser[]> {
        const scoped = relayUsers.filter((x) => x.sessionUid);
        if (scoped.length === 0) return [];
        try {
            const sessions = await Promise.all(
                scoped.map((x) => this.stores.session.getByUuid(x.sessionUid)),
            );
            return scoped.filter((_, i) => !sessions[i]);
        } catch (e) {
            // Their next batch asks again.
            console.warn('[wisp] session check failed:', e);
            return [];
        }
    }

    /**
     * Microcents per relayed byte in each direction, as the `wisp.get-price`
     * hook sets it. Unpriced traffic is still recorded, at no cost, and no one
     * is turned away from a free relay for lack of credit.
     */
    async #pricePerByte(): Promise<RelayPrice> {
        const event = { uploadPerByte: 0, downloadPerByte: 0 };
        await this.clients.event.emitAndWait('wisp.get-price', event, {});
        const rate = (value: unknown): number =>
            typeof value === 'number' && Number.isFinite(value) && value > 0
                ? value
                : 0;
        return {
            up: rate(event.uploadPerByte),
            down: rate(event.downloadPerByte),
        };
    }

    /**
     * POST /wisp/check — whether a relay should let a connecting user in. The
     * relay has just verified the token, which covers the session; this turns
     * away an account that is gone, suspended or out of credit.
     */
    #check = async (req: Request, res: Response): Promise<void> => {
        if (typeof req.body?.type !== 'string') {
            throw badRequest('Missing `type`');
        }
        const relayUser = parseRelayUser(req.body);
        if (!relayUser) {
            res.json({ blocked: false });
            return;
        }

        const blocked = (reason: DisconnectReason) =>
            res.json({
                blocked: true,
                reason,
                cache_secs: BLOCKED_CACHE_SECONDS,
            });
        const [user, price] = await Promise.all([
            this.stores.user.getByUuid(relayUser.uuid),
            this.#pricePerByte(),
        ]);
        if (!user || user.suspended) {
            blocked('forbidden');
            return;
        }
        if (
            !isPriced(price) ||
            (await this.services.metering.hasAnyUsageCached(
                this.#actorFor(user),
            ))
        ) {
            res.json({ blocked: false });
            return;
        }
        blocked('insufficient_funds');
    };

    #actorFor(user: UserRow): Actor {
        return makeActor({
            user: {
                uuid: user.uuid,
                id: user.id,
                username: user.username,
                email: user.email ?? null,
            },
        });
    }

    /**
     * The session a relay token lives no longer than. An access token's is its
     * own session row.
     */
    async #sessionUidFor(actor: Actor): Promise<string | undefined> {
        if (actor.session?.uid) return actor.session.uid;
        if (!actor.accessToken) return undefined;
        if (actor.accessToken.sessionUid) return actor.accessToken.sessionUid;
        const row = await this.stores.session.findActiveByAccessTokenUid(
            actor.accessToken.uid,
        );
        return row?.uuid;
    }

    /**
     * The token's user, held to the same account gates as minting. A token
     * without `session_uid` (minted before the claim existed, or by a legacy
     * access token with no session row) gets the account checks only.
     */
    async #liveUserFor(
        decoded: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
        const forbidden = () =>
            new HttpError(403, 'Forbidden', { legacyCode: 'forbidden' });
        if (!decoded.user_uid) throw forbidden();
        const user = await this.stores.user.getByUuid(String(decoded.user_uid));
        if (!user) throw forbidden();
        assertNotSuspended(user);
        assertVerifiedAccount(user);
        if (
            decoded.session_uid &&
            !(await this.stores.session.getByUuid(String(decoded.session_uid)))
        ) {
            throw forbidden();
        }
        return user;
    }

    #wispConfig(): NonNullable<typeof this.config.wisp> {
        return this.config.wisp ?? {};
    }
}
