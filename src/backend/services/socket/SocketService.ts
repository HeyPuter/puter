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

import { createAdapter } from '@socket.io/redis-streams-adapter';
import type { Server as HttpServer } from 'node:http';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import type { Actor } from '../../core/actor.js';
import {
    isAccessTokenActor,
    isAccountContext,
    isAppActor,
} from '../../core/actor.js';
import { HttpError } from '../../core/http/HttpError.js';
import {
    assertNotSuspended,
    assertVerifiedAccount,
} from '../../core/http/middleware/gates.js';
import {
    CONCURRENT_SLOT_TTL_MS,
    acquireConcurrent,
    checkRateLimit,
} from '../../core/http/middleware/rateLimit.js';
import { teamAppNotAllowed } from '../../core/teamPolicy.js';
import { PRESENCE_NO_APP } from '../../stores/events/PresenceStore.js';
import type { UploadProgressTrackerLike } from '../fs/types.js';
import {
    DEFAULT_FREE_SUBSCRIPTION,
    DEFAULT_TEMP_SUBSCRIPTION,
    subscriptionOverride,
} from '../metering/consts.js';
import type { AuthResult, AuthService } from '../auth/AuthService.js';
import { PuterService } from '../types.js';
import { BoundedTtlMap } from '../../util/boundedTtlMap.js';
import { runWithConcurrencyLimitSettled } from '../../util/concurrency.js';

export type SocketReauthError = Error & { data: Record<string, unknown> };

/**
 * Build a `reauth_required` error for the socket auth middleware to pass to
 * `next()`. Exported for unit testing.
 */
export const buildSocketReauthError = (reauth: {
    reason: string;
    auth_id?: string;
}): SocketReauthError => {
    const err = new Error('reauth_required') as SocketReauthError;
    err.data = {
        code: 'reauth_required',
        reason: reauth.reason,
        ...(reauth.auth_id ? { auth_id: reauth.auth_id } : {}),
    };
    return err;
};

/** The client opens the socket again later; nothing is wrong with its token. */
const buildSocketAuthUnavailableError = (): Error =>
    Object.assign(new Error('socket auth temporarily unavailable'), {
        data: { code: 'socket_auth_unavailable' },
    });

/** Pure decision from an `AuthResult` to a socket-side accept/reject. */
export type SocketAuthDecision = { accept: Actor } | { reject: Error };

export interface SocketAuthOptions {
    /**
     * Whether an app-under-user actor may hold a connection. Off, the handshake
     * is exactly what it has always been. On, an app socket is admitted — into
     * its own room and nothing else (see `socketRoomsFor`).
     */
    allowAppActors?: boolean;
    /** Resolved by the caller, which has the store; this stays pure. */
    teamRequires2fa?: boolean;
}

/**
 * Map an `AuthService.authenticate()` result onto the socket-handshake verdict.
 * Order matters:
 *
 * 1. `reauth` → structured `reauth_required` error so the client can drive the
 *    same migration / re-login flow it does for HTTP.
 * 2. An app the account's team blocks → `team_app_not_allowed`; a missing actor →
 *    generic `socket auth failed`.
 * 3. Scoped access-token actor → rejected; a full-access one is the account's own
 *    reach and is admitted like a session. App-under-user actor → rejected
 *    unless `allowAppActors`, since a subscription feed is the only thing an
 *    app connection is for.
 * 4. Suspended, or pending a verification → rejected. A socket carries the same
 *    filesystem entries, upload paths and notification bodies as the HTTP
 *    routes, which get these two from `requireAuthGate` /
 *    `requireVerifiedAccount`; the handshake is not in that chain, so it has to
 *    apply them itself.
 * 5. Otherwise → accept the actor.
 *
 * Pure / no side effects — the middleware logs the reauth event.
 */
export const decideSocketAuth = (
    result: AuthResult,
    options: SocketAuthOptions = {},
): SocketAuthDecision => {
    if (result.reauth) {
        return { reject: buildSocketReauthError(result.reauth) };
    }
    if (result.blocked?.team) return { reject: teamAppNotAllowed() };
    const actor = result.actor;
    if (!actor || !actor.user) {
        return { reject: new Error('socket auth failed') };
    }
    if (
        (isAccessTokenActor(actor) && !isAccountContext(actor)) ||
        (isAppActor(actor) && !options.allowAppActors)
    ) {
        return { reject: new Error('socket auth: only user tokens accepted') };
    }
    try {
        assertNotSuspended(actor.user);
        assertVerifiedAccount(actor.user);
        if (options.teamRequires2fa && !actor.user.otp_enabled) {
            throw new HttpError(
                403,
                'Your team requires two-factor authentication. Set it up to continue.',
                { legacyCode: 'two_factor_required' as never },
            );
        }
    } catch (err) {
        return {
            reject:
                err instanceof Error ? err : new Error('socket auth failed'),
        };
    }
    return { accept: actor };
};

/**
 * Socket push target. A `room` fans to every socket in that room; a `socket`
 * targets one specific socket by id. Multiple specifiers may be passed as an
 * array.
 */
export interface SocketSpecifier {
    room?: string | number;
    socket?: string;
}

/** The room an app-under-user socket receives its own deliveries in. */
export const appSocketRoom = (
    userId: number | string,
    appUid: string,
): string => `u${userId}:a${appUid}`;

/**
 * A room every one of an account's sockets joins and nothing is ever emitted
 * to: the handle that reaches all of them, app sockets included.
 */
export const accountSocketRoom = (userId: number | string): string =>
    `u${userId}:all`;

/** The handle a single access token's sockets are revoked by. */
export const accessTokenSocketRoom = (tokenUid: string): string =>
    `tok:${tokenUid}`;

