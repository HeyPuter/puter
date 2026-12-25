import { createServer } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { allocateTestPort, setupPuterTestEnv } from './testUtil.ts';

// Exercises the client-facing test environment: a real HTTP listener on an
// ephemeral port, deterministic seeded users, and both auth paths clients
// use (pre-minted session token, and a real password login).
describe('setupPuterTestEnv', () => {
    it('boots a reachable server with working credentials', async () => {
        const env = await setupPuterTestEnv();
        try {
            const who = await fetch(`${env.apiOrigin}/whoami`, {
                headers: {
                    Authorization: `Bearer ${env.users.user.token}`,
                    Origin: env.apiOrigin,
                },
            });
            expect(who.status).toBe(200);
            const whoBody = (await who.json()) as { username: string };
            expect(whoBody.username).toBe(env.users.user.username);

            // /login is a root-only route — it lives on the root origin,
            // not the api subdomain.
            const login = await fetch(`${env.origin}/login`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Origin: env.origin,
                },
                body: JSON.stringify({
                    username: env.users.admin.username,
                    password: env.users.admin.password,
                }),
            });
            expect(login.status).toBe(200);
            const loginBody = (await login.json()) as { token?: string };
            expect(loginBody.token).toBeTruthy();
        } finally {
            await env.shutdown();
        }
    }, 120_000);
});

describe('allocateTestPort', () => {
    it('picks a port no outgoing connection or `listen(0)` can take', async () => {
        const ports = await Promise.all(
            Array.from({ length: 50 }, () => allocateTestPort()),
        );
        for (const port of ports) {
            expect(port).toBeGreaterThanOrEqual(20_000);
            expect(port).toBeLessThan(30_000);
        }
    });

    it('passes over a port that is taken', async () => {
        const [taken, free] = [20_001, 20_002];
        const random = vi.spyOn(Math, 'random');
        const holder = createServer();
        try {
            await new Promise<void>((resolve) => {
                // Already in use by something else is just as taken.
                holder.once('error', () => resolve());
                holder.listen(taken, () => resolve());
            });
            random
                .mockReturnValueOnce(0.0001)
                .mockReturnValueOnce(0.0002);
            expect(await allocateTestPort()).toBe(free);
        } finally {
            random.mockRestore();
            holder.close();
        }
    });
});
