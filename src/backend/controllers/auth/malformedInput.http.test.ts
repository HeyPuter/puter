/*
 * Copyright (C) 2024-present Puter Technologies Inc.
 *
 * This file is part of Puter.
 *
 * Puter is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSecret, verify } from '../../services/auth/OTPUtil.js';
import {
    createTestUser,
    setupPuterTestEnv,
    type PuterTestEnv,
} from '../../testUtil.js';

const PASSWORD = 'malformed-input-password';
/** Valid JSON that throws when JavaScript converts it to a string. */
const UNCONVERTIBLE = { toString: 1 };

describe('auth routes given values of the wrong type', () => {
    let env: PuterTestEnv;

    beforeAll(async () => {
        env = await setupPuterTestEnv();
    }, 120_000);

    afterAll(async () => {
        await env?.shutdown();
    });

    const makeAccount = async (fields: Record<string, unknown> = {}) => {
        const username = `mal_${Math.random().toString(36).slice(2, 10)}`;
        const { token } = await createTestUser(env.server, {
            username,
            password: PASSWORD,
        });
        const { id } = (await env.server.stores.user.getByUsername(username))!;
        await env.server.stores.user.update(id, {
            email: `${username}@test.local`,
            email_confirmed: 1,
            ...fields,
        });
        const user = (await env.server.stores.user.getById(id, {
            force: true,
        }))!;
        return { token, user };
    };
    type Account = Awaited<ReturnType<typeof makeAccount>>;

    const post = async (
        path: string,
        body: Record<string, unknown>,
        account?: Account,
    ) => {
        const root = /^\/(signup|set-pass|confirm|user-protected)/.test(path);
        const response = await fetch(
            new URL(path, root ? env.origin : env.apiOrigin),
            {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    origin: env.origin,
                    ...(account && {
                        [root ? 'cookie' : 'authorization']: root
                            ? `puter_auth_token=${account.token}`
                            : `Bearer ${account.token}`,
                    }),
                },
                body: JSON.stringify(body),
            },
        );
        return { status: response.status, body: await response.json() };
    };

    it.each([[12345678], [{ length: 20 }], [['a', 'b', 'c', 'd', 'e', 'f']]])(
        'refuses %j as a new password',
        async (password) => {
            const token = env.server.services.token.sign(
                'otp',
                { purpose: 'pass-recovery' },
                { expiresIn: '1h' },
            );
            expect(
                await post('/set-pass-using-token', { token, password }),
            ).toMatchObject({ status: 400, body: { code: 'bad_request' } });
            expect(
                await post(
                    '/user-protected/change-password',
                    { password: PASSWORD, new_pass: password },
                    await makeAccount(),
                ),
            ).toMatchObject({ status: 400, body: { code: 'bad_request' } });
        },
    );

    it('refuses a temporary signup whose email is not a string', async () => {
        expect(
            await post('/signup', { is_temp: true, email: 5 }),
        ).toMatchObject({ status: 400, body: { code: 'bad_request' } });
    });

    it('refuses an object as a confirmation or second-factor code', async () => {
        const unconfirmed = await makeAccount({
            email_confirmed: 0,
            email_confirm_code: '123456',
        });
        const { secret } = createSecret('label');
        const secured = await makeAccount({
            otp_enabled: true,
            otp_secret: secret,
        });
        for (const [path, account] of [
            ['/confirm-email', unconfirmed],
            ['/confirm-phone', unconfirmed],
            ['/auth/elevate', secured],
        ] as const)
            expect(
                await post(path, { code: UNCONVERTIBLE }, account),
            ).toMatchObject({ status: 400, body: { code: 'bad_request' } });
    });

    it('answers a 2FA test with no secret on file as a wrong code', async () => {
        expect(
            await post(
                '/auth/configure-2fa/test',
                { code: '123456' },
                await makeAccount(),
            ),
        ).toEqual({ status: 200, body: { ok: false } });
    });

    it('verifies only six ASCII digits', () => {
        const { secret } = createSecret('label');
        for (const code of ['😀😀😀', '１２３４５６', '12345', 123456, null])
            expect(verify('label', secret, code)).toBe(false);
    });

    it('takes a null `meta` on every grant and revoke', async () => {
        const account = await makeAccount();
        const other = await makeAccount();
        const app = await env.server.stores.app.create(
            {
                name: `mal-app-${crypto.randomUUID()}`,
                title: 'App',
                index_url: `https://mal-${crypto.randomUUID()}.test/`,
            },
            { ownerUserId: account.user.id },
        );
        const permission = `fs:/${account.user.username}/Documents:read`;
        const target = {
            app_uid: app!.uid,
            permission,
            extra: null,
            meta: null,
        };
        for (const [path, body] of [
            ['/auth/grant-user-app', target],
            ['/auth/revoke-user-app', target],
            ['/auth/grant-dev-app', target],
            ['/auth/revoke-dev-app', target],
            ['/auth/revoke-dev-app', { ...target, permission: '*' }],
            [
                '/auth/revoke-user-user',
                {
                    target_username: other.user.username,
                    permission,
                    meta: null,
                },
            ],
        ] as const)
            expect([path, (await post(path, body, account)).status]).toEqual([
                path,
                200,
            ]);
    });

    it('refuses a permission or app uid that is not a string', async () => {
        const account = await makeAccount();
        expect(
            await post(
                '/auth/revoke-user-user',
                { target_username: 'admin', permission: 5 },
                account,
            ),
        ).toMatchObject({ status: 400, body: { code: 'bad_request' } });
        expect(
            await post(
                '/auth/get-user-app-token',
                { app_uid: UNCONVERTIBLE },
                account,
            ),
        ).toMatchObject({ status: 400, body: { code: 'bad_request' } });
    });

    it('checks the other permissions when one entry is an object', async () => {
        const answer = await post(
            '/auth/check-permissions',
            { permissions: [UNCONVERTIBLE, null, 'driver:x'] },
            await makeAccount(),
        );
        expect(answer.status).toBe(200);
        expect(answer.body.permissions).toHaveProperty('driver:x');
    });
});