/** The handle a session's sockets are revoked by. */
export const sessionSocketRoom = (sessionUid: string): string =>
    `sess:${sessionUid}`;

/**
 * Sockets whose actor names no session, so a revoke can't be matched to them:
 * any session revoke on the account drops these.
 */
export const sessionlessSocketRoom = (userId: number | string): string =>
    `u${userId}:nosess`;

/**
 * Every socket in a session's room or the sessionless one. An account socket
 * outside it joined neither, so a session revoke drops it with the account.
 */
export const sessionScopedSocketRoom = (userId: number | string): string =>
    `u${userId}:scoped`;

/**
 * Which rooms a socket joins. An app socket gets its own per-(user, app) room
 * and never the user room, which carries the whole `outer.gui.*` fan and is the
 * reason app actors were refused outright. Scoped on the app the socket acts
 * as, so a credential an app issued lands in that app's room rather than the
 * account's.
 */
export const socketRoomsFor = (actor: Actor): string[] => {
    const userId = String(actor.user!.id);
    const appUid = actor.effectiveApp?.uid;
    const tokenUid = actor.accessToken?.uid;
    const session = actor.session;
    return [
        appUid ? appSocketRoom(userId, appUid) : userId,
        accountSocketRoom(userId),
        ...(tokenUid ? [accessTokenSocketRoom(tokenUid)] : []),
        // A first-party page's session also goes with the sign-in it was
        // handed out under.
        ...(session?.uid
            ? [session.uid, session.parentUid]
                  .filter((uid): uid is string => !!uid)
                  .map(sessionSocketRoom)
            : [sessionlessSocketRoom(userId)]),
        sessionScopedSocketRoom(userId),
    ];
};

// -- Redis key format for cross-node FS-cache invalidation ----------
//
// puter-js (browser) polls `GET /cache/last-change-timestamp` and purges
// its in-memory FS cache when the server's timestamp is ≥ ~2s ahead of
// the tab's local clock. We bump this key on every `outer.gui.item.*`
// mutation, so a write on node A invalidates puter-js caches in tabs
// connected to node B.
//
// 30-day TTL so dormant users' keys GC themselves. Active users keep
// rewriting the key, so the TTL never fires for them.
const LAST_CHANGE_KEY_PREFIX = 'fs:last-change:';
const LAST_CHANGE_TTL_SECONDS = 60 * 60 * 24 * 30;

// Bump the per-user `fs:last-change` Redis key only on item-mutation
// events — `cache.updated` and similar are themselves notifications
// ABOUT the timestamp, so re-bumping on them is wasted work.
const ITEM_MUTATION_PREFIX = 'outer.gui.item.';

// Upload trackers fire per stream chunk; sends are coalesced per window.
const UPLOAD_PROGRESS_FLUSH_MS = 200;

interface OuterGuiPayload {
    user_id_list?: Array<number | string>;
    response: unknown;
}

/** What one {@link SocketService.askWithAck} heard back. */
export interface AckedAsk {
    /** One per socket that acknowledged, as that socket sent it. */
    responses: unknown[];
    /** A socket that acknowledges this event did not answer in time. */
    timedOut: boolean;
    /** A socket in the target does not acknowledge this event. */
    others: boolean;
    /** Every node answered; false when only this node's sockets were asked. */
    complete: boolean;
}

const roomsOf = (specifiers: SocketSpecifier | SocketSpecifier[]): string[] =>
    (Array.isArray(specifiers) ? specifiers : [specifiers]).flatMap((spec) =>
        spec.room !== undefined
            ? [String(spec.room)]
            : spec.socket
              ? [spec.socket]
              : [],
    );

const COUNT_WARN_INTERVAL_MS = 60_000;

/** The room a socket that acknowledges `event` joins beside `room`. */
export const ackRoom = (room: string, event: string): string =>
    `${room}:acks:${event}`;

/**
 * Each node answers it with how many of its sockets are in rooms, outside
 * except.
 */
export const COUNT_OTHERS_EVENT = 'socket:count-others';

const roomNames = (raw: unknown): string[] =>
    Array.isArray(raw)
        ? raw.filter((room): room is string => typeof room === 'string')
        : [];
const MAX_HANDSHAKE_ACKS = 16;
const MAX_ACK_EVENT_LENGTH = 64;

/** The events a client says it acknowledges, from `handshake.auth.acks`. */
export const handshakeAcks = (raw: unknown): string[] =>
    Array.isArray(raw)
        ? raw
              .filter(
                  (key): key is string =>
                      typeof key === 'string' &&
                      key.length > 0 &&
                      key.length <= MAX_ACK_EVENT_LENGTH,
              )
              .slice(0, MAX_HANDSHAKE_ACKS)
        : [];

interface CountingAdapter {
    serverCount(): Promise<number>;
}

/** A failed count reports the last good one; socket.io never catches it. */
export const steadyServerCount = (
    adapter: CountingAdapter,
    onCount: (err?: unknown) => void,
): void => {
    const proto = Object.getPrototypeOf(adapter) as CountingAdapter;
    let lastGood: number | undefined;
    adapter.serverCount = () =>
        proto.serverCount.call(adapter).then(
            (count: number) => {
                lastGood = count;
                onCount();
                return count;
            },
            (err: unknown) => {
                onCount(err ?? new Error('server count failed'));
                return lastGood ?? 1;
            },
        );
};

interface UploadProgressPayload {
    upload_tracker: UploadProgressTrackerLike;
    meta?: Record<string, unknown>;
}

/**
 * Extend the socket.io `Socket` with the actor attached by our auth middleware.
 * Using the module-augmentation pattern keeps callers typed without casts.
 */
interface AuthenticatedSocket extends Socket {
    actor?: Actor;
    /**
     * The handshake token, kept for the periodic re-check. On the socket
     * instance rather than in `socket.data`, which the adapter serializes to
     * other nodes — a session token has no business travelling over it.
     */
    authToken?: string;
}

