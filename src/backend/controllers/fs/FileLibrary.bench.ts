import { describe } from 'vitest';
import { useBenchEnv, type BenchEnv } from '../../benchUtil.js';

const PHOTOS = 100;
const DEPARTMENTS = ['Library', 'Athletics', 'Law', 'Science'];

describe('file library', () => {
    const library = () => `/${env.users.user.username}/Documents/library`;
    const photo = (i: number) => `${library()}/photo-${i}.txt`;

    const seed = async (env: BenchEnv) => {
        const { fs } = env.server.services;
        const owner = await env.server.stores.user.getByUsername(
            env.users.user.username,
        );
        const content = Buffer.from('a photo');
        await fs.mkdir(owner!.id, { path: library() });
        for (let i = 0; i < PHOTOS; i++) {
            await fs.write(owner!.id, {
                fileMetadata: {
                    path: photo(i),
                    size: content.byteLength,
                    contentType: 'text/plain',
                },
                fileContent: content,
            });
        }
        // One at a time: an account without an email may have two running.
        for (const [d, department] of DEPARTMENTS.entries()) {
            await env.request('/fs/metadata/set', {
                json: {
                    paths: Array.from({ length: PHOTOS / 4 }, (_, i) =>
                        photo(i * 4 + d),
                    ),
                    changes: { department, year: 2020 + d },
                },
            });
        }
        // Every photo has to be in the index before the first run.
        for (let tries = 0; tries < 20; tries++) {
            await env.server.services.backgroundTasks.sweep();
            const res = await env.request('/fs/search/counts', {
                json: {
                    path: library(),
                    where: { department: DEPARTMENTS[0] },
                    fields: [],
                },
            });
            const { total, indexing } = await res.json();
            if (!indexing && total === PHOTOS / 4) return;
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
        throw new Error('the library was not indexed in time');
    };

    const env = useBenchEnv({
        config: {
            events: { enabled: true },
            fileLibrary: { metadata: true },
        } as never,
        seed,
    });

    let run = 0;
    env.scenario('tag one file', async () => {
        await env.request('/fs/metadata/set', {
            json: { paths: [photo(0)], changes: { note: `run ${run++}` } },
        });
    });

    env.scenario('tag 20 files', async () => {
        await env.request('/fs/metadata/set', {
            json: {
                paths: Array.from({ length: 20 }, (_, i) => photo(i + 1)),
                changes: { note: `run ${run++}` },
            },
        });
    });

    env.scenario('list 100 files with their metadata', async () => {
        await env.request('/fs/readdir', {
            json: { path: library(), customMetadata: true, cursor: null },
        });
    });

    env.scenario('write a file into a library', async () => {
        await env.request('/fs/write', {
            json: {
                fileMetadata: {
                    path: `${library()}/new-${run++}.txt`,
                    size: 1,
                    contentType: 'text/plain',
                },
                fileContent: 'x',
            },
        });
        // It's indexed just after, which counts too.
        await new Promise((resolve) => setTimeout(resolve, 100));
    });

    // Last, as the subscription stays.
    let watching: Promise<unknown> | undefined;
    env.scenario('tag 20 files while watching something else', async () => {
        const { auth, events } = env.server.services;
        watching ??= auth.authenticate(env.users.user.token).then(({ actor }) =>
            events.subscribe(actor!, 'bench-socket', {
                subject: 'kv:unrelated',
            }),
        );
        await watching;
        await env.request('/fs/metadata/set', {
            json: {
                paths: Array.from({ length: 20 }, (_, i) => photo(i + 1)),
                changes: { note: `run ${run++}` },
            },
        });
    });
});
