// This tests wisp controller but not wisp itself. That is out of process and out of this repo
// This simply tests the authentication methods that puter wisp expects and uses.
import type { Request, Response } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { makeActor, type Actor } from '../../core/actor.js';
import { PuterRouter } from '../../core/http/PuterRouter.js';
import { PuterServer } from '../../server.js';
import { createTestUser, setupTestServer } from '../../testUtil.js';
import { WISP_VERIFY_LIMIT, type WispController } from './WispController.js';

let server: PuterServer;
let controller: WispController;
let createHandler: Function;
let verifyHandler: Function;
let usageHandler: Function;
let checkHandler: Function;
let routeOptions: (path: string) => Record<string, unknown>;

beforeAll(async () => {
    server = await setupTestServer({
        wisp: {
            server: 'wss://wisp.test',
            internal_auth_secret: 'relay-secret',
        },
    });
    controller = server.controllers.wisp as unknown as WispController;

    const router = new PuterRouter();
    controller.registerRoutes(router);

    createHandler = router.routes.find(
        (r) => r.path === '/wisp/relay-token/create',
    )!.handler;
    verifyHandler = router.routes.find(
        (r) => r.path === '/wisp/relay-token/verify',
    )!.handler;
    usageHandler = router.routes.find((r) => r.path === '/wisp/usage')!.handler;
    checkHandler = router.routes.find((r) => r.path === '/wisp/check')!.handler;
    routeOptions = (path) =>
        router.routes.find((r) => r.path === path)!.options as Record<
            string,
            unknown
        >;
});

afterAll(async () => {
    await server?.shutdown();
});

interface CapturedResponse {
    statusCode: number;
    body: unknown;
}

const makeReq = (init: {
    body?: unknown;
    headers?: Record<string, string>;
    actor?: unknown;
}): Request => {
    return {
        body: init.body ?? {},
        query: {},
        headers: init.headers ?? {},
        actor: init.actor,
    } as unknown as Request;
};

const makeRes = () => {
    const captured: CapturedResponse = { statusCode: 200, body: undefined };
    const res = {
        json: vi.fn((value: unknown) => {
            captured.body = value;
            return res;
        }),
        status: vi.fn((code: number) => {
            captured.statusCode = code;
            return res;
        }),
        setHeader: vi.fn(() => res),
        set: vi.fn(() => res),
        send: vi.fn((value: unknown) => {
            captured.body = value;
            return res;
        }),
        end: vi.fn(() => res),
    };
    return { res: res as unknown as Response, captured };
};

