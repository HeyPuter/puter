/**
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

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PuterServer } from '../../server.js';
import { setupTestServer } from '../../testUtil.js';

interface FakeInstance {
    dispose: ReturnType<typeof vi.fn>;
    /** Lets the runtime finish starting. */
    start: () => void;
    /** Fails the start, as a broken script or a dispose during startup does. */
    fail: (err: Error) => void;
    /** Answers the request the instance is serving. */
    respond: (response: Response) => void;
}

const { instances } = vi.hoisted(() => ({
    instances: [] as FakeInstance[],
}));

vi.mock('miniflare', () => ({
    Response: globalThis.Response,
    Miniflare: class {
        dispose = vi.fn(async () => {});
        ready: Promise<void>;
        start!: () => void;
        fail!: (err: Error) => void;
        respond!: (response: Response) => void;
        dispatchFetch = () =>
            new Promise<Response>((resolve) => {
                this.respond = resolve;
            });
        constructor() {
            this.ready = new Promise<void>((resolve, reject) => {
                this.start = resolve;
                this.fail = reject;
            });
            instances.push(this);
        }
    },
}));

describe('LocalWorkerService and the instance a deploy replaces', () => {
    let server: PuterServer;
    const service = () => server.services.localworkerservice;
    const deploy = (name: string) =>
        service().cfDeployLocal(name, 'auth', 'export default {}');

    beforeAll(async () => {
        server = await setupTestServer({
            api_base_url: 'http://api.puter.localhost',
        } as never);
    });
    afterAll(async () => {
        await server.shutdown();
    });
    afterEach(async () => {
        await service().onServerShutdown();
        instances.length = 0;
    });

    /** Deploys `name` and returns the instance now serving it. */
    const deployed = async (name: string): Promise<FakeInstance> => {
        const pending = deploy(name);
        const instance = instances.at(-1)!;
        instance.start();
        await pending;
        return instance;
    };

    it('disposes it when the worker is deleted while its redeploy is starting', async () => {
        const serving = await deployed('deleted-mid-redeploy');
        const redeploy = deploy('deleted-mid-redeploy');
        const starting = instances.at(-1)!;

        await service().cfDeleteLocal('deleted-mid-redeploy');
        starting.fail(new Error('disposed while starting'));

        expect((await redeploy).success).toBe(false);
        expect(starting.dispose).toHaveBeenCalled();
        expect(serving.dispose).toHaveBeenCalledTimes(1);
    });

    it('disposes it when a later deploy of the same worker finishes first', async () => {
        const serving = await deployed('two-deploys');
        const slow = deploy('two-deploys');
        const slowInstance = instances.at(-1)!;
        const fast = deploy('two-deploys');
        const fastInstance = instances.at(-1)!;

        fastInstance.start();
        expect((await fast).success).toBe(true);
        slowInstance.fail(new Error('disposed while starting'));

        expect((await slow).success).toBe(false);
        expect(serving.dispose).toHaveBeenCalledTimes(1);
        expect(fastInstance.dispose).not.toHaveBeenCalled();
    });

    it('lets it finish the request it is serving when the redeploy that replaced it fails after a later one', async () => {
        const serving = await deployed('busy-two-deploys');
        const call = service().cfCallLocal(
            'busy-two-deploys',
            new Request('http://busy-two-deploys.workers.puter.localhost/'),
        );
        const slow = deploy('busy-two-deploys');
        const slowInstance = instances.at(-1)!;
        const fast = deploy('busy-two-deploys');
        instances.at(-1)!.start();
        expect((await fast).success).toBe(true);
        slowInstance.fail(new Error('disposed while starting'));

        expect((await slow).success).toBe(false);
        expect(serving.dispose).not.toHaveBeenCalled();

        serving.respond(new Response(null, { status: 204 }));
        expect((await call).status).toBe(204);
        expect(serving.dispose).toHaveBeenCalledTimes(1);
    });

    it('disposes it at the drain deadline when a response it is serving stays open', async () => {
        vi.useFakeTimers({
            toFake: ['setTimeout', 'clearTimeout'],
            shouldAdvanceTime: true,
        });
        try {
            const serving = await deployed('held-open');
            const call = service().cfCallLocal(
                'held-open',
                new Request('http://held-open.workers.puter.localhost/'),
            );
            serving.respond(new Response(new ReadableStream()));
            await call;
            await deployed('held-open');

            await vi.advanceTimersByTimeAsync(29_000);
            expect(serving.dispose).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1_000);
            expect(serving.dispose).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('serves from none of them when two overlapping redeploys both fail', async () => {
        const serving = await deployed('two-failures');
        const first = deploy('two-failures');
        const firstInstance = instances.at(-1)!;
        const second = deploy('two-failures');
        const secondInstance = instances.at(-1)!;

        firstInstance.fail(new Error('script does not load'));
        expect((await first).success).toBe(false);
        secondInstance.fail(new Error('script does not load'));
        expect((await second).success).toBe(false);

        expect(serving.dispose).toHaveBeenCalledTimes(1);
        expect(firstInstance.dispose).toHaveBeenCalled();
        expect(secondInstance.dispose).toHaveBeenCalled();
        // Nothing resident: the call looks the worker up and finds no row.
        const res = await service().cfCallLocal(
            'two-failures',
            new Request('http://two-failures.workers.puter.localhost/'),
        );
        expect(res.status).toBe(404);
    });

    it('keeps it when the redeploy fails and it goes back to serving', async () => {
        const serving = await deployed('failed-redeploy');
        const redeploy = deploy('failed-redeploy');
        instances.at(-1)!.fail(new Error('script does not load'));

        expect((await redeploy).success).toBe(false);
        expect(serving.dispose).not.toHaveBeenCalled();
    });
});
