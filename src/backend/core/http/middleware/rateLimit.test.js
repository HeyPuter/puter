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

import RedisMock from 'ioredis-mock';
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import { EventEmitter } from 'node:events';
import { isSendingUndo } from '../../../clients/redis/commandTimeout.ts';
import { Context, runWithContext } from '../../context.js';
import { isHttpError } from '../HttpError.js';
import {
    WORKER_VISITOR_HEADER,
    WORKER_VISITOR_USER_HEADER,
    signWorkerVisitor,
    signWorkerVisitorUser,
} from '../workerVisitor.ts';
import { setupTestServer } from '../../../testUtil.ts';
import {
    CONCURRENT_SLOT_TTL_MS,
    acquireConcurrent,
    acquireDriverConcurrent,
    checkDriverRateLimit,
    checkRateLimit,
    claimCountedRateLimit,
    claimRateLimit,
    concurrencyGate,
    driverRateRefusedRecently,
    consumeRouteRateLimit,
    configureRateLimit,
    listConfiguredRateLimitBackends,
    peekRateLimit,
    peekRouteRateLimit,
    rateLimitGate,
    reserveRateLimit,
    sweepMemoryWindows,
} from './rateLimit.js';

// The rate-limit module is configured once at boot in production. In tests
// we reconfigure between backend suites; each suite calls
// `configureRateLimit(...)` in beforeAll. After each suite finishes we
// reset to the default (`memory`).

afterEach(() => {
    configureRateLimit(); // back to memory; isolates tests
});

// ── Memory backend ──────────────────────────────────────────────────

describe('rateLimitGate — memory backend (default)', () => {
    beforeEach(() => {
        configureRateLimit();
    });

    const runGate = async (opts, req) => {
        const next = vi.fn();
        await rateLimitGate(opts)(req, {}, next);
        expect(next).toHaveBeenCalledTimes(1);
        return next.mock.calls[0][0];
    };

    const makeReq = (init = {}) => ({
        ip: init.ip ?? '1.2.3.4',
        headers: init.headers ?? {},
        actor: init.actor,
        route: init.route,
        socket: init.socket ?? { remoteAddress: '1.2.3.4' },
        deviceFingerprint: init.deviceFingerprint,
    });

    it('admits up to `limit` hits and rejects the next one with 429', async () => {
        // Pin the route key so this test doesn't share state with others.
        const opts = { limit: 3, window: 60_000, scope: 'mem-basic' };
        for (let i = 0; i < 3; i++) {
            const arg = await runGate(opts, makeReq());
            expect(arg).toBeUndefined();
        }
        const rejected = await runGate(opts, makeReq());
        expect(isHttpError(rejected)).toBe(true);
        expect(rejected.statusCode).toBe(429);
        expect(rejected.legacyCode).toBe('too_many_requests');
    });

    it("'user' strategy separates one user's apps and workers", async () => {
        const opts = {
            limit: 1,
            window: 60_000,
            key: 'user',
            scope: 'mem-user-app',
        };
        const user = { id: 7 };
        const reqs = [
            makeReq({ actor: { user, effectiveApp: null } }),
            makeReq({
                actor: {
                    user,
                    app: { uid: 'app-1' },
                    effectiveApp: { uid: 'app-1' },
                },
            }),
            makeReq({
                actor: {
                    user,
                    app: { uid: 'app-1' },
                    effectiveApp: { uid: 'app-1' },
                    session: { uid: 'w-1', kind: 'worker' },
                },
            }),
        ];
        for (const req of reqs)
            expect(await runGate(opts, req)).toBeUndefined();
        for (const req of reqs)
            expect(isHttpError(await runGate(opts, req))).toBe(true);
    });

    it("'user' strategy buckets by actor.user.id (different users don't crowd)", async () => {
        const opts = {
            limit: 1,
            window: 60_000,
            key: 'user',
            scope: 'mem-user',
        };
        // user-A: first request OK, second rate-limited.
        expect(
            await runGate(opts, makeReq({ actor: { user: { id: 100 } } })),
        ).toBeUndefined();
        const reA = await runGate(
            opts,
            makeReq({ actor: { user: { id: 100 } } }),
        );
        expect(isHttpError(reA)).toBe(true);
        // user-B: independent bucket — first request still OK.
        expect(
            await runGate(opts, makeReq({ actor: { user: { id: 200 } } })),
        ).toBeUndefined();
    });

    it("'ip' strategy buckets by req.ip — separate IPs are independent", async () => {
        const opts = { limit: 1, window: 60_000, key: 'ip', scope: 'mem-ip' };
        expect(await runGate(opts, makeReq({ ip: '1.1.1.1' }))).toBeUndefined();
        const reA = await runGate(opts, makeReq({ ip: '1.1.1.1' }));
        expect(isHttpError(reA)).toBe(true);
        expect(await runGate(opts, makeReq({ ip: '2.2.2.2' }))).toBeUndefined();
    });

    it("'fingerprint' (default) varies by IP + UA + accept-language + accept-encoding", async () => {
        // Same IP, different UAs → different buckets. This is why
        // fingerprint is the default for unauthenticated routes serving
        // shared-IP environments (offices, VPNs).
        const opts = { limit: 1, window: 60_000, scope: 'mem-fp' };
        const ip = '5.6.7.8';
        const a = await runGate(
            opts,
            makeReq({ ip, headers: { 'user-agent': 'browser-A' } }),
        );
        const b = await runGate(
            opts,
            makeReq({ ip, headers: { 'user-agent': 'browser-B' } }),
        );
        expect(a).toBeUndefined();
        expect(b).toBeUndefined();
        // Repeat with browser-A → should now be rate-limited.
        const re = await runGate(
            opts,
            makeReq({ ip, headers: { 'user-agent': 'browser-A' } }),
        );
        expect(isHttpError(re)).toBe(true);
    });

    it("'fingerprint' (default) gives each device behind one network its own bucket", async () => {
        // Same IP and identical headers (a NAT'd office of look-alike
        // machines) but distinct device fingerprints (stamped by the
        // fingerprint middleware) → independent buckets, so one device
        // hitting its limit doesn't block the whole network.
        const opts = { limit: 1, window: 60_000, scope: 'mem-fp-device' };
        const shared = {
            ip: '5.6.7.8',
            headers: { 'user-agent': 'shared-browser' },
        };
        expect(
            await runGate(
                opts,
                makeReq({ ...shared, deviceFingerprint: 'device-alice-01' }),
            ),
        ).toBeUndefined();
        expect(
            await runGate(
                opts,
                makeReq({ ...shared, deviceFingerprint: 'device-bob-02' }),
            ),
        ).toBeUndefined();
        // Same device again → its own bucket is full.
        const re = await runGate(
            opts,
            makeReq({ ...shared, deviceFingerprint: 'device-alice-01' }),
        );
        expect(isHttpError(re)).toBe(true);
    });

    it('device fingerprint stays anchored to the network — spoofing a value from another IP cannot drain its bucket', async () => {
        const opts = { limit: 1, window: 60_000, scope: 'mem-fp-anchor' };
        const fp = 'device-victim-01';
        // Victim exhausts their bucket from their own network.
        expect(
            await runGate(
                opts,
                makeReq({ ip: '10.0.0.1', deviceFingerprint: fp }),
            ),
        ).toBeUndefined();
        const re = await runGate(
            opts,
            makeReq({ ip: '10.0.0.1', deviceFingerprint: fp }),
        );
        expect(isHttpError(re)).toBe(true);
        // Attacker replays the same device fingerprint from elsewhere:
        // different network hash → different bucket, and the victim's
        // bucket is untouched.
        expect(
            await runGate(
                opts,
                makeReq({ ip: '99.99.99.99', deviceFingerprint: fp }),
            ),
        ).toBeUndefined();
    });

    // Stacked gates, mirroring the materializer's handling of a
    // `rateLimit: [...]` array (each entry is its own gate; a rejection
    // short-circuits the chain). This is the credential-endpoint pattern:
    // per-fingerprint budget for fairness on shared IPs, per-IP backstop
    // against header rotation.
    const runStack = async (stack, req) => {
        for (const opts of stack) {
            const err = await runGate(opts, req);
            if (err) return err;
        }
        return undefined;
    };

    it('stacked gates: per-IP backstop catches header rotation that escapes the fingerprint key', async () => {
        const stack = [
            { limit: 3, window: 60_000, scope: 'stack-fp' },
            { limit: 6, window: 60_000, key: 'ip', scope: 'stack-ip' },
        ];
        // Rotating the User-Agent mints a fresh fingerprint bucket every
        // request, so the fingerprint gate admits all of these — the IP
        // backstop must cap the total anyway.
        for (let i = 0; i < 6; i++) {
            const arg = await runStack(
                stack,
                makeReq({ headers: { 'user-agent': `rotated-ua-${i}` } }),
            );
            expect(arg).toBeUndefined();
        }
        const rejected = await runStack(
            stack,
            makeReq({ headers: { 'user-agent': 'rotated-ua-final' } }),
        );
        expect(isHttpError(rejected)).toBe(true);
        expect(rejected.statusCode).toBe(429);
    });

    it('stacked gates: clients sharing an IP each get their own fingerprint budget under the IP cap', async () => {
        const stack = [
            { limit: 2, window: 60_000, scope: 'stack2-fp' },
            { limit: 10, window: 60_000, key: 'ip', scope: 'stack2-ip' },
        ];
        // Two clients (distinct UAs) behind one NAT IP: each gets the
        // full per-fingerprint budget, and each is cut off by its own
        // fingerprint bucket — not starved by the other's traffic.
        for (const ua of ['alice-browser', 'bob-browser']) {
            for (let i = 0; i < 2; i++) {
                expect(
                    await runStack(
                        stack,
                        makeReq({ headers: { 'user-agent': ua } }),
                    ),
                ).toBeUndefined();
            }
            const rejected = await runStack(
                stack,
                makeReq({ headers: { 'user-agent': ua } }),
            );
            expect(isHttpError(rejected)).toBe(true);
        }
    });

    it("falls back to fingerprint when 'user' strategy is selected but no actor present", async () => {
        // The fallback prevents anonymous traffic from sharing a single
        // bucket (which would invite trivial DoS via global rate-limit).
        const opts = {
            limit: 1,
            window: 60_000,
            key: 'user',
            scope: 'mem-user-fallback',
        };
        expect(await runGate(opts, makeReq({ ip: '9.9.9.9' }))).toBeUndefined();
        // Same fingerprint → rate-limited.
        const re = await runGate(opts, makeReq({ ip: '9.9.9.9' }));
        expect(isHttpError(re)).toBe(true);
        // Different fingerprint → fresh.
        expect(await runGate(opts, makeReq({ ip: '8.8.8.8' }))).toBeUndefined();
    });

    it('accepts a custom function as the key strategy', async () => {
        const opts = {
            limit: 1,
            window: 60_000,
            key: (req) => `custom-${req.headers['x-tenant']}`,
            scope: 'mem-custom',
        };
        expect(
            await runGate(opts, makeReq({ headers: { 'x-tenant': 'acme' } })),
        ).toBeUndefined();
        const re = await runGate(
            opts,
            makeReq({ headers: { 'x-tenant': 'acme' } }),
        );
        expect(isHttpError(re)).toBe(true);
        expect(
            await runGate(opts, makeReq({ headers: { 'x-tenant': 'other' } })),
        ).toBeUndefined();
    });

    it('sliding window: a hit that fell out of the window frees a slot', async () => {
        // Use a tiny window so we can wait it out without slow tests.
        const opts = { limit: 1, window: 30, scope: 'mem-sliding' };
        const req = makeReq();
        expect(await runGate(opts, req)).toBeUndefined();
        expect(isHttpError(await runGate(opts, req))).toBe(true);
        // Wait until the first hit ages out of the 30ms window.
        await new Promise((r) => setTimeout(r, 50));
        // Slot reopens.
        expect(await runGate(opts, req)).toBeUndefined();
    });

    it('uses req.route.path as scope when no explicit scope is given', async () => {
        // Same key strategy + same route path = same bucket;
        // different route paths = independent buckets.
        const optsA = {
            limit: 1,
            window: 60_000,
            key: 'ip',
        };
        const reqA = makeReq({ route: { path: '/route-a' } });
        const reqB = makeReq({ route: { path: '/route-b' } });
        expect(await runGate(optsA, reqA)).toBeUndefined();
        expect(isHttpError(await runGate(optsA, reqA))).toBe(true);
        // Different route → independent bucket.
        expect(await runGate(optsA, reqB)).toBeUndefined();
    });
});

// ── rateLimit: bySubscription overrides ─────────────────────────────

