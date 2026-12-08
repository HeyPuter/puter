import { v4 as uuidv4 } from 'uuid';
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
    type MockInstance,
} from 'vitest';
import { makeActor, type Actor } from '../../core/actor.js';
import { runWithContext } from '../../core/context.js';
import { PuterServer } from '../../server.js';
import { WORKER_SUBDOMAIN_PREFIX } from '../../stores/subdomain/SubdomainStore.js';
import { setupTestServer } from '../../testUtil.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';
import { INTERNAL_REDEPLOY_ONLY, type WorkerDriver } from './WorkerDriver.js';

let server: PuterServer;
let driver: WorkerDriver;
let fetchSpy: MockInstance<typeof fetch>;

beforeAll(async () => {
    server = await setupTestServer({
        workers: { XAUTHKEY: 'cf-auth-key', ACCOUNTID: 'cf-account' },
    } as never);
    driver = server.drivers.workers as unknown as WorkerDriver;
});

afterAll(async () => {
    await server?.shutdown();
});

beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ success: true, errors: [] }),
    } as unknown as Response);
});

afterEach(() => {
    vi.restoreAllMocks();
});

const owner = async () => {
    const username = `wkre${Math.random().toString(36).slice(2, 8)}`;
    const user = await server.stores.user.create({
        username,
        uuid: uuidv4(),
        password: null,
        email: `${username}@test.local`,
        free_storage: 50 * 1024 * 1024,
        requires_email_confirmation: false,
    });
    await generateDefaultFsentries(server.clients.db, server.stores.user, user);
    const actor = makeActor({
        user: {
            id: user.id,
            uuid: user.uuid,
            username,
            email: `${username}@test.local`,
            email_confirmed: true,
        } as Actor['user'],
    });
    const filePath = `/${username}/worker.js`;
    await runWithContext({ actor }, () =>
        server.services.fs.write(user.id, {
            fileMetadata: {
                path: filePath,
                size: 2,
                contentType: 'application/javascript',
                overwrite: true,
            },
            fileContent: Buffer.from('//'),
        } as never),
    );
    const as = <T>(fn: () => Promise<T>) => runWithContext({ actor }, fn);
    return { user, username, actor, filePath, as };
};

const appFor = (userId: number) =>
    server.stores.app.create(
        {
            name: `wkre-${uuidv4()}`,
            title: 'Redeploy',
            index_url: `https://wkre-${uuidv4()}.test/`,
        },
        { ownerUserId: userId },
    );

const rowOf = (workerName: string) =>
    server.stores.subdomain.getBySubdomain(
        `${WORKER_SUBDOMAIN_PREFIX}${workerName}`,
        { primary: true },
    );

const edgeMethods = () =>
    fetchSpy.mock.calls.map(
        ([, init]) => (init as RequestInit | undefined)?.method,
    );

const deployedClaims = () => {
    const [, init] = fetchSpy.mock.calls
        .filter(([, i]) => (i as RequestInit | undefined)?.method === 'PUT')
        .at(-1)!;
    const metadata = JSON.parse(
        ((init as RequestInit).body as FormData).get('metadata') as string,
    );
    const token = metadata.bindings.find(
        (b: { name: string }) => b.name === 'puter_auth',
    ).text;
    return server.services.token.verify<Record<string, unknown>>(
        'auth',
        token,
    );
};

describe('an owner redeploy that names no app', () => {
    it('keeps the app and drops the account session when the deploy fails', async () => {
        const { user, username, filePath, as } = await owner();
        const app = await appFor(user.id);
        const workerName = `unbind-${username}`;
        await as(() => driver.create({ appId: app.uid, workerName, filePath }));

        fetchSpy.mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({
                success: false,
                errors: [{ message: 'script too large' }],
            }),
        } as unknown as Response);
        const result = await as(() =>
            driver.create({ appId: '', workerName, filePath }),
        );
        expect(result).toMatchObject({ success: false });
        expect(Number((await rowOf(workerName))?.app_owner)).toBe(app.id);
        const session = (appUid: string | null) =>
            server.stores.session.getWorker(user.id, { appUid, workerName });
        expect(await session(null)).toBeNull();
        expect(await session(app.uid)).toBeTruthy();
    });
});

