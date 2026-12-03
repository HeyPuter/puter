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
import { setupPuterTestEnv, type PuterTestEnv } from '../../testUtil.js';
import type { IConfig } from '../../types.js';
import { unsubscribeUrl } from '../../util/unsubscribeLink.js';

describe('POST /auth/email-notifications', () => {
    let env: PuterTestEnv;

    beforeAll(async () => {
        env = await setupPuterTestEnv();
    }, 120_000);

    afterAll(async () => {
        await env?.shutdown();
    });

    const setNotifications = (token: string, body: unknown) =>
        fetch(new URL('/auth/email-notifications', env.apiOrigin), {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(body),
        });

    const whoami = async (token: string) => {
        const res = await fetch(new URL('/whoami', env.apiOrigin), {
            headers: { authorization: `Bearer ${token}` },
        });
        expect(res.status).toBe(200);
        return (await res.json()) as { email_notifications?: boolean };
    };

    const storedUnsubscribed = async (username: string) =>
        Boolean(
            (await env.server.stores.user.getByUsername(username))
                ?.unsubscribed,
        );

    it('turns notification emails off and back on', async () => {
        const { token, username } = env.users.user;
        expect((await whoami(token)).email_notifications).toBe(true);

        const off = await setNotifications(token, { enabled: false });
        expect(off.status).toBe(200);
        expect(await off.json()).toEqual({ email_notifications: false });
        expect(await storedUnsubscribed(username)).toBe(true);
        expect((await whoami(token)).email_notifications).toBe(false);

        const on = await setNotifications(token, { enabled: true });
        expect(on.status).toBe(200);
        expect(await on.json()).toEqual({ email_notifications: true });
        expect(await storedUnsubscribed(username)).toBe(false);
        expect((await whoami(token)).email_notifications).toBe(true);
    });

    it('ignores an unsubscribe link without a token', async () => {
        const { token, username } = env.users.user;
        const user = await env.server.stores.user.getByUsername(username);
        const link = new URL('/unsubscribe', env.origin);
        link.searchParams.set('user_uuid', user!.uuid);
        for (const method of ['GET', 'POST']) {
            const page = await fetch(link, { method });
            expect(page.status).toBe(403);
            expect(await page.text()).toContain('/dashboard#account');
        }
        expect((await whoami(token)).email_notifications).toBe(true);
    });

    it('resubscribes an account that used the unsubscribe link', async () => {
        const { token, username } = env.users.user;
        const user = await env.server.stores.user.getByUsername(username);
        const secret = (
            env.server.controllers.staticPages as unknown as {
                config: IConfig;
            }
        ).config.jwt_secret_v2;
        const link = unsubscribeUrl(env.origin, user!.uuid, secret);

        // Opening the link only asks; the form's POST unsubscribes.
        const page = await fetch(link);
        expect(page.headers.get('referrer-policy')).toBe('no-referrer');
        expect(page.headers.get('cache-control')).toBe('no-store');
        expect(await page.text()).toContain('<form method="post"');
        expect((await whoami(token)).email_notifications).toBe(true);

        const posted = await fetch(link, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: '',
        });
        expect(posted.status).toBe(200);
        expect(posted.headers.get('referrer-policy')).toBe('no-referrer');
        expect(posted.headers.get('cache-control')).toBe('no-store');
        expect(await posted.text()).toContain('/dashboard#account');
        expect((await whoami(token)).email_notifications).toBe(false);

        const res = await setNotifications(token, { enabled: true });
        expect(res.status).toBe(200);
        expect((await whoami(token)).email_notifications).toBe(true);
    });

    it('rejects a body without a boolean `enabled`', async () => {
        const { token, username } = env.users.user;
        for (const body of [{}, { enabled: 'false' }, { enabled: 0 }]) {
            const res = await setNotifications(token, body);
            expect(res.status).toBe(400);
        }
        expect(await storedUnsubscribed(username)).toBe(false);
    });

    it('refuses a scoped access token', async () => {
        const { token, username } = env.users.user;
        const minted = await fetch(
            new URL('/auth/create-access-token', env.apiOrigin),
            {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    authorization: `Bearer ${token}`,
                },
                body: JSON.stringify({
                    permissions: ['service:foo:ii:read'],
                    expiresIn: '1h',
                }),
            },
        );
        expect(minted.status).toBe(200);
        const scoped = ((await minted.json()) as { token: string }).token;

        const res = await setNotifications(scoped, { enabled: false });
        expect(res.status).toBe(403);
        expect(await storedUnsubscribed(username)).toBe(false);
    });
});