describe('rateLimitGate — bySubscription overrides', () => {
    // Same metering stub pattern as the concurrency tests below.
    const makeMetering = (policiesByUuid) => ({
        getActorSubscription: async (actor) => {
            const id = policiesByUuid[actor.user.uuid];
            if (!id) throw new Error('no policy');
            return { id };
        },
    });

    afterEach(() => configureRateLimit()); // reset metering wiring

    const runGate = async (opts, req) => {
        const next = vi.fn();
        await rateLimitGate(opts)(req, {}, next);
        return next.mock.calls[0][0];
    };

    it("applies the per-subscription limit when the actor's plan matches", async () => {
        configureRateLimit({
            metering: makeMetering({ free: 'user_free', paid: 'unlimited' }),
        });
        const opts = {
            limit: 5,
            window: 60_000,
            bySubscription: { user_free: 1, unlimited: 100 },
            key: 'user',
            scope: 'rl-sub',
        };
        const freeReq = () => ({
            actor: { user: { id: 1, uuid: 'free' } },
            headers: {},
        });
        expect(await runGate(opts, freeReq())).toBeUndefined();
        // Free tier limit of 1 is exhausted.
        expect(isHttpError(await runGate(opts, freeReq()))).toBe(true);

        // Paid actor on the SAME route hits its own bucket and admits.
        const paidReq = {
            actor: { user: { id: 2, uuid: 'paid' } },
            headers: {},
        };
        expect(await runGate(opts, paidReq)).toBeUndefined();
    });

    it('holds a free plan the spec never named to the free cap', async () => {
        // A team seat resolves to `org_seat_free`; no driver enumerates it, and
        // falling through to `limit` would outrank an ordinary free account.
        configureRateLimit({
            metering: {
                getActorSubscription: async () => ({ id: 'org_seat_free' }),
            },
        });
        const opts = {
            limit: 100,
            window: 60_000,
            bySubscription: { user_free: 1 },
            key: 'user',
            scope: 'rl-sub-orgseat',
        };
        const req = () => ({
            actor: { user: { id: 7, uuid: 'seat' } },
            headers: {},
        });
        expect(await runGate(opts, req())).toBeUndefined();
        expect(isHttpError(await runGate(opts, req()))).toBe(true);
    });

    it('still gives a paid plan the base when it names no cap of its own', async () => {
        configureRateLimit({
            metering: {
                getActorSubscription: async () => ({ id: 'some-paid-tier' }),
            },
        });
        const opts = {
            limit: 2,
            window: 60_000,
            bySubscription: { user_free: 1 },
            key: 'user',
            scope: 'rl-sub-paid-unlisted',
        };
        const req = () => ({
            actor: { user: { id: 8, uuid: 'paid2' } },
            headers: {},
        });
        expect(await runGate(opts, req())).toBeUndefined();
        expect(await runGate(opts, req())).toBeUndefined();
        expect(isHttpError(await runGate(opts, req()))).toBe(true);
    });

    it('falls back to the base `limit` when metering throws', async () => {
        configureRateLimit({
            metering: {
                getActorSubscription: async () => {
                    throw new Error('boom');
                },
            },
        });
        // bySubscription would 0 everyone out if it applied — base wins.
        const opts = {
            limit: 2,
            window: 60_000,
            bySubscription: { user_free: 0 },
            key: 'user',
            scope: 'rl-sub-fail',
        };
        const req = { actor: { user: { id: 1, uuid: 'free' } }, headers: {} };
        expect(await runGate(opts, req)).toBeUndefined();
        expect(await runGate(opts, req)).toBeUndefined();
    });

    it('does not consult metering when there is no actor (skips the lookup)', async () => {
        const meteringSpy = vi.fn();
        configureRateLimit({
            metering: { getActorSubscription: meteringSpy },
        });
        const opts = {
            limit: 1,
            window: 60_000,
            bySubscription: { user_free: 99 },
            key: 'ip',
            scope: 'rl-sub-anon',
        };
        const anonReq = { ip: '4.4.4.4', headers: {}, socket: {} };
        expect(await runGate(opts, anonReq)).toBeUndefined();
        expect(meteringSpy).not.toHaveBeenCalled();
    });
});

// -- workerScale: a worker session gets double the limit --

describe('workerScale', () => {
    const PLANS = { free: 'user_free', paid: 'pro' };
    beforeEach(() =>
        configureRateLimit({
            metering: {
                getActorSubscription: async (actor) => ({
                    id: PLANS[actor.user.uuid],
                }),
            },
        }),
    );
    afterEach(() => configureRateLimit());

    let nextId = 1000;
    /** A fresh deployer on `plan`, so every case counts from an empty bucket. */
    const actorOn = (plan, { worker = true, app = true } = {}) => ({
        user: { id: nextId++, uuid: plan },
        ...(app ? { effectiveApp: { uid: 'app-1' } } : {}),
        session: worker
            ? { kind: 'worker', uid: `w-${nextId}` }
            : { kind: 'web' },
    });

    /** How many hits the gate admits for one actor before it refuses. */
    const admitted = async (opts, actor) => {
        const gate = rateLimitGate(opts);
        for (let n = 0; n < 50; n++) {
            const next = vi.fn();
            await gate({ actor, headers: {} }, {}, next);
            const err = next.mock.calls[0][0];
            if (!err) continue;
            expect(err.statusCode).toBe(429);
            return n;
        }
        throw new Error('the gate never refused');
    };

    const spec = (scope, extra = {}) => ({
        limit: 3,
        window: 60_000,
        key: 'user',
        scope,
        workerScale: true,
        ...extra,
    });

    it('doubles the limit on every plan', async () => {
        const opts = spec('ws-plans');
        expect(await admitted(opts, actorOn('paid'))).toBe(6);
        expect(await admitted(opts, actorOn('free'))).toBe(6);
    });

    it('doubles the per-plan limit, not the base', async () => {
        const opts = spec('ws-override', { bySubscription: { user_free: 2 } });
        expect(await admitted(opts, actorOn('free'))).toBe(4);
        expect(await admitted(opts, actorOn('paid'))).toBe(6);
    });

    it('doubles the limit for a worker bound to no app', async () => {
        const opts = spec('ws-appless');
        expect(await admitted(opts, actorOn('paid', { app: false }))).toBe(6);
    });

    it('doubles the limit when no metering service is configured', async () => {
        configureRateLimit();
        const opts = spec('ws-nometering');
        expect(await admitted(opts, actorOn('paid'))).toBe(6);
    });

    it('leaves the token an events handler runs with at the plain limit', async () => {
        const opts = spec('ws-handler');
        const handler = { ...actorOn('paid'), handlerDepth: 1 };
        expect(await admitted(opts, handler)).toBe(3);
    });

    it('counts a worker apart from its app', async () => {
        const opts = spec('ws-detached');
        const worker = actorOn('paid');
        const app = { ...worker, session: { kind: 'app' } };
        expect(await admitted(opts, worker)).toBe(6);
        expect(await admitted(opts, app)).toBe(3);
    });

    it('leaves a caller that is not a worker at the plain limit', async () => {
        const opts = spec('ws-user');
        expect(await admitted(opts, actorOn('paid', { worker: false }))).toBe(
            3,
        );
    });

    it('leaves a limit that did not opt in at the plain limit', async () => {
        const opts = spec('ws-optout', { workerScale: false });
        expect(await admitted(opts, actorOn('paid'))).toBe(3);
    });

    it('applies to a driver method limit', async () => {
        const req = { actor: actorOn('free') };
        const opts = { limit: 1, window: 60_000, workerScale: true };
        expect(await checkDriverRateLimit(req, 'ws', 'm', opts)).toBe(true);
        expect(await checkDriverRateLimit(req, 'ws', 'm', opts)).toBe(true);
        expect(await checkDriverRateLimit(req, 'ws', 'm', opts)).toBe(false);
    });

    it('applies to a concurrency limit', async () => {
        const req = { actor: actorOn('free') };
        const opts = { limit: 1, workerScale: true };
        const held = [
            await acquireDriverConcurrent(req, 'ws', 'c', opts),
            await acquireDriverConcurrent(req, 'ws', 'c', opts),
            await acquireDriverConcurrent(req, 'ws', 'c', opts),
        ];
        expect(held.map((slot) => slot.ok)).toEqual([true, true, false]);
        await Promise.all(held.map((slot) => slot.release()));
    });
});

// -- A worker's calls for a visitor: own bucket, then the worker's cap --

