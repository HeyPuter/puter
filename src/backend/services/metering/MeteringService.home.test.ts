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

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
//@ts-expect-error - no types available for dynalite
import dynalite from 'dynalite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DDBClient } from '../../clients/dynamodb/DDBClient.ts';
import type { Actor } from '../../core/actor.ts';
import { PuterServer } from '../../server.ts';
import {
    PUTER_KV_STORE_TABLE_DEFINITION,
    PUTER_KV_STORE_TABLE_NAME,
} from '../../stores/systemKv/tableDefinition.ts';
import { actorMonthRecord, setupTestServer } from '../../testUtil.ts';
import type { IConfig } from '../../types.ts';
import { METRICS_V2_PREFIX, POLICY_PREFIX } from './consts.ts';

// Each region's table copies the others' whole items, keeping the last write,
// so increments two regions make at once only add up on one table.
describe('MeteringService with a metering home', () => {
    let home: Server;
    let server: PuterServer;

    beforeAll(async () => {
        home = dynalite({ createTableMs: 0 }).listen(0, '127.0.0.1');
        await new Promise<void>((resolve) => home.once('listening', resolve));
        const endpoint = `http://127.0.0.1:${(home.address() as AddressInfo).port}`;

        const homeTable = new DDBClient({
            dynamo: {
                aws: { access_key: 'x', secret_key: 'x' },
                endpoint,
                bootstrapTables: true,
            },
        } as unknown as IConfig);
        await homeTable.createTableIfNotExists(
            {
                ...PUTER_KV_STORE_TABLE_DEFINITION,
                TableName: PUTER_KV_STORE_TABLE_NAME,
            },
            'ttl',
        );

        server = await setupTestServer({
            dynamo: { meteringHome: { endpoint } },
        } as IConfig);
        // Tests settle the buffer themselves.
        await server.stores.meteringBuffer.onServerShutdown();
    });

    afterAll(async () => {
        await server?.shutdown();
        await new Promise<void>((resolve) => home.close(() => resolve()));
    });

    const makeActor = (): Actor => ({
        user: {
            id: 1,
            uuid: `home-user-${Math.random().toString(36).slice(2)}`,
            username: 'home-user',
            email: 'home@test.com',
        },
    });
    const month = () => new Date().toISOString().slice(0, 7);
    const inBoth = async (key: string) => {
        const { kv } = server.stores;
        const [{ res: atHome }, { res: here }] = await Promise.all([
            kv.meteringHome.get({ key, consistentRead: true }),
            kv.get({ key, consistentRead: true }),
        ]);
        return { atHome, here };
    };

    it('settles usage into the home table', async () => {
        const actor = makeActor();
        await server.services.metering.incrementUsage(actor, 'kv:read', 1, 100);
        await server.stores.meteringBuffer.flushCycle();

        const { atHome, here } = await inBoth(
            `${METRICS_V2_PREFIX}:actor:${actor.user.uuid}:${month()}`,
        );
        expect(atHome).toMatchObject({ total: 100 });
        expect(here).toBeNull();
        expect(await actorMonthRecord(server, actor)).toMatchObject({
            total: 100,
        });
    });

    it('adds purchased credit in the home table, and an exact read sees it', async () => {
        const actor = makeActor();
        await server.services.metering.updateAddonCredit(actor.user.uuid!, 500);

        const { atHome, here } = await inBoth(
            `${POLICY_PREFIX}:actor:${actor.user.uuid}:addons`,
        );
        expect(atHome).toMatchObject({ purchasedCredits: 500 });
        expect(here).toBeNull();
        const addons = await server.services.metering.getActorAddons(actor, {
            consistentRead: true,
        });
        expect(addons.purchasedCredits).toBe(500);
    });
});
