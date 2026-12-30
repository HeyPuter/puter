import { Context, runWithContext } from '@heyputer/backend/src/core/context.js';
import { expect, it, vi } from 'vitest';
import { ThumbnailQueue } from './thumbnailQueue.ts';

// On real timers: fake ones don't keep the context they were set in.
it('draws apart from the request whose file came first', async () => {
    const requests: unknown[] = [];
    const queue = new ThumbnailQueue({
        delayMs: 5,
        limit: 10,
        without: async (uuids) => new Set(uuids),
        draw: async () => {
            requests.push(Context.get('req'));
        },
    });
    runWithContext({ req: {} as never }, () => queue.add('theirs'));
    queue.add('someone else’s');
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    await queue.stop();
    expect(requests).toEqual([undefined, undefined]);
});
