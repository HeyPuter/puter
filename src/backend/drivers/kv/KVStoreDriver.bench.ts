import { createHmac } from 'node:crypto';
import { describe } from 'vitest';
import { useBenchEnv, type BenchEnv } from '../../benchUtil.js';
import { makeActor } from '../../core/actor.js';
import type { IConfig } from '../../types.js';
import { createTestUser } from '../../testUtil.js';

const VISITOR_SECRET = 'kv-bench-visitor-secret';

// Inline rather than from core/http/workerVisitor: the base side of a bench
// compare runs this file against its own source tree.
const visitorHeader = (): Record<string, string> => {
    const signed = `kv-bench-visitor.${Math.floor(Date.now() / 1000) + 600}`;
    const signature = createHmac('sha256', VISITOR_SECRET)
        .update(`v1.${signed}`)
        .digest('base64url');
    return { 'x-puter-worker-visitor': `${signed}.${signature}` };
};

describe('kv', () => {
    let appToken = '';
    let workerToken = '';
    let reserveToken = '';
    let meteredActor: ReturnType<typeof makeActor>;

    const kv = (
        method: string,
        args: Record<string, unknown>,
        token?: string,
        headers?: Record<string, string>,
    ) =>
        env.request('/drivers/call', {
            json: { interface: 'puter-kvstore', method, args },
            token,
            headers,
        });

    const seed = async (env: BenchEnv) => {
        const put = (keys: string[], token?: string) =>
            kv(
                'batchPut',
                {
                    items: keys.map((key) => ({
                        key,
                        value: `value of ${key}`,
                    })),
                },
                token,
            );
        const numbered = (prefix: string, count: number) =>
            Array.from({ length: count }, (_, i) => `${prefix}-${i}`);

        await put(['single', ...numbered('many', 20)]);
        // One per run of the delete scenario, with spares.
        await put(numbered('doomed', 12));
        // `other` holds exactly the keys the list scenario reads.
        await put(numbered('listed', 100), env.users.other.token);

        const owner = await env.server.stores.user.getByUsername(
            env.users.user.username,
        );
        const actor = makeActor({ user: owner! });
        meteredActor = actor;
        const app = await env.server.stores.app.create(
            {
                name: 'kv-bench-app',
                title: 'KV bench app',
                index_url: 'https://kv-bench-app.test/',
            },
            { ownerUserId: owner!.id },
        );
        appToken = await env.server.services.auth.getUserAppToken(
            actor,
            app.uid,
        );
        await put(['single'], appToken);
        // A worker token only works while the worker's row exists.
        await env.server.stores.subdomain.create({
            userId: owner!.id,
            subdomain: 'workers.puter.kv-bench-worker',
            associatedAppId: app.id,
        });
        workerToken = await env.server.services.auth.createWorkerAppToken(
            actor,
            app.uid,
            'kv-bench-worker',
        );

        // An account whose allowance is spent, left on the storage reserve.
        const spent = await createTestUser(env.server, {
            username: 'kv-bench-reserve',
            password: 'kv-bench-reserve',
        });
        reserveToken = spent.token;
        const spentUser = await env.server.stores.user.getByUsername(
            spent.username,
        );
        // Inline rather than from testUtil: the base side of a bench compare
        // runs these seeds against its own testUtil.
        const spentActor = makeActor({ user: spentUser! });
        const { metering } = env.server.services;
        const { monthUsageAllowance } =
            await metering.getActorSubscription(spentActor);
        await metering.incrementUsage(
            spentActor,
            'kv:write',
            1,
            monthUsageAllowance,
        );
    };

    const env = useBenchEnv({
        seed,
        config: { workers: { visitorSecret: VISITOR_SECRET } } as IConfig,
    });

    env.scenario('set a key', async () => {
        await kv('set', { key: 'written', value: 'a small value' });
    });

    env.scenario('get a key', async () => {
        await kv('get', { key: 'single' });
    });

    env.scenario('get 20 keys in one call', async () => {
        await kv('get', {
            key: Array.from({ length: 20 }, (_, i) => `many-${i}`),
        });
    });

    env.scenario('list 100 keys', async () => {
        await kv('list', { as: 'entries' }, env.users.other.token);
    });

    env.scenario('increment a counter', async () => {
        await kv('incr', { key: 'counter', pathAndAmountMap: { '': 1 } });
    });

    let deletes = 0;
    env.scenario('delete a key', async () => {
        await kv('del', { key: `doomed-${deletes++}` });
    });

    env.scenario('set a key as an app', async () => {
        await kv('set', { key: 'written', value: 'a small value' }, appToken);
    });

    env.scenario('get a key as an app', async () => {
        await kv('get', { key: 'single' }, appToken);
    });

    env.scenario('get a key as a worker', async () => {
        await kv('get', { key: 'single' }, workerToken);
    });

    env.scenario('get a key as a worker for a visitor', async () => {
        await kv('get', { key: 'single' }, workerToken, visitorHeader());
    });

    // What the calls above leave for the next flush: one actor's KV usage,
    // however many calls made it, settles in one write.
    env.scenario('write the buffered usage of 20 KV calls', async () => {
        const { metering } = env.server.services;
        for (let i = 0; i < 20; i++) {
            metering.bufferIncrementUsages(meteredActor, [
                { usageType: 'kv:read', usageAmount: 1, costOverride: 1 },
            ]);
        }
        await metering.flushBufferedUsages();
    });

    env.scenario('set a key on the storage reserve', async () => {
        const res = await kv(
            'set',
            { key: 'written', value: 'a small value' },
            reserveToken,
        );
        if (res.headers.get('x-puter-usage') !== 'exhausted') {
            throw new Error('set was not served from the storage reserve');
        }
    });
});