describe('worker visitors', () => {
    const SECRET = 'visitor-secret';
    beforeEach(() => configureRateLimit({ workerVisitorSecret: SECRET }));
    afterEach(() => configureRateLimit());

    let nextId = 5000;
    const worker = () => ({
        user: { id: nextId++, uuid: `u-${nextId}` },
        effectiveApp: { uid: 'app-1' },
        session: { kind: 'worker', uid: `w-${nextId}` },
    });
    const inAnHour = () => Math.floor(Date.now() / 1000) + 3600;
    const header = (
        visitor,
        { secret = SECRET, expiresAt = inAnHour() } = {},
    ) => ({
        [WORKER_VISITOR_HEADER]: signWorkerVisitor(secret, visitor, expiresAt),
    });
    const visitor = (n) => `visitor-${String(n).padStart(4, '0')}`;

    /** How many of `tries` hits the gate admits. */
    const admitted = async (opts, actor, headers, tries = 10) => {
        const gate = rateLimitGate(opts);
        let n = 0;
        for (let i = 0; i < tries; i++) {
            const next = vi.fn();
            await gate({ actor, headers }, {}, next);
            const err = next.mock.calls[0][0];
            if (err) expect(err.statusCode).toBe(429);
            else n++;
        }
        return n;
    };

    const spec = (scope, extra = {}) => ({
        limit: 3,
        window: 60_000,
        key: 'user',
        scope,
        workerScale: true,
        ...extra,
    });

    it('gives each visitor the plain limit in a bucket of its own', async () => {
        const opts = spec('wv-own');
        const actor = worker();
        expect(await admitted(opts, actor, header(visitor(1)))).toBe(3);
        expect(await admitted(opts, actor, header(visitor(2)))).toBe(3);
    });

    it('stops all visitors together at 20 times the limit', async () => {
        const opts = spec('wv-cap', { limit: 1 });
        const actor = worker();
        let total = 0;
        for (let n = 0; n < 25; n++) {
            total += await admitted(opts, actor, header(visitor(n)), 1);
        }
        expect(total).toBe(20);
    });

    it('does not spend the cap on a visitor over its own limit', async () => {
        const opts = spec('wv-fair', { limit: 1 });
        const actor = worker();
        expect(await admitted(opts, actor, header(visitor(0)), 30)).toBe(1);
        let others = 0;
        for (let n = 1; n < 20; n++) {
            others += await admitted(opts, actor, header(visitor(n)), 1);
        }
        expect(others).toBe(19);
    });

    it('keeps calls without a visitor in the doubled worker bucket, apart from visitors', async () => {
        const opts = spec('wv-apart');
        const actor = worker();
        expect(await admitted(opts, actor, header(visitor(1)))).toBe(3);
        expect(await admitted(opts, actor, {})).toBe(6);
    });

    it.each([
        [
            'signed with another secret',
            () => header(visitor(1), { secret: 'x' }),
        ],
        ['expired', () => header(visitor(1), { expiresAt: 1 })],
        ['unsigned', () => ({ [WORKER_VISITOR_HEADER]: visitor(1) })],
    ])('treats a header that is %s as no visitor', async (_name, headers) => {
        const opts = spec(`wv-bad-${_name}`);
        const actor = worker();
        expect(await admitted(opts, actor, headers())).toBe(6);
        expect(await admitted(opts, actor, {})).toBe(0);
    });

    it('ignores the header when no secret is configured', async () => {
        configureRateLimit();
        const opts = spec('wv-nosecret');
        const actor = worker();
        expect(await admitted(opts, actor, header(visitor(1)))).toBe(6);
        expect(await admitted(opts, actor, header(visitor(2)))).toBe(0);
    });

    it('ignores the header for a caller that is not a worker', async () => {
        const opts = spec('wv-user');
        const actor = { ...worker(), session: { kind: 'web' } };
        expect(await admitted(opts, actor, header(visitor(1)))).toBe(3);
        expect(await admitted(opts, actor, header(visitor(2)))).toBe(0);
    });

    it('ignores the header on a limit that did not opt in', async () => {
        const opts = spec('wv-optout', { workerScale: false });
        const actor = worker();
        expect(await admitted(opts, actor, header(visitor(1)))).toBe(3);
        expect(await admitted(opts, actor, header(visitor(2)))).toBe(0);
    });

    it('peeks both the visitor bucket and the cap', async () => {
        const opts = spec('wv-peek', { limit: 1 });
        const actor = worker();
        const req = { actor, headers: header(visitor(1)) };
        expect(await peekRouteRateLimit(req, opts)).toBe(true);
        expect(await consumeRouteRateLimit(req, opts)).toBe(true);
        expect(await peekRouteRateLimit(req, opts)).toBe(false);
        const other = { actor, headers: header(visitor(2)) };
        expect(await peekRouteRateLimit(other, opts)).toBe(true);
    });

    it('peeks a full cap as full for a visitor with room of its own', async () => {
        const opts = spec('wv-peek-cap', { limit: 1 });
        const actor = worker();
        for (let n = 0; n < 20; n++) {
            expect(await admitted(opts, actor, header(visitor(n)), 1)).toBe(1);
        }
        const fresh = { actor, headers: header(visitor(99)) };
        expect(await peekRouteRateLimit(fresh, opts)).toBe(false);
    });

    it('gives a visitor its hit back when the cap refuses the call', async () => {
        vi.useFakeTimers();
        try {
            const opts = spec('wv-refund', { limit: 1 });
            const actor = worker();
            for (let n = 0; n < 20; n++) {
                await admitted(opts, actor, header(visitor(n)), 1);
            }
            vi.advanceTimersByTime(30_000);
            expect(await admitted(opts, actor, header(visitor(99)), 3)).toBe(0);
            // The cap's window has passed; the visitor's refused hits, made
            // 31 s ago, would still fill its own bucket had they been kept.
            vi.advanceTimersByTime(31_000);
            expect(await admitted(opts, actor, header(visitor(99)), 1)).toBe(1);
        } finally {
            vi.useRealTimers();
        }
    });

    describe('signed-in visitors', () => {
        // The stand-in for authentication: `ok.<user>.<n>` is a token of
        // `<user>`; anything else authenticates as nobody (a forged token, or
        // an account that isn't counted on its own, such as a temporary one).
        const resolve = vi.fn(async (token) => {
            const [kind, user] = token.split('.');
            return kind === 'ok' ? { uuid: user, credentialIds: [] } : null;
        });
        let nextToken = 0;
        const tokenOf = (user, kind = 'ok') => `${kind}.${user}.${nextToken++}`;
        const signedIn = (n, token, { secret = SECRET } = {}) => ({
            ...header(visitor(n)),
            [WORKER_VISITOR_USER_HEADER]: signWorkerVisitorUser(
                secret,
                visitor(n),
                inAnHour(),
                token,
            ),
        });
        let nextUser = 0;
        const freshUser = () => `user-${nextUser++}`;

        beforeEach(() => {
            resolve.mockClear();
            configureRateLimit({
                workerVisitorSecret: SECRET,
                workerVisitorUser: resolve,
            });
        });

        it('gives two users at one address a budget each, apart from the address', async () => {
            const opts = spec('wu-own');
            const actor = worker();
            const [a, b] = [tokenOf(freshUser()), tokenOf(freshUser())];
            expect(await admitted(opts, actor, signedIn(1, a))).toBe(3);
            expect(await admitted(opts, actor, signedIn(1, b))).toBe(3);
            expect(await admitted(opts, actor, header(visitor(1)))).toBe(3);
        });

        it('counts one user once, whatever the token or address', async () => {
            const opts = spec('wu-one');
            const actor = worker();
            const user = freshUser();
            expect(
                await admitted(opts, actor, signedIn(1, tokenOf(user)), 2),
            ).toBe(2);
            expect(
                await admitted(opts, actor, signedIn(2, tokenOf(user))),
            ).toBe(1);
            expect(
                await admitted(opts, actor, signedIn(3, tokenOf(user))),
            ).toBe(0);
        });

        it.each([
            ['does not authenticate', (n) => signedIn(n, tokenOf('x', 'bad'))],
            [
                'was not signed with the secret',
                (n) => signedIn(n, tokenOf(freshUser()), { secret: 'x' }),
            ],
        ])(
            'keeps a token that %s in the address bucket',
            async (_name, headers) => {
                const opts = spec(`wu-forged-${nextToken}`);
                const actor = worker();
                let total = 0;
                // A new token on every call mints no bucket.
                for (let i = 0; i < 10; i++) {
                    total += await admitted(opts, actor, headers(1), 1);
                }
                expect(total).toBe(3);
                expect(await admitted(opts, actor, header(visitor(1)))).toBe(0);
            },
        );

        it('counts every visitor by address without a resolver', async () => {
            configureRateLimit({ workerVisitorSecret: SECRET });
            const opts = spec('wu-off');
            const actor = worker();
            const headers = () => signedIn(1, tokenOf(freshUser()));
            expect(await admitted(opts, actor, headers(), 2)).toBe(2);
            expect(await admitted(opts, actor, headers())).toBe(1);
        });

        it('stops the users at one address together at 8 times the limit', async () => {
            const opts = spec('wu-address', { limit: 1 });
            const actor = worker();
            let total = 0;
            for (let i = 0; i < 12; i++) {
                total += await admitted(
                    opts,
                    actor,
                    signedIn(1, tokenOf(freshUser())),
                    1,
                );
            }
            expect(total).toBe(8);
            // Another address, and this one's signed-out visitors, have room.
            expect(
                await admitted(
                    opts,
                    actor,
                    signedIn(2, tokenOf(freshUser())),
                    1,
                ),
            ).toBe(1);
            expect(await admitted(opts, actor, header(visitor(1)), 1)).toBe(1);
        });

        it('does not spend the address or the cap on a user over their limit', async () => {
            const opts = spec('wu-fair', { limit: 1 });
            const actor = worker();
            const user = freshUser();
            expect(
                await admitted(opts, actor, signedIn(1, tokenOf(user)), 30),
            ).toBe(1);
            let others = 0;
            for (let i = 0; i < 7; i++) {
                others += await admitted(
                    opts,
                    actor,
                    signedIn(1, tokenOf(freshUser())),
                    1,
                );
            }
            expect(others).toBe(7);
        });

        it('stops users at the cap for all visitors', async () => {
            const opts = spec('wu-cap', { limit: 1 });
            const actor = worker();
            let total = 0;
            for (let n = 0; n < 25; n++) {
                total += await admitted(
                    opts,
                    actor,
                    signedIn(n, tokenOf(freshUser())),
                    1,
                );
            }
            expect(total).toBe(20);
            const fresh = {
                actor,
                headers: signedIn(99, tokenOf(freshUser())),
            };
            expect(await peekRouteRateLimit(fresh, opts)).toBe(false);
        });

        it('gives a user their hit back when the address refuses the call', async () => {
            vi.useFakeTimers();
            try {
                const opts = spec('wu-refund', { limit: 1, window: 1000 });
                const actor = worker();
                for (let i = 0; i < 8; i++) {
                    await admitted(
                        opts,
                        actor,
                        signedIn(1, tokenOf(freshUser())),
                        1,
                    );
                }
                const user = freshUser();
                vi.advanceTimersByTime(600);
                expect(
                    await admitted(opts, actor, signedIn(1, tokenOf(user)), 3),
                ).toBe(0);
                // The address's window has passed; the user's refused hits,
                // made 500 ms ago, would still fill their bucket.
                vi.advanceTimersByTime(500);
                expect(
                    await admitted(opts, actor, signedIn(1, tokenOf(user)), 1),
                ).toBe(1);
            } finally {
                vi.useRealTimers();
            }
        });

        it('holds a slot per user, and 8 for the users at one address', async () => {
            const actor = worker();
            const opts = { limit: 1, workerScale: true };
            const hold = (n, token) =>
                acquireDriverConcurrent(
                    { actor, headers: signedIn(n, token) },
                    'wu',
                    'c',
                    opts,
                );
            const user = freshUser();
            const first = await hold(1, tokenOf(user));
            expect(first.ok).toBe(true);
            expect((await hold(2, tokenOf(user))).ok).toBe(false);
            const held = [first];
            for (let i = 0; i < 7; i++) {
                held.push(await hold(1, tokenOf(freshUser())));
            }
            expect(held.every((slot) => slot.ok)).toBe(true);
            const ninth = freshUser();
            expect((await hold(1, tokenOf(ninth))).ok).toBe(false);
            // The refused call left the user's own slot free.
            await held[1].release();
            const again = await hold(1, tokenOf(ninth));
            expect(again.ok).toBe(true);
            await Promise.all([...held, again].map((slot) => slot.release()));
        });
    });

    describe('when one bucket cannot be reached', () => {
        const OWN = 'visitor:';
        const CAP = 'visitors:';
        let down;
        let logged;
        let redis;

        /** A redis whose reads and writes fail on keys containing `down.at`. */
        const wire = () => {
            redis = new RedisMock();
            const multi = redis.multi.bind(redis);
            redis.multi = () => {
                const chain = multi();
                const first = chain.zremrangebyscore.bind(chain);
                chain.zremrangebyscore = (key, ...rest) => {
                    if (down.at && key.includes(down.at)) {
                        chain.exec = async () => {
                            throw new Error('redis down');
                        };
                    }
                    return first(key, ...rest);
                };
                return chain;
            };
            const zrem = redis.zrem.bind(redis);
            redis.zrem = async (key, ...rest) => {
                if (down.undo && key.includes(down.undo)) {
                    throw new Error('redis down');
                }
                return zrem(key, ...rest);
            };
            configureRateLimit({
                default: 'redis',
                redis,
                workerVisitorSecret: SECRET,
            });
        };

        beforeEach(() => {
            down = {};
            logged = vi.spyOn(console, 'error').mockImplementation(() => {});
            wire();
        });
        afterEach(async () => {
            logged.mockRestore();
            await redis.quit();
        });

        const hold = (actor, n, opts) =>
            acquireDriverConcurrent(
                { actor, headers: header(visitor(n)) },
                'wv-down',
                'c',
                opts,
            );

        it('still stops at the cap without the visitor bucket', async () => {
            down.at = OWN;
            const opts = spec('wv-down-own', { limit: 1 });
            expect(await admitted(opts, worker(), header(visitor(1)), 25)).toBe(
                20,
            );
        });

        it('still stops a visitor at its limit without the cap', async () => {
            down.at = CAP;
            const opts = spec('wv-down-cap');
            expect(await admitted(opts, worker(), header(visitor(1)))).toBe(3);
        });

        it('peeks a full cap as full without the visitor bucket', async () => {
            const opts = spec('wv-down-peek', { limit: 1 });
            const actor = worker();
            for (let n = 0; n < 20; n++) {
                await admitted(opts, actor, header(visitor(n)), 1);
            }
            down.at = OWN;
            const fresh = { actor, headers: header(visitor(99)) };
            expect(await peekRouteRateLimit(fresh, opts)).toBe(false);
        });

        it('holds the visitor slot without the cap', async () => {
            down.at = CAP;
            const actor = worker();
            const opts = { limit: 1, workerScale: true };
            const first = await hold(actor, 1, opts);
            const second = await hold(actor, 1, opts);
            expect([first.ok, second.ok]).toEqual([true, false]);
            await first.release();
            const third = await hold(actor, 1, opts);
            expect(third.ok).toBe(true);
            await third.release();
        });

        it('holds the cap slot without the visitor bucket', async () => {
            down.at = OWN;
            const actor = worker();
            const opts = { limit: 1, workerScale: true };
            const held = [];
            for (let n = 0; n < 21; n++) held.push(await hold(actor, 1, opts));
            expect(held.filter((slot) => slot.ok)).toHaveLength(20);
            await Promise.all(held.map((slot) => slot.release?.()));
        });

        it('refuses at a full cap even when the visitor slot cannot be given back', async () => {
            const actor = worker();
            const opts = { limit: 1, workerScale: true };
            const held = [];
            for (let n = 0; n < 20; n++) held.push(await hold(actor, n, opts));
            down.undo = OWN;
            const refused = await hold(actor, 99, opts);
            expect(refused.ok).toBe(false);
            down.undo = undefined;
            await Promise.all(held.map((slot) => slot.release()));
        });
    });

    describe.each([
        ['redis', async () => ({ redis: new RedisMock() })],
        [
            'kv',
            async () => {
                const server = await setupTestServer();
                return { kv: server.stores.kv, server };
            },
        ],
    ])('on the %s backend', (name, wiring) => {
        let wired;
        beforeAll(async () => {
            wired = await wiring();
        });
        beforeEach(() =>
            configureRateLimit({
                default: name,
                redis: wired.redis,
                kv: wired.kv,
                workerVisitorSecret: SECRET,
            }),
        );
        afterAll(async () => {
            configureRateLimit();
            await wired.redis?.quit?.();
            await wired.server?.shutdown();
        });

        it('counts a visitor, the cap and the worker bucket apart', async () => {
            expect(listConfiguredRateLimitBackends().default).toBe(name);
            const opts = spec(`wv-${name}-apart`);
            const actor = worker();
            expect(await admitted(opts, actor, header(visitor(1)))).toBe(3);
            expect(await admitted(opts, actor, header(visitor(2)))).toBe(3);
            expect(await admitted(opts, actor, {})).toBe(6);
        });

        it('stops all visitors together at 20 times the limit', async () => {
            const opts = spec(`wv-${name}-cap`, { limit: 1 });
            const actor = worker();
            let total = 0;
            for (let n = 0; n < 25; n++) {
                total += await admitted(opts, actor, header(visitor(n)), 1);
            }
            expect(total).toBe(20);
            const fresh = { actor, headers: header(visitor(99)) };
            expect(await peekRouteRateLimit(fresh, opts)).toBe(false);
        });
    });

    describe('concurrency', () => {
        const hold = (actor, n, opts) =>
            acquireDriverConcurrent(
                { actor, headers: header(visitor(n)) },
                'wv',
                'c',
                opts,
            );

        it('holds a slot per visitor at the plain limit', async () => {
            const actor = worker();
            const opts = { limit: 1, workerScale: true };
            const a = await hold(actor, 1, opts);
            expect(a.ok).toBe(true);
            expect((await hold(actor, 1, opts)).ok).toBe(false);
            const b = await hold(actor, 2, opts);
            expect(b.ok).toBe(true);
            await a.release();
            const again = await hold(actor, 1, opts);
            expect(again.ok).toBe(true);
            await Promise.all([b.release(), again.release()]);
        });

        it('stops all visitors together at 20 times the limit and gives the refused slot back', async () => {
            const actor = worker();
            const opts = { limit: 1, workerScale: true };
            const held = [];
            for (let n = 0; n < 20; n++) held.push(await hold(actor, n, opts));
            expect(held.every((slot) => slot.ok)).toBe(true);
            expect((await hold(actor, 20, opts)).ok).toBe(false);
            // Refused by the cap, so visitor 20 must not be left holding its
            // own slot once the cap has room again.
            await held[0].release();
            const retry = await hold(actor, 20, opts);
            expect(retry.ok).toBe(true);
            await Promise.all([
                retry.release(),
                ...held.slice(1).map((slot) => slot.release()),
            ]);
        });
    });
});

