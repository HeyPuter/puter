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

/* eslint-disable @typescript-eslint/no-explicit-any */
import { EventEmitter } from 'node:events';
import type { Request, RequestHandler, Response } from 'express';
import { beforeEach, describe, expect, it } from 'vitest';
import { Context, runWithContext } from '../../core/context.js';
import { isHttpError } from '../../core/http/HttpError.js';
import {
    acquireConcurrent,
    computeNetworkFingerprint,
    configureRateLimit,
} from '../../core/http/middleware/rateLimit.js';
import { DriverController } from './DriverController.js';

// Focused integration coverage for the concurrent-acquire path inside
// `#handleCall`. The main DriverController.test.ts boots the full
// PuterServer, but exercising concurrent-slot behaviour through real
// drivers requires real provider machinery — too much for a unit test.
// Here we instantiate the controller directly with a synthetic driver
// that carries the only field we care about (`concurrent`), then drive
// `#handleCall` through the same captureRoutes trick the main file uses.

// ── Test harness ────────────────────────────────────────────────────

const captureCallHandler = (controller: DriverController): RequestHandler => {
    let handler: RequestHandler | undefined;
    const fakeRouter = {
        post: (path: string, _opts: unknown, h: RequestHandler) => {
            if (path === '/call') handler = h;
            return fakeRouter;
        },
        get: () => fakeRouter,
        use: () => fakeRouter,
    };
    controller.registerRoutes(
        fakeRouter as unknown as Parameters<
            typeof controller.registerRoutes
        >[0],
    );
    if (!handler) throw new Error('failed to capture POST /call handler');
    return handler;
};

// `res.once('finish'|'close')` is the trigger for slot release, so the
// stub must actually be an EventEmitter — that's the contract the
// controller relies on.
class StubRes extends EventEmitter {
    statusCode = 200;
    body: unknown = undefined;
    headers: Record<string, string> = {};
    sentBody: string | undefined;
    contentType: string | undefined;
    status(code: number) {
        this.statusCode = code;
        return this;
    }
    json(body: unknown) {
        this.body = body;
        return this;
    }
    setHeader(key: string, value: string) {
        this.headers[key.toLowerCase()] = value;
        return this;
    }
    type(t: string) {
        this.contentType = t;
        return this;
    }
    send(body: string) {
        this.sentBody = body;
        return this;
    }
}

// Memory-backend counters are module-level state that persists across
// tests. To avoid one test's held slot leaking into the next we vary
// the request fingerprint per test (the helper keys off
// `req.actor?.user?.uuid || fingerprint(req)`, where fingerprint mixes
// IP + UA + accept headers).
const makeReq = (
    body: Record<string, unknown> = {},
    fingerprintTag = 'default',
): Request =>
    ({
        body,
        // Anonymous — `#handleCall` skips the permission gate when there's no
        // actor, which keeps this test focused on the concurrent path.
        actor: undefined,
        headers: { 'user-agent': fingerprintTag },
        query: {},
        ip: '127.0.0.1',
        socket: { remoteAddress: '127.0.0.1' },
    }) as unknown as Request;

// Synthetic driver with a single-slot `concurrent` cap. `ping` doesn't
// touch the network; it just returns a string so the controller can
// json-respond.
const makeSyntheticDriver = () => ({
    driverInterface: 'test-iface',
    driverName: 'test-driver',
    isDefault: true,
    concurrent: {
        default: { limit: 1 },
    },
    onServerStart() {},
    onServerPrepareShutdown() {},
    onServerShutdown() {},
    ping: async () => 'pong',
});

const buildController = (driver: ReturnType<typeof makeSyntheticDriver>) => {
    // The controller reads `this.services?.permission` only when an actor
    // is on the request; otherwise the services bag is unused. The rejection
    // paths no longer alarm, but other paths still reach the client, so keep
    // a no-op `create` stubbed.
    const clients = { alarm: { create: () => {} } };
    return new DriverController(
        {} as any,
        clients as any,
        {} as any,
        {} as any,
        { syntheticDriver: driver } as any,
    );
};

// ── Tests ───────────────────────────────────────────────────────────

