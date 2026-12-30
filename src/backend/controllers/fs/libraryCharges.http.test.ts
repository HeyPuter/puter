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

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ReadUnansweredError } from '../../clients/database/DatabaseClient.js';
import { type Actor, makeActor } from '../../core/actor.js';
import { STORAGE_OP_COSTS } from '../../services/metering/costs.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import {
    createTestUser,
    flushUsage,
    setupPuterTestEnv,
    spendAllowance,
    type PuterTestEnv,
} from '../../testUtil.js';
import type { IConfig } from '../../types.js';

type User = { actor: Actor; id: number; token: string; home: string };
type Charge = keyof typeof STORAGE_OP_COSTS;

const LIBRARY_CHARGES: Charge[] = [
    'storage:metadata:write',
    'storage:search:ms',
];

describe('what metadata and searches cost', () => {
    let env: PuterTestEnv;
    /** The server's own, which it reads the switches from as it goes. */
    let config: IConfig;

    beforeAll(async () => {
        env = await setupPuterTestEnv({
            fileLibrary: { metadata: true },
        } as IConfig);
        ({ config } = env.server.services.fileMetadata as unknown as {
            config: IConfig;
        });
    }, 180_000);

    afterAll(async () => {
        await env?.shutdown();
    });

    // -- Helpers ----------------------------------------------------------

    const makeUser = async (): Promise<User> => {
        const user = await createTestUser(env.server, {
            username: `chg${randomUUID().slice(0, 8)}`,
            password: 'puter-test-user-password',
        });
        const row = (await env.server.stores.user.getByUsername(
            user.username,
        ))!;
        return {
            actor: makeActor({ user: row }),
            id: row.id,
            token: user.token,
            home: `/${user.username}`,
        };
    };

    const post = async (user: User, route: string, body: unknown) => {
        const res = await fetch(new URL(route, env.apiOrigin), {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${user.token}`,
            },
            body: JSON.stringify(body),
        });
        return { status: res.status, json: await res.json() };
    };

    const write = async (user: User, name: string): Promise<FSEntry> => {
        const { fsEntry } = await env.server.services.fs.write(user.id, {
            fileMetadata: {
                path: `${user.home}/Documents/${name}`,
                size: 1,
                contentType: 'text/plain',
                createMissingParents: true,
            },
            fileContent: 'x',
        });
        return fsEntry;
    };

    const setNote = (user: User, entries: FSEntry[], note: string) =>
        post(user, '/fs/metadata/set', {
            uids: entries.map(({ uuid }) => uuid),
            changes: { note },
        });

    /** What `act` charges `user` for metadata and searches, by type. */
    const chargedFor = async (user: User, act: () => Promise<unknown>) => {
        const { metering } = env.server.services;
        await flushUsage(env.server);
        const spy = vi.spyOn(metering, 'bufferIncrementUsages');
        try {
            await act();
            // The request's own charge comes with the rest of what it costs.
            await vi.waitFor(() =>
                expect(
                    spy.mock.calls.flatMap(([, usages]) =>
                        usages.map(({ usageType }) => usageType),
                    ),
                ).toContain('request:count'),
            );
            const units: Partial<Record<Charge, number>> = {};
            for (const [actor, usages] of spy.mock.calls) {
                if (actor.user.uuid !== user.actor.user.uuid) continue;
                for (const { usageType, usageAmount, costOverride } of usages) {
                    const type = usageType as Charge;
                    if (!LIBRARY_CHARGES.includes(type)) continue;
                    units[type] = (units[type] ?? 0) + usageAmount;
                    expect(costOverride).toBeCloseTo(
                        STORAGE_OP_COSTS[type] * usageAmount,
                    );
                }
            }
            return units;
        } finally {
            spy.mockRestore();
        }
    };

    /** The allowance, and the reserve after it. */
    const spendEverything = async ({ actor }: User) => {
        await spendAllowance(env.server, actor);
        const { metering } = env.server.services;
        const { monthUsageAllowance } =
            await metering.getActorSubscription(actor);
        await metering.batchIncrementUsages(actor, [
            {
                usageType: 'egress:bytes',
                usageAmount: 1,
                costOverride: monthUsageAllowance,
                storageReserveCost: monthUsageAllowance,
            },
        ]);
    };

    // -- Tests ------------------------------------------------------------

    it('charges metadata by the file and the KB, and nothing for one left as it was', async () => {
        const user = await makeUser();
        const files = [await write(user, 'a.txt'), await write(user, 'b.txt')];

        const small = await chargedFor(user, () =>
            setNote(user, files, 'short'),
        );
        expect(small).toEqual({ 'storage:metadata:write': 2 });

        const large = await chargedFor(user, () =>
            setNote(user, [files[0]!], 'x'.repeat(1500)),
        );
        expect(large).toEqual({ 'storage:metadata:write': 2 });

        const same = await chargedFor(user, () =>
            setNote(user, [files[1]!], 'short'),
        );
        expect(same).toEqual({});
    });

    it('charges a copy for the metadata it is given, a folder like a file', async () => {
        const user = await makeUser();
        const file = await write(user, 'plain/a.txt');
        const folder = (await env.server.stores.fsEntry.getEntryByPath(
            `${user.home}/Documents/plain`,
        ))!;
        await setNote(user, [file, folder], 'kept');

        const copied = await chargedFor(user, async () => {
            const { status } = await post(user, '/fs/copy', {
                source: { path: folder.path },
                destination: { path: `${user.home}/Desktop` },
            });
            expect(status).toBe(200);
        });
        expect(copied).toEqual({ 'storage:metadata:write': 2 });
    });

    it('charges only the copies that were made', async () => {
        const user = await makeUser();
        const files = [
            await write(user, 'some/a.txt'),
            await write(user, 'some/b.txt'),
        ];
        await setNote(user, files, 'kept');
        const { s3Object } = env.server.stores;
        const copyObject = s3Object.copyObject.bind(s3Object);
        const spy = vi
            .spyOn(s3Object, 'copyObject')
            .mockImplementation(async (input, region) => {
                if (input.sourceKey === files[0]!.uuid) {
                    throw new Error('not copied');
                }
                return copyObject(input, region);
            });
        try {
            const charged = await chargedFor(user, async () => {
                const { status } = await post(user, '/fs/copy', {
                    source: { path: `${user.home}/Documents/some` },
                    destination: { path: `${user.home}/Desktop` },
                });
                expect(status).toBe(500);
            });
            expect(charged).toEqual({ 'storage:metadata:write': 1 });
        } finally {
            spy.mockRestore();
        }
    });

    it('charges a search, and its counts, for the time the database takes', async () => {
        const user = await makeUser();
        const file = await write(user, 'a.txt');
        await setNote(user, [file], 'findable');
        const where = { path: `${user.home}/Documents`, text: 'findable' };
        const search = (body: object) => () => post(user, '/fs/search', body);
        // The first one also has the files indexed.
        await search(where)();

        const quick = await chargedFor(user, search(where));
        expect(quick).toEqual({ 'storage:search:ms': expect.any(Number) });
        expect(quick['storage:search:ms']).toBeGreaterThan(0);

        const { db } = env.server.clients;
        const readAlone = db.readAlone.bind(db);
        const slow = vi
            .spyOn(db, 'readAlone')
            .mockImplementation(async (...args) => {
                const rows = await readAlone(...args);
                await new Promise((resolve) => setTimeout(resolve, 300));
                return rows;
            });
        try {
            for (const act of [
                search({ ...where, includeTotal: true }),
                () => post(user, '/fs/search/counts', where),
            ]) {
                slow.mockClear();
                const charged = await chargedFor(user, act);
                expect(slow).toHaveBeenCalled();
                expect(charged['storage:search:ms']).toBeGreaterThanOrEqual(
                    290 * slow.mock.calls.length,
                );
            }
        } finally {
            slow.mockRestore();
        }
    });

    it('charges no wait for the database, nor a search that never got to it', async () => {
        const user = await makeUser();
        await write(user, 'a.txt');
        const counts = () =>
            post(user, '/fs/search/counts', {
                path: `${user.home}/Documents`,
                text: 'a',
            });
        await counts();
        const { db } = env.server.clients;
        const readAlone = db.readAlone.bind(db);
        const spy = vi.spyOn(db, 'readAlone');
        const wait = () => new Promise((resolve) => setTimeout(resolve, 300));
        try {
            spy.mockImplementation(async (query, params, options) => {
                await wait();
                options?.onSent?.();
                return readAlone(query, params, options);
            });
            const waited = await chargedFor(user, counts);
            expect(waited['storage:search:ms']).toBeGreaterThan(0);
            expect(waited['storage:search:ms']).toBeLessThan(250);

            spy.mockImplementation(async () => {
                await wait();
                throw new ReadUnansweredError();
            });
            const unsent = await chargedFor(user, counts);
            expect(unsent['storage:search:ms'] ?? 0).toBeLessThan(250);
        } finally {
            spy.mockRestore();
        }
    });

    it("charges a file's owner for what is read from the file itself", async () => {
        const user = await makeUser();
        const file = await write(user, 'photo.jpg');
        const etag = await env.server.stores.s3Object.headObjectETag(
            env.server.stores.s3Object.resolveBucket(file.bucket),
            file.uuid,
            env.server.stores.s3Object.resolveRegion(file.bucketRegion),
        );
        const charged = await chargedFor(user, async () => {
            expect(
                await env.server.services.fileMetadata.setEmbedded(
                    file,
                    { fields: { title: 'Harbour' } },
                    etag!,
                ),
            ).toBe(true);
            await post(user, '/fs/metadata/get', { uid: file.uuid });
        });
        expect(charged).toEqual({ 'storage:metadata:write': 1 });
    });

    it('charges nobody for a photo read in a free scan', async () => {
        const user = await makeUser();
        const file = await write(user, 'photo.jpg');
        const { s3Object } = env.server.stores;
        const etag = await s3Object.headObjectETag(
            s3Object.resolveBucket(file.bucket),
            file.uuid,
            s3Object.resolveRegion(file.bucketRegion),
        );
        const charged = await chargedFor(user, async () => {
            expect(
                await env.server.services.fileMetadata.setEmbedded(
                    file,
                    { fields: { title: 'Harbour' } },
                    etag!,
                    { isFree: true },
                ),
            ).toBe(true);
            await post(user, '/fs/metadata/get', { uid: file.uuid });
        });
        expect(charged).toEqual({});
    });

    it('refuses to set metadata or search without credit, and still shows it', async () => {
        const user = await makeUser();
        const file = await write(user, 'a.txt');
        await setNote(user, [file], 'before');
        await spendEverything(user);

        const where = { path: `${user.home}/Documents`, text: 'before' };
        for (const [route, body] of [
            ['/fs/metadata/set', { uids: [file.uuid], changes: { note: 'x' } }],
            ['/fs/metadata/scan', { path: `${user.home}/Documents` }],
            ['/fs/search', where],
            ['/fs/search/counts', where],
        ] as const) {
            expect(await post(user, route, body), route).toMatchObject({
                status: 402,
                json: { code: 'insufficient_funds' },
            });
        }
        expect(
            await post(user, '/fs/metadata/get', { uid: file.uuid }),
        ).toMatchObject({ status: 200, json: { values: { note: 'before' } } });
        // As puter.js sends a search by name.
        expect(
            await post(user, '/fs/search', { query: 'a.txt', cursor: null }),
        ).toMatchObject({ status: 200, json: { items: [{ name: 'a.txt' }] } });
    });

    it('says they are off for the owner before it asks for credit', async () => {
        const user = await makeUser();
        const owner = await makeUser();
        const file = await write(owner, 'a.txt');
        expect(
            await post(owner, '/share', {
                recipients: [user.home.slice(1)],
                items: [{ path: `${owner.home}/Documents` }],
                mode: 'write',
            }),
        ).toMatchObject({ json: { status: 'success' } });
        await spendEverything(user);
        const { fileLibrary } = config;
        config.fileLibrary = { ...fileLibrary, userIds: [user.id] };
        try {
            const path = `${owner.home}/Documents`;
            for (const [route, body] of [
                ['/fs/search', { path, where: { n: 1 } }],
                ['/fs/search/counts', { path }],
                ['/fs/metadata/scan', { path }],
            ] as const) {
                expect(await post(user, route, body), route).toMatchObject({
                    json: { code: 'not_enabled' },
                });
            }
            expect(
                await post(user, '/fs/metadata/set', {
                    uids: [file.uuid],
                    changes: { n: 1 },
                }),
            ).toMatchObject({
                status: 200,
                json: { items: [{ error: { code: 'not_enabled' } }] },
            });
        } finally {
            config.fileLibrary = fileLibrary;
        }
    });

    it('says the features are off before it asks for credit, and buys none', async () => {
        const user = await makeUser();
        const file = await write(user, 'a.txt');
        await spendEverything(user);
        const { event } = env.server.clients;
        const asked = vi.spyOn(event, 'emitAndWait');
        const { fileLibrary } = config;
        config.fileLibrary = undefined;
        try {
            for (const [route, body] of [
                ['/fs/search', { query: 'a.txt', cursor: null }],
                ['/fs/search/counts', { path: `${user.home}/Documents` }],
                ['/fs/metadata/set', { uids: [file.uuid], changes: { n: 1 } }],
                ['/fs/metadata/scan', { uid: file.uuid }],
            ] as const) {
                expect(await post(user, route, body), route).toMatchObject({
                    json: { code: 'not_enabled' },
                });
            }
            expect(asked.mock.calls.map(([name]) => name)).not.toContain(
                'metering.out-of-credits',
            );
            expect(
                await post(user, '/fs/search', { query: 'a.txt' }),
            ).toMatchObject({ status: 200, json: [{ name: 'a.txt' }] });
        } finally {
            config.fileLibrary = fileLibrary;
            asked.mockRestore();
        }
    });
});