// ── Redis backend (ioredis-mock) ────────────────────────────────────

describe('rateLimitGate — redis backend', () => {
    let redis;
    beforeAll(() => {
        redis = new RedisMock();
        configureRateLimit({ default: 'redis', redis });
    });
    afterAll(async () => {
        await redis?.quit?.();
        configureRateLimit();
    });
    beforeEach(async () => {
        await redis.flushall();
    });

    it('admits up to `limit` and rejects further hits with 429', async () => {
        // Explicit backend selection — same instance must work regardless
        // of which one is wired as the default.
        const opts = {
            limit: 2,
            window: 60_000,
            key: 'ip',
            scope: 'redis-1',
            backend: 'redis',
        };
        const req = {
            ip: '4.5.6.7',
            headers: {},
            socket: { remoteAddress: '4.5.6.7' },
        };
        for (let i = 0; i < 2; i++) {
            const next = vi.fn();
            await rateLimitGate(opts)(req, {}, next);
            expect(next.mock.calls[0][0]).toBeUndefined();
        }
        const next = vi.fn();
        await rateLimitGate(opts)(req, {}, next);
        const arg = next.mock.calls[0][0];
        expect(isHttpError(arg)).toBe(true);
        expect(arg.statusCode).toBe(429);
    });

    it("fails open (admits) when the backend throws — logs but doesn't 500", async () => {
        // A broken Redis shouldn't reject every request. Swap in a
        // throwing client just for this test, then restore.
        configureRateLimit({
            default: 'redis',
            redis: {
                multi: () => {
                    throw new Error('redis down');
                },
            },
        });
        // Suppress the error log line.
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const next = vi.fn();
        await rateLimitGate({ limit: 1, window: 60_000, key: 'ip' })(
            { ip: '1.1.1.1', headers: {}, socket: {} },
            {},
            next,
        );
        // Critical: even though the backend exploded, we called next()
        // with no error. Failing open is the explicit policy.
        expect(next).toHaveBeenCalledWith();
        expect(errSpy).toHaveBeenCalled();
        errSpy.mockRestore();
        // Restore the working client for any later assertions in this suite.
        configureRateLimit({ default: 'redis', redis });
    });
});

// ── Per-route backend selection ─────────────────────────────────────

describe('rateLimitGate — per-route backend selection', () => {
    let redis;
    beforeAll(() => {
        redis = new RedisMock();
        // Both backends co-resident: routes pick whichever they want.
        configureRateLimit({ default: 'memory', redis });
    });
    afterAll(async () => {
        await redis?.quit?.();
        configureRateLimit();
    });

    it('routes pinned to different backends do not share state', async () => {
        // Same key, different backends → independent counters.
        const reqInit = {
            ip: '10.0.0.1',
            headers: {},
            socket: { remoteAddress: '10.0.0.1' },
        };
        const memOpts = {
            limit: 1,
            window: 60_000,
            key: 'ip',
            scope: 'cross-backend',
            backend: 'memory',
        };
        const redisOpts = { ...memOpts, backend: 'redis' };

        // Exhaust the memory bucket.
        let n = vi.fn();
        await rateLimitGate(memOpts)(reqInit, {}, n);
        expect(n.mock.calls[0][0]).toBeUndefined();
        n = vi.fn();
        await rateLimitGate(memOpts)(reqInit, {}, n);
        expect(isHttpError(n.mock.calls[0][0])).toBe(true);

        // Redis counter is untouched — first hit on that backend admits.
        n = vi.fn();
        await rateLimitGate(redisOpts)(reqInit, {}, n);
        expect(n.mock.calls[0][0]).toBeUndefined();
    });

    it('unknown backend names log a warning and fall through to the default', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const opts = {
            limit: 1,
            window: 60_000,
            key: 'ip',
            scope: 'unknown-bk',
            backend: 'nonsense',
        };
        const req = {
            ip: '10.0.0.2',
            headers: {},
            socket: { remoteAddress: '10.0.0.2' },
        };
        const next = vi.fn();
        await rateLimitGate(opts)(req, {}, next);
        // Behaviour-wise the default (memory here) admitted the request.
        expect(next.mock.calls[0][0]).toBeUndefined();
        expect(warnSpy).toHaveBeenCalled();
        warnSpy.mockRestore();
    });
});

// ── Backend configuration ───────────────────────────────────────────

describe('configureRateLimit — backend selection', () => {
    it('throws when default=redis is set without a redis client', () => {
        expect(() => configureRateLimit({ default: 'redis' })).toThrow(
            /default backend 'redis' requires its dependency/,
        );
    });

    it('throws when default=kv is set without a kv store', () => {
        expect(() => configureRateLimit({ default: 'kv' })).toThrow(
            /default backend 'kv' requires its dependency/,
        );
    });

    it('throws on an unknown default backend name', () => {
        // The default selection is the only thing that has to be a
        // registered backend; unknown names at the per-call layer log and
        // fall through, but a misconfigured default must surface loudly.
        expect(() => configureRateLimit({ default: 'nonsense' })).toThrow(
            /default backend 'nonsense' requires its dependency/,
        );
    });
});

// ── checkDriverRateLimit ────────────────────────────────────────────

describe('checkDriverRateLimit', () => {
    beforeEach(() => {
        configureRateLimit();
    });

    it('remembers a refused caller for the window, apart from other visitors', async () => {
        vi.useFakeTimers();
        try {
            const actor = { user: { uuid: 'user-refused' } };
            const visitorA = {
                actor,
                headers: { [WORKER_VISITOR_HEADER]: 'a' },
            };
            const visitorB = {
                actor,
                headers: { [WORKER_VISITOR_HEADER]: 'b' },
            };
            const once = { limit: 1, window: 10_000 };
            expect(
                await checkDriverRateLimit(visitorA, 'kv', 'get', once),
            ).toBe(true);
            expect(driverRateRefusedRecently(visitorA, 'kv', 'get')).toBe(
                false,
            );
            expect(
                await checkDriverRateLimit(visitorA, 'kv', 'get', once),
            ).toBe(false);
            expect(driverRateRefusedRecently(visitorA, 'kv', 'get')).toBe(true);
            expect(driverRateRefusedRecently(visitorB, 'kv', 'get')).toBe(
                false,
            );
            expect(driverRateRefusedRecently(visitorA, 'kv', 'set')).toBe(
                false,
            );
            vi.advanceTimersByTime(10_001);
            expect(driverRateRefusedRecently(visitorA, 'kv', 'get')).toBe(
                false,
            );
        } finally {
            vi.useRealTimers();
        }
    });

    it('buckets the same user separately per app and per worker', async () => {
        const user = { uuid: 'user-apps' };
        const plain = { actor: { user, effectiveApp: null } };
        const appA = {
            actor: {
                user,
                app: { uid: 'app-a' },
                effectiveApp: { uid: 'app-a' },
            },
        };
        const appB = {
            actor: {
                user,
                app: { uid: 'app-b' },
                effectiveApp: { uid: 'app-b' },
            },
        };
        const workerA = {
            actor: {
                user,
                app: { uid: 'app-a' },
                effectiveApp: { uid: 'app-a' },
                session: { uid: 'sess-w1', kind: 'worker' },
            },
        };
        const workerA2 = {
            actor: {
                user,
                app: { uid: 'app-a' },
                effectiveApp: { uid: 'app-a' },
                session: { uid: 'sess-w2', kind: 'worker' },
            },
        };
        for (const req of [plain, appA, appB, workerA, workerA2]) {
            expect(await checkDriverRateLimit(req, 'kv', 'get', spec(1))).toBe(
                true,
            );
        }
        for (const req of [plain, appA, appB, workerA, workerA2]) {
            expect(await checkDriverRateLimit(req, 'kv', 'get', spec(1))).toBe(
                false,
            );
        }
    });

    it('lands an app-issued access token in the issuing app bucket', async () => {
        const user = { uuid: 'user-token' };
        const app = {
            actor: {
                user,
                app: { uid: 'app-x' },
                effectiveApp: { uid: 'app-x' },
            },
        };
        const token = { actor: { user, effectiveApp: { uid: 'app-x' } } };
        expect(await checkDriverRateLimit(app, 'kv', 'get', spec(1))).toBe(
            true,
        );
        expect(await checkDriverRateLimit(token, 'kv', 'get', spec(1))).toBe(
            false,
        );
    });

    it("a non-worker session doesn't add a segment", async () => {
        const user = { uuid: 'user-web' };
        const a = {
            actor: {
                user,
                effectiveApp: null,
                session: { uid: 's1', kind: 'web' },
            },
        };
        const b = {
            actor: {
                user,
                effectiveApp: null,
                session: { uid: 's2', kind: 'web' },
            },
        };
        expect(await checkDriverRateLimit(a, 'kv', 'get', spec(1))).toBe(true);
        expect(await checkDriverRateLimit(b, 'kv', 'get', spec(1))).toBe(false);
    });

    const spec = (limit, window = 60_000, backend) => ({
        limit,
        window,
        ...(backend ? { backend } : {}),
    });

    it('returns true while under the limit and false once exceeded', async () => {
        const req = { actor: { user: { uuid: 'user-1' } } };
        for (let i = 0; i < 3; i++) {
            expect(await checkDriverRateLimit(req, 'kv', 'get', spec(3))).toBe(
                true,
            );
        }
        expect(await checkDriverRateLimit(req, 'kv', 'get', spec(3))).toBe(
            false,
        );
    });

    it("scopes by user — one user's traffic doesn't rate-limit another", async () => {
        // Drives the limit for user-A to its max, then verifies user-B is
        // still admitted.
        const reqA = { actor: { user: { uuid: 'user-A' } } };
        const reqB = { actor: { user: { uuid: 'user-B' } } };
        for (let i = 0; i < 2; i++) {
            await checkDriverRateLimit(reqA, 'kv', 'get', spec(2));
        }
        expect(await checkDriverRateLimit(reqA, 'kv', 'get', spec(2))).toBe(
            false,
        );
        // User-B still has full quota.
        expect(await checkDriverRateLimit(reqB, 'kv', 'get', spec(2))).toBe(
            true,
        );
    });

    it('scopes by interface and method — independent buckets per (iface, method) pair', async () => {
        const req = { actor: { user: { uuid: 'user-scope' } } };
        await checkDriverRateLimit(req, 'kv', 'get', spec(1));
        // Same user + same iface + different method → fresh bucket.
        expect(await checkDriverRateLimit(req, 'kv', 'set', spec(1))).toBe(
            true,
        );
        // Same user + different iface + same method → fresh bucket too.
        expect(await checkDriverRateLimit(req, 'apps', 'get', spec(1))).toBe(
            true,
        );
    });

    it('falls back to a fingerprint key for unauthenticated callers', async () => {
        const req = {
            ip: '7.7.7.7',
            headers: { 'user-agent': 'curl/8' },
            socket: { remoteAddress: '7.7.7.7' },
        };
        // First call admits, second exceeds the limit of 1.
        expect(await checkDriverRateLimit(req, 'kv', 'get', spec(1))).toBe(
            true,
        );
        expect(await checkDriverRateLimit(req, 'kv', 'get', spec(1))).toBe(
            false,
        );
    });

    it('honours the backend field — counters on different backends are independent', async () => {
        // Two backends, same key. Exhausting one must not affect the
        // other — this is the whole point of per-call backend selection.
        const redis = new RedisMock();
        try {
            configureRateLimit({ default: 'memory', redis });
            const req = { actor: { user: { uuid: 'cross-bk' } } };
            const inMem = spec(1, 60_000, 'memory');
            const inRedis = spec(1, 60_000, 'redis');

            expect(await checkDriverRateLimit(req, 'kv', 'get', inMem)).toBe(
                true,
            );
            // Memory bucket full.
            expect(await checkDriverRateLimit(req, 'kv', 'get', inMem)).toBe(
                false,
            );
            // Redis bucket untouched.
            expect(await checkDriverRateLimit(req, 'kv', 'get', inRedis)).toBe(
                true,
            );
        } finally {
            await redis.quit?.();
        }
    });

    it('uses the loose 600/min default when the caller passes no spec', async () => {
        // Drivers without a declared rateLimit still get *some* protection.
        const req = { actor: { user: { uuid: 'fallback-user' } } };
        // Just confirm one call admits — exhausting 600 here is wasteful.
        expect(await checkDriverRateLimit(req, 'kv', 'get')).toBe(true);
    });

    it('applies bySubscription overrides via the wired metering service', async () => {
        configureRateLimit({
            metering: {
                getActorSubscription: async (actor) => ({
                    id: actor.user.uuid === 'free' ? 'user_free' : 'unlimited',
                }),
            },
        });
        const opts = {
            limit: 5,
            window: 60_000,
            bySubscription: { user_free: 1, unlimited: 50 },
        };
        const reqFree = { actor: { user: { uuid: 'free' } } };
        // Free is capped at 1 by the override.
        expect(await checkDriverRateLimit(reqFree, 'iface', 'm', opts)).toBe(
            true,
        );
        expect(await checkDriverRateLimit(reqFree, 'iface', 'm', opts)).toBe(
            false,
        );
        // Unlimited tier on the same bucket-key (same iface/method) but
        // different user gets its own counter — admits.
        const reqPaid = { actor: { user: { uuid: 'paid' } } };
        expect(await checkDriverRateLimit(reqPaid, 'iface', 'm', opts)).toBe(
            true,
        );
    });
});

// ── concurrencyGate ─────────────────────────────────────────────────

