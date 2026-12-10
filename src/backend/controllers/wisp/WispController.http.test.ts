import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { INTERNAL_AUTH_HEADER } from '../../core/http/middleware/internalAuth.js';
import type { PuterServer } from '../../server.js';
import { allocateEphemeralPort, setupTestServer } from '../../testUtil.js';
import type { IConfig } from '../../types.js';

const SECRET = 'wisp-relay-test-secret';

describe('relay endpoints', () => {
    let server: PuterServer;
    let port: number;

    beforeAll(async () => {
        port = await allocateEphemeralPort();
        server = await setupTestServer(
            {
                port,
                domain: 'puter.localhost',
                origin: `http://puter.localhost:${port}`,
                api_base_url: `http://api.puter.localhost:${port}`,
                wisp: { internal_auth_secret: SECRET },
            } as unknown as IConfig,
            { listen: true },
        );
    }, 120_000);

    afterAll(async () => {
        await server?.shutdown();
    });

    const post = (path: string, headers: Record<string, string> = {}) =>
        new Promise<number>((resolve, reject) => {
            const req = http.request(
                {
                    host: '127.0.0.1',
                    port,
                    path,
                    method: 'POST',
                    headers: {
                        host: `api.puter.localhost:${port}`,
                        'content-type': 'application/json',
                        ...headers,
                    },
                },
                (res) => {
                    res.resume();
                    res.on('end', () => resolve(res.statusCode ?? 0));
                },
            );
            req.on('error', reject);
            req.end('{}');
        });

    for (const path of ['/wisp/usage', '/wisp/check']) {
        it(`${path} refuses a request without the relay secret`, async () => {
            expect(await post(path)).toBe(403);
            expect(await post(path, { [INTERNAL_AUTH_HEADER]: 'wrong' })).toBe(
                403,
            );
        });

        it(`${path} takes the relay secret`, async () => {
            // past the gate, the empty body fails validation
            expect(await post(path, { [INTERNAL_AUTH_HEADER]: SECRET })).toBe(
                400,
            );
        });
    }
});
