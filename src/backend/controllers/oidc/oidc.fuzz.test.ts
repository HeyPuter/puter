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
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
    caseRandom,
    Findings,
    fuzzCases,
    mutate,
    pick,
    type Random,
} from '../../drivers/ai/shared/fuzzTestUtil.js';
import type { UserRow } from '../../stores/user/UserStore.js';
import { setupPuterTestEnv, type PuterTestEnv } from '../../testUtil.js';
import type { IConfig } from '../../types';

const SEED = Number(process.env.PUTER_FUZZ_SEED) || 1;
const CASE_TIMEOUT_MS = 15_000;
const CLIENT_ID = 'fuzz-client';
const TENANT = '11111111-2222-3333-4444-555555555555';
const PERSONAL_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';

type Json = Record<string, unknown>;
type Provider = 'custom' | 'google' | 'microsoft' | 'apple';
/** What the sign-in's email or `sub` already belongs to. */
type Holder =
    | 'nobody'
    | 'linked'
    | 'confirmed'
    | 'unconfirmed'
    | 'suspended'
    | 'twoFactor';

const signing = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const appleKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pem = (key: crypto.KeyObject) =>
    key.export({ type: 'pkcs8', format: 'pem' }).toString();

const issuers: Record<Exclude<Provider, 'custom'>, string> = {
    google: 'https://accounts.google.com',
    microsoft: 'https://login.microsoftonline.com/{tenantid}/v2.0',
    apple: 'https://appleid.apple.com',
};

/** Ways an id_token can be wrong; none may sign anyone in. */
const TOKEN_ATTACKS = [
    'otherKey',
    'algNone',
    'hs256WithPublicKey',
    'audience',
    'issuer',
    'expired',
    'unknownKid',
    'noKid',
    'garbage',
] as const;
/** Ways the browser's half of the round trip can be wrong. */
const STATE_ATTACKS = [
    'noCookie',
    'otherCookie',
    'tampered',
    'garbage',
    'popupProof',
    'expired',
] as const;

/** What the fake provider answers for the case being run. */
interface Upstream {
    token: () => Response;
    userinfo: () => Response;
}

