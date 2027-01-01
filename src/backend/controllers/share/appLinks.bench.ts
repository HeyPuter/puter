import { describe } from 'vitest';
import { useBenchEnv, type BenchEnv } from '../../benchUtil.js';
import { makeActor } from '../../core/actor.js';

/** Two warm-up runs and seven recorded ones, each with a link not opened yet. */
const RUNS = 9;

describe('links an app makes', () => {
    let folder = '';
    /** Links to a folder each, in one the user allowed. */
    const links: string[] = [];

    const seed = async (env: BenchEnv) => {
        const { auth, fs, permission } = env.server.services;
        const { username } = env.users.user;
        const owner = await env.server.stores.user.getByUsername(username);
        const actor = makeActor({ user: owner as never });
        const app = await env.server.stores.app.create(
            {
                name: 'bench-link-app',
                title: 'Link app',
                index_url: 'https://bench-link-app.test/',
            },
            { ownerUserId: owner!.id },
        );
        const album = await fs.mkdir(owner!.id, {
            path: `/${username}/Documents/album`,
        });
        folder = album.path;
        for (const mode of ['read', 'link']) {
            await permission.grantUserAppPermission(
                actor,
                app!.uid,
                `fs:${album.uuid}:${mode}`,
            );
        }
        const token = await auth.getUserAppToken(actor, app!.uid);
        for (let i = 0; i < RUNS; i++) {
            const { uuid } = await fs.mkdir(owner!.id, {
                path: `${album.path}/${i}`,
            });
            const res = await env.request('/share', {
                token,
                json: {
                    recipients: [{ anyone: true, requireAccount: false }],
                    items: [{ uid: uuid }],
                    mode: 'read',
                },
            });
            const { results } = await res.json();
            links.push(results[0].url.split('/s/')[1]);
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

    env.scenario('open a link an app made to a folder', async () => {
        const link = links.shift();
        await env.request(`/share/public/${link}`);
        await env.request(`/share/public/${link}/items`);
    });

    env.scenario('list a folder of folders an app made links to', async () => {
        await env.request('/readdir', { json: { path: folder } });
    });
});
