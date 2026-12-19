import { describe, vi } from 'vitest';
import { useBenchEnv, type BenchEnv } from '../../benchUtil.js';
import { makeActor } from '../../core/actor.js';
import { createTestUser } from '../../testUtil.js';
import type { IConfig } from '../../types.js';

// One writer's key watched through a share handle by each of this many users.
const AUDIENCES = [1, 50, 200];
const SHARE_BATCH = 50;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('kv fan-out', () => {
    let workerToken = '';
    let delivered = 0;

    const seed = async (env: BenchEnv) => {
        const { stores, services } = env.server;
        const ownerRow = await stores.user.getByUsername(
            env.users.user.username,
        );
        // An account without an email is a temporary one, which holds no
        // share handles.
        await stores.user.update(ownerRow!.id, {
            email: 'kv-fanout-owner@example.com',
            email_confirmed: 1,
        });
        const owner = makeActor({
            user: (await stores.user.getById(ownerRow!.id))!,
        });
        const app = await stores.app.create(
            {
                name: 'kv-fanout-app',
                title: 'KV fan-out bench app',
                index_url: 'https://kv-fanout-app.test/',
            },
            { ownerUserId: ownerRow!.id },
        );
        await stores.subdomain.create({
            userId: ownerRow!.id,
            subdomain: 'workers.puter.kv-fanout-worker',
            associatedAppId: app.id,
        });
        workerToken = await services.auth.createWorkerAppToken(
            owner,
            app.uid,
            'kv-fanout-worker',
        );

        const holders = [];
        for (let i = 0; i < Math.max(...AUDIENCES); i++) {
            const created = await createTestUser(env.server, {
                username: `kv-fanout-holder-${i}`,
                password: 'kv-fanout-holder',
            });
            const user = (await stores.user.getByUsername(created.username))!;
            holders.push({ user, actor: makeActor({ user }) });
        }

        for (const audience of AUDIENCES) {
            const prefix = `room-${audience}:`;
            for (let at = 0; at < audience; at += SHARE_BATCH) {
                const batch = holders.slice(
                    at,
                    Math.min(audience, at + SHARE_BATCH),
                );
                const minted = await services.kvShare.mintKvHandles(
                    owner,
                    {
                        prefix,
                        appUid: app.uid,
                        recipients: batch.map((h) => ({
                            username: h.user.username,
                        })),
                    },
                    { defaultAccess: 'watch' },
                );
                for (const [i, item] of minted.entries()) {
                    if (!item.share)
                        throw new Error(
                            `share was not minted: ${item.error?.message}`,
                        );
                    await services.events.subscribe(
                        batch[i]!.actor,
                        `kv-fanout-socket-${at + i}`,
                        { subject: `kv:${item.share.handle}:doc` },
                    );
                }
            }
        }

        services.events.onDelivered = () => {
            delivered++;
        };

        // Each run waits out the delivery coalescing window in real time, long
        // enough for in-process caches with a real-time TTL to lapse in some
        // runs and not others. A fixed clock keeps them in one state.
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    };

    const env = useBenchEnv({
        seed,
        config: {
            events: { enabled: true, kvHandles: true },
            // Health checks run on a real-time interval and would land in
            // some runs.
            server_health: {
                disabled_checks: [
                    'database-liveness',
                    'database-primary-liveness',
                    'redis-liveness',
                    'dynamo-liveness',
                    's3-liveness',
                ],
            },
        } as IConfig,
    });

    let writes = 0;
    for (const audience of AUDIENCES) {
        env.scenario(
            `set a key ${audience} share holders watch, as a worker`,
            async () => {
                delivered = 0;
                await env.request('/drivers/call', {
                    json: {
                        interface: 'puter-kvstore',
                        method: 'set',
                        args: { key: `room-${audience}:doc`, value: writes++ },
                    },
                    token: workerToken,
                });
                const deadline = performance.now() + 5_000;
                while (delivered < audience) {
                    if (performance.now() > deadline) {
                        throw new Error(
                            `${delivered} of ${audience} deliveries arrived`,
                        );
                    }
                    await sleep(10);
                }
            },
        );
    }
});