// Minimal res stand-in for the middleware: it only needs once('finish')
// / once('close') so the gate can register a release callback. We drive
// these events manually to simulate request completion.
const makeRes = () => {
    const ee = new EventEmitter();
    return {
        once: (ev, fn) => ee.once(ev, fn),
        // Fire from tests to release the slot.
        emit: (ev) => ee.emit(ev),
    };
};

describe('concurrencyGate — memory backend', () => {
    beforeEach(() => {
        configureRateLimit(); // memory default
    });

    const runGate = async (opts, req, res = makeRes()) => {
        const next = vi.fn();
        await concurrencyGate(opts)(req, res, next);
        return { next, res, err: next.mock.calls[0]?.[0] };
    };

    const baseReq = (init = {}) => ({
        ip: init.ip ?? '1.2.3.4',
        headers: init.headers ?? {},
        socket: init.socket ?? { remoteAddress: '1.2.3.4' },
        actor: init.actor,
        route: init.route,
    });

    it.each(['destroyed', 'writableFinished'])('releases a slot when the response is already %s', async (state) => {
        const opts = { limit: 1, key: 'ip', scope: `cg-already-${state}` };
        const res = makeRes();
        res[state] = true;
        await runGate(opts, baseReq(), res);
        await new Promise((resolve) => setImmediate(resolve));
        expect((await runGate(opts, baseReq())).err).toBeUndefined();
    });

    it('doubles a `workerScale` limit for a worker session', async () => {
        const opts = {
            limit: 1,
            key: 'user',
            scope: 'cg-worker',
            workerScale: true,
        };
        const req = baseReq({
            actor: { user: { id: 7 }, session: { kind: 'worker', uid: 'w' } },
        });
        expect((await runGate(opts, req)).err).toBeUndefined();
        expect((await runGate(opts, req)).err).toBeUndefined();
        expect((await runGate(opts, req)).err.statusCode).toBe(429);
    });

    it('admits up to `limit` in-flight requests and 429s the next one', async () => {
        const opts = { limit: 2, key: 'ip', scope: 'cg-basic' };
        // Two outstanding admits.
        const a = await runGate(opts, baseReq());
        const b = await runGate(opts, baseReq());
        expect(a.err).toBeUndefined();
        expect(b.err).toBeUndefined();
        // Third is rejected — slots still held.
        const c = await runGate(opts, baseReq());
        expect(isHttpError(c.err)).toBe(true);
        expect(c.err.statusCode).toBe(429);
    });

    it("releases a slot on res 'finish' so the next caller is admitted", async () => {
        const opts = { limit: 1, key: 'ip', scope: 'cg-release' };
        const first = await runGate(opts, baseReq());
        expect(first.err).toBeUndefined();
        // No slot free yet.
        const blocked = await runGate(opts, baseReq());
        expect(isHttpError(blocked.err)).toBe(true);
        // Complete the first request → slot freed.
        first.res.emit('finish');
        // release runs on the microtask queue (Promise.resolve().then(...)).
        await new Promise((r) => setImmediate(r));
        const reopened = await runGate(opts, baseReq());
        expect(reopened.err).toBeUndefined();
    });

    it("'close' fires when an aborted request never finishes — slot still released", async () => {
        // Hardening against the common bug where only 'finish' is hooked
        // and a client abort pins the slot forever.
        const opts = { limit: 1, key: 'ip', scope: 'cg-abort' };
        const first = await runGate(opts, baseReq());
        expect(first.err).toBeUndefined();
        first.res.emit('close');
        await new Promise((r) => setImmediate(r));
        const after = await runGate(opts, baseReq());
        expect(after.err).toBeUndefined();
    });

    it('release is idempotent — finish+close together still equal one release', async () => {
        const opts = { limit: 1, key: 'ip', scope: 'cg-idem' };
        const first = await runGate(opts, baseReq());
        first.res.emit('finish');
        first.res.emit('close');
        await new Promise((r) => setImmediate(r));

        // Acquire-release-acquire path: the second slot is free.
        const second = await runGate(opts, baseReq());
        expect(second.err).toBeUndefined();
        // …but if finish was being applied twice, this third caller
        // would be admitted too. Confirm it isn't.
        const third = await runGate(opts, baseReq());
        expect(isHttpError(third.err)).toBe(true);
    });

    it('holds the slot past the response for work the handler keeps', async () => {
        const opts = { limit: 1, key: 'ip', scope: 'cg-kept-work' };
        let finishWork;
        const work = new Promise((resolve) => {
            finishWork = resolve;
        });
        const res = makeRes();
        await runWithContext({}, async () => {
            await concurrencyGate(opts)(baseReq(), res, () => {
                Context.get('keepConcurrencySlot')(work);
            });
        });
        res.emit('close');
        await new Promise((r) => setImmediate(r));
        expect((await runGate(opts, baseReq())).err?.statusCode).toBe(429);

        finishWork();
        await new Promise((r) => setImmediate(r));
        expect((await runGate(opts, baseReq())).err).toBeUndefined();
    });

    it('different keys do not share slots', async () => {
        const opts = { limit: 1, key: 'ip', scope: 'cg-keyed' };
        const a = await runGate(opts, baseReq({ ip: '1.1.1.1' }));
        const b = await runGate(opts, baseReq({ ip: '2.2.2.2' }));
        expect(a.err).toBeUndefined();
        expect(b.err).toBeUndefined();
    });

    it('fails open if the backend throws on acquire — logs but admits', async () => {
        // Simulate by swapping in a fake redis that explodes, then
        // pointing the gate at it. Memory backend itself doesn't throw,
        // so use redis to exercise the failure path.
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        configureRateLimit({
            default: 'redis',
            redis: {
                multi: () => {
                    throw new Error('redis down');
                },
            },
        });
        const next = vi.fn();
        await concurrencyGate({ limit: 1, key: 'ip', backend: 'redis' })(
            baseReq(),
            makeRes(),
            next,
        );
        expect(next).toHaveBeenCalledWith();
        expect(errSpy).toHaveBeenCalled();
        errSpy.mockRestore();
    });
});

describe('concurrencyGate — redis backend', () => {
    let redis;
    beforeAll(() => {
        redis = new RedisMock();
        configureRateLimit({ default: 'redis', redis });
    });
    afterAll(async () => {
        await redis?.quit?.();
        configureRateLimit();
    });
    beforeEach(async () => {
        await redis.flushall();
    });

    it('coordinates slots across callers and releases on finish', async () => {
        const opts = {
            limit: 1,
            key: 'ip',
            scope: 'redis-cg',
            backend: 'redis',
        };
        const req = {
            ip: '4.5.6.7',
            headers: {},
            socket: { remoteAddress: '4.5.6.7' },
        };
        const next1 = vi.fn();
        const res1 = makeRes();
        await concurrencyGate(opts)(req, res1, next1);
        expect(next1.mock.calls[0][0]).toBeUndefined();

        // Slot still held — second caller is rejected.
        const next2 = vi.fn();
        await concurrencyGate(opts)(req, makeRes(), next2);
        expect(isHttpError(next2.mock.calls[0][0])).toBe(true);

        // Release the first slot and try again.
        res1.emit('finish');
        await new Promise((r) => setImmediate(r));
        const next3 = vi.fn();
        await concurrencyGate(opts)(req, makeRes(), next3);
        expect(next3.mock.calls[0][0]).toBeUndefined();
    });
});

// ── concurrency: orphaned slots ─────────────────────────────────────
//
// A slot whose holder died without releasing has to age out on its own. The
// pointed case is a caller that retries on rejection — a reconnecting socket —
// where a per-key expiry gets refreshed by the very attempts it is rejecting
// and the bucket never drains.