describe('WispController', () => {
    it('puts the relay endpoints behind the wisp internal secret', () => {
        for (const path of ['/wisp/usage', '/wisp/check']) {
            const internalAuth = routeOptions(path).internalAuth as (
                config: unknown,
            ) => string | undefined;
            expect(
                internalAuth({ wisp: { internal_auth_secret: 'secret' } }),
            ).toBe('secret');
            expect(internalAuth({})).toBeUndefined();
        }
    });

    describe('create', () => {
        it('returns a token and server for an authenticated user', async () => {
            const { res, captured } = makeRes();
            const req = makeReq({
                actor: {
                    user: {
                        uuid: '00000000-0000-0000-0000-000000000001',
                    },
                },
            });
            await createHandler(req, res);

            const body = captured.body as { token: string; server: string };
            expect(body.token).toBeDefined();
            expect(typeof body.token).toBe('string');
            expect(body.token.length).toBeGreaterThan(0);
            expect(body.server).toBe('wss://wisp.test');
        });

        it('returns a guest token when actor has no user uuid', async () => {
            const { res, captured } = makeRes();
            const req = makeReq({ actor: { user: {} } });
            await createHandler(req, res);

            const body = captured.body as { token: string; server: string };
            expect(body.token).toBeDefined();
            expect(typeof body.token).toBe('string');
            expect(body.server).toBe('wss://wisp.test');
        });

        it('returns a guest token when actor is absent', async () => {
            const { res, captured } = makeRes();
            const req = makeReq({});
            await createHandler(req, res);

            const body = captured.body as { token: string; server: string };
            expect(body.token).toBeDefined();
            expect(body.server).toBe('wss://wisp.test');
        });

        it('returns null server when wisp config has no server', async () => {
            const minServer = await setupTestServer();
            const minController = minServer.controllers
                .wisp as unknown as WispController;
            try {
                const router = new PuterRouter();
                minController.registerRoutes(router);
                const handler = router.routes.find(
                    (r) => r.path === '/wisp/relay-token/create',
                )!.handler;

                const { res, captured } = makeRes();
                await handler(makeReq({ actor: { user: {} } }), res);

                const body = captured.body as {
                    token: string;
                    server: unknown;
                };
                expect(body.server).toBeNull();
            } finally {
                await minServer.shutdown();
            }
        });
    });

    describe('verify', () => {
        const relayTokenFor = async (actor: unknown) => {
            const { res, captured } = makeRes();
            await createHandler(makeReq({ actor }), res);
            return (captured.body as { token: string }).token;
        };

        const verifyStatus = async (token: string) => {
            const { res, captured } = makeRes();
            try {
                await verifyHandler(makeReq({ body: { token } }), res);
                return captured.statusCode;
            } catch (e) {
                return (e as { statusCode: number }).statusCode;
            }
        };

        const freshUser = async () => {
            const username = `wisp_${Math.random().toString(36).slice(2, 10)}`;
            const creds = await createTestUser(server, {
                username,
                password: 'wisp-test-password',
            });
            const row = (await server.stores.user.getByUsername(username))!;
            const actorFor = async (token: string) =>
                (await server.services.auth.authenticateFromToken(token))!;
            return {
                row,
                sessionActor: await actorFor(creds.token),
                apiTokenActor: await actorFor(creds.apiToken),
                apiToken: creds.apiToken,
            };
        };

        it('verifies a token minted by a live session', async () => {
            const { sessionActor } = await freshUser();
            const token = await relayTokenFor(sessionActor);

            const { res, captured } = makeRes();
            await verifyHandler(makeReq({ body: { token } }), res);

            expect(captured.statusCode).toBe(200);
            expect((captured.body as { allow: boolean }).allow).toBe(true);
        });

        it("names the token's user so the relay can report its usage", async () => {
            const { row, sessionActor } = await freshUser();
            const token = await relayTokenFor(sessionActor);

            const { res, captured } = makeRes();
            await verifyHandler(makeReq({ body: { token } }), res);

            expect(captured.body).toMatchObject({
                allow: true,
                user: `${row.uuid}:${sessionActor.session!.uid}`,
            });
        });

        it('names only the account for a token with no session claim', async () => {
            const { row } = await freshUser();
            const token = server.services.token.sign(
                'wisp',
                { $: 'token:wisp', $v: '0.0.0', user_uid: row.uuid },
                { expiresIn: '1d' },
            );

            const { res, captured } = makeRes();
            await verifyHandler(makeReq({ body: { token } }), res);

            expect(captured.body).toMatchObject({ user: row.uuid });
        });

        it('rejects a token once the account is suspended', async () => {
            const { row, sessionActor } = await freshUser();
            const token = await relayTokenFor(sessionActor);

            await server.stores.user.update(row.id, { suspended: 1 });

            expect(await verifyStatus(token)).toBe(403);
        });

        it('rejects a token once the account is pending verification', async () => {
            const { row, sessionActor } = await freshUser();
            const token = await relayTokenFor(sessionActor);

            await server.stores.user.update(row.id, {
                requires_email_confirmation: 1,
                email_confirmed: 0,
            });

            expect(await verifyStatus(token)).toBe(403);
        });

        it('rejects a token whose user no longer exists', async () => {
            const token = await relayTokenFor({
                user: { uuid: '00000000-0000-0000-0000-000000000001' },
            });

            expect(await verifyStatus(token)).toBe(403);
        });

        it('rejects a token once its session is revoked', async () => {
            const { sessionActor } = await freshUser();
            const token = await relayTokenFor(sessionActor);
            expect(await verifyStatus(token)).toBe(200);

            await server.services.auth.revokeSession(sessionActor.session!.uid);

            expect(await verifyStatus(token)).toBe(403);
        });

        it('binds a token minted by an access token to that token', async () => {
            const { sessionActor, apiTokenActor, apiToken } = await freshUser();
            const token = await relayTokenFor(apiTokenActor);
            expect(await verifyStatus(token)).toBe(200);

            await server.services.auth.revokeAccessToken(
                sessionActor,
                apiToken,
            );

            expect(await verifyStatus(token)).toBe(403);
        });

        it('binds a token minted by an access token to that token while the replica lags', async () => {
            const { sessionActor, apiTokenActor, apiToken } = await freshUser();
            const db = server.clients.db;
            const original = db.read.bind(db);
            const spy = vi
                .spyOn(db, 'read')
                .mockImplementation(async (sql: string, params?: unknown[]) =>
                    sql.includes(
                        "FROM `sessions` WHERE `kind` = 'access_token'",
                    )
                        ? []
                        : original(sql, params),
                );
            let token: string;
            try {
                token = await relayTokenFor(apiTokenActor);
            } finally {
                spy.mockRestore();
            }
            expect(await verifyStatus(token)).toBe(200);

            await server.services.auth.revokeAccessToken(
                sessionActor,
                apiToken,
            );

            expect(await verifyStatus(token)).toBe(403);
        });

        it('applies the account checks to a token with no session claim', async () => {
            const { row } = await freshUser();
            const token = server.services.token.sign(
                'wisp',
                { $: 'token:wisp', $v: '0.0.0', user_uid: row.uuid },
                { expiresIn: '1d' },
            );
            expect(await verifyStatus(token)).toBe(200);

            await server.stores.user.update(row.id, { suspended: 1 });

            expect(await verifyStatus(token)).toBe(403);
        });

        it('verifies a valid guest token', async () => {
            const { res: createRes, captured: createCaptured } = makeRes();
            await createHandler(makeReq({ actor: { user: {} } }), createRes);
            const token = (createCaptured.body as { token: string }).token;

            const { res, captured } = makeRes();
            await verifyHandler(makeReq({ body: { token } }), res);

            expect(captured.statusCode).toBe(200);
            const body = captured.body as { allow: boolean; user: unknown };
            expect(body.allow).toBe(true);
            expect(body.user).toBeNull();
        });

        // Every request here has the same (absent) address, as checks
        // forwarded by one relay do.
        const VERIFY_LIMIT = WISP_VERIFY_LIMIT.limit;

        it('limits checks per account, not per address', async () => {
            const first = await freshUser();
            const token = await relayTokenFor(first.sessionActor);
            for (let i = 0; i < VERIFY_LIMIT; i++) {
                expect(await verifyStatus(token)).toBe(200);
            }
            expect(await verifyStatus(token)).toBe(429);

            // Another token for the same account spends the same budget.
            const second = await relayTokenFor(first.apiTokenActor);
            expect(await verifyStatus(second)).toBe(429);

            const other = await freshUser();
            expect(
                await verifyStatus(await relayTokenFor(other.sessionActor)),
            ).toBe(200);
        });

        it('does not charge an account for a token with a bad signature', async () => {
            const { sessionActor } = await freshUser();
            const token = await relayTokenFor(sessionActor);
            const [header, payload, signature] = token.split('.');
            const forged = `${header}.${payload}.${signature!.split('').reverse().join('')}`;
            expect(forged).not.toBe(token);

            for (let i = 0; i <= VERIFY_LIMIT; i++) {
                expect(await verifyStatus(forged)).toBe(403);
            }
            expect(await verifyStatus(token)).toBe(200);
        });

        it('gives each guest token its own budget', async () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            let first: string;
            let second: string;
            try {
                first = await relayTokenFor(undefined);
                second = await relayTokenFor(undefined);
            } finally {
                vi.useRealTimers();
            }
            expect(first).not.toBe(second);
            for (let i = 0; i < VERIFY_LIMIT; i++) {
                expect(await verifyStatus(first)).toBe(200);
            }
            expect(await verifyStatus(first)).toBe(429);
            expect(await verifyStatus(second)).toBe(200);
        });

        it('rejects when token is missing', async () => {
            await expect(
                verifyHandler(makeReq({ body: {} }), makeRes().res),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('rejects when token is not a string', async () => {
            await expect(
                verifyHandler(
                    makeReq({ body: { token: 12345 } }),
                    makeRes().res,
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        });

        it('rejects an invalid/tampered token', async () => {
            await expect(
                verifyHandler(
                    makeReq({ body: { token: 'not-a-valid-jwt' } }),
                    makeRes().res,
                ),
            ).rejects.toMatchObject({ statusCode: 403 });
        });
    });
});

describe('WispController relay usage', () => {
    const makeUser = async () => {
        const username = `wispu_${Math.random().toString(36).slice(2, 10)}`;
        return server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
            requires_email_confirmation: false,
        } as never);
    };

    type TestUser = Awaited<ReturnType<typeof makeUser>>;

    // The same actor shape the controller charges, so both resolve one plan.
    const actorOf = (user: TestUser): Actor =>
        makeActor({
            user: {
                uuid: user.uuid,
                id: user.id,
                username: user.username,
                email: user.email ?? null,
            },
        });

    const wispUsage = async (user: TestUser) => {
        const { usage } =
            await server.services.metering.getActorCurrentMonthUsageDetails(
                actorOf(user),
            );
        const read = (type: string) =>
            (usage as Record<string, { units?: number; cost?: number }>)[type];
        return {
            up: read('wisp:upload-bytes'),
            down: read('wisp:download-bytes'),
        };
    };

    /** Spend the account's whole monthly allowance. */
    const exhaust = async (user: TestUser) => {
        const metering = server.services.metering;
        const actor = actorOf(user);
        const sub = await metering.getActorSubscription(actor);
        await metering.incrementUsage(
            actor,
            'egress:bytes',
            1,
            sub.monthUsageAllowance,
        );
        expect(await metering.hasAnyUsageCached(actor)).toBe(false);
    };

    const entry = (uuid: string, up: number, down: number) => ({
        user: `user:${uuid}`,
        type: 'password',
        name: uuid,
        up,
        down,
    });

    const batch = (users: unknown[], batchId = uuidv4()) => ({
        version: 1,
        batch_id: batchId,
        server: 'test-relay',
        instance: uuidv4(),
        seq: 0,
        period_start_ms: 0,
        period_end_ms: 1,
        users,
    });

    const push = async (body: unknown) => {
        const { res, captured } = makeRes();
        await usageHandler(makeReq({ body }), res);
        return captured;
    };

    /** Runs `fn` with `wisp.get-price` answering as `price` does. */
    const withPrice = async (
        price: (event: {
            uploadPerByte: unknown;
            downloadPerByte: unknown;
        }) => void,
        fn: () => Promise<void>,
    ) => {
        const handler = (_key: unknown, event: unknown) =>
            price(
                event as { uploadPerByte: unknown; downloadPerByte: unknown },
            );
        server.clients.event.on('wisp.get-price', handler as never);
        try {
            await fn();
        } finally {
            server.clients.event.off('wisp.get-price', handler as never);
        }
    };

    const priced = (event: {
        uploadPerByte: unknown;
        downloadPerByte: unknown;
    }) => {
        event.uploadPerByte = 1;
        event.downloadPerByte = 1;
    };

    it('charges each account for both directions at the hooked price', async () => {
        const user = await makeUser();
        await withPrice(
            (event) => {
                event.uploadPerByte = 2;
                event.downloadPerByte = 3;
            },
            async () => {
                const reply = await push(
                    batch([entry(user.uuid, 1_000, 3_000)]),
                );
                expect(reply.statusCode).toBe(200);
                expect(reply.body).toEqual({ disconnect: [] });
            },
        );

        const { up, down } = await wispUsage(user);
        expect(up?.units).toBe(1_000);
        expect(up?.cost).toBe(2_000);
        expect(down?.units).toBe(3_000);
        expect(down?.cost).toBe(9_000);
    });

    it('records unpriced traffic at no cost', async () => {
        const user = await makeUser();
        expect(
            (await push(batch([entry(user.uuid, 100, 200)]))).statusCode,
        ).toBe(200);
        const { up, down } = await wispUsage(user);
        expect(up?.units).toBe(100);
        expect(up?.cost ?? 0).toBe(0);
        expect(down?.units).toBe(200);
        expect(down?.cost ?? 0).toBe(0);
    });

    it('ignores an unusable hooked price', async () => {
        const user = await makeUser();
        await withPrice(
            (event) => {
                event.uploadPerByte = -1;
                event.downloadPerByte = 'a lot';
            },
            async () => {
                await push(batch([entry(user.uuid, 100, 200)]));
            },
        );
        const { up, down } = await wispUsage(user);
        expect(up?.units).toBe(100);
        expect(up?.cost ?? 0).toBe(0);
        expect(down?.cost ?? 0).toBe(0);
    });

    it('charges a resent batch once and acknowledges the resend', async () => {
        const user = await makeUser();
        const body = batch([entry(user.uuid, 500, 500)]);

        expect((await push(body)).statusCode).toBe(200);
        const resend = await push(body);
        expect(resend.statusCode).toBe(409);
        expect(resend.body).toEqual({ disconnect: [] });

        const { up, down } = await wispUsage(user);
        expect(up?.units).toBe(500);
        expect(down?.units).toBe(500);
    });

    it('skips users that are not Puter accounts and raises an alarm', async () => {
        const spy = vi.spyOn(server.services.metering, 'batchIncrementUsages');
        const alarm = vi.spyOn(server.clients.alarm, 'create');
        try {
            const reply = await push(
                batch([
                    {
                        user: 'ip:203.0.113.7',
                        type: 'ip',
                        addr: '203.0.113.7',
                        prefix: 32,
                        up: 10,
                        down: 10,
                    },
                    {
                        user: `client:${uuidv4()}`,
                        type: 'client',
                        id: uuidv4(),
                        up: 10,
                        down: 10,
                    },
                    entry('not-a-uuid', 10, 10),
                ]),
            );
            expect(reply.statusCode).toBe(200);
            expect(reply.body).toEqual({ disconnect: [] });
            expect(spy).not.toHaveBeenCalled();
            expect(alarm).toHaveBeenCalledWith(
                'wisp_usage_unbilled',
                expect.any(String),
                expect.objectContaining({ users: 3, bytes: 60 }),
                'info',
                { channel: 'billing' },
            );
        } finally {
            spy.mockRestore();
            alarm.mockRestore();
        }
    });

    it('charges an account once for the traffic of all its sessions', async () => {
        const user = await makeUser();
        const reply = await push(
            batch([
                entry(`${user.uuid}:${uuidv4()}`, 100, 10),
                entry(`${user.uuid}:${uuidv4()}`, 200, 20),
                entry(user.uuid, 300, 30),
            ]),
        );
        expect(reply.statusCode).toBe(200);

        const { up, down } = await wispUsage(user);
        expect(up?.units).toBe(600);
        expect(down?.units).toBe(60);
    });

    it('disconnects only the relay users whose session has ended', async () => {
        const user = await makeUser();
        const sessionOf = async () =>
            (await server.services.auth.createSessionToken(user, {})).session
                .uuid;
        const live = await sessionOf();
        const ended = await sessionOf();
        await server.services.auth.revokeSession(ended);

        const reply = await push(
            batch([
                entry(`${user.uuid}:${live}`, 10, 10),
                entry(`${user.uuid}:${ended}`, 10, 10),
                entry(user.uuid, 10, 10),
            ]),
        );

        expect(reply.body).toEqual({
            disconnect: [
                {
                    user: `user:${user.uuid}:${ended}`,
                    reason: 'forbidden',
                    cache_secs: 60,
                },
            ],
        });
    });

    it('charges a suspended account and disconnects all of it', async () => {
        const user = await makeUser();
        await server.stores.user.update(user.id, { suspended: 1 });
        const session = `${user.uuid}:${uuidv4()}`;

        const reply = await push(
            batch([entry(user.uuid, 100, 0), entry(session, 100, 0)]),
        );

        const forbidden = (name: string) => ({
            user: `user:${name}`,
            reason: 'forbidden',
            cache_secs: 60,
        });
        expect(reply.body).toEqual({
            disconnect: [forbidden(user.uuid), forbidden(session)],
        });
        expect((await wispUsage(user)).up?.units).toBe(200);
    });

    it('disconnects an account that no longer exists', async () => {
        const gone = uuidv4();
        const reply = await push(batch([entry(gone, 10, 10)]));
        expect(reply.body).toEqual({
            disconnect: [
                {
                    user: `user:${gone}`,
                    reason: 'forbidden',
                    cache_secs: 60,
                },
            ],
        });
    });

    it('names accounts left without credit for disconnection', async () => {
        const broke = await makeUser();
        const funded = await makeUser();
        await exhaust(broke);
        const body = () =>
            batch([entry(broke.uuid, 100, 100), entry(funded.uuid, 100, 100)]);

        await withPrice(priced, async () => {
            expect((await push(body())).body).toEqual({
                disconnect: [
                    {
                        user: `user:${broke.uuid}`,
                        reason: 'insufficient_funds',
                        cache_secs: 60,
                    },
                ],
            });
        });
        expect((await wispUsage(broke)).up?.units).toBe(100);

        // A free relay turns no one away for lack of credit.
        expect((await push(body())).body).toEqual({ disconnect: [] });
    });

    it('frees the batch id when charging fails, so a resend is charged', async () => {
        const user = await makeUser();
        const body = batch([entry(user.uuid, 700, 0)]);
        const spy = vi
            .spyOn(server.stores.user, 'getByUuids')
            .mockRejectedValueOnce(new Error('database down'));
        try {
            await expect(push(body)).rejects.toThrow('database down');
        } finally {
            spy.mockRestore();
        }

        expect((await push(body)).statusCode).toBe(200);
        expect((await wispUsage(user)).up?.units).toBe(700);
    });

    it('rejects malformed batches and raises an alarm', async () => {
        const alarm = vi.spyOn(server.clients.alarm, 'create');
        try {
            for (const body of [
                undefined,
                { ...batch([]), version: 2 },
                { ...batch([]), batch_id: 'nope' },
                { ...batch([]), users: 'nope' },
            ]) {
                await expect(push(body)).rejects.toMatchObject({
                    statusCode: 400,
                });
            }
            expect(alarm).toHaveBeenCalledTimes(4);
            expect(alarm).toHaveBeenLastCalledWith(
                'wisp_usage_batch_refused',
                expect.stringContaining('`users`'),
                expect.objectContaining({ server: 'test-relay' }),
                'info',
                { channel: 'billing' },
            );
        } finally {
            alarm.mockRestore();
        }
    });

    describe('check', () => {
        const check = async (body: unknown) => {
            const { res, captured } = makeRes();
            await checkHandler(makeReq({ body }), res);
            return captured.body;
        };
        const request = (uuid: string) => ({
            version: 1,
            server: 'test-relay',
            user: `user:${uuid}`,
            type: 'password',
            name: uuid,
        });

        it('lets in an account with credit', async () => {
            const user = await makeUser();
            expect(await check(request(user.uuid))).toEqual({ blocked: false });
        });

        it('lets in an account named with its session', async () => {
            const user = await makeUser();
            expect(await check(request(`${user.uuid}:${uuidv4()}`))).toEqual({
                blocked: false,
            });
        });

        it('turns away an account without credit, unless the relay is free', async () => {
            const user = await makeUser();
            await exhaust(user);
            await withPrice(priced, async () => {
                expect(await check(request(user.uuid))).toEqual({
                    blocked: true,
                    reason: 'insufficient_funds',
                    cache_secs: 60,
                });
            });
            expect(await check(request(user.uuid))).toEqual({ blocked: false });
        });

        it('turns away a suspended account', async () => {
            const user = await makeUser();
            await server.stores.user.update(user.id, { suspended: 1 });
            expect(await check(request(user.uuid))).toEqual({
                blocked: true,
                reason: 'forbidden',
                cache_secs: 60,
            });
        });

        it('turns away an unknown account', async () => {
            expect(await check(request(uuidv4()))).toMatchObject({
                blocked: true,
                reason: 'forbidden',
            });
        });

        it('lets in users that are not Puter accounts', async () => {
            expect(
                await check({
                    version: 1,
                    server: 'test-relay',
                    user: 'ip:203.0.113.7',
                    type: 'ip',
                    addr: '203.0.113.7',
                    prefix: 32,
                }),
            ).toEqual({ blocked: false });
        });

        it('rejects a missing body', async () => {
            await expect(check(undefined)).rejects.toMatchObject({
                statusCode: 400,
            });
        });
    });
});
