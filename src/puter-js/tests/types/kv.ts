// Compiled by `npm run check:puterjs:types` against the generated declarations;
// never run. A line marked `@ts-expect-error` must fail to compile.
import type { KVListPage, Puter } from '../../index.js';

// Only an object with `appUuid` takes the place of the amount or value as
// optConfig. Any other plain object is a path map, so a shared region's
// `handle` goes in the trailing optConfig.
export const counters = async (puter: Puter): Promise<void> => {
    await puter.kv.add('k', { appUuid: 'app-1' });
    const incremented: number = await puter.kv.incr('n', { appUuid: 'app-1' });
    const decremented: number = await puter.kv.decr('n', { appUuid: 'app-1' });
    await puter.kv.add('k', 1, { handle: 'h' });
    await puter.kv.incr('n', 1, { handle: 'h' });
    await puter.kv.decr('n', 1, { handle: 'h' });
    // @ts-expect-error Sent as a path map, not as optConfig.
    await puter.kv.incr('n', { handle: 'h' });
    // @ts-expect-error Sent as a path map, not as optConfig.
    await puter.kv.decr('n', { handle: 'h' });
    void [incremented, decremented];
};

// list() reads a top-level `appUuid` or `handle` in its options as optConfig.
export const listing = async (puter: Puter): Promise<void> => {
    const keys: string[] = await puter.kv.list({ appUuid: 'app-1' });
    const shared: string[] = await puter.kv.list({ pattern: 'list:', handle: 'h' });
    const page: KVListPage<string> = await puter.kv.list({ handle: 'h', limit: 10 });
    const fromPattern: string[] = await puter.kv.list('list:', false, { handle: 'h' });
    void [keys, shared, page, fromPattern];
};
