import { describe } from 'vitest';
import { useBenchEnv, type BenchEnv } from '../../benchUtil.js';
import { uploadLinkDefaults } from '../../services/share/uploadLink.js';
import { newLinkNonce, publicLinkToken } from '../../util/publicLinkToken.js';

/** Uploads ready to be finished, one for each time a scenario runs. */
const RUNS = 9;

describe('links that take files', () => {
    let link = '';
    const toFinish: { path: string; json: unknown }[] = [];
    const toFinishOwn: { path: string; json: unknown }[] = [];

    const seed = async (env: BenchEnv) => {
        const { server } = env;
        // Only paid accounts have links.
        server.services.metering.getActorSubscription = async () =>
            ({ id: 'business' }) as never;
        const { username } = env.users.user;
        const owner = (await server.stores.user.getByUsername(username))!;
        const folder = await server.services.fs.mkdir(owner.id, {
            path: `/${username}/Documents/a/b/inbox`,
            createMissingParents: true,
        });
        const row = await server.stores.share.saveUploadLink({
            issuerUserId: owner.id,
            fsentryId: folder.id,
            nonce: newLinkNonce(),
            rotate: false,
            changes: { maxFiles: 10_000 },
            defaults: uploadLinkDefaults(),
        });
        await server.services.fs.mkdir(owner.id, { path: mine() });
        link = `/share/public/${publicLinkToken(
            server.services.uploadLink.config,
            row!.uid,
            row!.link_nonce,
        )}`;
        for (let i = 0; i < RUNS; i++) {
            const { uploadId, parts } = await start();
            toFinish.push({
                path: `${link}/uploads/${uploadId}/complete`,
                json: { parts: await put(parts[0].url) },
            });
            const own = await startOwn();
            toFinishOwn.push({
                path: '/fs/completeWrite',
                json: {
                    uploadId: own.sessionId,
                    parts: await put(own.multipartPartUrls[0].url),
                },
            });
        }
    };

    const env = useBenchEnv({
        config: { fileLibrary: { uploadLinks: true } } as never,
        seed,
    });
    const mine = () => `/${env.users.user.username}/Documents/a/b/mine`;
    const post = async (path: string, json: unknown) =>
        (await env.request(path, { json })).json();
    const put = async (url: string) => {
        const sent = await fetch(url, { method: 'PUT', body: 'hello' });
        return [{ partNumber: 1, etag: sent.headers.get('etag') }];
    };
    // Every file has the same name, as photos from many cameras do.
    const start = () => post(`${link}/uploads`, { name: 'a.txt', size: 5 });
    let own = 0;
    const startOwn = () =>
        post('/fs/startWrite', {
            fileMetadata: { path: `${mine()}/${own++}.txt`, size: 5 },
            uploadMode: 'multipart',
        });

    env.scenario('open a link that takes files', () => env.request(link));
    env.scenario('start a file through a link', start);
    env.scenario('finish a file through a link', () => {
        const { path, json } = toFinish.pop()!;
        return post(path, json);
    });

    // The same without a link in between.
    env.scenario('start the same file from an account', startOwn);
    env.scenario('finish the same file from an account', () => {
        const { path, json } = toFinishOwn.pop()!;
        return post(path, json);
    });
});
