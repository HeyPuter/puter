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

import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
    caseRandom,
    Findings,
    fuzzCases,
    pick,
    type Random,
} from '../../drivers/ai/shared/fuzzTestUtil.js';
import { setupPuterTestEnv, type PuterTestEnv } from '../../testUtil.js';
import type { IConfig } from '../../types';

const SEED = Number(process.env.PUTER_FUZZ_SEED) || 1;
const PRELUDE = 'https://api.prelude.dev/v2';
const CODE = '123456';
const PHONES = ['+16045550100', '+16045550101', '+16045550102'];

type Json = Record<string, unknown>;

/** Replies the provider's documentation doesn't promise. */
const BROKEN_REPLIES = [
    () => new Response('oops', { status: 500 }),
    () => new Response('<html>', { status: 200 }),
    () => Response.json(null),
    () => Response.json([]),
    () => Response.json({ status: ['success'] }),
    () => Response.json({ status: 'SUCCESS' }),
    () => Response.json({ code: 'too_many_checks' }, { status: 429 }),
    () => Response.json({ code: { a: 1 }, message: [] }, { status: 400 }),
];

/** Card answers that verify nothing. */
const REFUSED_CARDS: Json[] = [
    { enabled: true, verified: false, reason: 'declined' },
    { enabled: true, verified: 'true' },
    { enabled: true, verified: 1 },
    { enabled: null, verified: true },
];

describe('phone and card verification against a provider that misbehaves', () => {
    let env: PuterTestEnv;
    let random: Random;
    /** Numbers the fake provider vouched for in the case being run. */
    let vouched: Set<string>;
    let cardVerified: boolean;
    const realFetch = globalThis.fetch;

    const providerFetch: typeof fetch = async (input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        if (!url.startsWith(PRELUDE)) return realFetch(input, init);
        if (random() < 0.25) return pick(random, BROKEN_REPLIES)();
        const { target, code } = JSON.parse(String(init!.body)) as {
            target: { value: string };
            code?: string;
        };
        if (!url.endsWith('/check'))
            return Response.json({
                id: 'v',
                status: pick(random, ['success', 'retry', 'blocked']),
                channels: pick<unknown>(random, [['sms'], [], null, 'sms']),
            });
        const right = code === CODE;
        if (right) vouched.add(target.value);
        return Response.json({ status: right ? 'success' : 'failure' });
    };

    beforeAll(async () => {
        env = await setupPuterTestEnv({
            prelude: { apiKey: 'fuzz-key' },
        } as unknown as IConfig);
        vi.stubGlobal('fetch', providerFetch);
        const { event } = env.server.clients;
        event.on('puter.card-verification.setup', (_key, data) => {
            Object.assign(data, {
                enabled: true,
                client_secret: 'secret',
                publishable_key: 'key',
            });
        });
        event.on('puter.card-verification.confirm', (_key, data) => {
            const refused = random() < 0.5;
            if (refused) Object.assign(data, pick(random, REFUSED_CARDS));
            else {
                cardVerified = true;
                Object.assign(data, { enabled: true, verified: true });
            }
        });
    }, 120_000);

    afterAll(async () => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        await env?.shutdown();
    });

    it('lifts a gate only for what the provider vouched for', async () => {
        const errors: string[] = [];
        const note = (...args: unknown[]) =>
            errors.push(
                args
                    .map((arg) => (arg instanceof Error ? arg.stack : arg))
                    .join(' ')
                    .slice(0, 400),
            );
        vi.spyOn(console, 'error').mockImplementation(note);
        vi.spyOn(console, 'warn').mockImplementation(note);

        const { stores, services, clients } = env.server;
        const findings = new Findings();
        const lifted = { phone: 0, card: 0 };
        const cases = fuzzCases(150);
        for (let index = 0; index < cases; index++) {
            random = caseRandom(SEED, index);
            vouched = new Set();
            cardVerified = false;
            await clients.redis.flushall();
            const username = `fv_${SEED}_${index}`;
            const { id } = await stores.user.create({
                username,
                uuid: crypto.randomUUID(),
                password: null,
                email: `${username}@test.local`,
            });
            // The card step waits for the phone one, so half start past it.
            const phoneGated = index % 2 === 0;
            await stores.user.update(id, {
                email_confirmed: true,
                requires_phone_verification: phoneGated ? 1 : 0,
                requires_card_verification: 1,
            });
            const user = (await stores.user.getById(id, { force: true }))!;
            const { token } = await services.auth.createSessionToken(user, {});
            const post = async (path: string, body: Json) => {
                const response = await realFetch(new URL(path, env.origin), {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        origin: env.origin,
                        cookie: `puter_auth_token=${token}`,
                    },
                    body: JSON.stringify(body),
                });
                return { path, body, status: response.status };
            };
            const step = () =>
                pick(random, [
                    () =>
                        post('/send-confirm-phone', {
                            phone: pick<unknown>(random, [...PHONES, 1, '+1']),
                        }),
                    () =>
                        post('/confirm-phone', {
                            code: pick<unknown>(random, [
                                CODE,
                                CODE,
                                Number(CODE),
                                '000000',
                                [CODE],
                                true,
                            ]),
                        }),
                    () => post('/card-verification/setup', {}),
                    () =>
                        post('/card-verification/confirm', {
                            setup_intent_id: pick<unknown>(random, ['si', 1]),
                        }),
                ])();
            const steps: Awaited<ReturnType<typeof post>>[] = [];
            // Pairs at once, so a send can land while a code is being checked.
            for (let i = 0; i < 4; i++)
                steps.push(...(await Promise.all([step(), step()])));

            const report = (what: string) =>
                findings.add(what, index, username, steps);
            for (const { path, status } of steps)
                if (status >= 500 && status !== 502 && status !== 503)
                    report(`${path} ${status}: ${errors.at(-1)}`);
            const after = (await stores.user.getById(id, { force: true }))!;
            if (after.phone && !vouched.has(String(after.phone)))
                report('stored an unproven number');
            if (phoneGated && !after.requires_phone_verification) {
                lifted.phone++;
                if (!after.phone) report('phone gate lifted without a number');
            }
            if (!after.requires_card_verification) {
                lifted.card++;
                if (!cardVerified) report('card gate lifted without a card');
            }
        }
        findings.assertNone();
        expect(lifted.phone).toBeGreaterThan(0);
        expect(lifted.card).toBeGreaterThan(0);
    }, 3_600_000);
});
