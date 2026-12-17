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
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { EventMap } from '../../clients/event/types.js';
import {
    createTestUser,
    setupPuterTestEnv,
    type PuterTestEnv,
} from '../../testUtil.js';

type OptionsEvent = EventMap['puter.signin.options'];

describe('POST /auth/sign-in-options', () => {
    let env: PuterTestEnv;
    // Stands in for an extension; EventClient has no `off()`.
    let answer: ((event: OptionsEvent) => void) | null = null;
    const heard: OptionsEvent[] = [];

    beforeAll(async () => {
        env = await setupPuterTestEnv();
        env.server.clients.event.on('puter.signin.options', (_key, event) => {
            heard.push({ ...event });
            answer?.(event);
        });
    }, 120_000);
    afterAll(async () => {
        await env?.shutdown();
    });
    afterEach(() => {
        answer = null;
        heard.length = 0;
    });

    const ask = async (body: unknown, headers: Record<string, string> = {}) => {
        const response = await fetch(
            new URL('/auth/sign-in-options', env.origin),
            {
                method: 'POST',
                headers: { 'content-type': 'application/json', ...headers },
                body: JSON.stringify(body),
            },
        );
        return { status: response.status, body: await response.json() };
    };
    const okta = { provider: 'okta', label: 'Okta', required: true };

    it('answers no SSO when nothing is listening for the domain', async () => {
        expect(await ask({ email: 'someone@example.com' })).toEqual({
            status: 200,
            body: { sso: null },
        });
    });

    it("gives listeners the address's domain and returns their answer", async () => {
        answer = (event) => {
            event.sso = { ...okta, extra: 'dropped' } as never;
        };
        expect(await ask({ email: ' Someone@Corp.Example ' })).toEqual({
            status: 200,
            body: { sso: okta },
        });
        expect(heard).toEqual([{ domain: 'corp.example', sso: null }]);
    });

    it('answers the same for an address with an account and one without', async () => {
        const username = `opts_${Math.random().toString(36).slice(2, 10)}`;
        await createTestUser(env.server, { username, password: 'pass-word-1' });
        const user = (await env.server.stores.user.getByUsername(username))!;
        await env.server.stores.user.update(user.id, {
            email: `${username}@corp.example`,
        });
        answer = (event) => {
            if (event.domain === 'corp.example')
                event.sso = { ...okta, required: false };
        };
        const taken = await ask({ email: `${username}@corp.example` });
        const free = await ask({ email: `nobody-${username}@corp.example` });
        expect(taken).toEqual(free);
        expect(taken.body).toEqual({ sso: { ...okta, required: false } });
    });

    it('counts a listener that throws, or names no provider, as no opinion', async () => {
        answer = (event) => {
            event.sso = okta;
            throw new Error('lookup failed');
        };
        expect((await ask({ email: 'a@corp.example' })).body).toEqual({
            sso: null,
        });
        answer = (event) => {
            event.sso = { provider: '', label: 'Okta', required: true };
        };
        expect((await ask({ email: 'a@corp.example' })).body).toEqual({
            sso: null,
        });
    });

    it('asks nobody about something that is not an email address', async () => {
        expect((await ask({ email: 'just-a-username' })).body).toEqual({
            sso: null,
        });
        expect(heard).toEqual([]);
        expect((await ask({ email: ['a@corp.example'] })).status).toBe(400);
        expect((await ask({})).status).toBe(400);
    });

    it('answers nothing for an answer of the wrong shape', async () => {
        for (const sso of [
            { ...okta, provider: '  ' },
            { ...okta, label: '' },
            { ...okta, required: 'yes' },
            { provider: 'okta', label: 'Okta' },
            'okta',
        ]) {
            answer = (event) => {
                event.sso = sso as never;
            };
            expect((await ask({ email: 'a@corp.example' })).body).toEqual({
                sso: null,
            });
        }
    });

    it('limits an address whatever headers and fingerprint it sends', async () => {
        let asked = 0;
        let status = 200;
        while (status === 200 && asked < 301) {
            asked++;
            ({ status } = await ask(
                {
                    email: 'a@corp.example',
                    fingerprint: `device-fingerprint-${asked}`.padEnd(32, '0'),
                },
                {
                    'user-agent': `agent-${asked}`,
                    'accept-language': `l${asked}`,
                    'x-puter-device-fingerprint': `header-fingerprint-${asked}`,
                },
            ));
        }
        expect(status).toBe(429);
        // One budget of 300, shared with the tests above.
        expect(asked).toBeGreaterThan(250);
    });
});