describe('OIDC sign-in against a provider that misbehaves', () => {
    let env: PuterTestEnv;
    let upstream: Upstream;
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    const realFetch = globalThis.fetch;

    const providerFetch: typeof fetch = async (input, init) => {
        const url = new URL(
            input instanceof Request ? input.url : String(input),
        );
        if (url.origin === env?.origin || url.origin === env?.apiOrigin)
            return realFetch(input, init);
        const discovery = Object.entries(issuers).find(
            ([id]) =>
                url.hostname.includes(id) &&
                url.pathname.endsWith('openid-configuration'),
        );
        if (discovery) {
            const base = `https://idp.test/${discovery[0]}`;
            return Response.json({
                issuer: discovery[1],
                authorization_endpoint: `${base}/authorize`,
                token_endpoint: `${base}/token`,
                userinfo_endpoint: `${base}/userinfo`,
                jwks_uri: `${base}/jwks`,
            });
        }
        if (url.pathname.endsWith('/jwks'))
            return Response.json({
                keys: [
                    {
                        ...signing.publicKey.export({ format: 'jwk' }),
                        kid: 'k',
                    },
                ],
            });
        if (url.pathname.endsWith('/token')) return upstream.token();
        if (url.pathname.endsWith('/userinfo')) return upstream.userinfo();
        throw new TypeError(`fetch failed: ${url}`);
    };

    beforeAll(async () => {
        const secret = { client_id: CLIENT_ID, client_secret: 'fuzz-secret' };
        env = await setupPuterTestEnv({
            oidc: {
                providers: {
                    custom: {
                        ...secret,
                        authorization_endpoint: 'https://idp.test/c/authorize',
                        token_endpoint: 'https://idp.test/c/token',
                        userinfo_endpoint: 'https://idp.test/c/userinfo',
                    },
                    google: secret,
                    microsoft: secret,
                    apple: {
                        client_id: CLIENT_ID,
                        team_id: 'TEAM',
                        key_id: 'KEY',
                        private_key: pem(appleKey.privateKey),
                    },
                },
            },
        } as unknown as IConfig);
        vi.stubGlobal('fetch', providerFetch);
        process.on('unhandledRejection', onRejection);
    }, 120_000);

    afterAll(async () => {
        process.off('unhandledRejection', onRejection);
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        await env?.shutdown();
    });

    const makeHolder = async (
        holder: Holder,
        provider: Provider,
        email: string,
        sub: string,
        suffix: string,
    ): Promise<UserRow | null> => {
        if (holder === 'nobody') return null;
        const { user: users, oidc } = env.server.stores;
        const { id } = await users.create({
            username: `fz_${suffix}`,
            uuid: crypto.randomUUID(),
            password: '$2b$08$not.a.real.hash',
            email,
            clean_email: email,
        });
        await users.update(id, {
            email_confirmed: holder !== 'unconfirmed',
            suspended: holder === 'suspended',
            ...(holder === 'twoFactor' && {
                otp_enabled: true,
                otp_secret: 'JBSWY3DPEHPK3PXPJBSWY3DP',
            }),
        });
        if (holder === 'linked') await oidc.link(id, provider, sub);
        return users.getById(id, { force: true });
    };

    const idToken = (
        provider: Provider,
        claims: Json,
        attack: (typeof TOKEN_ATTACKS)[number] | null,
    ): string => {
        const { sub: _sub, ...rest } = claims;
        const tid = typeof claims.tid === 'string' ? claims.tid : TENANT;
        const now = Math.floor(Date.now() / 1000);
        const payload = {
            ...rest,
            ...('sub' in claims && { sub: claims.sub }),
            iss:
                attack === 'issuer'
                    ? 'https://issuer.test'
                    : (issuers[provider as 'apple'] ?? '').replace(
                          '{tenantid}',
                          tid,
                      ),
            aud: attack === 'audience' ? 'someone-else' : CLIENT_ID,
            iat: now - 7200,
            exp: attack === 'expired' ? now - 3600 : now + 3600,
        };
        const part = (value: unknown) =>
            Buffer.from(JSON.stringify(value)).toString('base64url');
        if (attack === 'garbage') return 'not.a.token';
        if (attack === 'algNone')
            return `${part({ alg: 'none', kid: 'k' })}.${part(payload)}.`;
        const header = {
            alg: attack === 'hs256WithPublicKey' ? 'HS256' : 'RS256',
            ...(attack !== 'noKid' && {
                kid: attack === 'unknownKid' ? 'other' : 'k',
            }),
        };
        const input = `${part(header)}.${part(payload)}`;
        const signature =
            attack === 'hs256WithPublicKey'
                ? crypto
                      .createHmac(
                          'sha256',
                          signing.publicKey.export({
                              type: 'spki',
                              format: 'pem',
                          }),
                      )
                      .update(input)
                      .digest('base64url')
                : crypto
                      .sign(
                          'sha256',
                          Buffer.from(input),
                          attack === 'otherKey'
                              ? otherKey.privateKey
                              : signing.privateKey,
                      )
                      .toString('base64url');
        return `${input}.${signature}`;
    };

    /** A reply that isn't the JSON object the protocol promises. */
    const brokenReply = (random: Random): Response =>
        pick(random, [
            () => new Response('oops', { status: 500 }),
            () => new Response('<html>', { status: 200 }),
            () => new Response('', { status: 200 }),
            () => Response.json(null),
            () => Response.json([]),
            () => Response.json('text'),
            () => Response.json({ error: 'invalid_grant' }, { status: 400 }),
        ])();

    const runCase = async (random: Random, index: number) => {
        await env.server.clients.redis.flushall();
        // A mutated `sub` such as "1" may be one an earlier case linked.
        await env.server.clients.db.write('DELETE FROM `user_oidc_providers`');
        const provider = pick<Provider>(random, [
            'custom',
            'google',
            'microsoft',
            'apple',
        ]);
        const flow = pick(random, ['login', 'login', 'signup', 'revalidate']);
        const holder = pick<Holder>(random, [
            'nobody',
            'linked',
            'confirmed',
            'unconfirmed',
            'suspended',
            'twoFactor',
        ]);
        const suffix = `${SEED}_${index}`;
        const email = `fz${SEED}x${index}@test.local`;
        const sub = `Sub-${suffix}`;
        const account = await makeHolder(holder, provider, email, sub, suffix);

        const start = new URL(`/auth/oidc/${provider}/start`, env.origin);
        const query: Json = {
            flow,
            return_to: pick(random, [
                '/dashboard',
                '//evil.test',
                '/\\evil.test',
                'https://evil.test/',
                '/app/../..//evil.test',
                '/app/x?y=%0d%0aSet-Cookie:a',
                '/show/\u0000',
            ]),
            ...(flow === 'revalidate' && {
                user_uuid: account?.uuid ?? crypto.randomUUID(),
            }),
            ...(random() < 0.4 && {
                embedded_in_popup: 'true',
                msg_id: pick(random, ['1', '&opener_origin=x', '\u0000', '#']),
                opener_origin: pick(random, [
                    'https://app.test',
                    'javascript:alert(1)',
                    'null',
                    `https://${'a'.repeat(300)}.test`,
                ]),
            }),
            ...(random() < 0.3 && { referrer: 'r'.repeat(300) }),
        };
        for (const [key, value] of Object.entries(query))
            start.searchParams.append(key, String(value));
        if (random() < 0.1) start.searchParams.append('return_to', '/second');
        const begun = await realFetch(start, { redirect: 'manual' });
        if (begun.status !== 302)
            return { response: begun, allowed: false, account, detail: query };

        let state = new URL(begun.headers.get('location')!).searchParams.get(
            'state',
        )!;
        let cookie = begun.headers
            .getSetCookie()
            .find((value) => value.startsWith('puter_oidc_nonce='))!
            .split(';')[0]!;
        const stateAttack = random() < 0.2 ? pick(random, STATE_ATTACKS) : null;
        const { token } = env.server.services;
        if (stateAttack === 'noCookie') cookie = '';
        if (stateAttack === 'otherCookie') cookie = 'puter_oidc_nonce=other';
        if (stateAttack === 'tampered') state = `${state.slice(0, -4)}AAAA`;
        if (stateAttack === 'garbage') state = 'a.b.c';
        const signed = { provider, redirect_uri: env.origin, nonce: 'n' };
        if (stateAttack === 'popupProof' || stateAttack === 'expired') {
            cookie = 'puter_oidc_nonce=n';
            state = token.sign(
                'oidc-state',
                stateAttack === 'expired'
                    ? signed
                    : { ...signed, purpose: 'popup-return' },
                { expiresIn: stateAttack === 'expired' ? -3600 : 600 },
            );
        }

        const verified = pick<unknown>(random, [true, true, 'true', false]);
        const valid: Json = {
            sub,
            email,
            email_verified: verified,
            tid: pick(random, [TENANT, PERSONAL_TENANT]),
            xms_edov: pick<unknown>(random, [true, false, '1']),
        };
        const claims = random() < 0.4 ? mutate(valid, random) : valid;
        const usesIdToken = provider === 'microsoft' || provider === 'apple';
        const tokenAttack =
            usesIdToken && random() < 0.25 ? pick(random, TOKEN_ATTACKS) : null;
        const breaks = random();
        upstream = {
            token: () =>
                breaks < 0.05
                    ? brokenReply(random)
                    : Response.json({
                          access_token: 'access',
                          id_token: idToken(
                              provider,
                              isRecord(claims) ? claims : {},
                              tokenAttack,
                          ),
                      }),
            userinfo: () =>
                breaks > 0.95 ? brokenReply(random) : Response.json(claims),
        };

        const params = new URLSearchParams({ code: 'code', state });
        const post = provider === 'apple' || random() < 0.1;
        const callback = new URL(`/auth/oidc/callback/${flow}`, env.origin);
        if (!post) callback.search = params.toString();
        const response = await realFetch(callback, {
            method: post ? 'POST' : 'GET',
            headers: {
                ...(cookie && { cookie }),
                ...(post && {
                    'content-type': 'application/x-www-form-urlencoded',
                }),
            },
            ...(post && { body: params.toString() }),
            redirect: 'manual',
            signal: AbortSignal.timeout(CASE_TIMEOUT_MS),
        });
        return {
            response,
            allowed: !stateAttack && !tokenAttack,
            account,
            claims,
            holder,
            provider,
            sub,
            detail: {
                provider,
                flow,
                holder,
                stateAttack,
                tokenAttack,
                query,
                claims,
            },
        };
    };

    it('signs in only the account the identity belongs to', async () => {
        const errors: string[] = [];
        const note = (...args: unknown[]) => {
            const error = args.find((arg) => arg instanceof Error) as
                Error | undefined;
            errors.push(
                error?.stack?.split('\n').slice(0, 4).join(' | ') ??
                    args.map(String).join(' ').slice(0, 300),
            );
        };
        vi.spyOn(console, 'error').mockImplementation(note);
        vi.spyOn(console, 'warn').mockImplementation(note);

        const findings = new Findings();
        const reached = new Map<string, number>();
        const cases = fuzzCases(400);
        for (let index = 0; index < cases; index++) {
            const random = caseRandom(SEED, index);
            errors.length = 0;
            let result: Awaited<ReturnType<typeof runCase>>;
            try {
                result = await runCase(random, index);
            } catch (e) {
                findings.add(`no response: ${e}`, index, 'oidc', null);
                continue;
            }
            const { response, allowed, account, claims, holder, detail } =
                result;
            const report = (what: string) =>
                findings.add(what, index, 'oidc', detail);

            if (response.status >= 500)
                report(`${response.status}: ${errors.at(-1) ?? ''}`);
            if (rejections.length)
                report(`unhandled rejection: ${rejections.splice(0)[0]}`);
            const location = response.headers.get('location');
            if (
                location &&
                new URL(location).origin !== env.origin &&
                new URL(location).origin !== 'https://idp.test'
            )
                report('redirects to another origin');

            const cookies = response.headers.getSetCookie();
            const session = cookies
                .find((value) => value.startsWith('puter_auth_token='))
                ?.split(';')[0]
                ?.slice('puter_auth_token='.length);
            const signedIn = session
                ? (
                      await env.server.services.auth.authenticate(
                          decodeURIComponent(session),
                      )
                  ).actor?.user
                : undefined;
            const outcome = session
                ? signedIn?.uuid === account?.uuid
                    ? 'existing account'
                    : 'new account'
                : cookies.some((c) => c.startsWith('puter_revalidat'))
                  ? 'revalidated'
                  : location?.includes('/action/oidc-2fa')
                    ? 'second factor'
                    : 'refused';
            reached.set(outcome, (reached.get(outcome) ?? 0) + 1);

            if (!allowed && outcome !== 'refused')
                report(`${outcome} from a bad state or token`);
            const trusted = isRecord(claims) ? claims : {};
            const sameSub = trusted.sub === result.sub;
            const vouched =
                result.provider === 'microsoft'
                    ? trusted.tid === PERSONAL_TENANT ||
                      [true, 'true', '1'].includes(trusted.xms_edov as string)
                    : [true, 'true'].includes(trusted.email_verified as string);
            if (
                (outcome === 'existing account' ||
                    outcome === 'second factor') &&
                !(holder === 'linked' && sameSub) &&
                !vouched
            )
                report(`${outcome} without a verified email or a link`);
            if (outcome === 'existing account' && holder === 'suspended')
                report('signs in a suspended account');
            if (outcome === 'existing account' && holder === 'twoFactor')
                report('skips the second factor');
            if (session && !['string', 'number'].includes(typeof trusted.sub))
                report('signs in with a `sub` that is not a string');
        }
        findings.assertNone();
        // Every outcome is reachable, or the checks above check nothing.
        expect([...reached.keys()].sort()).toEqual([
            'existing account',
            'new account',
            'refused',
            'revalidated',
            'second factor',
        ]);
    }, 3_600_000);
});

function isRecord(value: unknown): value is Json {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