/**
 * Socket.io wrapper with:
 *
 * 1. Auth middleware — reads `handshake.auth.auth_token`, validates it via
 *    `AuthService`, rejects scoped access-token actors (and app-under-user
 *    actors unless events are enabled), and joins the socket to its room: the
 *    per-user room keyed by `user.id` for a session, a per-(user, app) room for
 *    an app.
 * 2. Event bus → socket fan-out — subscribes to the known set of `outer.gui.*`
 *    mutation events and pushes each to the affected users' rooms. Strips the
 *    `outer.gui.` prefix before emitting.
 * 3. FS cache-invalidation timestamp — bumps a per-user Redis key on every
 *    mutation so puter-js running on a different node (or a different tab) can
 *    detect staleness on its next poll of `/cache/last-change-timestamp`.
 *
 * Cross-node fan-out comes free via `@socket.io/redis-streams-adapter`:
 * `send()` on any node reaches every socket for that room cluster-wide.
 */
export class SocketService extends PuterService {
    #io: SocketIOServer | null = null;
    #reauthTimer: ReturnType<typeof setInterval> | null = null;
    /** The sweep running now, so a slow one is joined instead of stacked. */
    #reauthSweep: Promise<void> | null = null;
    #serverCountWorks = false;
    #countProbing = false;
    #lastCountProbe = -Infinity;
    #lastCountWarn = -Infinity;
    #countFailures = 0;

    // -- Lifecycle ---------------------------------------------------