describe('a redeploy-only create', () => {
    it('answers 404 without inserting a row once the row is gone', async () => {
        const { username, filePath, as } = await owner();
        const workerName = `gone-${username}`;
        await as(() => driver.create({ appId: '', workerName, filePath }));
        const row = (await rowOf(workerName))!;
        await as(() => driver.destroy({ workerName }));

        const created: string[] = [];
        const onCreate = (_key: string, data: unknown) =>
            created.push((data as { workerName: string }).workerName);
        server.clients.event.on('worker.create', onCreate);
        fetchSpy.mockClear();
        await expect(
            as(() =>
                driver.create({
                    appId: '',
                    workerName,
                    filePath,
                    [INTERNAL_REDEPLOY_ONLY]: {
                        uuid: String(row.uuid),
                        appOwner: null,
                    },
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 404 });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(await rowOf(workerName)).toBeNull();
        expect(created).toEqual([]);
    });

    it('leaves no script behind when a delete lands while it redeploys', async () => {
        const { user, username, filePath, as } = await owner();
        const workerName = `race-${username}`;
        await as(() => driver.create({ appId: '', workerName, filePath }));
        const row = (await rowOf(workerName))!;

        // The whole redeploy runs between the teardown's first script delete
        // and its row delete.
        const realDeleteSessions =
            server.services.auth.deleteWorkerSessionsByName.bind(
                server.services.auth,
            );
        let redeployed: unknown;
        vi.spyOn(
            server.services.auth,
            'deleteWorkerSessionsByName',
        ).mockImplementationOnce(async (...args) => {
            redeployed = await as(() =>
                driver.create({
                    appId: '',
                    workerName,
                    filePath,
                    [INTERNAL_REDEPLOY_ONLY]: {
                        uuid: String(row.uuid),
                        appOwner: null,
                    },
                }),
            );
            return realDeleteSessions(...args);
        });
        fetchSpy.mockClear();
        await as(() => driver.destroy({ workerName }));

        expect(redeployed).toMatchObject({ success: true });
        expect(edgeMethods()).toEqual(['DELETE', 'PUT', 'DELETE']);
        expect(await rowOf(workerName)).toBeNull();
        expect(
            await server.stores.session.getWorker(user.id, {
                appUid: null,
                workerName,
            }),
        ).toBeNull();
    });

    it('takes its upload down and answers 404 when the row goes during the upload', async () => {
        const { user, username, filePath, as } = await owner();
        const workerName = `upload-${username}`;
        await as(() => driver.create({ appId: '', workerName, filePath }));
        const row = (await rowOf(workerName))!;

        fetchSpy.mockImplementation(async (_url, init) => {
            if ((init as RequestInit | undefined)?.method === 'PUT') {
                await server.stores.subdomain.deleteByUuid(String(row.uuid));
            }
            return {
                ok: true,
                status: 200,
                json: async () => ({ success: true, errors: [] }),
            } as unknown as Response;
        });
        fetchSpy.mockClear();
        await expect(
            as(() =>
                driver.create({
                    appId: '',
                    workerName,
                    filePath,
                    [INTERNAL_REDEPLOY_ONLY]: {
                        uuid: String(row.uuid),
                        appOwner: null,
                    },
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 404 });
        expect(edgeMethods()).toEqual(['PUT', 'DELETE']);
        expect(
            await server.stores.session.getWorker(user.id, {
                appUid: null,
                workerName,
            }),
        ).toBeNull();
    });

    it('redeploys a worker whose app the cache and replica have not caught up on', async () => {
        const { user, username, filePath, as } = await owner();
        const app = await appFor(user.id);
        const workerName = `lag-${username}`;
        await as(() => driver.create({ appId: app.uid, workerName, filePath }));
        const row = (await rowOf(workerName))!;

        vi.spyOn(server.stores.app, 'getById').mockResolvedValue(null);
        const primary = vi.spyOn(server.stores.app, 'getByIdOnPrimary');
        fetchSpy.mockClear();
        const result = await as(() =>
            driver.create({
                appId: '',
                workerName,
                filePath,
                [INTERNAL_REDEPLOY_ONLY]: {
                    uuid: String(row.uuid),
                    appOwner: app.id,
                },
            }),
        );
        expect(primary).toHaveBeenCalledWith(app.id);
        expect(result).toMatchObject({ success: true, app_uid: app.uid });
        const claims = deployedClaims();
        expect(claims.type).toBe('app-under-user');
        expect(claims.app_uid).toBe(app.uid);
        expect(Number((await rowOf(workerName))?.app_owner)).toBe(app.id);
    });

    it('answers 404 when the row has moved to another app', async () => {
        const { user, username, filePath, as } = await owner();
        const app = await appFor(user.id);
        const workerName = `moved-${username}`;
        await as(() => driver.create({ appId: '', workerName, filePath }));
        const row = (await rowOf(workerName))!;
        await server.stores.subdomain.setAppOwner(String(row.uuid), app.id, {
            userId: user.id,
        });

        fetchSpy.mockClear();
        await expect(
            as(() =>
                driver.create({
                    appId: '',
                    workerName,
                    filePath,
                    [INTERNAL_REDEPLOY_ONLY]: {
                        uuid: String(row.uuid),
                        appOwner: null,
                    },
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 404 });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('answers 404 without an account token once the app it was bound to is deleted', async () => {
        const { user, username, filePath, as } = await owner();
        const app = await appFor(user.id);
        const workerName = `appgone-${username}`;
        await as(() => driver.create({ appId: app.uid, workerName, filePath }));
        const row = (await rowOf(workerName))!;
        expect(await server.stores.app.delete(app.id)).toBe(true);

        fetchSpy.mockClear();
        await expect(
            as(() =>
                driver.create({
                    appId: app.uid,
                    workerName,
                    filePath,
                    [INTERNAL_REDEPLOY_ONLY]: {
                        uuid: String(row.uuid),
                        appOwner: app.id,
                    },
                }),
            ),
        ).rejects.toMatchObject({ statusCode: 404 });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(await rowOf(workerName)).toBeNull();
        expect(
            await server.stores.session.getWorker(user.id, {
                appUid: null,
                workerName,
            }),
        ).toBeNull();
    });
});
