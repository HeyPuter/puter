import { describe } from 'vitest';
import { useBenchEnv, type BenchEnv } from '../../benchUtil.js';

const SEEDED_DELETE_RUNS = 12;
const FILES_PER_DELETE = 16;

// The routes puter.js and the desktop still call outside `/fs/*`.
describe('legacy fs', () => {
    const home = () => `/${env.users.user.username}`;
    const deleteBatch = (run: number) =>
        Array.from(
            { length: FILES_PER_DELETE },
            (_, i) => `${home()}/Documents/deletes/run-${run}-file-${i}.txt`,
        );
    const deleteAlone = (run: number) =>
        `${home()}/Documents/deletes/run-${run}-alone.txt`;

    let openedUid = '';
    // A 1x1 PNG, which is what the thumbnails extension will accept.
    const thumbnail =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

    const seed = async (env: BenchEnv) => {
        const owner = await env.server.stores.user.getByUsername(
            env.users.user.username,
        );
        const content = Buffer.from('opened by a benchmark');
        const { fsEntry } = await env.server.services.fs.write(owner!.id, {
            fileMetadata: {
                path: `${home()}/Documents/opened.txt`,
                size: content.byteLength,
                contentType: 'text/plain',
            },
            fileContent: content,
        });
        openedUid = fsEntry.uuid;

        await env.server.services.fs.mkdir(owner!.id, {
            path: `${home()}/Documents/deletes`,
        });
        for (let run = 0; run < SEEDED_DELETE_RUNS; run++) {
            for (const path of [...deleteBatch(run), deleteAlone(run)]) {
                await env.server.services.fs.write(owner!.id, {
                    fileMetadata: {
                        path,
                        size: content.byteLength,
                        contentType: 'text/plain',
                    },
                    fileContent: content,
                });
            }
        }
    };

    const env = useBenchEnv({ seed });

    env.scenario('list a home directory through the SDK route', async () => {
        await env.request('/readdir', { json: { path: home() } });
    });

    env.scenario('stat a file through the SDK route', async () => {
        await env.request('/stat', {
            json: { path: `${home()}/Documents/opened.txt` },
        });
    });

    env.scenario('open a file from the desktop', async () => {
        await env.request('/open_item', {
            json: { path: `${home()}/Documents/opened.txt` },
        });
    });

    env.scenario("set a file's thumbnail from the dashboard", async () => {
        await env.request('/update-fsentry-thumbnail', {
            json: { uid: openedUid, thumbnail },
        });
    });

    env.scenario('sign several entries at once', async () => {
        await env.request('/sign', {
            json: {
                items: ['Documents', 'Desktop', 'Pictures', 'Videos'].map(
                    (name) => ({ path: `${home()}/${name}`, action: 'read' }),
                ),
            },
        });
    });

    env.scenario('read my storage usage', async () => {
        await env.request('/df', { json: {} });
    });

    let aloneRun = 0;
    env.scenario('delete a file through the SDK route', async () => {
        await env.request('/delete', {
            json: { paths: [deleteAlone(aloneRun++)] },
        });
    });

    let deleteRun = 0;
    env.scenario('delete several files in one request', async () => {
        await env.request('/delete', {
            json: { paths: deleteBatch(deleteRun++) },
        });
    });
});