    /**
     * Called by `PuterServer` after the http server is created but before it
     * starts listening. Attaches socket.io, wires auth, subscribes to the event
     * bus. Sync — no await on the caller side is required, but we accept a
     * Promise return for symmetry.
     */
    attachHttpServer(server: HttpServer): void {
        // ioredis Cluster is compatible with the redis-streams adapter.
        const adapter = createAdapter(this.clients.redis as unknown as never);

        // Restrict the upgrade-host to puter.com + api.puter.com (or
        // whatever `config.domain` resolves to). Wildcard-DNS-served
        // user sites at `*.puter.site` go to the same backend, but
        // socket.io has no business answering there. CORS reflector
        // stays wide — any *origin* may connect from those gated hosts.
        const allowedHosts = this.#allowedSocketHosts();

        this.#io = new SocketIOServer(server, {
            cors: {
                // Reflect whatever origin the client sent back.
                // credentials:true means clients can send cookies.
                origin: (origin, callback) => callback(null, origin ?? '*'),
                credentials: true,
            },
            allowRequest: (req, callback) => {
                const rawHost = req.headers.host ?? '';
                const host = rawHost.split(':')[0].toLowerCase();
                if (allowedHosts.has(host)) {
                    callback(null, true);
                    return;
                }
                callback('socket.io: host not allowed', false);
            },
            adapter,
        });
        steadyServerCount(this.#io.of('/').adapter, (err) =>
            this.#noteServerCount(err),
        );
        this.#io
            .of('/')
            .on(
                COUNT_OTHERS_EVENT,
                (rooms: unknown, except: unknown, reply: unknown) => {
                    if (typeof reply !== 'function') return;
                    reply(
                        this.#othersHere(roomNames(rooms), roomNames(except)),
                    );
                },
            );
        this.#probeServerCount();

        this.#installAuthMiddleware();
        this.#installConnectionHandler();
        this.#subscribeEventBus();
        this.#installReauthLoop();
    }

    /**
     * Hostnames permitted to upgrade to a socket connection. Built from
     * `config.domain` (e.g. `puter.com` → allows `puter.com` +
     * `api.puter.com`). Subdomain user-sites and other wildcard-served
     * hostnames are not in this set.
     */
    #allowedSocketHosts(): Set<string> {
        const domain = (this.config.domain ?? '').toLowerCase().trim();
        if (!domain) return new Set();
        return new Set([domain, `api.${domain}`]);
    }

    override async onServerPrepareShutdown(): Promise<void> {
        if (this.#reauthTimer) {
            clearInterval(this.#reauthTimer);
            this.#reauthTimer = null;
        }
        // Disconnects sockets and closes the engine so upgraded connections
        // don't hold the http server open. Not awaited: close() also closes the
        // http server and resolves only once every HTTP connection has ended,
        // and PuterServer.shutdown severs those after the prepare hooks.
        void this.#io?.close();
    }

    // -- Public API (used by other services / controllers) ----------

    /**
     * Push an event to one or more specifiers. `room` targets every socket
     * joined to that room (we use `user.id` as the room name), `socket` targets
     * one specific socket by id.
     */
    async send(
        specifiers: SocketSpecifier | SocketSpecifier[],
        key: string,
        data: unknown,
    ): Promise<void> {
        if (!this.#io) return;
        const list = Array.isArray(specifiers) ? specifiers : [specifiers];
        for (const spec of list) {
            if (spec.room !== undefined) {
                this.#io.to(String(spec.room)).emit(key, data);
            } else if (spec.socket) {
                this.#io.to(spec.socket).emit(key, data);
            }
        }
    }

    /**
     * Unanswered acks one socket holds, and for how long. An acked broadcast
     * leaves its callback on every socket it reaches, and nodes other than the
     * asker free it only on an answer or a disconnect. Asks must time out well
     * inside the age; an answer after it is ignored.
     */
    static MAX_PENDING_ACKS = 64;
    static PENDING_ACK_TTL_MS = 60_000;

    /**
     * Asks the sockets in `specifiers` that listed `key` in `auth.acks`,
     * without listing sockets across the cluster. The others are only counted:
     * a socket that never acknowledges would hold an acked emit's callback on
     * its node until it disconnects.
     */
    async askWithAck(
        specifiers: SocketSpecifier | SocketSpecifier[],
        key: string,
        data: unknown,
        { timeoutMs }: { timeoutMs: number },
    ): Promise<AckedAsk> {
        const io = this.#io;
        const targets = roomsOf(specifiers);
        if (!io || targets.length === 0) {
            return {
                responses: [],
                timedOut: false,
                others: false,
                complete: false,
            };
        }
        const ackTargets = targets.map((target) => ackRoom(target, key));
        if (!this.#serverCountWorks) {
            this.#probeServerCount();
            return this.#askHere(targets, ackTargets, key, data, timeoutMs);
        }
        const failuresBefore = this.#countFailures;
        const heard = (
            operator: ReturnType<typeof io.to>,
        ): Promise<{ responses: unknown[]; timedOut: boolean }> =>
            new Promise((resolve) => {
                operator
                    .timeout(timeoutMs)
                    .emit(
                        key,
                        data,
                        (err: Error | null, responses: unknown[]) => {
                            resolve({
                                responses: responses ?? [],
                                timedOut: !!err,
                            });
                        },
                    );
            });
        const [acks, others] = await Promise.all([
            heard(io.to(ackTargets)),
            this.#othersInCluster(targets, ackTargets, timeoutMs),
        ]);
        return {
            ...acks,
            others,
            complete: this.#countFailures === failuresBefore,
        };
    }

    /** Sockets on this node in any of `rooms` and in none of `except`. */
    #othersHere(rooms: string[], except: string[]): number {
        const skip = this.#localIds(except);
        let count = 0;
        for (const id of this.#localIds(rooms)) {
            if (!skip.has(id)) count++;
        }
        return count;
    }

    /** A node that does not answer in time may hold one. */
    async #othersInCluster(
        rooms: string[],
        except: string[],
        timeoutMs: number,
    ): Promise<boolean> {
        if (this.#othersHere(rooms, except) > 0) return true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const counts: unknown[] = await Promise.race([
                this.#io!.of('/').serverSideEmitWithAck(
                    COUNT_OTHERS_EVENT,
                    rooms,
                    except,
                ),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(
                        () => reject(new Error('count timed out')),
                        timeoutMs,
                    );
                }),
            ]);
            return counts.some(
                (count) => typeof count === 'number' && count > 0,
            );
        } catch {
            return true;
        } finally {
            clearTimeout(timer);
        }
    }

    /** How long after a failed server count the next one is tried. */
    static COUNT_RETRY_MS = 30_000;

    /** Until one count succeeds, acks are collected on this node only. */
    #probeServerCount(): void {
        const now = Date.now();
        if (this.#serverCountWorks || this.#countProbing) return;
        if (now - this.#lastCountProbe < SocketService.COUNT_RETRY_MS) return;
        this.#lastCountProbe = now;
        this.#countProbing = true;
        void this.#io!.of('/')
            .adapter.serverCount()
            .finally(() => {
                this.#countProbing = false;
            });
    }

    #noteServerCount(err?: unknown): void {
        if (err === undefined) {
            this.#serverCountWorks = true;
            return;
        }
        this.#countFailures++;
        const now = Date.now();
        // Never counted (an in-memory Redis): say so once, not every minute.
        if (!this.#serverCountWorks && this.#lastCountWarn > -Infinity) return;
        if (now - this.#lastCountWarn < COUNT_WARN_INTERVAL_MS) return;
        this.#lastCountWarn = now;
        console.warn('[socket] adapter server count failed', err);
    }

    /** Socket ids in any of `rooms` on this node. */
    #localIds(rooms: string[]): Set<string> {
        const ids = new Set<string>();
        for (const room of rooms) {
            this.#io!.sockets.adapter.rooms.get(room)?.forEach((id) => {
                ids.add(id);
            });
        }
        return ids;
    }

    async #askHere(
        targets: string[],
        ackTargets: string[],
        key: string,
        data: unknown,
        timeoutMs: number,
    ): Promise<AckedAsk> {
        const io = this.#io!;
        const acking = this.#localIds(ackTargets);
        const others = this.#othersHere(targets, ackTargets) > 0;
        const heard = await Promise.all(
            [...acking].map(async (id) => {
                const socket = io.sockets.sockets.get(id);
                if (!socket) return { ok: false as const };
                try {
                    const response: unknown = await socket
                        .timeout(timeoutMs)
                        .emitWithAck(key, data);
                    return { ok: true as const, response };
                } catch {
                    return { ok: false as const };
                }
            }),
        );
        return {
            responses: heard.flatMap((h) => (h.ok ? [h.response] : [])),
            timedOut: heard.some((h) => !h.ok),
            others,
            complete: false,
        };
    }

    /**
     * Check whether the specifier currently resolves to at least one live
     * socket on _this_ node. Note: doesn't check other cluster nodes — intended
     * for best-effort local checks only.
     */
    has(specifier: SocketSpecifier): boolean {
        if (!this.#io) return false;
        if (specifier.room !== undefined) {
            const room = this.#io.sockets.adapter.rooms.get(
                String(specifier.room),
            );
            return !!room && room.size > 0;
        }
        if (specifier.socket) {
            return this.#io.sockets.sockets.has(specifier.socket);
        }
        return false;
    }

    /** True once `attachHttpServer` has wired up the io instance. */
    hasIO(): boolean {
        return this.#io !== null;
    }

    /**
     * Read the last-change timestamp for a user from Redis. Returns 0 when
     * unset. Called by `LegacyFSController`'s `/cache/last-change-timestamp`
     * route.
     */
    async getLastChangeTimestamp(userId: number | string): Promise<number> {
        try {
            const raw = await this.clients.redis.get(
                `${LAST_CHANGE_KEY_PREFIX}${userId}`,
            );
            if (!raw) return 0;
            const n = Number(raw);
            return Number.isFinite(n) ? n : 0;
        } catch {
            return 0;
        }
    }

    // -- Auth + connection wiring -----------------------------------

    /**
     * An app connection exists to carry event subscriptions, so it is admitted
     * only where those are switched on.
     */
    #authOptions(): SocketAuthOptions {
        return { allowAppActors: this.config.events?.enabled === true };
    }

    /** Resolves the team's 2FA rule here so `decideSocketAuth` stays pure. */
    async #authOptionsFor({
        actor,
        teamLimits,
    }: AuthResult): Promise<SocketAuthOptions> {
        const base = this.#authOptions();
        const id = actor?.user?.id;
        if (typeof id !== 'number' || actor?.user?.otp_enabled) return base;
        const standing = teamLimits ?? (await this.stores.team?.standingOf(id));
        return { ...base, teamRequires2fa: standing?.requires2fa === true };
    }

    #installAuthMiddleware(): void {
        if (!this.#io) return;
        const authService = this.services.auth as AuthService | undefined;
        if (!authService) {
            console.warn(
                '[socket] AuthService unavailable — sockets will reject all connections',
            );
        }

        this.#io.use(async (socket: AuthenticatedSocket, next) => {
            // socket.io's conventional location for handshake auth is
            // `{ auth: { ... } }`, not the query string. puter-js uses
            // `io(url, { auth: { auth_token } })`.
            const handshakeAuth = socket.handshake.auth as
                | Record<string, unknown>
                | undefined;
            const tokenRaw =
                typeof handshakeAuth?.auth_token === 'string'
                    ? handshakeAuth.auth_token
                    : undefined;

            if (!tokenRaw) {
                next(new Error('socket auth token missing'));
                return;
            }
            const token = tokenRaw.replace(/^Bearer\s+/i, '').trim();
            if (!token) {
                next(new Error('socket auth token empty'));
                return;
            }
            if (!authService) {
                next(new Error('socket auth unavailable'));
                return;
            }

            try {
                const handshakeHeaders =
                    (socket.handshake.headers as
                        | Record<string, string | string[] | undefined>
                        | undefined) ?? {};
                const uaHeader = handshakeHeaders['user-agent'];
                const userAgent = Array.isArray(uaHeader)
                    ? uaHeader[0]
                    : uaHeader;
                const result = await authService.authenticate(token, {
                    ip: socket.handshake.address,
                    userAgent: userAgent ?? undefined,
                });

                if (result.reauth) {
                    console.info(
                        `[auth-v2] reauth reason=${result.reauth.reason} auth_id=${result.reauth.auth_id ?? '-'} (ws)`,
                    );
                }

                const decision = decideSocketAuth(
                    result,
                    await this.#authOptionsFor(result),
                );
                if ('reject' in decision) {
                    next(decision.reject);
                    return;
                }

                socket.actor = decision.accept;
                socket.authToken = token;
                // user.id is numeric in the DB; stringify for room name
                // so adapter lookups key on a stable type.
                const rooms = socketRoomsFor(decision.accept);
                // Asks go to the user's or the app's room, never the others.
                socket.join([
                    ...rooms,
                    ...handshakeAcks(handshakeAuth?.acks).map((event) =>
                        ackRoom(rooms[0], event),
                    ),
                ]);
                next();
            } catch (err) {
                // Refusals are decisions; a throw is a lookup that failed.
                console.warn('[socket] auth error', err);
                next(buildSocketAuthUnavailableError());
            }
        });
    }

    /**
     * Client events don't pass through the HTTP middleware chain, so the route
     * gates never see them. Both handlers below fan out to other sockets or
     * onto the event bus, and a client can emit as fast as the connection
     * allows — so each one gets its own window via the imperative helper. Per
     * (user, event), matching how the route gates bucket by actor.
     */
    static SOCKET_EVENT_LIMIT = 60;
    static SOCKET_EVENT_WINDOW_MS = 60_000;

    /**
     * Simultaneous connections per user, across every node. A connection costs
     * an adapter room membership and a slot on whichever node terminates it,
     * and nothing bounded how many a single account could hold open.
     *
     * Sized for an account, not a browser. One person is routinely several
     * windows across several machines, a phone that reconnects on every
     * foreground, and anything embedding the SDK against their session — and
     * the cost of one connection is small enough that being generous here is
     * cheaper than being wrong. This is the backstop against an account opening
     * connections without bound; `MAX_SOCKETS_PER_ORIGIN` is what keeps any one
     * page from spending the whole account allowance.
     */
    static MAX_SOCKETS_PER_USER = 400;
    static MAX_SOCKETS_BY_SUBSCRIPTION: Record<string, number> = {
        [DEFAULT_FREE_SUBSCRIPTION]: 200,
        [DEFAULT_TEMP_SUBSCRIPTION]: 100,
    };

    /**
     * Simultaneous connections per (user, origin).
     *
     * The natural split would be per app, but most sockets have no app to key
     * on — a session carries none, and an app connection is the minority case.
     * The requesting origin covers both: it separates our own pages from a
     * third-party site embedding the SDK against the same session, and an app
     * connects from its own origin. Without it a single looping page consumes
     * the account's whole allowance and takes every other window offline.
     *
     * A browser sets `Origin` itself, so a page can't lie about its own; a
     * non-browser client can put anything there, which is exactly why the
     * per-user total above still applies and is the real bound.
     */
    static MAX_SOCKETS_PER_ORIGIN = 150;

    async #socketLimitFor(actor: Actor): Promise<number> {
        const base = SocketService.MAX_SOCKETS_PER_USER;
        try {
            const sub =
                await this.services.metering.getActorSubscription(actor);
            return (
                subscriptionOverride(
                    SocketService.MAX_SOCKETS_BY_SUBSCRIPTION,
                    sub.id,
                ) ?? base
            );
        } catch {
            // Same policy as the route gates: a failure to resolve the tier
            // falls through to the base rather than tightening.
            return base;
        }
    }

    /**
     * Bucket a handshake by requesting origin. Everything without one — a
     * non-browser client, a same-origin request that omits the header — shares
     * a single bucket rather than each getting a private allowance.
     */
    static socketOriginKey(socket: AuthenticatedSocket): string {
        const raw = socket.handshake?.headers?.origin;
        const origin = Array.isArray(raw) ? raw[0] : raw;
        return typeof origin === 'string' && origin.length > 0
            ? origin.slice(0, 128)
            : 'none';
    }

    /**
     * Take a per-origin and a per-account slot for one connection, and hold
     * both until it closes.
     *
     * Connections routinely outlive `CONCURRENT_SLOT_TTL_MS` — a desktop left
     * open all day is the normal case, not the exception — and a slot that old
     * is indistinguishable from one a dead process abandoned. Renewing on a
     * timer is what tells the two apart; without it the sweep reclaims live
     * connections and the cap quietly stops counting exactly the long-lived
     * ones it exists for.
     */
    async #admitConnection(
        socket: AuthenticatedSocket,
        actor: Actor,
        userId: number,
    ): Promise<void> {
        const originKey = SocketService.socketOriginKey(socket);
        const slots: {
            release: () => Promise<void>;
            renew: () => Promise<void>;
        }[] = [];

        const reject = async () => {
            await Promise.all(slots.map((s) => s.release()));
            socket.disconnect(true);
        };

        // Looked up alongside the first slot; it never rejects.
        const userLimit = this.#socketLimitFor(actor);
        const perOrigin = await acquireConcurrent(
            `socket:conn:${userId}:${originKey}`,
            SocketService.MAX_SOCKETS_PER_ORIGIN,
        );
        if (!perOrigin.ok) return void (await reject());
        slots.push(perOrigin);

        const perUser = await acquireConcurrent(
            `socket:conn:${userId}`,
            await userLimit,
        );
        if (!perUser.ok) return void (await reject());
        slots.push(perUser);

        // A third of the window: two renewals may be missed (a paused timer, a
        // slow backend) before a live slot looks abandoned.
        const appUid = actor.effectiveApp?.uid ?? PRESENCE_NO_APP;
        const renewTimer = setInterval(
            () => {
                void Promise.all(slots.map((s) => s.renew()));
                // Presence bookkeeping lapses the same way a slot does if
                // nothing refreshes it, and this is the only timer that runs
                // for as long as a socket does. A no-op with no peers
                // configured, which is where presence costs nothing at all.
                void this.services.eventForward
                    ?.touchPresence(userId, appUid, socket.id)
                    .catch((err: unknown) => {
                        console.warn('[socket] presence touch failed', err);
                    });
            },
            Math.floor(CONCURRENT_SLOT_TTL_MS / 3),
        );
        renewTimer.unref?.();

        const finish = () => {
            clearInterval(renewTimer);
            void Promise.all(slots.map((s) => s.release()));
        };
        socket.once('disconnect', finish);
        // The socket may already be gone by the time the tier lookup resolved;
        // don't strand the slots until they age out.
        if (socket.disconnected) finish();
    }

    // -- Keeping a live connection honest ----------------------------
    //
    // The handshake is the only place a socket's credential was ever checked,
    // and a connection outlives it indefinitely — a desktop tab stays up for
    // days. Two mechanisms close that gap: an eviction on revoke for the paths
    // that know a session ended, and a periodic re-check for everything that
    // changes without touching `sessions` (a bulk suspension, a verification
    // requirement added by the abuse harness).

    /** How often a live socket's credential is re-verified. */
    static REAUTH_INTERVAL_MS = 5 * 60_000;

    /** Credentials one sweep re-checks at once. */
    static REAUTH_CONCURRENCY = 8;

    /**
     * Drop every socket on this node whose token no longer authenticates to the
     * same accepted actor. De-duplicated by token: one browser's tabs share a
     * session, so a sweep costs one check per credential, not per connection.
     * The check doesn't touch the session: a held-open socket is not activity.
     *
     * Driven by the interval below; public because that timer isn't drivable
     * from a test. A call while a sweep runs joins it.
     */
    reauthenticateSockets(): Promise<void> {
        this.#reauthSweep ??= this.#sweepSockets().finally(() => {
            this.#reauthSweep = null;
        });
        return this.#reauthSweep;
    }

    /** Every socket, or only those of `userIds`. */
    async #sweepSockets(userIds?: ReadonlySet<number>): Promise<void> {
        const io = this.#io;
        const authService = this.services.auth as AuthService | undefined;
        if (!io || !authService) return;

        const sockets = (
            [...io.sockets.sockets.values()] as AuthenticatedSocket[]
        ).filter(
            (socket) => !userIds || userIds.has(Number(socket.actor?.user?.id)),
        );
        const tokens = new Set<string>();
        for (const socket of sockets) {
            // Nothing to re-check against — it can't be shown to still be
            // valid, so it goes.
            if (socket.authToken) tokens.add(socket.authToken);
            else socket.disconnect(true);
        }

        const checked = [...tokens];
        const outcomes = await runWithConcurrencyLimitSettled(
            checked,
            SocketService.REAUTH_CONCURRENCY,
            async (token) => {
                const result = await authService.authenticate(token, {
                    touch: false,
                });
                return decideSocketAuth(
                    result,
                    await this.#authOptionsFor(result),
                );
            },
        );
        const decisions = new Map<string, SocketAuthDecision>();
        let unchecked = 0;
        checked.forEach((token, i) => {
            const outcome = outcomes[i];
            // A lookup that failed says nothing about the credential, so its
            // sockets stay up until a later sweep gets an answer.
            if (outcome?.status === 'fulfilled') {
                decisions.set(token, outcome.value);
            } else {
                unchecked++;
            }
        });
        if (unchecked > 0) {
            console.warn(
                `[socket] reauth sweep could not check ${unchecked} credential(s)`,
            );
        }

        for (const socket of sockets) {
            const decision = socket.authToken
                ? decisions.get(socket.authToken)
                : undefined;
            if (!decision) continue;
            if ('reject' in decision) {
                socket.disconnect(true);
                continue;
            }
            // Refresh the actor so anything reading it off the socket sees the
            // current row rather than the one from connect time.
            socket.actor = decision.accept;
        }
    }

    #installReauthLoop(): void {
        const timer = setInterval(() => {
            void this.#runReauthSweep();
        }, SocketService.REAUTH_INTERVAL_MS);
        timer.unref?.();
        this.#reauthTimer = timer;
    }

    async #runReauthSweep(): Promise<void> {
        try {
            await this.reauthenticateSockets();
        } catch (err) {
            console.error('[socket] reauth sweep failed', err);
        }
    }

    /**
     * Close the connections of revoked sessions, plus the account's sockets
     * that name no session or joined no session room. Cluster-wide:
     * `disconnectSockets` publishes through the adapter, so a revoke handled on
     * one node reaches sockets terminated on another. Without a list of
     * sessions, every connection on the account goes.
     */
    async #evictSessionSockets(
        userId: number,
        sessionUids: unknown,
    ): Promise<void> {
        const io = this.#io;
        if (!io || !userId) return;
        if (!Array.isArray(sessionUids)) {
            await io.in(accountSocketRoom(userId)).disconnectSockets(true);
            return;
        }
        await Promise.all([
            io
                .in([
                    sessionlessSocketRoom(userId),
                    ...sessionUids
                        .filter((uid): uid is string => typeof uid === 'string')
                        .map(sessionSocketRoom),
                ])
                .disconnectSockets(true),
            io
                .in(accountSocketRoom(userId))
                .except(sessionScopedSocketRoom(userId))
                .disconnectSockets(true),
        ]);
    }

    /** Close one revoked token's connections; the account's others stay up. */
    async #evictAccessTokenSockets(tokenUid: string): Promise<void> {
        const io = this.#io;
        if (!io || !tokenUid) return;
        await io.in(accessTokenSocketRoom(tokenUid)).disconnectSockets(true);
    }

    async #allowSocketEvent(userId: number, event: string): Promise<boolean> {
        return checkRateLimit(
            `socket:${event}:${userId}`,
            SocketService.SOCKET_EVENT_LIMIT,
            SocketService.SOCKET_EVENT_WINDOW_MS,
        );
    }

    #installConnectionHandler(): void {
        if (!this.#io) return;

        this.#io.on('connection', (socket: AuthenticatedSocket) => {
            // socket.io keeps a socket's waiting acks in this map, private in
            // its types; the adapter writes to it on every node.
            (socket as unknown as { acks: unknown }).acks = new BoundedTtlMap({
                maxEntries: SocketService.MAX_PENDING_ACKS,
                ttlMs: SocketService.PENDING_ACK_TTL_MS,
            });

            const actor = socket.actor;
            // The id is what both limits below bucket on, so a user without
            // one has nothing to key against.
            if (!actor || actor.user?.id === undefined) return;
            const userId = actor.user.id;
            const userRoom = String(userId);

            // Hold slots for the life of the connection. Released on
            // `disconnect`, which socket.io fires for clean closes, transport
            // errors, and server-side disconnects alike — so an abandoned
            // connection gives its slots back the same way a closed one does.
            void this.#admitConnection(socket, actor, userId);

            // Subscription verbs and the disconnect reaping that goes with
            // them. Off unless events are enabled, in which case the verbs
            // answer with `events_disabled` rather than going unanswered.
            this.services.events.attachSocket(socket, actor);
            this.services.notification.attachSocket(socket, actor);

            // Everything below is the desktop session's own traffic: two verbs
            // that reach the user's other tabs, and a connect announcement
            // whose listeners read it as "the UI is up". An app connection is
            // none of those things.
            if (isAppActor(actor)) return;

            // Peer-echo: one tab notifies others that trash is empty. Only a
            // boolean is relayed, in a fresh object.
            socket.on('trash.is_empty', (msg: unknown) => {
                const isEmpty = (msg as { is_empty?: unknown } | null)
                    ?.is_empty;
                if (typeof isEmpty !== 'boolean') return;
                void this.#allowSocketEvent(userId, 'trash.is_empty').then(
                    (ok) => {
                        if (!ok) return;
                        socket.broadcast
                            .to(userRoom)
                            .emit('trash.is_empty', { is_empty: isEmpty });
                    },
                );
            });

            // Legacy probe some frontends use to signal "the UI is
            // really up, not just a health-check connection". Extensions
            // sometimes listen for the follow-up event.
            socket.on('puter_is_actually_open', () => {
                void this.#allowSocketEvent(
                    userId,
                    'puter_is_actually_open',
                ).then((ok) => {
                    if (!ok) return;
                    this.clients.event.emit(
                        'web.socket.user-connected',
                        {
                            socket,
                            user: actor.user,
                        },
                        {},
                    );
                });
            });

            // Fire-and-forget connect event.
            this.clients.event.emit(
                'web.socket.connected',
                {
                    socket,
                    user: actor.user,
                },
                {},
            );
        });
    }

    // -- Event bus → socket fan-out ----------------------------------

    #subscribeEventBus(): void {
        // One wildcard subscriber covers every `outer.gui.*` mutation +
        // notification (item.added/updated/removed/moved/pending,
        // cache.updated, submission.done, …). EventClient walks the
        // dot-prefix tree at emit time so we get them all.
        this.clients.event.on('outer.gui.*', (key: string, data: unknown) => {
            this.#handleOuterGui(key, data as OuterGuiPayload).catch(
                (err: unknown) => {
                    console.error('[socket] outer.gui handler error', err);
                },
            );
        });

        // Upload progress — each tracker fires `.subscribe()` callbacks as
        // bytes flow.
        this.clients.event.on(
            'fs.storage.upload-progress',
            (_key: string, data: unknown) => {
                this.#handleUploadProgress(data as UploadProgressPayload);
            },
        );

        // Fires on this node and carries to peer clusters; the adapter
        // reaches the rest of this one.
        this.clients.event.on(
            'outer.auth.sessions.revoked',
            (_key: string, data: unknown) => {
                const { user_id, session_uids } = data as {
                    user_id: number;
                    session_uids?: unknown;
                };
                this.#evictSessionSockets(user_id, session_uids).catch(
                    (err: unknown) => {
                        console.error('[socket] session eviction failed', err);
                    },
                );
            },
        );

        this.clients.event.on(
            'outer.pubsub.team.limitsChanged',
            async (_key: string, data: { userIds: number[] }) => {
                try {
                    await this.#sweepSockets(new Set(data.userIds));
                } catch (err) {
                    console.error('[socket] team limits recheck failed', err);
                }
            },
        );

        this.clients.event.on(
            'outer.auth.access-token.revoked',
            (_key: string, data: unknown) => {
                const tokenUid = (data as { token_uid?: unknown } | null)
                    ?.token_uid;
                if (typeof tokenUid !== 'string') return;
                this.#evictAccessTokenSockets(tokenUid).catch(
                    (err: unknown) => {
                        console.error('[socket] token eviction failed', err);
                    },
                );
            },
        );
    }

    async #handleOuterGui(key: string, data: OuterGuiPayload): Promise<void> {
        const userIds = data.user_id_list ?? [];
        if (userIds.length === 0) return;

        // Event bus names are `outer.gui.item.removed` etc.; the wire
        // name the client listens for is `item.removed` etc.
        const wireName = key.startsWith('outer.gui.')
            ? key.slice('outer.gui.'.length)
            : key;
        // Only item-mutation events should bump the cache-invalidation
        // timestamp — `cache.updated` is itself a notification ABOUT the
        // timestamp, re-bumping on it is wasted work.
        const isMutation = key.startsWith(ITEM_MUTATION_PREFIX);

        const fanout = userIds.map(async (userId) => {
            await this.send({ room: userId }, wireName, data.response);
            // Post-send hook: listeners (e.g. NotificationService marking notif
            // delivery) can react after each per-user fan-out.
            this.clients.event.emit(
                `sent-to-user.${wireName}`,
                {
                    user_id: userId as number,
                    response: data.response,
                },
                {},
            );
            if (isMutation) {
                const timestamp = Date.now();
                await this.#bumpLastChange(userId, timestamp);
                // Push `cache.updated` as a wire event so connected tabs
                // invalidate their FS cache immediately (originator filters
                // by `original_client_socket_id` to avoid self-refetch).
                // Without this, other tabs only learn about the change on
                // their next poll of /cache/last-change-timestamp.
                const originalSocketId = (
                    data.response as
                        | { original_client_socket_id?: string }
                        | undefined
                )?.original_client_socket_id;
                await this.send({ room: userId }, 'cache.updated', {
                    timestamp,
                    original_client_socket_id: originalSocketId,
                });
            }
        });
        await Promise.all(fanout);
    }

    #handleUploadProgress(data: UploadProgressPayload): void {
        const meta = data.meta ?? {};
        const userId = (meta.user_id ?? meta.userId) as
            | number
            | string
            | undefined;
        if (!userId) {
            console.warn('[socket] upload-progress missing user_id', { meta });
            return;
        }
        const wireName = meta.call_it_download
            ? 'download.progress'
            : 'upload.progress';
        const tracker = data.upload_tracker;
        if (!tracker.subscribe) return;

        // The delta that first reaches a known total flushes at once so
        // completion isn't held back; everything else waits for the window.
        let pendingDelta = 0;
        let flushTimer: ReturnType<typeof setTimeout> | null = null;
        let reachedTotal = false;

        const flush = () => {
            if (flushTimer) clearTimeout(flushTimer);
            flushTimer = null;
            if (pendingDelta === 0) return;
            const delta = pendingDelta;
            pendingDelta = 0;
            void this.send({ room: userId }, wireName, {
                ...meta,
                total: tracker.total,
                loaded: tracker.progress,
                loaded_diff: delta,
            });
        };

        tracker.subscribe((delta) => {
            pendingDelta += delta;
            if (
                !reachedTotal &&
                tracker.total > 0 &&
                tracker.progress >= tracker.total
            ) {
                reachedTotal = true;
                flush();
                return;
            }
            if (!flushTimer) {
                flushTimer = setTimeout(flush, UPLOAD_PROGRESS_FLUSH_MS);
                flushTimer.unref?.();
            }
        });
    }

    async #bumpLastChange(
        userId: number | string,
        timestamp: number,
    ): Promise<void> {
        try {
            await this.clients.redis.set(
                `${LAST_CHANGE_KEY_PREFIX}${userId}`,
                String(timestamp),
                'EX',
                LAST_CHANGE_TTL_SECONDS,
            );
        } catch (err) {
            // Redis write failures shouldn't break the socket send —
            // worst case is a stale puter-js cache on another tab.
            console.warn('[socket] failed to bump last-change timestamp', err);
        }
    }
}
