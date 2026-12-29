import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_NAME_LENGTH } from '../../services/fs/resolveNode.js';
import { setupPuterTestEnv, type PuterTestEnv } from '../../testUtil.js';

describe('entry names longer than the name column', () => {
    let env: PuterTestEnv;
    let home: string;

    beforeAll(async () => {
        env = await setupPuterTestEnv();
        home = `/${env.users.user.username}`;
    }, 120_000);

    afterAll(async () => {
        await env?.shutdown();
    });

    const post = (path: string, body: unknown) =>
        fetch(new URL(path, env.apiOrigin), {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${env.users.user.token}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
        });

    const longest = 'n'.repeat(MAX_NAME_LENGTH);
    const tooLong = `${longest}n`;

    it('makes a folder whose name fills the column', async () => {
        const res = await post('/mkdir', { path: `${home}/${longest}` });
        expect(res.status).toBe(200);
    });

    it.each([
        ['/mkdir', () => ({ path: `${home}/${tooLong}` })],
        ['/mkdir with a parent', () => ({ parent: home, path: tooLong })],
        ['/fs/mkdir', () => ({ path: `${home}/${tooLong}` })],
        [
            '/fs/mkdir with missing parents',
            () => ({
                path: `${home}/made/${tooLong}/below`,
                create_missing_parents: true,
            }),
        ],
    ])('refuses %s with 400', async (route, body) => {
        const res = await post(route.split(' ')[0], body());
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ message: 'Name is too long' });
    });

    it('refuses a rename and a move to a longer name, and keeps the entry', async () => {
        const made = await post('/mkdir', { path: `${home}/short` });
        expect(made.status).toBe(200);

        const renamed = await post('/rename', {
            path: `${home}/short`,
            new_name: tooLong,
        });
        expect(renamed.status).toBe(400);

        const moved = await post('/move', {
            source: `${home}/short`,
            destination: `${home}/Documents`,
            new_name: tooLong,
        });
        expect(moved.status).toBe(400);

        const stat = await post('/stat', { path: `${home}/short` });
        expect(stat.status).toBe(200);
    });

    it('counts characters, not UTF-16 code units', async () => {
        const res = await post('/mkdir', {
            path: `${home}/${'😀'.repeat(MAX_NAME_LENGTH)}`,
        });
        expect(res.status).toBe(200);
    });
});