describe('acquireConcurrent — orphan recovery (redis)', () => {
    let redis;
    beforeAll(() => {
        redis = new RedisMock();
        configureRateLimit({ default: 'redis', redis });
    });
    afterAll(async () => {
        vi.useRealTimers();
        await redis?.quit?.();
        configureRateLimit();
    });
    beforeEach(async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        await redis.flushall();
    });

    it('frees a leaked slot after the orphan window even while callers retry', async () => {
        const key = 'orphan-retry';
        const start = Date.now();
        const step = 5 * 60_000;

        // Holder takes the only slot and dies — never releases.
        expect((await acquireConcurrent(key, 1)).ok).toBe(true);
        expect((await acquireConcurrent(key, 1)).ok).toBe(false);

        // Retry throughout the orphan window, the way a reconnecting client
        // does. Each rejection must leave the leaked slot's own age untouched.
        for (
            let elapsed = step;
            elapsed < CONCURRENT_SLOT_TTL_MS;
            elapsed += step
        ) {
            vi.setSystemTime(new Date(start + elapsed));
            expect((await acquireConcurrent(key, 1)).ok).toBe(false);
        }

        vi.setSystemTime(new Date(start + CONCURRENT_SLOT_TTL_MS + step));
        expect((await acquireConcurrent(key, 1)).ok).toBe(true);
    });

    it('keeps a renewed slot held past the orphan window', async () => {
        const key = 'orphan-renew';
        const slot = await acquireConcurrent(key, 1);
        expect(slot.ok).toBe(true);

        // A live long-lived holder renews rather than letting the sweep
        // mistake it for an abandoned one.
        for (
            let elapsed = 0;
            elapsed < 2 * CONCURRENT_SLOT_TTL_MS;
            elapsed += 10 * 60_000
        ) {
            vi.setSystemTime(new Date(Date.now() + 10 * 60_000));
            await slot.renew();
        }

        expect((await acquireConcurrent(key, 1)).ok).toBe(false);
        await slot.release();
        expect((await acquireConcurrent(key, 1)).ok).toBe(true);
    });

    it('does not resurrect a slot renewed after release', async () => {
        const key = 'orphan-renew-after-release';
        const slot = await acquireConcurrent(key, 1);
        await slot.release();
        await slot.renew();

        expect((await acquireConcurrent(key, 1)).ok).toBe(true);
    });

    it('takes back a slot whose MULTI timed out but landed', async () => {
        configureRateLimit({ default: 'redis', redis });
        const key = 'timed-out-acquire';
        const realMulti = redis.multi.bind(redis);
        const multi = vi.spyOn(redis, 'multi').mockImplementationOnce(() => {
            const chain = realMulti();
            const exec = chain.exec.bind(chain);
            chain.exec = async () => {
                await exec();
                throw new Error('Command timed out');
            };
            return chain;
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        await acquireConcurrent(key, 1);
        multi.mockRestore();
        warn.mockRestore();

        expect(await redis.zcard(`concurrent:${key}`)).toBe(0);
    });

    it('heals a legacy string counter key and enforces the limit again', async () => {
        // The pre-zset implementation stored these buckets as INCR string
        // counters. Against such a key every zset command fails WRONGTYPE
        // inside the MULTI while the trailing EXPIRE succeeds — so traffic
        // kept the stale key alive indefinitely, and the undefined zcard
        // result (NaN) admitted every caller unbounded.
        // The file-level afterEach resets wiring to memory after every test,
        // so re-point the default at this suite's redis for this test.
        configureRateLimit({ default: 'redis', redis });
        const key = 'legacy-counter';
        await redis.set(`concurrent:${key}`, '7');

        const first = await acquireConcurrent(key, 1);
        expect(first.ok).toBe(true);
        // The key was rebuilt as a zset and the cap is live again.
        expect(await redis.type(`concurrent:${key}`)).toBe('zset');
        expect((await acquireConcurrent(key, 1)).ok).toBe(false);

        await first.release();
        expect((await acquireConcurrent(key, 1)).ok).toBe(true);
    });
});

// ── concurrency: subscription-based limits ──────────────────────────

describe('concurrencyGate — bySubscription overrides', () => {
    // Fake metering with deterministic policy resolution per actor.
    const makeMetering = (policiesByUuid) => ({
        getActorSubscription: async (actor) => {
            const id = policiesByUuid[actor.user.uuid];
            if (!id) throw new Error('no policy');
            return { id };
        },
    });

    beforeEach(() => {
        configureRateLimit({
            metering: makeMetering({
                'free-user': 'user_free',
                'paid-user': 'unlimited',
            }),
        });
    });

    it('uses the override matching the actor subscription', async () => {
        const opts = {
            limit: 5, // default
            bySubscription: { user_free: 1, unlimited: 10 },
            key: 'user',
            scope: 'cg-sub',
        };
        // Free user: limit 1.
        const a = await concurrencyGate(opts)(
            { actor: { user: { id: 1, uuid: 'free-user' } } },
            makeRes(),
            vi.fn(),
        );
        const blockedNext = vi.fn();
        await concurrencyGate(opts)(
            { actor: { user: { id: 1, uuid: 'free-user' } } },
            makeRes(),
            blockedNext,
        );
        expect(isHttpError(blockedNext.mock.calls[0][0])).toBe(true);
        void a;

        // Paid user (same scope, different bucket via 'user' key): admits.
        const paidNext = vi.fn();
        await concurrencyGate(opts)(
            { actor: { user: { id: 2, uuid: 'paid-user' } } },
            makeRes(),
            paidNext,
        );
        expect(paidNext.mock.calls[0][0]).toBeUndefined();
    });

    it('falls back to the base limit when metering throws', async () => {
        configureRateLimit({
            metering: {
                getActorSubscription: async () => {
                    throw new Error('boom');
                },
            },
        });
        const opts = {
            limit: 2,
            bySubscription: { user_free: 0 }, // would reject everyone if applied
            key: 'user',
            scope: 'cg-sub-fail',
        };
        const next = vi.fn();
        await concurrencyGate(opts)(
            { actor: { user: { id: 1, uuid: 'free-user' } } },
            makeRes(),
            next,
        );
        // Base of 2 admits; the per-sub 0 must NOT have applied.
        expect(next.mock.calls[0][0]).toBeUndefined();
    });

    it('skips the lookup entirely when no actor is present', async () => {
        // Anonymous routes get the base limit — no metering call attempted.
        const meteringSpy = vi.fn();
        configureRateLimit({
            metering: { getActorSubscription: meteringSpy },
        });
        const opts = {
            limit: 2,
            bySubscription: { user_free: 0 },
            key: 'ip',
            scope: 'cg-anon',
        };
        const next = vi.fn();
        await concurrencyGate(opts)(
            { ip: '9.9.9.9', headers: {}, socket: {} },
            makeRes(),
            next,
        );
        expect(next.mock.calls[0][0]).toBeUndefined();
        expect(meteringSpy).not.toHaveBeenCalled();
    });
});

// ── acquireDriverConcurrent ─────────────────────────────────────────

describe('acquireDriverConcurrent', () => {
    beforeEach(() => {
        configureRateLimit();
    });

    it('slots are per app and per worker for the same user', async () => {
        const user = { uuid: 'conc-user' };
        const app = {
            actor: {
                user,
                app: { uid: 'app-c' },
                effectiveApp: { uid: 'app-c' },
            },
        };
        const worker = {
            actor: {
                user,
                app: { uid: 'app-c' },
                effectiveApp: { uid: 'app-c' },
                session: { uid: 'w-c', kind: 'worker' },
            },
        };
        const a = await acquireDriverConcurrent(app, 'kv', 'get', { limit: 1 });
        expect(a.ok).toBe(true);
        expect(
            (await acquireDriverConcurrent(app, 'kv', 'get', { limit: 1 })).ok,
        ).toBe(false);
        const w = await acquireDriverConcurrent(worker, 'kv', 'get', {
            limit: 1,
        });
        expect(w.ok).toBe(true);
        await a.release();
        await w.release();
    });

    it('returns an always-ok handle with a noop release when no spec is declared', async () => {
        // Drivers that declare nothing stay unbounded — same as before
        // this feature was introduced.
        const req = { actor: { user: { uuid: 'u' } } };
        const handle = await acquireDriverConcurrent(
            req,
            'iface',
            'm',
            undefined,
        );
        expect(handle.ok).toBe(true);
        // Must be callable without throwing.
        await handle.release();
    });

    it('enforces the limit and returns ok:false past it', async () => {
        const req = { actor: { user: { uuid: 'u' } } };
        const opts = { limit: 1 };
        const h1 = await acquireDriverConcurrent(req, 'iface', 'm', opts);
        expect(h1.ok).toBe(true);
        const h2 = await acquireDriverConcurrent(req, 'iface', 'm', opts);
        expect(h2.ok).toBe(false);
        await h1.release();
        const h3 = await acquireDriverConcurrent(req, 'iface', 'm', opts);
        expect(h3.ok).toBe(true);
    });

    it('scopes by user — exhausting one user does not block another', async () => {
        const opts = { limit: 1 };
        const reqA = { actor: { user: { uuid: 'A' } } };
        const reqB = { actor: { user: { uuid: 'B' } } };
        const hA = await acquireDriverConcurrent(reqA, 'iface', 'm', opts);
        const hB = await acquireDriverConcurrent(reqB, 'iface', 'm', opts);
        expect(hA.ok).toBe(true);
        expect(hB.ok).toBe(true);
    });

    it('releases a slot once even when release is called twice', async () => {
        const req = { actor: { user: { uuid: 'double-release' } } };
        const opts = { limit: 2 };
        const h1 = await acquireDriverConcurrent(req, 'iface', 'm', opts);
        await acquireDriverConcurrent(req, 'iface', 'm', opts);
        await h1.release();
        await h1.release();

        expect((await acquireDriverConcurrent(req, 'iface', 'm', opts)).ok).toBe(
            true,
        );
        expect((await acquireDriverConcurrent(req, 'iface', 'm', opts)).ok).toBe(
            false,
        );
    });

    it('applies bySubscription overrides via the wired metering service', async () => {
        configureRateLimit({
            metering: {
                getActorSubscription: async (actor) => ({
                    id: actor.user.uuid === 'free' ? 'user_free' : 'unlimited',
                }),
            },
        });
        const opts = {
            limit: 5,
            bySubscription: { user_free: 1, unlimited: 10 },
        };
        const reqFree = { actor: { user: { uuid: 'free' } } };
        const h1 = await acquireDriverConcurrent(reqFree, 'iface', 'm', opts);
        const h2 = await acquireDriverConcurrent(reqFree, 'iface', 'm', opts);
        expect(h1.ok).toBe(true);
        expect(h2.ok).toBe(false); // free is capped at 1
    });
});

// ── Backend registry introspection ──────────────────────────────────

describe('listConfiguredRateLimitBackends', () => {
    afterEach(() => configureRateLimit());

    it('reports memory only when nothing else is wired', () => {
        configureRateLimit();
        expect(listConfiguredRateLimitBackends()).toEqual({
            available: ['memory'],
            default: 'memory',
        });
    });

    it('reports every wired backend plus the chosen default', () => {
        const redis = new RedisMock();
        const kv = { list: async () => ({ res: [] }), set: async () => {} };
        configureRateLimit({ default: 'kv', redis, kv });
        const listed = listConfiguredRateLimitBackends();
        expect(listed.available.sort()).toEqual(['kv', 'memory', 'redis']);
        expect(listed.default).toBe('kv');
    });

    it('drops a previously-wired backend on reconfigure', () => {
        configureRateLimit({ redis: new RedisMock() });
        expect(listConfiguredRateLimitBackends().available).toContain('redis');
        configureRateLimit();
        expect(listConfiguredRateLimitBackends().available).toEqual(['memory']);
    });
});

// ── KV backend ──────────────────────────────────────────────────────
//
// Driven against the real SystemKVStore (DynamoDB emulated in-memory) so
// the `list({ as: 'keys', pattern })` contract the limiter depends on is
// the production one.

describe('rate + concurrent limiting — kv backend', () => {
    let server;

    beforeAll(async () => {
        server = await setupTestServer();
    });

    // The file-level afterEach resets wiring to memory after every test.
    beforeEach(() => {
        configureRateLimit({ default: 'kv', kv: server.stores.kv });
    });

    afterAll(async () => {
        configureRateLimit();
        await server?.shutdown();
    });

    const uniqueScope = () => `kv-${Math.random().toString(36).slice(2, 10)}`;

    // Rows from an earlier window: past their ttl, but DynamoDB sweeps expired
    // rows lazily, so they still sit under the prefix (keys sort oldest).
    const seedUnswept = async (prefix, count) => {
        const past = Date.now() - 2 * 60 * 60_000;
        for (let i = 0; i < count; i++) {
            await server.stores.kv.set({
                key: `${prefix}${past + i}:seed-${i}`,
                value: 1,
                expireAt: Math.floor(past / 1000),
            });
        }
    };

    it('admits up to `limit` hits and rejects the next one', async () => {
        const key = uniqueScope();
        expect(await checkRateLimit(key, 2, 60_000)).toBe(true);
        expect(await checkRateLimit(key, 2, 60_000)).toBe(true);
        expect(await checkRateLimit(key, 2, 60_000)).toBe(false);
    });

    it('keeps separate keys independent', async () => {
        const a = uniqueScope();
        const b = uniqueScope();
        expect(await checkRateLimit(a, 1, 60_000)).toBe(true);
        expect(await checkRateLimit(a, 1, 60_000)).toBe(false);
        expect(await checkRateLimit(b, 1, 60_000)).toBe(true);
    });

    it('rejects immediately when the limit is zero', async () => {
        expect(await checkRateLimit(uniqueScope(), 0, 60_000)).toBe(false);
    });

    it('keeps rejecting at the limit while expired rows from a past window are unswept', async () => {
        const key = uniqueScope();
        await seedUnswept(`rate:${key}:`, 3);
        for (let i = 0; i < 3; i++) {
            expect(await checkRateLimit(key, 3, 60_000)).toBe(true);
        }
        expect(await checkRateLimit(key, 3, 60_000)).toBe(false);
    });

    it('peeks a full bucket as exhausted while expired rows are unswept', async () => {
        const key = uniqueScope();
        await seedUnswept(`rate:${key}:`, 3);
        for (let i = 0; i < 3; i++) await checkRateLimit(key, 3, 60_000);
        expect(await peekRateLimit(key, 3, 60_000)).toBe(false);
    });

    it('caps concurrent slots while expired orphan slots are unswept', async () => {
        const key = uniqueScope();
        await seedUnswept(`concurrent:${key}:`, 2);
        const held = [
            await acquireConcurrent(key, 2),
            await acquireConcurrent(key, 2),
        ];
        expect(held.map((slot) => slot.ok)).toEqual([true, true]);
        expect((await acquireConcurrent(key, 2)).ok).toBe(false);
        await Promise.all(held.map((slot) => slot.release()));
    });

    it('claims many units in one call, admitting only what fits', async () => {
        const key = uniqueScope();
        expect(await claimRateLimit(key, 5, 60_000, 3)).toBe(3);
        expect(await claimRateLimit(key, 5, 60_000, 3)).toBe(2);
        expect(await claimRateLimit(key, 5, 60_000, 1)).toBe(0);
    });

    it('claims counted units, admitting only what fits', async () => {
        const key = uniqueScope();
        expect(await claimCountedRateLimit(key, 5, 60_000, 3)).toBe(3);
        expect(await claimCountedRateLimit(key, 5, 60_000, 3)).toBe(2);
        expect(await claimCountedRateLimit(key, 5, 60_000, 1)).toBe(0);
    });

    it('counts a counted spend across a window boundary until it has left', async () => {
        const window = 60_000;
        const boundary = Math.ceil(Date.now() / window) * window + window;
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            const key = uniqueScope();
            vi.setSystemTime(boundary - 1);
            expect(await claimCountedRateLimit(key, 5, window, 5)).toBe(5);
            vi.setSystemTime(boundary + window - 2);
            expect(await claimCountedRateLimit(key, 5, window, 5)).toBe(0);
            vi.setSystemTime(boundary + window);
            expect(await claimCountedRateLimit(key, 5, window, 5)).toBe(5);
        } finally {
            vi.useRealTimers();
        }
    });

    it('claims against a full bucket as full while expired rows are unswept', async () => {
        const key = uniqueScope();
        await seedUnswept(`rate:${key}:`, 3);
        expect(await claimRateLimit(key, 3, 60_000, 3)).toBe(3);
        expect(await claimRateLimit(key, 3, 60_000, 1)).toBe(0);
    });

    it('holds a concurrent slot until it is released', async () => {
        const req = { ip: '9.9.9.9', headers: {}, actor: undefined };
        const opts = { limit: 1, backend: 'kv', scope: uniqueScope() };

        const first = await acquireDriverConcurrent(req, 'iface', 'm', opts);
        expect(first.ok).toBe(true);

        const blocked = await acquireDriverConcurrent(req, 'iface', 'm', opts);
        expect(blocked.ok).toBe(false);

        await first.release();
        const afterRelease = await acquireDriverConcurrent(
            req,
            'iface',
            'm',
            opts,
        );
        expect(afterRelease.ok).toBe(true);
        await afterRelease.release();
    });
});

// ── Imperative helper ───────────────────────────────────────────────

describe('checkRateLimit', () => {
    beforeEach(() => configureRateLimit());
    afterEach(() => configureRateLimit());

    it('admits under the limit, rejects at and above it', async () => {
        const key = `imperative-${Math.random()}`;
        expect(await checkRateLimit(key, 2, 60_000)).toBe(true);
        expect(await checkRateLimit(key, 2, 60_000)).toBe(true);
        expect(await checkRateLimit(key, 2, 60_000)).toBe(false);
    });

    it('honours the named backend and keeps counters separate per backend', async () => {
        const redis = new RedisMock();
        await redis.flushall();
        configureRateLimit({ redis });
        const key = `imperative-split-${Math.random()}`;

        expect(await checkRateLimit(key, 1, 60_000, 'memory')).toBe(true);
        expect(await checkRateLimit(key, 1, 60_000, 'memory')).toBe(false);
        // Same key on a different backend has its own budget.
        expect(await checkRateLimit(key, 1, 60_000, 'redis')).toBe(true);
        await redis.quit?.();
    });

    it('fails open when the backend throws', async () => {
        configureRateLimit({
            default: 'redis',
            redis: {
                multi: () => {
                    throw new Error('redis exploded');
                },
            },
        });
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(await checkRateLimit('boom', 1, 60_000)).toBe(true);
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
    });

    it('throws the backend error instead when asked to fail closed', async () => {
        configureRateLimit({
            default: 'redis',
            redis: {
                multi: () => {
                    throw new Error('redis exploded');
                },
            },
        });
        await expect(
            checkRateLimit('boom', 1, 60_000, undefined, { failOpen: false }),
        ).rejects.toThrow('redis exploded');
    });
});

