import sharp from 'sharp';
import { describe } from 'vitest';
import { useBenchEnv, type BenchEnv } from '../../benchUtil.js';

/** Two warm-up runs and seven recorded ones, each with links not opened yet. */
const RUNS = 9;
const PHOTOS = 20;

describe('links that need no account', () => {
    /** Links to a folder of one file each. */
    const folders: Array<{ token: string; file: string }> = [];
    /** Links that all show the same photos. */
    const galleries: string[] = [];
    const photos: string[] = [];

    const seed = async (env: BenchEnv) => {
        const { fs, previews } = env.server.services;
        const { username } = env.users.user;
        const owner = await env.server.stores.user.getByUsername(username);
        const photo = await sharp({
            create: { width: 8, height: 8, channels: 3, background: '#369' },
        })
            .png()
            .toBuffer();
        const link = async (uid: string) => {
            const res = await env.request('/share', {
                json: {
                    recipients: [{ anyone: true, requireAccount: false }],
                    items: [{ uid }],
                    mode: 'read',
                },
            });
            const { results } = await res.json();
            return results[0].url.split('/s/')[1] as string;
        };

        // Each folder is in the one before, so every link shows the photos.
        let path = `/${username}/Documents`;
        for (let i = 0; i < RUNS; i++) {
            path += `/shared-${i}`;
            const folder = await fs.mkdir(owner!.id, { path });
            galleries.push(await link(folder.uuid));
        }
        for (let i = 0; i < PHOTOS; i++) {
            const { fsEntry } = await fs.write(owner!.id, {
                fileMetadata: {
                    path: `${path}/${i}.png`,
                    size: photo.byteLength,
                    contentType: 'image/png',
                },
                fileContent: photo,
            });
            photos.push(fsEntry.uuid);
            await previews!.getPreview(fsEntry);
        }
        for (let i = 0; i < 2 * RUNS; i++) {
            const folder = await fs.mkdir(owner!.id, {
                path: `/${username}/Documents/folder-${i}`,
            });
            const { fsEntry } = await fs.write(owner!.id, {
                fileMetadata: {
                    path: `${folder.path}/video.txt`,
                    size: 5,
                    contentType: 'text/plain',
                },
                fileContent: 'video',
            });
            const token = await link(folder.uuid);
            folders.push({ token, file: fsEntry.uuid });
        }
    };

    const env = useBenchEnv({
        config: {
            fileLibrary: { publicLinks: true },
            // The account is on no plan.
            meteringEnforcement: { subscriptions: false },
        } as never,
        seed,
    });

    env.scenario('open a link to a folder', async () => {
        const { token } = folders.shift()!;
        await env.request(`/share/public/${token}`);
        await env.request(`/share/public/${token}/items`);
    });

    env.scenario('show 20 previews through a link', async () => {
        const token = galleries.shift();
        await Promise.all(
            photos.map((uid) =>
                env.request(`/share/public/${token}/preview/${uid}`),
            ),
        );
    });

    env.scenario('read a file in 5 ranges through a link', async () => {
        const { token, file } = folders.shift()!;
        for (let i = 0; i < 5; i++) {
            await env.request(`/share/public/${token}/file/${file}`, {
                headers: { range: `bytes=${i}-${i}` },
            });
        }
    });
});
