import type { Puter } from '../../index.js';

export const count = async (puter: Puter): Promise<void> => {
    const hits: number = await puter.kv.incr('hits', 1, 60);
    const left: number = await puter.kv.decr('quota', 1, 60);
    await puter.kv.incr('hits', undefined, 60);
    await puter.kv.incr('hits', 1, 60, { appUuid: 'app-uuid' });
    await puter.kv.incr('hits', 1, undefined, { appUuid: 'app-uuid' });
    await puter.kv.decr('hits', 1, null, { appUuid: 'app-uuid' });
    const stats = await puter.kv.incr<{ hits: { today: number } }>(
        'stats',
        { 'hits.today': 1 },
        60,
    );
    const today: number = stats.hits.today;
    await puter.kv.incr({ key: 'hits', pathAndAmountMap: { '': 1 }, ttl: 60 });
    await puter.kv.decr({ key: 'hits', pathAndAmountMap: { '': 1 }, ttl: null });
    const plain: number = await puter.kv.incr('hits', 2, { appUuid: 'app-uuid' });
    const fromString: number = await puter.kv.incr('hits', 1, '60');
    await puter.kv.decr('hits', 1, '60', { appUuid: 'app-uuid' });
    await puter.kv.incr({ key: 'hits', pathAndAmountMap: { '': 1 }, ttl: '60' });
    // @ts-expect-error A ttl is a number of seconds or a numeric string.
    await puter.kv.incr('hits', 1, true);
    // @ts-expect-error The options form needs pathAndAmountMap.
    await puter.kv.incr({ key: 'hits', ttl: 60 });
    void [hits, left, today, plain, fromString];
};