describe('DriverController — concurrent acquire/release', () => {
    beforeEach(() => {
        // Memory backend is sufficient and avoids cross-test redis state.
        configureRateLimit();
    });

    // `#handleCall` writes to Context (e.g. `driverName`) which requires
    // a request scope — same as the main test file does.
    const callInScope = (
        handler: RequestHandler,
        req: Request,
        res: Response,
    ) => runWithContext({}, () => handler(req, res, () => {}));

    it('admits a call up to the per-method concurrent limit', async () => {
        const controller = buildController(makeSyntheticDriver());
        const handler = captureCallHandler(controller);

        const res = new StubRes();
        await callInScope(
            handler,
            makeReq({ interface: 'test-iface', method: 'ping' }, 'admit'),
            res as unknown as Response,
        );
        // Slot freed before next test runs.
        res.emit('finish');

        // Driver method ran and produced the wrapped envelope.
        expect(res.body).toMatchObject({
            success: true,
            result: 'pong',
            service: { name: 'test-driver' },
        });
    });

    it("rejects a second concurrent call with 429 while the first slot is still held", async () => {
        const controller = buildController(makeSyntheticDriver());
        const handler = captureCallHandler(controller);

        // First call admits and finishes synchronously — but we DO NOT
        // emit `finish`/`close`, so its slot stays held.
        const res1 = new StubRes();
        await callInScope(
            handler,
            makeReq({ interface: 'test-iface', method: 'ping' }, 'reject'),
            res1 as unknown as Response,
        );

        try {
            // Second call must throw a 429 — slot is full.
            await expect(
                callInScope(
                    handler,
                    makeReq(
                        { interface: 'test-iface', method: 'ping' },
                        'reject',
                    ),
                    new StubRes() as unknown as Response,
                ),
            ).rejects.toSatisfy(
                (e) =>
                    isHttpError(e) &&
                    (e as { statusCode: number }).statusCode === 429,
            );
        } finally {
            // Clean up so the held slot doesn't pin the bucket on subsequent
            // suites that reuse the same fingerprint.
            res1.emit('finish');
            await new Promise((r) => setImmediate(r));
        }
    });

    it('gives back the slot a call the rate limit refuses took', async () => {
        const driver = {
            ...makeSyntheticDriver(),
            rateLimit: { default: { limit: 1, window: 60_000 } },
        };
        const handler = captureCallHandler(buildController(driver));
        const req = () =>
            makeReq({ interface: 'test-iface', method: 'ping' }, 'rated');

        const res1 = new StubRes();
        await callInScope(handler, req(), res1 as unknown as Response);
        res1.emit('finish');
        await new Promise((r) => setImmediate(r));

        await expect(
            callInScope(handler, req(), new StubRes() as unknown as Response),
        ).rejects.toSatisfy(
            (e) =>
                isHttpError(e) &&
                (e as { statusCode: number }).statusCode === 429 &&
                (e as Error).message === 'Too many requests.',
        );
        await new Promise((r) => setImmediate(r));

        const slot = await acquireConcurrent(
            `driver:test-iface:ping:${computeNetworkFingerprint(req())}`,
            1,
        );
        expect(slot.ok).toBe(true);
        await slot.release();
    });

    it('takes no in-flight slot for a caller this node already refused', async () => {
        // Every acquire reaches this backend: counted, and failed open.
        let acquires = 0;
        const counting = new Proxy(
            {},
            {
                get: () => () => {
                    acquires++;
                    throw new Error('backend down');
                },
            },
        );
        configureRateLimit({ redis: counting as never });
        const driver = {
            ...makeSyntheticDriver(),
            rateLimit: { default: { limit: 1, window: 60_000 } },
            concurrent: { default: { limit: 1, backend: 'redis' } },
        };
        const handler = captureCallHandler(buildController(driver));
        const req = () =>
            makeReq({ interface: 'test-iface', method: 'ping' }, 'refused');
        const refused = (e: unknown) =>
            isHttpError(e) && (e as Error).message === 'Too many requests.';

        const res1 = new StubRes();
        await callInScope(handler, req(), res1 as unknown as Response);
        res1.emit('finish');
        await expect(
            callInScope(handler, req(), new StubRes() as unknown as Response),
        ).rejects.toSatisfy(refused);
        const before = acquires;

        await expect(
            callInScope(handler, req(), new StubRes() as unknown as Response),
        ).rejects.toSatisfy(refused);
        expect(acquires).toBe(before);
    });

    it("releases the slot on res 'finish' so the next caller is admitted", async () => {
        const controller = buildController(makeSyntheticDriver());
        const handler = captureCallHandler(controller);

        const res1 = new StubRes();
        await callInScope(
            handler,
            makeReq({ interface: 'test-iface', method: 'ping' }, 'finish'),
            res1 as unknown as Response,
        );
        // Emulate response completion.
        res1.emit('finish');
        // The release path uses `Promise.resolve().then(...)`, so flush
        // the microtask queue before re-attempting.
        await new Promise((r) => setImmediate(r));

        // A fresh call must now succeed.
        const res2 = new StubRes();
        await callInScope(
            handler,
            makeReq({ interface: 'test-iface', method: 'ping' }, 'finish'),
            res2 as unknown as Response,
        );
        res2.emit('finish');
        expect(res2.body).toMatchObject({ success: true, result: 'pong' });
    });

    it("releases on 'close' too — aborted requests don't pin the slot", async () => {
        const controller = buildController(makeSyntheticDriver());
        const handler = captureCallHandler(controller);

        const res1 = new StubRes();
        await callInScope(
            handler,
            makeReq({ interface: 'test-iface', method: 'ping' }, 'abort'),
            res1 as unknown as Response,
        );
        // Simulate the client closing the connection mid-flight.
        res1.emit('close');
        await new Promise((r) => setImmediate(r));

        const res2 = new StubRes();
        await callInScope(
            handler,
            makeReq({ interface: 'test-iface', method: 'ping' }, 'abort'),
            res2 as unknown as Response,
        );
        res2.emit('finish');
        expect(res2.body).toMatchObject({ success: true, result: 'pong' });
    });

    it('releases a slot acquired after the client has disconnected', async () => {
        const handler = captureCallHandler(buildController(makeSyntheticDriver()));
        const res1 = new StubRes();
        Object.assign(res1, { destroyed: true });
        await callInScope(handler,
            makeReq({ interface: 'test-iface', method: 'ping' }, 'already-aborted'),
            res1 as unknown as Response);
        await new Promise((resolve) => setImmediate(resolve));
        const res2 = new StubRes();
        await callInScope(handler,
            makeReq({ interface: 'test-iface', method: 'ping' }, 'already-aborted'),
            res2 as unknown as Response);
        res2.emit('finish');
        expect(res2.body).toMatchObject({ success: true, result: 'pong' });
    });

    // A driver that keeps working after the caller hangs up (async video
    // polling) must keep counting against the cap until it settles.
    it('holds the slot while the driver still works after a disconnect', async () => {
        let finish = () => {};
        const driver = {
            ...makeSyntheticDriver(),
            ping: () =>
                new Promise<string>((resolve) => {
                    finish = () => resolve('pong');
                }),
        };
        const handler = captureCallHandler(buildController(driver));
        const req = () =>
            makeReq({ interface: 'test-iface', method: 'ping' }, 'working');

        const res1 = new StubRes();
        const first = callInScope(handler, req(), res1 as unknown as Response);
        await new Promise((r) => setImmediate(r));
        res1.emit('close');
        await new Promise((r) => setImmediate(r));

        await expect(
            callInScope(handler, req(), new StubRes() as unknown as Response),
        ).rejects.toSatisfy(
            (e) =>
                isHttpError(e) &&
                (e as { statusCode: number }).statusCode === 429,
        );

        finish();
        await first;
        await new Promise((r) => setImmediate(r));
        const res2 = new StubRes();
        const second = callInScope(handler, req(), res2 as unknown as Response);
        await new Promise((r) => setImmediate(r));
        finish();
        await second;
        res2.emit('finish');
        expect(res2.body).toMatchObject({ success: true, result: 'pong' });
    });

    it('holds the slot for work a driver keeps past its response', async () => {
        let settleWork = () => {};
        const driver = {
            ...makeSyntheticDriver(),
            ping: async () => {
                Context.get('keepConcurrencySlot')?.(
                    new Promise<void>((resolve) => {
                        settleWork = resolve;
                    }),
                );
                return 'pong';
            },
        };
        const handler = captureCallHandler(buildController(driver));
        const req = () =>
            makeReq({ interface: 'test-iface', method: 'ping' }, 'kept');

        const res1 = new StubRes();
        await callInScope(handler, req(), res1 as unknown as Response);
        res1.emit('finish');
        await new Promise((r) => setImmediate(r));

        await expect(
            callInScope(handler, req(), new StubRes() as unknown as Response),
        ).rejects.toSatisfy(
            (e) =>
                isHttpError(e) &&
                (e as { statusCode: number }).statusCode === 429,
        );

        settleWork();
        await new Promise((r) => setImmediate(r));
        const res2 = new StubRes();
        await callInScope(handler, req(), res2 as unknown as Response);
        res2.emit('finish');
        settleWork();
        expect(res2.body).toMatchObject({ success: true, result: 'pong' });
    });

    it('does not attach release listeners when the driver declares no concurrent config', async () => {
        // With no spec there is nothing to release, so the gate must not
        // wire `finish`/`close` release listeners. The client-disconnect
        // hook is separate and always present: exactly one `close` listener.
        const driver = makeSyntheticDriver();
        (driver as { concurrent?: unknown }).concurrent = undefined;
        const controller = buildController(driver);
        const handler = captureCallHandler(controller);

        // Minimal `res` that only records which events get listeners.
        const listened: string[] = [];
        const bareRes = {
            statusCode: 200,
            body: undefined as unknown,
            writableFinished: false,
            once(event: string) {
                listened.push(event);
                return this;
            },
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(body: unknown) {
                this.body = body;
                return this;
            },
            setHeader() {
                return this;
            },
            type() {
                return this;
            },
            send() {
                return this;
            },
        };

        await callInScope(
            handler,
            makeReq({ interface: 'test-iface', method: 'ping' }, 'no-spec'),
            bareRes as unknown as Response,
        );
        expect(bareRes.body).toMatchObject({ success: true, result: 'pong' });
        expect(listened).toEqual(['close']);
    });
});
