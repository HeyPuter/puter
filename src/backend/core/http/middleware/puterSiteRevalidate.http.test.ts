import { once } from 'node:events';
import { request, type IncomingMessage } from 'node:http';
import { text } from 'node:stream/consumers';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { setupPuterTestEnv, type PuterTestEnv } from '../../../testUtil.js';
import type { IConfig } from '../../../types.js';

/** Hosted files over HTTP, as a returning browser asks for them. */
describe.each([true, false])('hostingRevalidate: %s', (hostingRevalidate) => {
    let env: PuterTestEnv;
    let userId: number;
    const subdomain = `revalidate-${hostingRevalidate}`;

    beforeAll(async () => {
        env = await setupPuterTestEnv({ hostingRevalidate } as never);
        // The in-memory cache outlives a server, and ids start over.
        await env.server.clients.redis.flushall();
        const { username } = env.users.user;
        const owner = await env.server.stores.user.getByUsername(username);
        userId = owner!.id;
        await put('one');
        const root = await env.server.stores.fsEntry.getEntryByPath(
            `/${username}/Public/site`,
        );
        await env.server.stores.subdomain.create({
            userId,
            subdomain,
            rootDirId: root!.id,
        });
    }, 120_000);
    afterAll(async () => {
        await env?.shutdown();
    });

    const put = (body: string) =>
        env.server.services.fs.write(userId, {
            fileMetadata: {
                path: `/${env.users.user.username}/Public/site/photo.txt`,
                size: body.length,
                contentType: 'text/plain',
                createMissingParents: true,
                overwrite: true,
            },
            fileContent: Buffer.from(body),
        });
    // Not `fetch`, which asks for a fresh copy whenever it sends an ETag.
    const visit = async (headers: Record<string, string> = {}) => {
        const { port } = new URL(env.origin);
        const host = `${subdomain}.site.puter.localhost:${port}`;
        const req = request({
            host: '127.0.0.1',
            port,
            path: '/photo.txt',
            headers: { host, ...headers },
        });
        req.end();
        const [res] = (await once(req, 'response')) as [IncomingMessage];
        return {
            statusCode: res.statusCode,
            headers: res.headers,
            body: await text(res),
        };
    };

    it('serves a file, then the one that replaced it', async () => {
        const first = await visit();
        expect(first.body).toBe('one');
        expect(first.headers['cache-control']).toBe(
            hostingRevalidate ? 'no-cache' : undefined,
        );

        const etag = first.headers['etag']!;
        const unchanged = await visit({ 'if-none-match': etag });
        expect(unchanged.statusCode).toBe(hostingRevalidate ? 304 : 200);
        expect(unchanged.body).toBe(hostingRevalidate ? '' : 'one');

        await put('two');
        const replaced = await visit({ 'if-none-match': etag });
        expect(replaced.statusCode).toBe(200);
        expect(replaced.body).toBe('two');
        expect(replaced.headers['etag']).not.toBe(etag);
    });

    it('bills the owner, for an unchanged file too', async () => {
        const { etag } = (await visit()).headers;
        const metered = vi.spyOn(
            env.server.services.metering,
            'bufferIncrementUsages',
        );
        try {
            await visit({ 'if-none-match': etag! });
            await vi.waitFor(() => expect(metered).toHaveBeenCalled());
            const [actor] = metered.mock.calls[0]!;
            expect(actor.user?.id).toBe(userId);
        } finally {
            metered.mockRestore();
        }
    });

    it('can be for the sites of some accounts only', async () => {
        const { config } = env.server.services.fs as unknown as {
            config: IConfig;
        };
        try {
            config.hostingRevalidate = [userId];
            expect((await visit()).headers['cache-control']).toBe('no-cache');
            config.hostingRevalidate = [userId + 1];
            expect((await visit()).headers).not.toHaveProperty('cache-control');
        } finally {
            config.hostingRevalidate = hostingRevalidate;
        }
    });

    it('still answers a range with the part asked for', async () => {
        const res = await visit({ range: 'bytes=0-1' });
        expect(res.statusCode).toBe(206);
        expect(res.body).toHaveLength(2);
    });

    it('answers a range it cannot make out with the whole file', async () => {
        const range = 'bytes=1-0';
        const res = await visit({ range });
        expect(res.statusCode).toBe(200);
        expect(res.headers).not.toHaveProperty('content-range');
        expect(res.body).toHaveLength(3);

        const etag = res.headers['etag']!;
        const again = await visit({ range, 'if-none-match': etag });
        expect(again.statusCode).toBe(hostingRevalidate ? 304 : 200);
    });
});
