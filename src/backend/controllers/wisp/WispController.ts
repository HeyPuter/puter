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
// How long a relay keeps turning away a user who is out of credit, so a
// top-up takes effect within this long.
const BLOCKED_CACHE_SECONDS = 60;

/** A relay user that is a Puter account, with the bytes to charge it. */
interface ChargeableUsage {
    uuid: string;
    up: number;
    down: number;
}

const badRequest = (message: string) =>
    new HttpError(400, message, { legacyCode: 'bad_request' });

/**
 * The Puter user a relay names: relays key accounts as password users whose
 * name is the uuid from verify. Other kinds (addresses, anonymous clients) have
 * no account to bill.
 */
const puterUserUuid = (entry: unknown): string | null => {
    if (!entry || typeof entry !== 'object') return null;
    const { type, name } = entry as Record<string, unknown>;
    return type === 'password' && typeof name === 'string' && validateUuid(name)
        ? name
        : null;
};

const byteCount = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0
        ? Math.floor(value)
        : 0;

const parseUsageBatch = (
    body: unknown,
): { batchId: string; usages: ChargeableUsage[] } => {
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

    const usages: ChargeableUsage[] = [];
    for (const entry of users) {
        const uuid = puterUserUuid(entry);
        if (!uuid) continue;
        const { up, down } = entry as Record<string, unknown>;
        const usage = { uuid, up: byteCount(up), down: byteCount(down) };
        if (usage.up > 0 || usage.down > 0) usages.push(usage);
    }
    return { batchId, usages };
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
                // Shared-secret authenticated, so this only bounds how fast
                // someone can guess the secret.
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
                // A relay asks once per connecting user it has no fresh
                // answer for, so this is sized for a busy relay rather than
                // for one caller.
                rateLimit: {
                    scope: 'wisp-check',
                    limit: 6000,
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
            user: user ? String(user.uuid) : null,
        });
    };

    /**
     * POST /wisp/usage — charge each account for the traffic a relay reports in
     * one batch, and name the ones now out of credit so the relay disconnects
     * them. Each batch id is charged once.
     */
    #usage = async (req: Request, res: Response): Promise<void> => {
        const { batchId, usages } = parseUsageBatch(req.body);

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

        let outOfCredit: string[];
        try {
            outOfCredit = await this.#charge(usages);
        } catch (e) {
            // Free the id so the relay's resend is charged rather than refused.
            await this.stores.kv.del({ key: claimKey }).catch(() => {});
            throw e;
        }

        res.json({
            disconnect: outOfCredit.map((uuid) => ({
                user: `user:${uuid}`,
                reason: 'insufficient_funds',
                cache_secs: BLOCKED_CACHE_SECONDS,
            })),
        });
    };

    /** Charges each usage to its account; returns the uuids left without credit. */
    async #charge(usages: ChargeableUsage[]): Promise<string[]> {
        if (usages.length === 0) return [];
        const [users, price] = await Promise.all([
            this.stores.user.getByUuids(usages.map((x) => x.uuid)),
            this.#pricePerByte(),
        ]);

        const results = await runWithConcurrencyLimitSettled(
            usages,
            CHARGE_CONCURRENCY,
            async ({ uuid, up, down }) => {
                const user = users.get(uuid);
                if (!user) return null;
                const actor = this.#actorFor(user);
                await this.services.metering.batchIncrementUsages(actor, [
                    {
                        usageType: 'wisp:upload-bytes',
                        usageAmount: up,
                        costOverride: up * price.up,
                    },
                    {
                        usageType: 'wisp:download-bytes',
                        usageAmount: down,
                        costOverride: down * price.down,
                    },
                ]);
                return (await this.services.metering.hasAnyUsageCached(actor))
                    ? null
                    : uuid;
            },
        );

        const failures = results.filter((x) => x.status === 'rejected');
        for (const failure of failures) {
            console.warn('[wisp] relay metering failed:', failure.reason);
        }
        if (failures.length === results.length) {
            throw new HttpError(503, 'Relay usage could not be charged', {
                legacyCode: 'internal_error',
            });
        }
        return results.flatMap((x) =>
            x.status === 'fulfilled' && x.value ? [x.value] : [],
        );
    }

    /**
     * Microcents per relayed byte in each direction, as the `wisp.get-price`
     * hook sets it. Unpriced traffic is still recorded, at no cost.
     */
    async #pricePerByte(): Promise<{ up: number; down: number }> {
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
     * POST /wisp/check — whether a relay should let a connecting user in. Only
     * accounts out of credit are turned away.
     */
    #check = async (req: Request, res: Response): Promise<void> => {
        if (typeof req.body?.type !== 'string') {
            throw badRequest('Missing `type`');
        }
        const uuid = puterUserUuid(req.body);
        if (!uuid) {
            res.json({ blocked: false });
            return;
        }

        const user = await this.stores.user.getByUuid(uuid);
        if (!user) {
            res.json({
                blocked: true,
                reason: 'forbidden',
                cache_secs: BLOCKED_CACHE_SECONDS,
            });
            return;
        }
        if (
            await this.services.metering.hasAnyUsageCached(this.#actorFor(user))
        ) {
            res.json({ blocked: false });
            return;
        }
        res.json({
            blocked: true,
            reason: 'insufficient_funds',
            cache_secs: BLOCKED_CACHE_SECONDS,
        });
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
