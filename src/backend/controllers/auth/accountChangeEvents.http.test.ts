import { TOTP } from 'otpauth';
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
} from 'vitest';
import { makeActor } from '../../core/actor.js';
import { FULL_API_ACCESS } from '../../services/permission/consts.js';
import {
    createTestUser,
    setupPuterTestEnv,
    type PuterTestEnv,
} from '../../testUtil.js';

describe('Events for changes to how an account signs in', () => {
    let env: PuterTestEnv;
    const password = 'account-events-password';
    const seen: Array<[string, unknown]> = [];
    const keys = [
        'user.password-changed',
        'user.2fa-changed',
        'user.access-token-created',
        'user.access-token-revoked',
    ] as const;
    const note = (key: string, data: unknown) => {
        seen.push([key, data]);
    };

    beforeAll(async () => {
        env = await setupPuterTestEnv();
    }, 120_000);

    afterAll(async () => {
        await env?.shutdown();
    });

    beforeEach(() => {
        for (const key of keys) env.server.clients.event.on(key, note);
    });

    afterEach(() => {
        for (const key of keys) env.server.clients.event.off(key, note);
        seen.length = 0;
    });

    const post = (
        origin: string,
        path: string,
        body: Record<string, unknown>,
        headers: Record<string, string> = {},
    ) =>
        fetch(new URL(path, origin), {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify(body),
        });

    /** An account signed in through `/login`, as a browser is. */
    const signedIn = async () => {
        const username = `ace${Math.random().toString(36).slice(2, 10)}`;
        await createTestUser(env.server, { username, password });
        const { id } = (await env.server.stores.user.getByUsername(username))!;
        const email = `${username}@test.local`;
        await env.server.stores.user.update(id, {
            email,
            clean_email: email,
            email_confirmed: true,
        });
        const login = await post(env.origin, '/login', { username, password });
        expect(login.status).toBe(200);
        const { token } = (await login.json()) as { token: string };
        const cookie = login.headers
            .getSetCookie()
            .map((value) => value.split(';')[0])
            .join('; ');
        const user = (await env.server.stores.user.getById(id, {
            force: true,
        }))!;
        seen.length = 0;
        return {
            user,
            userId: id,
            email,
            actor: makeActor({ user }),
            cookie,
            bearer: { authorization: `Bearer ${token}` },
        };
    };

    it('announces a changed password', async () => {
        const { userId, cookie } = await signedIn();
        const res = await post(
            env.origin,
            '/user-protected/change-password',
            { password, new_pass: 'another-password' },
            { cookie },
        );
        expect(res.status).toBe(200);
        expect(seen).toEqual([
            ['user.password-changed', { userId, viaRecovery: false }],
        ]);
    });

    it('announces a password set through recovery, and not a refused one', async () => {
        const { user, userId, email } = await signedIn();
        await env.server.stores.user.update(userId, {
            pass_recovery_token: 'recovery-token',
        });
        const token = env.server.services.token.sign('otp', {
            user_uid: user.uuid,
            email,
            token: 'recovery-token',
            purpose: 'pass-recovery',
        });
        const reset = () =>
            post(env.origin, '/set-pass-using-token', {
                token,
                password: 'recovered-password',
            });
        expect((await reset()).status).toBe(200);
        expect((await reset()).status).toBe(400);
        expect(seen).toEqual([
            ['user.password-changed', { userId, viaRecovery: true }],
        ]);
    });

    it('announces 2FA going on and off', async () => {
        const { userId, cookie, bearer } = await signedIn();
        const setup = await post(
            env.origin,
            '/user-protected/setup-2fa',
            { password },
            { cookie },
        );
        const { secret } = (await setup.json()) as { secret: string };
        expect(seen).toEqual([]);
        const code = () =>
            new TOTP({ secret, digits: 6, algorithm: 'SHA1' }).generate();

        const enable = await post(
            env.apiOrigin,
            '/auth/configure-2fa/enable',
            { code: code() },
            bearer,
        );
        expect(enable.status).toBe(200);
        const disable = await post(
            env.origin,
            '/user-protected/disable-2fa',
            { password, code: code() },
            { cookie },
        );
        expect(disable.status).toBe(200);
        expect(seen).toEqual([
            ['user.2fa-changed', { userId, enabled: true }],
            ['user.2fa-changed', { userId, enabled: false }],
        ]);
    });

    it('announces a token the account makes, and its revoke, without the token', async () => {
        const { userId, actor, bearer } = await signedIn();
        const created = await post(
            env.apiOrigin,
            '/auth/create-access-token',
            { permissions: [FULL_API_ACCESS], label: 'laptop' },
            bearer,
        );
        expect(created.status).toBe(200);
        const { token } = (await created.json()) as { token: string };
        await env.server.services.auth.revokeAccessToken(actor, token);
        expect(seen).toEqual([
            [
                'user.access-token-created',
                { userId, label: 'laptop', fullAccess: true },
            ],
            ['user.access-token-revoked', { userId, label: 'laptop' }],
        ]);

        // Still signed correctly, but there is nothing left to revoke.
        await env.server.services.auth.revokeAccessToken(actor, token);
        expect(seen).toHaveLength(2);
    });

    it('stays silent for a token that another token made', async () => {
        const { user, actor, bearer } = await signedIn();
        const created = await post(
            env.apiOrigin,
            '/auth/create-access-token',
            { permissions: [FULL_API_ACCESS] },
            bearer,
        );
        const { token } = (await created.json()) as { token: string };
        const file = await env.server.services.fs.touch(user.id, {
            path: `/${user.username}/Documents/child.txt`,
            createMissingParents: true,
        });
        const child = await post(
            env.apiOrigin,
            '/auth/create-access-token',
            { permissions: [[`fs:${file.uuid}:read`]] },
            { authorization: `Bearer ${token}` },
        );
        expect(child.status).toBe(200);
        seen.length = 0;
        const { token: childToken } = (await child.json()) as {
            token: string;
        };
        await env.server.services.auth.revokeAccessToken(actor, childToken);
        expect(seen).toEqual([]);
    });

    it('announces a token revoked from the session list', async () => {
        const { userId, actor, bearer } = await signedIn();
        await env.server.services.auth.createAccessToken(
            actor,
            [[FULL_API_ACCESS]],
            { label: 'old laptop' },
        );
        const rows = (await env.server.stores.session.getByUserId(userId, {
            primary: true,
        })) as Array<{ uuid: string; label: string | null }>;
        const { uuid } = rows.find((row) => row.label === 'old laptop')!;
        const csrf = await fetch(new URL('/get-anticsrf-token', env.origin), {
            headers: bearer,
        });
        const { token } = (await csrf.json()) as { token: string };
        seen.length = 0;
        const res = await post(
            env.apiOrigin,
            '/auth/revoke-session',
            { uuid, anti_csrf: token },
            bearer,
        );
        expect(res.status).toBe(200);
        expect(seen).toEqual([
            ['user.access-token-revoked', { userId, label: 'old laptop' }],
        ]);
    });

    it('stays silent for a token an app makes', async () => {
        const { user } = await signedIn();
        const app = (await env.server.stores.app.create(
            {
                name: `ace-app-${Date.now()}`,
                title: 'Token app',
                index_url: 'https://ace-app.test/',
            },
            { ownerUserId: user.id },
        )) as { id: number; uid: string };
        const file = await env.server.services.fs.touch(user.id, {
            path: `/${user.username}/AppData/${app.uid}/a.txt`,
            createMissingParents: true,
        });
        const appActor = makeActor({ user, app });
        const token = await env.server.services.auth.createAccessToken(
            appActor,
            [[`fs:${file.uuid}:read`]],
        );
        await env.server.services.auth.revokeOwnAccessToken(appActor, token);
        expect(seen).toEqual([]);
    });
});
