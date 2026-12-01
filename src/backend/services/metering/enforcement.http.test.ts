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

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../../core/actor';
import { requireCreditsGate } from '../../core/http/middleware/gates.js';
import {
    actorMonthRecord,
    createTestUser,
    setupPuterTestEnv,
    spendAllowance,
    type PuterTestEnv,
} from '../../testUtil.js';
import type { UsageInput } from './types.js';

/**
 * What an account that has spent its whole allowance can and cannot still do,
 * over real HTTP.
 *
 * The unit tests cover the decision; this covers the wiring — that the route
 * option reaches the middleware chain, that the routes which opt out really are
 * still reachable, that KV and file calls run on the storage reserve and say
 * so, and that a hosted site keeps serving for an owner who is out of budget.
 */
describe('metering enforcement over HTTP', () => {
    let env: PuterTestEnv;

    beforeAll(async () => {
        env = await setupPuterTestEnv();
    }, 120_000);

    afterAll(async () => {
        await env?.shutdown();
    });

    const actorFor = async (username: string): Promise<Actor> => {
        const user = await env.server.stores.user.getByUsername(username);
        return { user: user! } as Actor;
    };

    /** Spend the account's whole monthly allowance, leaving the storage reserve. */
    const exhaust = async (actor: Actor): Promise<void> => {
        await spendAllowance(env.server, actor);
        expect(
            await env.server.services.metering.hasAnyUsageCached(actor),
        ).toBe(false);
    };

    /** Spend as requests admitted on the reserve would. */
    const spendOnReserve = (actor: Actor, cost: number) =>
        env.server.services.metering.batchIncrementUsages(actor, [
            {
                usageType: 'egress:bytes',
                usageAmount: 1,
                costOverride: cost,
                storageReserveCost: cost,
            },
        ]);

    /** Spend more than the reserve holds. */
    const spendReserve = async (actor: Actor): Promise<void> => {
        const metering = env.server.services.metering;
        const { monthUsageAllowance } =
            await metering.getActorSubscription(actor);
        await spendOnReserve(actor, monthUsageAllowance);
        expect(await metering.creditStateCached(actor)).toEqual({
            hasCredits: false,
            hasStorageReserve: false,
        });
    };

    const reserveUsed = async (actor: Actor) =>
        (await actorMonthRecord(env.server, actor))?.storageReserveUsed;

    /**
     * The usages buffered for `actor` while `act` runs, once its responses have
     * closed, and how much of the reserve settling them drew.
     */
    const bufferedFor = async (
        actor: Actor,
        act: () => Promise<unknown>,
        expectTypes: string[],
    ) => {
        const metering = env.server.services.metering;
        await metering.flushBufferedUsages();
        const before = (await reserveUsed(actor)) ?? 0;
        const buffered = vi.spyOn(metering, 'bufferIncrementUsages');
        const usages: UsageInput[] = [];
        try {
            await act();
            await vi.waitFor(() => {
                usages.length = 0;
                for (const [a, list] of buffered.mock.calls) {
                    if (a.user?.uuid === actor.user.uuid) usages.push(...list);
                }
                for (const type of expectTypes) {
                    expect(usages.map((u) => u.usageType)).toContain(type);
                }
            });
        } finally {
            buffered.mockRestore();
        }
        await metering.flushBufferedUsages();
        return { usages, drawn: ((await reserveUsed(actor)) ?? 0) - before };
    };

    /** Counts the `metering.out-of-credits` asks made from here on. */
    const askedForRelief = () => {
        const spy = vi.spyOn(env.server.clients.event, 'emitAndWait');
        return {
            count: () =>
                spy.mock.calls.filter(
                    ([key]) => key === 'metering.out-of-credits',
                ).length,
            restore: () => spy.mockRestore(),
        };
    };

    const expectOnReserve = (res: Response) => {
        expect(res.headers.get('x-puter-usage')).toBe('exhausted');
        expect(res.headers.get('access-control-expose-headers')).toContain(
            'X-Puter-Usage',
        );
    };
    const expectRefused = async (res: Response) => {
        expect(res.status).toBe(402);
        expect(res.headers.get('x-puter-usage')).toBeNull();
        expect(await res.json()).toMatchObject({ code: 'insufficient_funds' });
    };

    const writeFile = async (actor: Actor, path: string, body: Buffer) => {
        await env.server.services.fs.write(actor.user.id!, {
            fileMetadata: {
                path,
                size: body.byteLength,
                contentType: 'text/plain',
            },
            fileContent: body,
        });
    };

    const driverCall = (
        token: string,
        method: string,
        args: Record<string, unknown>,
    ) =>
        fetch(new URL('/drivers/call', env.apiOrigin), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
                interface: 'puter-kvstore',
                method,
                args,
            }),
        });

    it('serves files on the storage reserve, then refuses them and admits the routes that do not spend', async () => {
        const { username, token } = env.users.other;
        const actor = await actorFor(username);
        const path = `/${username}/Desktop/enforcement.txt`;
        await writeFile(actor, path, Buffer.from('contents'));

        const readUrl = new URL('/fs/read', env.apiOrigin);
        readUrl.searchParams.set('path', path);
        const auth = { Authorization: `Bearer ${token}` };

        const before = await fetch(readUrl, { headers: auth });
        expect(before.status).toBe(200);
        expect(before.headers.get('x-puter-usage')).toBeNull();

        await exhaust(actor);

        // File routes ask for relief before falling back to the reserve.
        const relief = askedForRelief();
        const onReserve = await fetch(readUrl, {
            headers: { ...auth, Origin: 'https://app.example' },
        });
        expect(onReserve.status).toBe(200);
        expectOnReserve(onReserve);
        expect(await onReserve.text()).toBe('contents');
        expect(relief.count()).toBe(1);
        relief.restore();

        const written = await fetch(new URL('/fs/write', env.apiOrigin), {
            method: 'POST',
            headers: { ...auth, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                fileMetadata: {
                    path: `/${username}/Desktop/on-reserve.txt`,
                    size: 3,
                    contentType: 'text/plain',
                },
                fileContent: 'abc',
            }),
        });
        expect(written.status).toBe(200);
        expectOnReserve(written);

        await spendReserve(actor);

        await expectRefused(await fetch(readUrl, { headers: auth }));

        // Looking at the account's own files is not spending, and neither is
        // getting rid of them — an account with no budget left still has to be
        // able to see what it has and clear it.
        const statUrl = new URL('/fs/stat', env.apiOrigin);
        const stat = await fetch(statUrl, {
            method: 'POST',
            headers: { ...auth, 'Content-Type': 'application/json' },
            body: JSON.stringify({ path }),
        });
        expect(stat.status).toBe(200);

        const readdirUrl = new URL('/fs/readdir', env.apiOrigin);
        readdirUrl.searchParams.set('path', `/${username}/Desktop`);
        const readdir = await fetch(readdirUrl, { headers: auth });
        expect(readdir.status).toBe(200);

        const remove = await fetch(new URL('/fs/delete', env.apiOrigin), {
            method: 'POST',
            headers: { ...auth, 'Content-Type': 'application/json' },
            body: JSON.stringify({ path }),
        });
        expect(remove.status).toBe(200);
    });

    it('serves KV on the storage reserve, then refuses a read but not a delete, and never a worker session', async () => {
        const { username, token, workerToken } = env.users.admin;
        const actor = await actorFor(username);

        const first = await driverCall(token, 'set', { key: 'k', value: 'v' });
        expect(first.status).toBe(200);
        expect(first.headers.get('x-puter-usage')).toBeNull();

        await exhaust(actor);

        // KV never asks for relief, so running out triggers no charge.
        const relief = askedForRelief();
        const reserveGet = await driverCall(token, 'get', { key: 'k' });
        expect(reserveGet.status).toBe(200);
        expectOnReserve(reserveGet);
        expect((await reserveGet.json()).result).toBe('v');
        const reserveSet = await driverCall(token, 'set', {
            key: 'k2',
            value: 'v',
        });
        expect(reserveSet.status).toBe(200);
        expectOnReserve(reserveSet);

        await spendReserve(actor);

        await expectRefused(await driverCall(token, 'get', { key: 'k' }));
        expect(relief.count()).toBe(0);
        relief.restore();

        // Naming what is stored is how the account decides what to delete, so
        // the keys-only form of `list` stays open while the forms that hand
        // back the values do not.
        const keys = await driverCall(token, 'list', { as: 'keys' });
        expect(keys.status).toBe(200);
        expect((await keys.json()).result).toContain('k');
        expect((await driverCall(token, 'list', {})).status).toBe(402);
        expect((await driverCall(token, 'list', { as: 'values' })).status).toBe(
            402,
        );

        expect((await driverCall(token, 'del', { key: 'k' })).status).toBe(200);

        // Same account, worker credential: a deployed program keeps running.
        const workerGet = await driverCall(workerToken, 'get', { key: 'k' });
        expect(workerGet.status).toBe(200);
        expect((await workerGet.json()).success).toBe(true);
    });

    it('refuses a token-read, which authenticates itself past the gate chain', async () => {
        const { username } = env.users.user;
        const actor = await actorFor(username);
        const path = `/${username}/Desktop/token-read.txt`;
        await writeFile(actor, path, Buffer.from('contents'));
        const entry = (await env.server.stores.fsEntry.getEntryByPath(path))!;

        const accessToken = await env.server.services.auth.createAccessToken(
            actor as never,
            [[`fs:${entry.uuid}:read`]],
            { label: 'enforcement-token-read' },
        );

        const url = new URL('/token-read', env.apiOrigin);
        url.searchParams.set('uid', entry.uuid);
        url.searchParams.set('token', accessToken);

        expect((await fetch(url)).status).toBe(200);

        await exhaust(actor);

        const relief = askedForRelief();
        const onReserve = await fetch(url);
        expect(onReserve.status).toBe(200);
        expectOnReserve(onReserve);

        await spendReserve(actor);

        await expectRefused(await fetch(url));
        expect(relief.count()).toBe(0);
        relief.restore();
    });

    const freshUser = (username: string) =>
        createTestUser(env.server, { username, password: 'password' });

    it('refuses every other metered surface while KV runs on the reserve', async () => {
        const { username, token, apiToken } = await freshUser('reserve-ai');
        const actor = await actorFor(username);
        await exhaust(actor);
        expect(
            await env.server.services.metering.creditStateCached(actor),
        ).toEqual({ hasCredits: false, hasStorageReserve: true });

        expect(
            (await driverCall(token, 'set', { key: 'k', value: 'v' })).status,
        ).toBe(200);

        const chat = await fetch(new URL('/drivers/call', env.apiOrigin), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiToken}`,
            },
            body: JSON.stringify({
                interface: 'puter-chat-completion',
                method: 'complete',
                args: {
                    model: 'costly',
                    messages: [{ role: 'user', content: 'hi' }],
                },
            }),
        });
        await expectRefused(chat);

        // A route that declares `requireCredits: true` admits on credits only.
        const gate = requireCreditsGate(env.server.services.metering, {});
        const next = vi.fn();
        await gate(
            { actor } as never,
            { headersSent: false, getHeader: () => undefined } as never,
            next,
        );
        expect(next).toHaveBeenCalledWith(
            expect.objectContaining({ statusCode: 402 }),
        );
    });

    it('shows no reserve in the usage an account reads', async () => {
        const { username, token } = await freshUser('reserve-usage');
        const actor = await actorFor(username);
        await exhaust(actor);
        await spendOnReserve(actor, 100);
        expect(await reserveUsed(actor)).toBe(100);

        const res = await fetch(new URL('/metering/usage', env.apiOrigin), {
            headers: { Authorization: `Bearer ${token}` },
        });
        expect(res.status).toBe(200);
        const body = await res.text();
        expect(body).not.toContain('storageReserve');
        expect(JSON.parse(body).allowanceInfo.remaining).toBe(0);
    });

    // Guards every path that admits on the reserve: one that forgot to tag
    // its usage would run on the reserve without drawing on it.
    it('charges each surface that admits on the reserve to it', async () => {
        const { username, token } = await freshUser('reserve-surfaces');
        const actor = await actorFor(username);
        const desktop = `/${username}/Desktop`;
        const source = `${desktop}/source.txt`;
        await writeFile(actor, source, Buffer.from('contents'));
        const entry = (await env.server.stores.fsEntry.getEntryByPath(source))!;
        const accessToken = await env.server.services.auth.createAccessToken(
            actor as never,
            [[`fs:${entry.uuid}:read`]],
            { label: 'reserve-surfaces' },
        );
        const tokenRead = new URL('/token-read', env.apiOrigin);
        tokenRead.searchParams.set('uid', entry.uuid);
        tokenRead.searchParams.set('token', accessToken);
        await exhaust(actor);

        const post = (route: string, body: unknown) =>
            fetch(new URL(route, env.apiOrigin), {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(body),
            });
        const surfaces: Array<[string, () => Promise<Response>]> = [
            [
                'kv set',
                () => driverCall(token, 'set', { key: 'k', value: 'v' }),
            ],
            ['kv get', () => driverCall(token, 'get', { key: 'k' })],
            ['kv list', () => driverCall(token, 'list', {})],
            [
                'fs write',
                () =>
                    post('/fs/write', {
                        fileMetadata: {
                            path: `${desktop}/written.txt`,
                            size: 3,
                            contentType: 'text/plain',
                        },
                        fileContent: 'abc',
                    }),
            ],
            [
                'copy',
                () =>
                    post('/copy', {
                        source,
                        destination: `/${username}/Documents`,
                    }),
            ],
            [
                'sign',
                () =>
                    post('/sign', {
                        items: [{ path: source, action: 'read' }],
                    }),
            ],
            ['token-read', () => fetch(tokenRead)],
            [
                'batch',
                () =>
                    post('/batch', {
                        operations: [{ op: 'mkdir', path: `${desktop}/made` }],
                    }),
            ],
        ];
        const metering = env.server.services.metering;
        for (const [surface, call] of surfaces) {
            const before = (await reserveUsed(actor)) ?? 0;
            const res = await call();
            expect(res.status, surface).toBe(200);
            expectOnReserve(res);
            await res.arrayBuffer();
            await vi.waitFor(async () => {
                await metering.flushBufferedUsages();
                expect(
                    (await reserveUsed(actor)) ?? 0,
                    surface,
                ).toBeGreaterThan(before);
            });
        }
    });

    it('charges a read admitted on the reserve for its storage op and egress, and a stat nothing', async () => {
        const { username, token } = await freshUser('reserve-read');
        const actor = await actorFor(username);
        const path = `/${username}/Desktop/reserve-read.txt`;
        await writeFile(actor, path, Buffer.from('contents'));
        await exhaust(actor);
        const auth = { Authorization: `Bearer ${token}` };

        const readUrl = new URL('/fs/read', env.apiOrigin);
        readUrl.searchParams.set('path', path);
        const read = await bufferedFor(actor, async () => {
            const res = await fetch(readUrl, { headers: auth });
            expect(res.status).toBe(200);
            expectOnReserve(res);
            await res.text();
        }, ['egress:bytes', 'storage:read:ops']);
        for (const usage of read.usages) {
            expect(usage.storageReserveCost).toBe(usage.costOverride);
        }
        const cost = read.usages.reduce((n, u) => n + (u.costOverride ?? 0), 0);
        expect(cost).toBeGreaterThan(0);
        expect(read.drawn).toBeCloseTo(cost, 6);

        // Describing a file was never gated, so its egress isn't the reserve's.
        const stat = await bufferedFor(actor, async () => {
            const res = await fetch(new URL('/fs/stat', env.apiOrigin), {
                method: 'POST',
                headers: { ...auth, 'Content-Type': 'application/json' },
                body: JSON.stringify({ path }),
            });
            expect(res.status).toBe(200);
            await res.text();
        }, ['egress:bytes']);
        for (const usage of stat.usages) {
            expect(usage.storageReserveCost).toBeUndefined();
        }
        expect(stat.drawn).toBe(0);
    });

    it('keeps serving a hosted site whose owner is out of budget, off the reserve', async () => {
        const { username } = await freshUser('reserve-site');
        const actor = await actorFor(username);
        const home = await env.server.stores.fsEntry.getEntryByPath(
            `/${username}`,
        );
        const subdomain = `enforcement-${Math.random().toString(36).slice(2, 8)}`;
        await env.server.stores.subdomain.create({
            userId: actor.user.id!,
            subdomain,
            rootDirId: home!.id,
        });
        await writeFile(
            actor,
            `/${username}/index.html`,
            Buffer.from('<html>hosted</html>'),
        );

        await exhaust(actor);

        const port = new URL(env.origin).port;
        const served = await bufferedFor(actor, async () => {
            const site = await fetch(
                `http://${subdomain}.site.puter.localhost:${port}/index.html`,
            );
            // Visitors have no say in the owner's balance, so hosting is
            // metered and never gated.
            expect(site.status).toBe(200);
            expect(site.headers.get('x-puter-usage')).toBeNull();
            expect(await site.text()).toContain('hosted');
        }, ['egress:bytes']);
        for (const usage of served.usages) {
            expect(usage.storageReserveCost).toBeUndefined();
        }
        expect(served.drawn).toBe(0);
    });
});
