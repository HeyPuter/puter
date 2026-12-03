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
import { v4 as uuidv4 } from 'uuid';
import { setupPuterTestEnv, type PuterTestEnv } from '../../testUtil.js';
import type { IConfig } from '../../types.js';

// Start and callback, per IP address per minute.
const IP_BUDGET = 120;

describe('OIDC sign-in per-IP budget', () => {
    let env: PuterTestEnv;
    beforeAll(async () => {
        // Trusting the proxy header lets each request name its own address.
        env = await setupPuterTestEnv({
            trust_proxy: true,
            oidc: {
                providers: {
                    custom: {
                        client_id: 'test-client',
                        client_secret: 'test-secret',
                        authorization_endpoint: 'https://idp.example/authorize',
                        token_endpoint: 'https://idp.example/token',
                        userinfo_endpoint: 'https://idp.example/userinfo',
                    },
                },
            },
        } as IConfig);
    }, 120_000);
    afterAll(async () => {
        await env?.shutdown();
    });

    // A fresh user agent each time is a fresh per-browser bucket.
    const asNewBrowser = (address: string) => ({
        'x-forwarded-for': address,
        'user-agent': `oidc-test/${uuidv4()}`,
    });
    const start = (address: string) =>
        fetch(new URL('/auth/oidc/custom/start?flow=login', env.origin), {
            redirect: 'manual',
            headers: asNewBrowser(address),
        });
    const callback = (address: string) =>
        fetch(new URL('/auth/oidc/callback/login', env.origin), {
            redirect: 'manual',
            headers: asNewBrowser(address),
        });

    it('refuses an ambiguous flow instead of starting a login', async () => {
        const response = await fetch(
            new URL(
                '/auth/oidc/custom/start?flow=revalidate&flow=login',
                env.origin,
            ),
            {
                redirect: 'manual',
                headers: asNewBrowser('203.0.113.9'),
            },
        );
        expect(response.status).toBe(400);
    });

    it('holds a client rotating its headers to the address budget, start and callback together', async () => {
        const address = '203.0.113.7';
        for (let i = 0; i < IP_BUDGET; i++) {
            expect((await start(address)).status).toBe(302);
        }
        expect((await start(address)).status).toBe(429);
        expect((await callback(address)).status).toBe(429);

        const elsewhere = '203.0.113.8';
        expect((await start(elsewhere)).status).toBe(302);
        expect((await callback(elsewhere)).status).toBe(302);
    });
});