describe('consumeRouteRateLimit', () => {
    beforeEach(() => configureRateLimit());
    afterEach(() => configureRateLimit());

    const uniqueScope = () => `charge-${Math.random().toString(36).slice(2, 10)}`;

    it('spends from the same bucket the route gate does', async () => {
        // The whole point of the helper: a handler charge and the gate must
        // resolve the identical key for the same spec + request.
        const opts = { limit: 2, window: 60_000, key: 'user', scope: uniqueScope() };
        const req = { actor: { user: { id: 7 } }, headers: {} };

        expect(await consumeRouteRateLimit(req, opts)).toBe(true);

        const next = vi.fn();
        await rateLimitGate(opts)(req, {}, next);
        expect(next.mock.calls[0][0]).toBeUndefined();

        // Gate + helper together exhausted the bucket; either side now rejects.
        expect(await consumeRouteRateLimit(req, opts)).toBe(false);
        const rejectedNext = vi.fn();
        await rateLimitGate(opts)(req, {}, rejectedNext);
        expect(isHttpError(rejectedNext.mock.calls[0][0])).toBe(true);
    });

    it("buckets per user under the 'user' strategy", async () => {
        const opts = { limit: 1, window: 60_000, key: 'user', scope: uniqueScope() };
        const reqFor = (id) => ({ actor: { user: { id } }, headers: {} });
        expect(await consumeRouteRateLimit(reqFor(1), opts)).toBe(true);
        expect(await consumeRouteRateLimit(reqFor(1), opts)).toBe(false);
        expect(await consumeRouteRateLimit(reqFor(2), opts)).toBe(true);
    });

    it('charges every window of an array spec, and any refusal refuses', async () => {
        // The array form routes use (burst + sustained); the tightest bites.
        const specs = [
            { limit: 5, window: 60_000, key: 'user', scope: uniqueScope() },
            { limit: 2, window: 60_000, key: 'user', scope: uniqueScope() },
        ];
        const req = { actor: { user: { id: 9 } }, headers: {} };
        expect(await consumeRouteRateLimit(req, specs)).toBe(true);
        expect(await consumeRouteRateLimit(req, specs)).toBe(true);
        expect(await consumeRouteRateLimit(req, specs)).toBe(false);
        // The refusing window really was the second one, not the first.
        expect(await consumeRouteRateLimit(req, specs[0])).toBe(true);
    });

    it('applies bySubscription overrides via the wired metering service', async () => {
        configureRateLimit({
            metering: {
                getActorSubscription: async (actor) => ({
                    id: actor.user.uuid === 'free' ? 'user_free' : 'other',
                }),
            },
        });
        const opts = {
            limit: 5,
            window: 60_000,
            bySubscription: { user_free: 1 },
            key: 'user',
            scope: uniqueScope(),
        };
        const freeReq = { actor: { user: { id: 1, uuid: 'free' } }, headers: {} };
        expect(await consumeRouteRateLimit(freeReq, opts)).toBe(true);
        expect(await consumeRouteRateLimit(freeReq, opts)).toBe(false);
    });

    it('fails open when the backend throws', async () => {
        configureRateLimit({
            default: 'redis',
            redis: {
                multi: () => {
                    throw new Error('redis exploded');
                },
            },
        });
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const opts = { limit: 1, window: 60_000, key: 'ip', scope: uniqueScope() };
        const req = { ip: '5.5.5.5', headers: {} };
        expect(await consumeRouteRateLimit(req, opts)).toBe(true);
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
    });
});

