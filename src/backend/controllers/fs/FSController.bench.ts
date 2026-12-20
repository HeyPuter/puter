import { describe } from 'vitest';
import { useBenchEnv, type BenchEnv } from '../../benchUtil.js';
import { makeActor } from '../../core/actor.js';
import { createTestUser } from '../../testUtil.js';

const SMALL = 'hello from a small file';
// Two warm-up runs and seven recorded ones, with spares.
const RUNS = 12;
const MUTATED = ['overwrite', 'rename', 'move', 'trash'];

const fileBody = (path: string, overwrite = false) => ({
    fileMetadata: {
        path,
        size: SMALL.length,
        contentType: 'text/plain',
        overwrite,
    },
    fileContent: SMALL,
});

// A chain of folders with a file at every level.
const NESTED = [
    'nested',
    ...Array.from({ length: 29 }, (_, i) => `d${i}`),
].join('/');

describe('fs', () => {
    let reserveToken = '';
    const home = () => `/${env.users.user.username}`;
    const bench = () => `${home()}/Documents/bench`;

    const seed = async (env: BenchEnv) => {
        const { fs } = env.server.services;
        const owner = await env.server.stores.user.getByUsername(
            env.users.user.username,
        );
        const userId = owner!.id;
        const write = (path: string) => {
            const content = Buffer.from(SMALL);
            return fs.write(userId, {
                fileMetadata: {
                    path,
                    size: content.byteLength,
                    contentType: 'text/plain',
                },
                fileContent: content,
            });
        };

        await fs.mkdir(userId, { path: bench() });
        const dirs = [
            'hundred',
            'writes',
            'dirs',
            'moved',
            'copies',
            'batches',
            ...MUTATED,
        ];
        for (const dir of dirs) {
            await fs.mkdir(userId, { path: `${bench()}/${dir}` });
        }
        const numbered = (dir: string, count: number) =>
            Array.from(
                { length: count },
                (_, i) => `${bench()}/${dir}/file-${i}.txt`,
            );
        const files = [
            `${bench()}/small.txt`,
            ...numbered('hundred', 100),
            // A scenario that changes a file takes a fresh one each run, so
            // no run reads what the run before it just wrote.
            ...MUTATED.flatMap((dir) => numbered(dir, RUNS)),
        ];
        for (const path of files) await write(path);
        await fs.mkdir(userId, {
            path: `${bench()}/${NESTED}`,
            createMissingParents: true,
        });
        const levels = NESTED.split('/');
        for (let depth = 1; depth <= levels.length; depth++) {
            const dir = levels.slice(0, depth).join('/');
            await write(`${bench()}/${dir}/file.txt`);
        }

        // An account whose allowance is spent, reading on the storage reserve.
        const spent = await createTestUser(env.server, {
            username: 'fs-bench-reserve',
            password: 'fs-bench-reserve',
        });
        reserveToken = spent.token;
        const spentUser = await env.server.stores.user.getByUsername(
            spent.username,
        );
        const content = Buffer.from(SMALL);
        await fs.write(spentUser!.id, {
            fileMetadata: {
                path: `/${spent.username}/Documents/small.txt`,
                size: content.byteLength,
                contentType: 'text/plain',
            },
            fileContent: content,
        });
        // Inline rather than from testUtil: the base side of a bench compare
        // runs these seeds against its own testUtil.
        const spentActor = makeActor({ user: spentUser! });
        const { metering } = env.server.services;
        const { monthUsageAllowance } =
            await metering.getActorSubscription(spentActor);
        await metering.incrementUsage(
            spentActor,
            'egress:bytes',
            1,
            monthUsageAllowance,
        );
    };

    const env = useBenchEnv({ seed });
    let run = 0;

    env.scenario('stat a file', async () => {
        await env.request('/fs/stat', {
            json: { path: `${bench()}/small.txt` },
        });
    });

    env.scenario('stat a directory', async () => {
        await env.request('/fs/stat', {
            json: { path: `${home()}/Documents` },
        });
    });

    env.scenario('list a home directory', async () => {
        await env.request('/fs/readdir', { json: { path: home() } });
    });

    env.scenario('list a directory with 100 files', async () => {
        await env.request('/fs/readdir', {
            json: { path: `${bench()}/hundred` },
        });
    });

    env.scenario('read a small file', async () => {
        const path = encodeURIComponent(`${bench()}/small.txt`);
        await env.request(`/fs/read?path=${path}`);
    });

    env.scenario('write a new small file', async () => {
        await env.request('/fs/write', {
            json: fileBody(`${bench()}/writes/new-${run++}.txt`),
        });
    });

    let overwrites = 0;
    env.scenario('overwrite an existing file', async () => {
        await env.request('/fs/write', {
            json: fileBody(
                `${bench()}/overwrite/file-${overwrites++}.txt`,
                true,
            ),
        });
    });

    env.scenario('create a directory', async () => {
        await env.request('/fs/mkdir', {
            json: { path: `${bench()}/dirs/dir-${run++}` },
        });
    });

    let renames = 0;
    env.scenario('rename a file', async () => {
        await env.request('/fs/rename', {
            json: {
                path: `${bench()}/rename/file-${renames}.txt`,
                new_name: `renamed-${renames++}.txt`,
            },
        });
    });

    let moves = 0;
    env.scenario('move a file to another directory', async () => {
        await env.request('/fs/move', {
            json: {
                source: `${bench()}/move/file-${moves++}.txt`,
                destination: `${bench()}/moved`,
            },
        });
    });

    env.scenario('copy a file', async () => {
        await env.request('/fs/copy', {
            json: {
                source: `${bench()}/small.txt`,
                destination: `${bench()}/copies`,
                new_name: `copy-${run++}.txt`,
            },
        });
    });

    env.scenario('copy a folder nested 30 levels deep', async () => {
        await env.request('/fs/copy', {
            json: {
                source: `${bench()}/nested`,
                destination: `${bench()}/copies`,
                new_name: `nested-${run++}`,
            },
        });
    });

    let deletes = 0;
    env.scenario('delete a file', async () => {
        await env.request('/fs/delete', {
            json: { path: `${bench()}/trash/file-${deletes++}.txt` },
        });
    });

    env.scenario('write 10 small files in one batch', async () => {
        const batch = run++;
        await env.request('/fs/batchWrite', {
            json: Array.from({ length: 10 }, (_, i) =>
                fileBody(`${bench()}/batches/batch-${batch}-${i}.txt`),
            ),
        });
    });

    env.scenario('read a small file on the storage reserve', async () => {
        const path = encodeURIComponent(
            '/fs-bench-reserve/Documents/small.txt',
        );
        const res = await env.request(`/fs/read?path=${path}`, {
            token: reserveToken,
        });
        if (res.headers.get('x-puter-usage') !== 'exhausted') {
            throw new Error('read was not served from the storage reserve');
        }
    });
});
