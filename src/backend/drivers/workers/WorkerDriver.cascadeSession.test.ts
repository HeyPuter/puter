/**
 * Copyright (C) 2024-present Puter Technologies Inc.
 *
 * This file is part of Puter.
 *
 * Puter is free software: you can redistribute it and/or modify it under the
 * terms of the GNU Affero General Public License as published by the Free
 * Software Foundation, either version 3 of the License, or (at your option) any
 * later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
 * FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License for more
 * details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see
 * [https://www.gnu.org/licenses/](https://www.gnu.org/licenses/).
 */

import { v4 as uuidv4 } from 'uuid';
import {
    afterAll,
    afterEach,
    beforeAll,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import { makeActor, type Actor } from '../../core/actor.js';
import { runWithContext } from '../../core/context.js';
import { PuterServer } from '../../server.js';
import { WORKER_SUBDOMAIN_PREFIX } from '../../stores/subdomain/SubdomainStore.js';
import { setupTestServer } from '../../testUtil.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';
import type { WorkerDriver } from './WorkerDriver.js';

let server: PuterServer;

beforeAll(async () => {
    // A deploy backend is configured so the driver subscribes to `subdomain.delete`.
    server = await setupTestServer({
        workers: { XAUTHKEY: 'cf-auth-key', ACCOUNTID: 'cf-account' },
    } as never);
});

afterAll(async () => {
    await server?.shutdown();
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('WorkerDriver on an app delete cascade', () => {
    it('deletes the session of a worker that cascades away with its app', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ success: true, errors: [] }),
        } as unknown as Response);

        const username = `wkcas${Math.random().toString(36).slice(2, 8)}`;
        const user = await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
            free_storage: 50 * 1024 * 1024,
            requires_email_confirmation: false,
        });
        const app = await server.stores.app.create(
            {
                name: `wkcas-${uuidv4()}`,
                title: 'Cascade',
                index_url: `https://wkcas-${uuidv4()}.test/`,
            },
            { ownerUserId: user.id },
        );

        const workerName = `cascade-${username}`;
        const row = await server.stores.subdomain.create({
            userId: user.id,
            subdomain: `${WORKER_SUBDOMAIN_PREFIX}${workerName}`,
            associatedAppId: app.id,
        });
        await server.services.auth.createWorkerSessionToken(
            makeActor({ user }),
            user,
            workerName,
            {},
            { workerUid: row.uuid },
        );
        const session = () =>
            server.stores.session.getWorker(user.id, {
                appUid: null,
                workerName,
            });
        expect(await session()).toBeTruthy();

        expect(await server.stores.app.delete(app.id)).toBe(true);
        await vi.waitFor(async () => expect(await session()).toBeNull());
        // SQLite reuses the deleted app's id; drop anything it left behind.
        await server.clients.db.write(
            'DELETE FROM `subdomains` WHERE `uuid` = ?',
            [row.uuid],
        );
    });

    const deployedForApp = async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ success: true, errors: [] }),
        } as unknown as Response);

        const username = `wkgone${Math.random().toString(36).slice(2, 8)}`;
        const created = await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
            free_storage: 50 * 1024 * 1024,
            requires_email_confirmation: false,
        });
        await generateDefaultFsentries(
            server.clients.db,
            server.stores.user,
            created,
        );
        const actor = makeActor({
            user: {
                id: created.id,
                uuid: created.uuid,
                username,
                email: `${username}@test.local`,
                email_confirmed: true,
            } as Actor['user'],
        });
        const app = await server.stores.app.create(
            {
                name: `wkgone-${uuidv4()}`,
                title: 'Gone',
                index_url: `https://wkgone-${uuidv4()}.test/`,
            },
            { ownerUserId: created.id },
        );
        const filePath = `/${username}/worker.js`;
        const driver = server.drivers.workers as unknown as WorkerDriver;
        const workerName = `gone-${username}`;
        await runWithContext({ actor }, async () => {
            await server.services.fs.write(created.id, {
                fileMetadata: {
                    path: filePath,
                    size: 2,
                    contentType: 'application/javascript',
                    overwrite: true,
                },
                fileContent: Buffer.from('//'),
            } as never);
            await driver.create({ appId: app.uid, workerName, filePath });
        });
        const redeployWithNoApp = () =>
            runWithContext({ actor }, () =>
                driver.create({ appId: '', workerName, filePath }),
            );
        return { fetchSpy, created, app, workerName, redeployWithNoApp };
    };

    it('refuses to redeploy a row whose app is gone instead of minting an account token', async () => {
        const { fetchSpy, created, app, workerName, redeployWithNoApp } =
            await deployedForApp();
        const stale = await server.stores.subdomain.getBySubdomain(
            `${WORKER_SUBDOMAIN_PREFIX}${workerName}`,
        );
        expect(Number(stale?.app_owner)).toBe(app.id);

        expect(await server.stores.app.delete(app.id)).toBe(true);
        // A read that still holds the row from before its app went.
        vi.spyOn(server.stores.subdomain, 'getBySubdomain').mockResolvedValueOnce(
            stale,
        );
        fetchSpy.mockClear();
        await expect(redeployWithNoApp()).rejects.toMatchObject({
            statusCode: 404,
        });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(
            await server.stores.session.getWorker(created.id, {
                appUid: null,
                workerName,
            }),
        ).toBeNull();
    });

    it('refuses to redeploy a row whose app is gone while the cache and replica still hold it', async () => {
        const { fetchSpy, created, app, workerName, redeployWithNoApp } =
            await deployedForApp();
        const stale = await server.stores.subdomain.getBySubdomain(
            `${WORKER_SUBDOMAIN_PREFIX}${workerName}`,
        );
        const staleApp = await server.stores.app.getById(app.id);
        expect(staleApp).toBeTruthy();

        expect(await server.stores.app.delete(app.id)).toBe(true);
        vi.spyOn(server.stores.subdomain, 'getBySubdomain').mockResolvedValueOnce(
            stale,
        );
        vi.spyOn(server.stores.app, 'getById').mockResolvedValue(staleApp);
        fetchSpy.mockClear();
        await expect(redeployWithNoApp()).rejects.toMatchObject({
            statusCode: 404,
        });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(
            await server.stores.session.getWorker(created.id, {
                appUid: null,
                workerName,
            }),
        ).toBeNull();
    });

    it('redeploys a row whose app the cache and replica have not caught up on', async () => {
        const { fetchSpy, app, redeployWithNoApp } = await deployedForApp();
        vi.spyOn(server.stores.app, 'getById').mockResolvedValue(null);
        const primary = vi.spyOn(server.stores.app, 'existsOnPrimary');
        fetchSpy.mockClear();

        await expect(redeployWithNoApp()).resolves.toMatchObject({
            success: true,
        });
        expect(primary).toHaveBeenCalledWith(app.id);
    });
});