describe('peekRateLimit', () => {
    beforeEach(() => configureRateLimit());
    afterEach(() => configureRateLimit());

    const backends = [
        ['memory', () => ({})],
        ['redis', () => ({ redis: new RedisMock() })],
    ];

    it.each(backends)(
        'reads %s state without spending it',
        async (name, wiring) => {
            const cfg = wiring();
            configureRateLimit(cfg);
            const key = `peek-${name}-${Math.random()}`;

            // Peeking is free: any number of reads leaves the budget intact.
            for (let i = 0; i < 5; i++) {
                expect(await peekRateLimit(key, 1, 60_000, name)).toBe(true);
            }
            expect(await checkRateLimit(key, 1, 60_000, name)).toBe(true);
            expect(await peekRateLimit(key, 1, 60_000, name)).toBe(false);
            await cfg.redis?.quit?.();
        },
    );

    it('reports exhaustion on the kv backend without writing', async () => {
        const server = await setupTestServer();
        try {
            configureRateLimit({ default: 'kv', kv: server.stores.kv });
            const key = `peek-kv-${Math.random().toString(36).slice(2, 10)}`;
            expect(await peekRateLimit(key, 1, 60_000)).toBe(true);
            expect(await peekRateLimit(key, 1, 60_000)).toBe(true);
            expect(await checkRateLimit(key, 1, 60_000)).toBe(true);
            expect(await peekRateLimit(key, 1, 60_000)).toBe(false);
        } finally {
            configureRateLimit();
            await server.shutdown();
        }
    });

    it('ages entries out of the window', async () => {
        vi.useFakeTimers();
        try {
            const key = `peek-window-${Math.random()}`;
            expect(await checkRateLimit(key, 1, 60_000)).toBe(true);
            expect(await peekRateLimit(key, 1, 60_000)).toBe(false);
            vi.advanceTimersByTime(60_001);
            expect(await peekRateLimit(key, 1, 60_000)).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('fails open when the backend throws', async () => {
        configureRateLimit({
            default: 'redis',
            redis: {
                multi: () => {
                    throw new Error('redis down');
                },
            },
        });
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(await peekRateLimit('boom', 1, 60_000)).toBe(true);
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
    });
});

describe('reserveRateLimit', () => {
    beforeEach(() => configureRateLimit());
    afterEach(() => configureRateLimit());

    it.each([
        ['memory', () => ({})],
        ['redis', () => ({ redis: new RedisMock() })],
    ])(
        'admits only what fits however many reserve at once, and takes a release back (%s)',
        async (name, wiring) => {
            const cfg = wiring();
            configureRateLimit(cfg);
            const key = `reserve-${name}-${Math.random()}`;
            expect(await checkRateLimit(key, 3, 60_000, name)).toBe(true);
            const held = await Promise.all(
                Array.from({ length: 5 }, () =>
                    reserveRateLimit(key, 3, 60_000, name),
                ),
            );
            expect(held.filter((r) => r.ok)).toHaveLength(2);
            expect(await peekRateLimit(key, 3, 60_000, name)).toBe(false);

            const admitted = held.filter((r) => r.ok);
            await admitted[0].release();
            await admitted[0].release();
            expect(await reserveRateLimit(key, 3, 60_000, name)).toMatchObject({
                ok: true,
            });
            expect(await peekRateLimit(key, 3, 60_000, name)).toBe(false);
            await cfg.redis?.quit?.();
        },
    );

    it('releases each overlapping memory reservation from its own slot', async () => {
        const key = `reserve-memory-overlap-${Math.random()}`;
        const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
        try {
            const first = reserveRateLimit(key, 2, 60_000, 'memory');
            clock.mockReturnValue(1_000_001);
            const second = reserveRateLimit(key, 2, 60_000, 'memory');
            const held = await Promise.all([first, second]);
            expect(held.map((r) => r.ok)).toEqual([true, true]);

            await Promise.all(held.map((r) => r.release()));
            expect(await peekRateLimit(key, 1, 60_000, 'memory')).toBe(true);
        } finally {
            clock.mockRestore();
        }
    });

    it('takes a kv hit back', async () => {
        const server = await setupTestServer();
        try {
            configureRateLimit({ kv: server.stores.kv });
            const key = `reserve-kv-${Math.random().toString(36).slice(2, 10)}`;
            const first = await reserveRateLimit(key, 1, 60_000, 'kv');
            expect(first.ok).toBe(true);
            expect((await reserveRateLimit(key, 1, 60_000, 'kv')).ok).toBe(
                false,
            );
            await first.release();
            expect(await peekRateLimit(key, 1, 60_000, 'kv')).toBe(true);
        } finally {
            configureRateLimit();
            await server.shutdown();
        }
    });

    it('retries a release whose first give-back fails', async () => {
        const redis = new RedisMock();
        configureRateLimit({ redis });
        const key = `reserve-retry-${Math.random()}`;
        const reserved = await reserveRateLimit(key, 1, 60_000, 'redis');
        expect(reserved.ok).toBe(true);
        const realZrem = redis.zrem.bind(redis);
        const zrem = vi
            .spyOn(redis, 'zrem')
            .mockRejectedValueOnce(new Error('connection reset'))
            .mockImplementation(realZrem);
        await reserved.release();
        expect(zrem).toHaveBeenCalledTimes(2);
        expect(await peekRateLimit(key, 1, 60_000, 'redis')).toBe(true);
        await redis.quit();
    });

    it('fails open when the backend throws', async () => {
        configureRateLimit({
            default: 'redis',
            redis: {
                multi: () => {
                    throw new Error('redis down');
                },
            },
        });
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const reserved = await reserveRateLimit('boom', 1, 60_000);
        expect(reserved.ok).toBe(true);
        await expect(reserved.release()).resolves.toBeUndefined();
        spy.mockRestore();
    });
});

// ── Failure paths on the driver helpers ─────────────────────────────

describe('driver helpers — backend failures', () => {
    afterEach(() => configureRateLimit());

    const req = { ip: '7.7.7.7', headers: {}, socket: {} };

    // Minimal redis whose concurrent-acquire always reports one held slot, so
    // a test can substitute its own failing `zrem` and exercise release alone.
    const stubConcurrentRedis = () => ({
        multi: () => ({
            zremrangebyscore: function () {
                return this;
            },
            zadd: function () {
                return this;
            },
            zcard: function () {
                return this;
            },
            expire: function () {
                return this;
            },
            exec: async () => [
                [null, 0],
                [null, 1],
                [null, 1],
                [null, 1],
            ],
        }),
    });

    it('checkDriverRateLimit fails open when the backend throws', async () => {
        configureRateLimit({
            default: 'redis',
            redis: {
                multi: () => {
                    throw new Error('redis exploded');
                },
            },
        });
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(await checkDriverRateLimit(req, 'iface', 'm', {})).toBe(true);
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
    });

    it('acquireDriverConcurrent fails open when acquire throws', async () => {
        configureRateLimit({
            default: 'redis',
            redis: {
                multi: () => {
                    throw new Error('redis exploded');
                },
            },
        });
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const handle = await acquireDriverConcurrent(req, 'iface', 'm', {
            limit: 1,
        });
        expect(handle.ok).toBe(true);
        await handle.release();
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
    });

    it('acquireDriverConcurrent swallows a release failure', async () => {
        // Acquire succeeds, release blows up — the caller's `finally`
        // must not see it.
        let failRelease = false;
        configureRateLimit({
            default: 'redis',
            redis: {
                ...stubConcurrentRedis(),
                zrem: async () => {
                    if (failRelease) throw new Error('zrem exploded');
                    return 1;
                },
            },
        });
        const handle = await acquireDriverConcurrent(req, 'iface', 'm', {
            limit: 5,
        });
        expect(handle.ok).toBe(true);

        failRelease = true;
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        await expect(handle.release()).resolves.toBeUndefined();
        await new Promise((r) => setTimeout(r, 0));
        expect(spy).toHaveBeenCalledWith(
            '[concurrent] driver release failed:',
            expect.any(Error),
        );
        spy.mockRestore();
    });

    it('swallows a release that throws synchronously', async () => {
        configureRateLimit({
            default: 'redis',
            redis: {
                ...stubConcurrentRedis(),
                zrem: () => {
                    throw new Error('zrem threw');
                },
            },
        });
        const handle = await acquireDriverConcurrent(req, 'iface', 'm', {
            limit: 5,
        });
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        await expect(handle.release()).resolves.toBeUndefined();
        await new Promise((r) => setTimeout(r, 0));
        expect(spy).toHaveBeenCalledWith(
            '[concurrent] driver release failed:',
            expect.any(Error),
        );
        spy.mockRestore();
    });

    it('takes back a denied window charge past fail-fast, and still denies', async () => {
        const undoScoped = [];
        const takeBack = () => {
            undoScoped.push(isSendingUndo());
            return Promise.resolve(1);
        };
        const chain = (results) => {
            const multi = {};
            for (const name of [
                'zremrangebyscore',
                'zadd',
                'zcard',
                'pexpire',
                'hincrby',
                'hgetall',
            ]) {
                multi[name] = () => multi;
            }
            multi.exec = async () => results;
            return multi;
        };
        const over = [
            [null, 0],
            [null, 1],
            [null, 99],
            [null, 1],
        ];
        configureRateLimit({
            default: 'redis',
            redis: { multi: () => chain(over), zrem: takeBack },
        });
        expect(await checkRateLimit('tb-check', 5, 60_000)).toBe(false);
        expect(await claimRateLimit('tb-claim', 5, 60_000, 3)).toBe(0);

        configureRateLimit({
            default: 'redis',
            redis: {
                multi: () =>
                    chain([
                        [null, 99],
                        [null, 1],
                        [null, { [Math.floor(Date.now() / 3_000)]: '99' }],
                    ]),
                hincrby: takeBack,
            },
        });
        expect(await claimCountedRateLimit('tb-count', 5, 60_000, 3)).toBe(0);
        expect(undoScoped).toEqual([true, true, true]);
    });

    it('concurrencyGate logs but does not throw when release fails', async () => {
        configureRateLimit({
            default: 'redis',
            redis: {
                ...stubConcurrentRedis(),
                zrem: async () => {
                    throw new Error('zrem exploded');
                },
            },
        });
        const res = new EventEmitter();
        const next = vi.fn();
        await concurrencyGate({ limit: 5, key: 'ip', scope: 'cg-relfail' })(
            req,
            res,
            next,
        );
        expect(next.mock.calls[0][0]).toBeUndefined();

        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        res.emit('finish');
        await new Promise((r) => setTimeout(r, 0));
        expect(spy).toHaveBeenCalledWith(
            '[concurrent] release failed:',
            expect.any(Error),
        );
        spy.mockRestore();
    });

    it('absorbs a release whose slot was already swept away', async () => {
        const redis = new RedisMock();
        await redis.flushall();
        configureRateLimit({ default: 'redis', redis });

        const handle = await acquireDriverConcurrent(req, 'iface', 'sweep', {
            limit: 1,
        });
        expect(handle.ok).toBe(true);

        // The orphan sweep collected the whole bucket before release ran.
        for (const k of await redis.keys('concurrent:*')) await redis.del(k);
        await expect(handle.release()).resolves.toBeUndefined();

        // Releasing a slot that is already gone must not leave the bucket
        // owing anything — the next caller gets a clean one.
        const next = await acquireDriverConcurrent(req, 'iface', 'sweep', {
            limit: 1,
        });
        expect(next.ok).toBe(true);
        await redis.quit?.();
    });
});

// ── Memory backend bounds ───────────────────────────────────────────
//
// Runs last: the flood below evicts every other key from the shared
// per-process map.

describe('memory backend key cap', () => {
    beforeAll(() => configureRateLimit());
    afterAll(() => configureRateLimit());

    it('FIFO-evicts the oldest key once the cap is reached', async () => {
        const victim = `evict-victim-${Math.random()}`;
        // Burn the victim's only slot.
        expect(await checkRateLimit(victim, 1, 60_000, 'memory')).toBe(true);
        expect(await checkRateLimit(victim, 1, 60_000, 'memory')).toBe(false);

        // Flood past MEMORY_MAX_KEYS so the victim is evicted.
        for (let i = 0; i < 10_001; i++) {
            await checkRateLimit(`flood-${i}`, 1, 60_000, 'memory');
        }

        // Evicted: the victim starts from a clean bucket.
        expect(await checkRateLimit(victim, 1, 60_000, 'memory')).toBe(true);
    });
});

describe('memory backend sweep retention', () => {
    beforeAll(() => configureRateLimit());
    afterAll(() => {
        vi.useRealTimers();
        configureRateLimit();
    });

    // The sweep's retention floor is an hour. A window longer than that has
    // to survive it, or the limit is silently shortened to the floor — a
    // day-scale "few per day" grant would reset hourly.
    it('keeps a bucket whose window outlives the retention floor', async () => {
        vi.useFakeTimers();
        const day = 24 * 60 * 60_000;
        const key = `long-window-${Math.random()}`;

        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        expect(await checkRateLimit(key, 1, day, 'memory')).toBe(true);
        expect(await checkRateLimit(key, 1, day, 'memory')).toBe(false);

        // Two hours on: past the retention floor, far short of the window.
        vi.setSystemTime(new Date('2026-01-01T02:00:00Z'));
        sweepMemoryWindows();
        expect(await checkRateLimit(key, 1, day, 'memory')).toBe(false);

        // Past the window itself, the bucket is collectable again.
        vi.setSystemTime(new Date('2026-01-02T01:00:00Z'));
        sweepMemoryWindows();
        expect(await checkRateLimit(key, 1, day, 'memory')).toBe(true);
    });

    it('still collects a short-window bucket at the retention floor', async () => {
        vi.useFakeTimers();
        const key = `short-window-${Math.random()}`;

        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        expect(await checkRateLimit(key, 1, 60_000, 'memory')).toBe(true);

        vi.setSystemTime(new Date('2026-01-01T02:00:00Z'));
        sweepMemoryWindows();
        // Nothing asserts the delete directly; a fresh bucket is the
        // observable consequence of having been collected.
        expect(await checkRateLimit(key, 1, 60_000, 'memory')).toBe(true);
    });
});

describe('acquireConcurrent (imperative)', () => {
    beforeAll(() => configureRateLimit());
    afterAll(() => configureRateLimit());

    // The websocket handshake is the motivating case: the slot is held for
    // the life of the connection, not the life of a response, so it cannot
    // go through `concurrencyGate`.
    it('admits up to the limit and rejects past it', async () => {
        const key = `imperative-${Math.random()}`;
        const a = await acquireConcurrent(key, 2, 'memory');
        const b = await acquireConcurrent(key, 2, 'memory');
        const c = await acquireConcurrent(key, 2, 'memory');

        expect(a.ok).toBe(true);
        expect(b.ok).toBe(true);
        expect(c.ok).toBe(false);

        await a.release();
        expect((await acquireConcurrent(key, 2, 'memory')).ok).toBe(true);
    });

    it('returns a no-op release on rejection so callers can release blindly', async () => {
        const key = `imperative-noop-${Math.random()}`;
        const held = await acquireConcurrent(key, 1, 'memory');
        const denied = await acquireConcurrent(key, 1, 'memory');

        expect(denied.ok).toBe(false);
        // Releasing a slot we never got must not free the one we did.
        await denied.release();
        expect((await acquireConcurrent(key, 1, 'memory')).ok).toBe(false);

        await held.release();
        expect((await acquireConcurrent(key, 1, 'memory')).ok).toBe(true);
    });

    it('releases at most once even if called repeatedly', async () => {
        const key = `imperative-once-${Math.random()}`;
        const a = await acquireConcurrent(key, 1, 'memory');
        await a.release();
        await a.release();
        await a.release();

        // A double release would have driven the counter negative and
        // handed out more slots than the limit allows.
        expect((await acquireConcurrent(key, 1, 'memory')).ok).toBe(true);
        expect((await acquireConcurrent(key, 1, 'memory')).ok).toBe(false);
    });

    it('fails open when the backend throws', async () => {
        const err = new Error('backend down');
        const redis = {
            multi: () => ({
                incr: () => {
                    throw err;
                },
            }),
        };
        configureRateLimit({ redis });
        const result = await acquireConcurrent('any', 1, 'redis');
        expect(result.ok).toBe(true);
        configureRateLimit();
    });
});

describe('claimCountedRateLimit', () => {
    const uniqueKey = () =>
        `counted-${Math.random().toString(36).slice(2, 10)}`;
    const WINDOW = 10_000;
    /** The start of a fixed window, so nothing before it carries in. */
    const windowStart = (n) => vi.setSystemTime(n * WINDOW);

    afterEach(() => {
        vi.useRealTimers();
    });

    describe.each([
        ['memory', () => configureRateLimit()],
        [
            'redis',
            () =>
                configureRateLimit({
                    default: 'redis',
                    redis: new RedisMock(),
                }),
        ],
    ])('%s backend', (_name, configure) => {
        beforeEach(() => {
            configure();
            vi.useFakeTimers({ toFake: ['Date'] });
            windowStart(1_000);
        });

        it('admits up to the limit and spends only what fits', async () => {
            const key = uniqueKey();
            expect(await claimCountedRateLimit(key, 5, WINDOW, 3)).toBe(3);
            expect(await claimCountedRateLimit(key, 5, WINDOW, 3)).toBe(2);
            expect(await claimCountedRateLimit(key, 5, WINDOW, 1)).toBe(0);
        });

        it('spends thousands of units in one claim', async () => {
            const key = uniqueKey();
            expect(
                await claimCountedRateLimit(key, 15_000, WINDOW, 6_000),
            ).toBe(6_000);
            expect(
                await claimCountedRateLimit(key, 15_000, WINDOW, 10_000),
            ).toBe(9_000);
        });

        it('counts a spend until it has left the window', async () => {
            const key = uniqueKey();
            expect(await claimCountedRateLimit(key, 100, WINDOW, 100)).toBe(
                100,
            );
            vi.setSystemTime(1_001 * WINDOW - 1);
            expect(await claimCountedRateLimit(key, 100, WINDOW, 50)).toBe(0);
            // The bucket it went into is a twentieth of the window, counted
            // whole until it has left.
            vi.setSystemTime(1_001 * WINDOW + WINDOW / 20 - 1);
            expect(await claimCountedRateLimit(key, 100, WINDOW, 1)).toBe(0);
            vi.setSystemTime(1_001 * WINDOW + WINDOW / 20);
            expect(await claimCountedRateLimit(key, 100, WINDOW, 100)).toBe(
                100,
            );
        });

        it('admits no more than the limit in any window across a boundary', async () => {
            const key = uniqueKey();
            vi.setSystemTime(1_001 * WINDOW - 1);
            expect(await claimCountedRateLimit(key, 100, WINDOW, 100)).toBe(
                100,
            );
            for (const at of [0, WINDOW / 2, WINDOW - 2]) {
                vi.setSystemTime(1_001 * WINDOW + at);
                expect(await claimCountedRateLimit(key, 100, WINDOW, 100)).toBe(
                    0,
                );
            }
        });

        it('frees each part of a spread spend as it leaves', async () => {
            const key = uniqueKey();
            expect(await claimCountedRateLimit(key, 100, WINDOW, 60)).toBe(60);
            vi.setSystemTime(1_000 * WINDOW + WINDOW / 2);
            expect(await claimCountedRateLimit(key, 100, WINDOW, 60)).toBe(40);
            vi.setSystemTime(1_001 * WINDOW + WINDOW / 20);
            expect(await claimCountedRateLimit(key, 100, WINDOW, 100)).toBe(60);
        });

        it('lets concurrent claims past the limit take nothing', async () => {
            const key = uniqueKey();
            expect(await claimCountedRateLimit(key, 10, WINDOW, 8)).toBe(8);
            const admitted = await Promise.all(
                Array.from({ length: 6 }, () =>
                    claimCountedRateLimit(key, 10, WINDOW, 1),
                ),
            );
            expect(admitted.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(2);
            // Refused claims gave their units back.
            vi.setSystemTime(1_001 * WINDOW + WINDOW / 20);
            expect(await claimCountedRateLimit(key, 10, WINDOW, 10)).toBe(10);
        });

        it('keeps its buckets apart from claimRateLimit', async () => {
            const key = uniqueKey();
            expect(await claimCountedRateLimit(key, 2, WINDOW, 2)).toBe(2);
            expect(await claimRateLimit(key, 2, WINDOW, 2)).toBe(2);
        });
    });

    it('claims nothing for zero units', async () => {
        const key = uniqueKey();
        expect(await claimCountedRateLimit(key, 1, WINDOW, 0)).toBe(0);
        expect(await claimCountedRateLimit(key, 1, WINDOW, 1)).toBe(1);
    });

    it('fails open, admitting every unit, when the backend throws', async () => {
        const redis = new RedisMock();
        redis.multi = () => {
            throw new Error('redis down');
        };
        configureRateLimit({ default: 'redis', redis });
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(await claimCountedRateLimit(uniqueKey(), 1, WINDOW, 4)).toBe(4);
        spy.mockRestore();
    });

    it('drops a memory counter once its windows have passed', async () => {
        configureRateLimit();
        vi.useFakeTimers({ toFake: ['Date'] });
        windowStart(2_000);
        const key = uniqueKey();
        expect(await claimCountedRateLimit(key, 1, WINDOW, 1)).toBe(1);
        windowStart(2_002);
        sweepMemoryWindows();
        windowStart(2_000);
        expect(await claimCountedRateLimit(key, 1, WINDOW, 1)).toBe(1);
    });
});

describe('claimRateLimit', () => {
    const uniqueKey = () => `claim-${Math.random().toString(36).slice(2, 10)}`;

    describe.each([
        ['memory', () => configureRateLimit()],
        [
            'redis',
            () => configureRateLimit({ default: 'redis', redis: new RedisMock() }),
        ],
    ])('%s backend', (_name, configure) => {
        beforeEach(configure);

        it('admits exactly up to the limit and spends only that', async () => {
            const key = uniqueKey();
            expect(await claimRateLimit(key, 5, 60_000, 3)).toBe(3);
            expect(await claimRateLimit(key, 5, 60_000, 3)).toBe(2);
            // Nothing spent past the limit, so the bucket is exactly full.
            expect(await checkRateLimit(key, 5, 60_000)).toBe(false);
            expect(await checkRateLimit(key, 6, 60_000)).toBe(true);
        });

        it('admits nothing once the bucket is full', async () => {
            const key = uniqueKey();
            expect(await claimRateLimit(key, 2, 60_000, 2)).toBe(2);
            expect(await claimRateLimit(key, 2, 60_000, 4)).toBe(0);
        });

        it('shares its bucket with checkRateLimit', async () => {
            const key = uniqueKey();
            expect(await checkRateLimit(key, 3, 60_000)).toBe(true);
            expect(await claimRateLimit(key, 3, 60_000, 5)).toBe(2);
        });
    });

    it('claims nothing for zero units', async () => {
        const key = uniqueKey();
        expect(await claimRateLimit(key, 1, 60_000, 0)).toBe(0);
        expect(await checkRateLimit(key, 1, 60_000)).toBe(true);
    });

    it('fails open, admitting every unit, when the backend throws', async () => {
        const redis = new RedisMock();
        redis.multi = () => {
            throw new Error('redis down');
        };
        configureRateLimit({ default: 'redis', redis });
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(await claimRateLimit(uniqueKey(), 1, 60_000, 4)).toBe(4);
        spy.mockRestore();
    });
});
