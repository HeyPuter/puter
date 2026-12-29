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
import { runWithContext } from '../../core/context.js';
import { v4 as uuidv4 } from 'uuid';
import type { EventMap } from '../../clients/event/types.js';
import { PuterServer } from '../../server.js';
import { setupTestServer } from '../../testUtil.js';
import { cleanEmail } from '../../util/email.js';
import { generate_identifier } from '../../util/identifier.js';
import { installSeatStub } from '../../testFixtures/seatStub.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';
import {
    OIDCService as OIDCServiceClass,
    SIGN_IN_UNAVAILABLE,
    type OIDCService,
} from './OIDCService.js';
import { signRevalidation } from '../../core/http/middleware/userProtected.js';
import { HttpError } from '../../core/http/HttpError.js';
import { resolutionErrorCode } from '../../controllers/auth/ssoRedirects.js';

const TEST_ORIGIN = 'http://test.local';
const MS_CLIENT_ID = 'ms-client';
// Home tenant of personal Microsoft accounts — mirrors the constant in
// OIDCService.
const MSA_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';
const ENTRA_TENANT = '3a8757eb-bf01-4b5d-83b2-90e0eaf21d10';
const KID = 'ms-key-1';

const MS_DISCOVERY_URL =
    'https://login.microsoftonline.com/common/v2.0/.well-known/openid-configuration';
const MS_JWKS_URI =
    'https://login.microsoftonline.com/common/discovery/v2.0/keys';
const MS_USERINFO = 'https://graph.microsoft.com/oidc/userinfo';

const GOOGLE_DISCOVERY_URL =
    'https://accounts.google.com/.well-known/openid-configuration';
const APPLE_DISCOVERY_URL =
    'https://appleid.apple.com/.well-known/openid-configuration';
const CUSTOM_USERINFO = 'https://idp.example/userinfo';
const CUSTOM_TOKEN = 'https://idp.example/token';

let server: PuterServer;
let privateKey: crypto.KeyObject;
let jwk: Record<string, unknown>;
const fetchedUrls: string[] = [];
/** Per-test fetch responses, consulted before the built-in discovery stubs. */
const stubbedResponses = new Map<string, () => Partial<Response>>();
/** Per-test delays before a URL answers, in ms. */
const fetchDelays = new Map<string, number>();
/** Per-test gates a URL waits on before it answers. */
const fetchGates = new Map<string, Promise<void>>();

beforeAll(async () => {
    const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    privateKey = pair.privateKey;
    jwk = {
        ...(pair.publicKey.export({ format: 'jwk' }) as Record<
            string,
            unknown
        >),
        kid: KID,
    };
    const applePair = crypto.generateKeyPairSync('ec', {
        namedCurve: 'P-256',
    });
    const applePrivateKeyPem = applePair.privateKey
        .export({ format: 'pem', type: 'pkcs8' })
        .toString();

    server = await setupTestServer({
        origin: TEST_ORIGIN,
        oidc: {
            providers: {
                microsoft: {
                    client_id: MS_CLIENT_ID,
                    client_secret: 'ms-secret',
                },
                google: {
                    client_id: 'google-client',
                    client_secret: 'google-secret',
                },
                apple: {
                    client_id: 'apple-client',
                    team_id: 'TEAM123',
                    key_id: 'KEY123',
                    private_key: applePrivateKeyPem,
                },
                custom: {
                    client_id: 'custom-client',
                    client_secret: 'custom-secret',
                    authorization_endpoint: 'https://idp.example/authorize',
                    token_endpoint: CUSTOM_TOKEN,
                    userinfo_endpoint: CUSTOM_USERINFO,
                },
                // Rejected: a static client_secret is required.
                secretless: { client_id: 'secretless-client' },
                // Rejected: no client_id at all.
                nameless: { client_secret: 'x' },
                // Rejected: Apple needs the signing-key trio.
                halfApple: { client_id: 'half', client_secret: 'x' },
            },
        },
    } as never);

    // Serve discovery + JWKS over a fake fetch. The Graph userinfo endpoint
    // is deliberately NOT handled — Microsoft claims must come from the
    // verified id_token, never from userinfo.
    vi.stubGlobal('fetch', (async (input: unknown) => {
        const url = String(input);
        fetchedUrls.push(url);
        const delay = fetchDelays.get(url);
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        const gate = fetchGates.get(url);
        if (gate) await gate;
        const stubbed = stubbedResponses.get(url);
        if (stubbed) return stubbed() as Response;
        if (url === MS_DISCOVERY_URL) {
            return {
                ok: true,
                json: async () => ({
                    issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
                    authorization_endpoint:
                        'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
                    token_endpoint:
                        'https://login.microsoftonline.com/common/oauth2/v2.0/token',
                    userinfo_endpoint: MS_USERINFO,
                    jwks_uri: MS_JWKS_URI,
                }),
            } as Response;
        }
        if (url === MS_JWKS_URI) {
            return {
                ok: true,
                json: async () => ({ keys: [jwk] }),
            } as Response;
        }
        if (url === GOOGLE_DISCOVERY_URL) {
            return {
                ok: true,
                json: async () => ({
                    issuer: 'https://accounts.google.com',
                    authorization_endpoint:
                        'https://accounts.google.com/o/oauth2/v2/auth',
                    token_endpoint: 'https://oauth2.googleapis.com/token',
                    userinfo_endpoint:
                        'https://openidconnect.googleapis.com/v1/userinfo',
                    jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
                }),
            } as Response;
        }
        if (url === APPLE_DISCOVERY_URL) {
            return {
                ok: true,
                json: async () => ({
                    issuer: 'https://appleid.apple.com',
                    authorization_endpoint:
                        'https://appleid.apple.com/auth/authorize',
                    token_endpoint: 'https://appleid.apple.com/auth/token',
                    jwks_uri: 'https://appleid.apple.com/auth/keys',
                }),
            } as Response;
        }
        throw new Error(`unexpected fetch in test: ${url}`);
    }) as typeof fetch);
});

afterAll(async () => {
    vi.unstubAllGlobals();
    await server?.shutdown();
});

const oidc = (): OIDCService => server.services.oidc as unknown as OIDCService;

const signMsIdToken = (
    tid: string,
    payload: Record<string, unknown> = {},
    key: crypto.KeyObject = privateKey,
): string =>
    jwt.sign({ tid, ...payload }, key, {
        algorithm: 'RS256',
        keyid: KID,
        subject: 'ms-sub-1',
        audience: MS_CLIENT_ID,
        issuer: `https://login.microsoftonline.com/${tid}/v2.0`,
        expiresIn: '5m',
    });

describe('OIDCService.getUserInfo (microsoft)', () => {
    it('reads claims from the verified id_token, never Graph userinfo', async () => {
        const info = await oidc().getUserInfo(
            'microsoft',
            'access-token',
            signMsIdToken(MSA_TENANT, { email: 'someone@outlook.com' }),
        );
        expect(info).toEqual({
            sub: 'ms-sub-1',
            email: 'someone@outlook.com',
            email_verified: true,
            tid: MSA_TENANT,
        });
        expect(fetchedUrls).not.toContain(MS_USERINFO);
    });

    it('marks Entra emails verified only when xms_edov attests them', async () => {
        const withEdov = await oidc().getUserInfo(
            'microsoft',
            'access-token',
            signMsIdToken(ENTRA_TENANT, {
                email: 'user@corp.example',
                xms_edov: true,
            }),
        );
        expect(withEdov?.email_verified).toBe(true);

        const withoutEdov = await oidc().getUserInfo(
            'microsoft',
            'access-token',
            signMsIdToken(ENTRA_TENANT, { email: 'user@corp.example' }),
        );
        expect(withoutEdov?.email_verified).toBe(false);
    });

    it('omits email (rather than inventing one) when the token has none', async () => {
        const info = await oidc().getUserInfo(
            'microsoft',
            'access-token',
            signMsIdToken(ENTRA_TENANT),
        );
        expect(info?.sub).toBe('ms-sub-1');
        expect(info?.email).toBeUndefined();
    });

    it('returns null when no id_token is supplied', async () => {
        const info = await oidc().getUserInfo('microsoft', 'access-token');
        expect(info).toBeNull();
    });

    it('returns null for an id_token signed by an unknown key', async () => {
        const otherKey = crypto.generateKeyPairSync('rsa', {
            modulusLength: 2048,
        }).privateKey;
        const forged = signMsIdToken(
            MSA_TENANT,
            { email: 'victim@outlook.com' },
            otherKey,
        );
        const info = await oidc().getUserInfo(
            'microsoft',
            'access-token',
            forged,
        );
        expect(info).toBeNull();
    });
});

describe('OIDCService.createUserFromOIDC', () => {
    const req = { headers: {}, ip: '127.0.0.1', socket: {} } as never;

    it('refuses to create an account when the provider returned no email', async () => {
        const result = await runWithContext({ req }, () =>
            oidc().createUserFromOIDC('microsoft', {
                sub: 'no-email-sub',
                email_verified: true,
            }),
        );
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/email/i);
    });

    it('refuses when the provider explicitly reports the email unverified', async () => {
        const result = await runWithContext({ req }, () =>
            oidc().createUserFromOIDC('microsoft', {
                sub: 'unverified-sub',
                email: 'someone@corp.example',
                email_verified: false,
            }),
        );
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/verify/i);
    });

    it('refuses an address the provider supplied that we would not store', async () => {
        const result = await runWithContext({ req }, () =>
            oidc().createUserFromOIDC('microsoft', {
                sub: 'markup-sub',
                // A provider we do not run; the claim is input like any other.
                email: '"<img/src=x/onerror=alert(1)>"@example.com',
                email_verified: true,
            }),
        );
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/email/i);
        await expect(
            server.stores.user.getByEmail(
                '"<img/src=x/onerror=alert(1)>"@example.com',
            ),
        ).resolves.toBeFalsy();
    });

    it('refuses to create a fresh account when registration is disabled', async () => {
        const oidcConfig = server.services.oidc.config as {
            disable_user_signup?: boolean;
        };
        const prev = oidcConfig.disable_user_signup;
        oidcConfig.disable_user_signup = true;
        try {
            const result = await runWithContext({ req }, () =>
                oidc().createUserFromOIDC('microsoft', {
                    sub: 'disabled-sub',
                    email: 'disabled@example.com',
                    email_verified: true,
                }),
            );
            expect(result.success).toBe(false);
            expect(result.error).toMatch(/disabled/i);
        } finally {
            oidcConfig.disable_user_signup = prev;
        }
    });

    // Two callbacks for the same brand-new identity — a second tab, a provider
    // retry — used to each create an account and each link the same sub, since
    // neither the address nor the sub was constrained. Later sign-ins then
    // resolved to whichever row came back first.
    it('creates exactly one account for two simultaneous callbacks', async () => {
        const email = `race-${crypto.randomBytes(4).toString('hex')}@corp.example`;
        const sub = `race-sub-${crypto.randomBytes(4).toString('hex')}`;

        const results = await Promise.all([
            runWithContext({ req }, () =>
                oidc().createUserFromOIDC('custom-idp', {
                    sub,
                    email,
                    email_verified: true,
                }),
            ),
            runWithContext({ req }, () =>
                oidc().createUserFromOIDC('custom-idp', {
                    sub,
                    email,
                    email_verified: true,
                }),
            ),
        ]);

        expect(results.filter((r) => r.success)).toHaveLength(1);
        // The loser reports a race, not an error — the caller re-resolves onto
        // the winner rather than showing the user a failure.
        const loser = results.find((r) => !r.success)!;
        expect(loser.raced).toBe(true);
        expect(loser.error).toBeUndefined();

        const owners = (await server.clients.db.read(
            'SELECT COUNT(*) AS n FROM `user` WHERE `email` = ?',
            [email],
        )) as Array<{ n: number }>;
        expect(Number(owners[0].n)).toBe(1);

        // And exactly one link, so getByProviderSub cannot flip between
        // accounts on subsequent sign-ins.
        const links = (await server.clients.db.read(
            'SELECT COUNT(*) AS n FROM `user_oidc_providers` WHERE `provider_sub` = ?',
            [sub],
        )) as Array<{ n: number }>;
        expect(Number(links[0].n)).toBe(1);
    });

    it('reports a race rather than a failure when the address is already taken', async () => {
        const email = `taken-${crypto.randomBytes(4).toString('hex')}@corp.example`;
        await server.stores.user.create({
            username: `taken-${crypto.randomBytes(4).toString('hex')}`,
            uuid: crypto.randomUUID(),
            password: 'hashed',
            email,
            clean_email: email,
        });

        const result = await runWithContext({ req }, () =>
            oidc().createUserFromOIDC('custom-idp', {
                sub: `taken-sub-${crypto.randomBytes(4).toString('hex')}`,
                email,
                email_verified: true,
            }),
        );

        expect(result.success).toBe(false);
        expect(result.raced).toBe(true);
    });

    it('does not resolve a dotted Apple address onto its undotted namesake', async () => {
        const stem = `js${crypto.randomBytes(4).toString('hex')}`;
        const victim = `${stem}@icloud.com`;
        const attacker = `${stem.slice(0, 2)}.${stem.slice(2)}@icloud.com`;

        await server.stores.user.create({
            username: `v-${crypto.randomBytes(4).toString('hex')}`,
            uuid: crypto.randomUUID(),
            password: 'hashed',
            email: victim,
            clean_email: cleanEmail(victim),
            email_confirmed: true,
        });

        // Apple allocates the exact string, so these are two mailboxes.
        expect(cleanEmail(attacker)).not.toBe(cleanEmail(victim));
        await expect(
            oidc().findUserByEmail(attacker, { force: true }),
        ).resolves.toBeNull();

        // The undotted spelling is still the account it names.
        const found = await oidc().findUserByEmail(victim, { force: true });
        expect(found?.email).toBe(victim);
    });

    it('leaves no orphan account behind when the identity was linked first', async () => {
        // The sub is already bound to another account, so `link()` throws after
        // this call has created its own user. That account can never be signed
        // in to, so it must not survive.
        const sub = `orphan-sub-${crypto.randomBytes(4).toString('hex')}`;
        const incumbent = await server.stores.user.create({
            username: `incumbent-${crypto.randomBytes(4).toString('hex')}`,
            uuid: crypto.randomUUID(),
            password: null,
            email: `incumbent-${crypto.randomBytes(4).toString('hex')}@corp.example`,
        });
        await server.stores.oidc.link(incumbent.id, 'custom-idp', sub, null);

        const email = `orphan-${crypto.randomBytes(4).toString('hex')}@corp.example`;
        const before = (await server.clients.db.read(
            'SELECT COUNT(*) AS n FROM `user`',
        )) as Array<{ n: number }>;

        const result = await runWithContext({ req }, () =>
            oidc().createUserFromOIDC('custom-idp', {
                sub,
                email,
                email_verified: true,
            }),
        );

        expect(result.success).toBe(false);
        expect(result.raced).toBe(true);
        const after = (await server.clients.db.read(
            'SELECT COUNT(*) AS n FROM `user`',
        )) as Array<{ n: number }>;
        expect(Number(after[0].n)).toBe(Number(before[0].n));
        expect(await server.stores.user.getByEmail(email)).toBeNull();
    });
});

describe('OIDCService.linkProviderToUser', () => {
    const makeConfirmedUser = async (): Promise<number> => {
        const username = `oidc-link-${crypto.randomBytes(4).toString('hex')}`;
        const created = await server.stores.user.create({
            username,
            uuid: crypto.randomUUID(),
            password: null,
            email: `${username}@corp.example`,
            requires_email_confirmation: false,
        });
        await server.stores.user.update(created.id, { email_confirmed: 1 });
        return created.id;
    };

    it('refuses to link to an existing account when the provider omits email_verified', async () => {
        const userId = await makeConfirmedUser();
        const result = await oidc().linkProviderToUser(userId, 'custom-idp', {
            sub: `attacker-${crypto.randomBytes(4).toString('hex')}`,
            email: 'anything@corp.example',
        });
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/verify/i);
    });

    it('links when the provider attests email_verified: true for the account address', async () => {
        const userId = await makeConfirmedUser();
        const { email } = (await server.stores.user.getById(userId, {
            force: true,
        }))!;
        const result = await oidc().linkProviderToUser(userId, 'custom-idp', {
            sub: `legit-${crypto.randomBytes(4).toString('hex')}`,
            email: email!.toUpperCase(),
            email_verified: true,
        });
        expect(result.success).toBe(true);
    });

    it('links nothing once the account has another address', async () => {
        const userId = await makeConfirmedUser();
        const sub = `moved-${crypto.randomBytes(4).toString('hex')}`;
        const result = await oidc().linkProviderToUser(userId, 'custom-idp', {
            sub,
            email: 'someone-else@corp.example',
            email_verified: true,
        });
        expect(result.success).toBe(false);
        expect(
            await server.stores.oidc.getByProviderSub('custom-idp', sub, {
                primary: true,
            }),
        ).toBeNull();
    });
});

// -- Provider configuration -------------------------------------------

describe('OIDCService.getProviderConfig', () => {
    it('resolves Google endpoints from discovery', async () => {
        const config = await oidc().getProviderConfig('google');
        expect(config).toMatchObject({
            client_id: 'google-client',
            client_secret: 'google-secret',
            authorization_endpoint:
                'https://accounts.google.com/o/oauth2/v2/auth',
            userinfo_endpoint:
                'https://openidconnect.googleapis.com/v1/userinfo',
            scopes: 'openid email profile',
        });
        expect(config?.response_mode).toBeUndefined();
    });

    it('signs a fresh Apple client secret and asks for form_post', async () => {
        const config = await oidc().getProviderConfig('apple');
        expect(config).toMatchObject({
            client_id: 'apple-client',
            userinfo_endpoint: '',
            scopes: 'openid email',
            response_mode: 'form_post',
        });
        // The "secret" is an ES256 JWT the service mints per call.
        const [headerB64, payloadB64] = config!.client_secret.split('.');
        expect(
            JSON.parse(Buffer.from(headerB64, 'base64url').toString()),
        ).toEqual({ alg: 'ES256', kid: 'KEY123', typ: 'JWT' });
        const payload = JSON.parse(
            Buffer.from(payloadB64, 'base64url').toString(),
        );
        expect(payload).toMatchObject({
            iss: 'TEAM123',
            sub: 'apple-client',
            aud: 'https://appleid.apple.com',
        });
        expect(payload.exp).toBeGreaterThan(payload.iat);
    });

    it('accepts a custom provider that declares all three endpoints', async () => {
        expect(await oidc().getProviderConfig('custom')).toEqual({
            client_id: 'custom-client',
            client_secret: 'custom-secret',
            authorization_endpoint: 'https://idp.example/authorize',
            token_endpoint: CUSTOM_TOKEN,
            userinfo_endpoint: CUSTOM_USERINFO,
            scopes: 'openid email profile',
        });
    });

    it("rejects providers missing a client id, a secret, or Apple's key trio", async () => {
        expect(await oidc().getProviderConfig('nameless')).toBeNull();
        expect(await oidc().getProviderConfig('secretless')).toBeNull();
        expect(await oidc().getProviderConfig('halfApple')).toBeNull();
        expect(await oidc().getProviderConfig('not-configured')).toBeNull();
    });

    it('lists exactly the providers that resolve', async () => {
        expect((await oidc().getEnabledProviderIds()).sort()).toEqual([
            'apple',
            'custom',
            'google',
            'microsoft',
        ]);
    });

    it('caches a successful discovery instead of refetching it', async () => {
        // Google was resolved earlier in this suite, so the second read is
        // served from the in-process discovery cache.
        expect(await oidc().getProviderConfig('google')).not.toBeNull();
        const before = fetchedUrls.length;
        expect(await oidc().getProviderConfig('google')).not.toBeNull();
        expect(fetchedUrls).toHaveLength(before);
    });

    it('yields null when discovery is unreachable or rejects', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        // A fresh instance so the discovery cache is genuinely cold.
        const fresh = () => {
            const args = [
                {
                    origin: TEST_ORIGIN,
                    oidc: {
                        providers: {
                            google: {
                                client_id: 'g',
                                client_secret: 's',
                            },
                        },
                    },
                },
                {},
                {},
                {},
            ] as unknown as ConstructorParameters<typeof OIDCServiceClass>;
            const svc = new OIDCServiceClass(...args);
            svc.onServerStart();
            return svc;
        };

        try {
            stubbedResponses.set(GOOGLE_DISCOVERY_URL, () => ({ ok: false }));
            expect(await fresh().getProviderConfig('google')).toBeNull();

            stubbedResponses.set(GOOGLE_DISCOVERY_URL, () => {
                throw new Error('network down');
            });
            expect(await fresh().getProviderConfig('google')).toBeNull();
            expect(warn).toHaveBeenCalledWith(
                '[oidc] Google discovery fetch failed',
                expect.anything(),
            );
            expect(await fresh().getEnabledProviderIds()).toEqual([]);
        } finally {
            stubbedResponses.delete(GOOGLE_DISCOVERY_URL);
            warn.mockRestore();
        }
    });
});

describe('OIDCService.getEnabledProviderIds', () => {
    const appleKeyPem = () =>
        crypto
            .generateKeyPairSync('ec', { namedCurve: 'P-256' })
            .privateKey.export({ format: 'pem', type: 'pkcs8' })
            .toString();

    // A cold instance, so discovery and the provider list start uncached.
    const fresh = (providers: Record<string, Record<string, string>>) => {
        const svc = new OIDCServiceClass(
            ...([
                { origin: TEST_ORIGIN, oidc: { providers } },
                {},
                {},
                {},
            ] as unknown as ConstructorParameters<typeof OIDCServiceClass>),
        );
        svc.onServerStart();
        return svc;
    };

    const fetchesOf = (from: number, url: string) =>
        fetchedUrls.slice(from).filter((u) => u === url).length;

    it('shares one fetch per discovery document across concurrent calls, in config order', async () => {
        const svc = fresh({
            microsoft: { client_id: 'm', client_secret: 's' },
            google: { client_id: 'g', client_secret: 's' },
            custom: {
                client_id: 'c',
                client_secret: 's',
                authorization_endpoint: 'https://idp.example/authorize',
                token_endpoint: CUSTOM_TOKEN,
                userinfo_endpoint: CUSTOM_USERINFO,
            },
        });
        const before = fetchedUrls.length;
        // Microsoft answers last.
        fetchDelays.set(MS_DISCOVERY_URL, 30);
        fetchDelays.set(GOOGLE_DISCOVERY_URL, 5);
        try {
            const [first, second] = await Promise.all([
                svc.getEnabledProviderIds(),
                svc.getEnabledProviderIds(),
            ]);
            expect(first).toEqual(['microsoft', 'google', 'custom']);
            expect(second).toEqual(first);
        } finally {
            fetchDelays.clear();
        }
        expect(fetchesOf(before, MS_DISCOVERY_URL)).toBe(1);
        expect(fetchesOf(before, GOOGLE_DISCOVERY_URL)).toBe(1);
    });

    it('answers from memory once every discovery has succeeded', async () => {
        const svc = fresh({
            google: { client_id: 'g', client_secret: 's' },
            apple: {
                client_id: 'a',
                team_id: 'T',
                key_id: 'K',
                private_key: appleKeyPem(),
            },
            nameless: { client_secret: 'x' },
        });
        expect(await svc.getEnabledProviderIds()).toEqual(['google', 'apple']);

        const before = fetchedUrls.length;
        const sign = vi.spyOn(crypto, 'sign');
        try {
            const again = await svc.getEnabledProviderIds();
            expect(again).toEqual(['google', 'apple']);
            // A caller editing its copy leaves the next answer alone.
            again.pop();
            expect(await svc.getEnabledProviderIds()).toEqual([
                'google',
                'apple',
            ]);
            expect(sign).not.toHaveBeenCalled();
        } finally {
            sign.mockRestore();
        }
        expect(fetchedUrls.length).toBe(before);
    });

    it('asks again for a discovery document that failed', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const svc = fresh({
            google: { client_id: 'g', client_secret: 's' },
            custom: {
                client_id: 'c',
                client_secret: 's',
                authorization_endpoint: 'https://idp.example/authorize',
                token_endpoint: CUSTOM_TOKEN,
                userinfo_endpoint: CUSTOM_USERINFO,
            },
        });
        try {
            stubbedResponses.set(GOOGLE_DISCOVERY_URL, () => ({ ok: false }));
            expect(await svc.getEnabledProviderIds()).toEqual(['custom']);
            stubbedResponses.set(GOOGLE_DISCOVERY_URL, () => {
                throw new Error('network down');
            });
            expect(await svc.getEnabledProviderIds()).toEqual(['custom']);
            stubbedResponses.delete(GOOGLE_DISCOVERY_URL);
            expect(await svc.getEnabledProviderIds()).toEqual([
                'google',
                'custom',
            ]);
        } finally {
            stubbedResponses.delete(GOOGLE_DISCOVERY_URL);
            warn.mockRestore();
        }
    });

    it('keeps no list from a call that joined a discovery fetch which then failed', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const providers = {
            google: { client_id: 'g', client_secret: 's' },
            custom: {
                client_id: 'c',
                client_secret: 's',
                authorization_endpoint: 'https://idp.example/authorize',
                token_endpoint: CUSTOM_TOKEN,
                userinfo_endpoint: CUSTOM_USERINFO,
            },
        };
        try {
            // A second call lands a few microtasks after the failing fetch
            // answers; every landing point has to leave the list unkept.
            for (let ticks = 0; ticks < 8; ticks++) {
                const svc = fresh(providers);
                let open!: () => void;
                const gate = new Promise<void>((resolve) => {
                    open = resolve;
                });
                fetchGates.set(GOOGLE_DISCOVERY_URL, gate);
                stubbedResponses.set(GOOGLE_DISCOVERY_URL, () => ({
                    ok: false,
                }));
                const first = svc.getEnabledProviderIds();
                const second = (async () => {
                    await gate;
                    for (let i = 0; i < ticks; i++) await null;
                    return svc.getEnabledProviderIds();
                })();
                open();
                expect(await first).toEqual(['custom']);
                expect(await second).toEqual(['custom']);

                fetchGates.delete(GOOGLE_DISCOVERY_URL);
                stubbedResponses.delete(GOOGLE_DISCOVERY_URL);
                expect(
                    await svc.getEnabledProviderIds(),
                    `ticks=${ticks}`,
                ).toEqual(['google', 'custom']);
            }
        } finally {
            fetchGates.delete(GOOGLE_DISCOVERY_URL);
            stubbedResponses.delete(GOOGLE_DISCOVERY_URL);
            warn.mockRestore();
        }
    });

    it('keeps failing for an Apple key that does not parse', async () => {
        const svc = fresh({
            google: { client_id: 'g', client_secret: 's' },
            apple: {
                client_id: 'a',
                team_id: 'T',
                key_id: 'K',
                private_key: 'not a key',
            },
        });
        const parse = vi.spyOn(crypto, 'createPrivateKey');
        try {
            let first: unknown;
            try {
                await svc.getEnabledProviderIds();
            } catch (error) {
                first = error;
            }
            expect(first).toBeInstanceOf(Error);
            await expect(svc.getEnabledProviderIds()).rejects.toBe(first);
            await expect(svc.getProviderConfig('apple')).rejects.toBe(first);
            expect(parse).toHaveBeenCalledTimes(1);
        } finally {
            parse.mockRestore();
        }
    });
});

describe('OIDCService — authorization URLs', () => {
    it('builds the callback URL for each supported flow and rejects others', () => {
        for (const flow of ['login', 'signup', 'revalidate']) {
            expect(oidc().getCallbackUrl(flow)).toBe(
                `${TEST_ORIGIN}/auth/oidc/callback/${flow}`,
            );
        }
        expect(oidc().getCallbackUrl('delete-account')).toBeNull();
    });

    it('assembles the provider authorize URL with the signed state', async () => {
        const url = await oidc().getAuthorizationUrl(
            'google',
            'state-token',
            'login',
        );
        const parsed = new URL(url!);
        expect(parsed.origin + parsed.pathname).toBe(
            'https://accounts.google.com/o/oauth2/v2/auth',
        );
        expect(Object.fromEntries(parsed.searchParams)).toEqual({
            client_id: 'google-client',
            redirect_uri: `${TEST_ORIGIN}/auth/oidc/callback/login`,
            response_type: 'code',
            scope: 'openid email profile',
            state: 'state-token',
        });
    });

    it('adds response_mode for providers that require it', async () => {
        const url = await oidc().getAuthorizationUrl(
            'apple',
            'state-token',
            'signup',
        );
        expect(new URL(url!).searchParams.get('response_mode')).toBe(
            'form_post',
        );
    });

    it('falls back to the unsuffixed callback for an unknown flow', async () => {
        const url = await oidc().getAuthorizationUrl(
            'google',
            'state-token',
            'bogus-flow',
        );
        expect(new URL(url!).searchParams.get('redirect_uri')).toBe(
            '/auth/oidc/callback',
        );
    });

    it('returns null for a provider that is not configured', async () => {
        expect(
            await oidc().getAuthorizationUrl('nope', 'state', 'login'),
        ).toBeNull();
    });
});

describe('OIDCService — state tokens', () => {
    it('round-trips a signed state payload', () => {
        const token = oidc().signState({ flow: 'login', origin: 'x' });
        expect(oidc().verifyState(token)).toMatchObject({
            flow: 'login',
            origin: 'x',
        });
    });

    it('rejects a tampered or unsigned state', () => {
        expect(oidc().verifyState('not-a-jwt')).toBeNull();
        const token = oidc().signState({ flow: 'login' });
        expect(oidc().verifyState(`${token}x`)).toBeNull();
    });

    it('signs a revalidation token naming the user and purpose', () => {
        const token = signRevalidation(server.services.token, 'user-uuid-1');
        expect(server.services.token.verify('oidc-state', token)).toMatchObject(
            {
                user_uuid: 'user-uuid-1',
                purpose: 'revalidate',
            },
        );
    });

    it('does not accept a revalidation token as a state', () => {
        expect(
            oidc().verifyState(
                signRevalidation(server.services.token, 'user-uuid-1'),
            ),
        ).toBeNull();
    });
});

describe('OIDCService.exchangeCodeForTokens', () => {
    it('posts the authorization code and returns the token response', async () => {
        let sentBody = '';
        stubbedResponses.set(CUSTOM_TOKEN, () => ({
            ok: true,
            json: async () => ({ access_token: 'at-1', id_token: 'it-1' }),
        }));
        const original = globalThis.fetch;
        vi.stubGlobal('fetch', (async (url: unknown, init: RequestInit) => {
            if (String(url) === CUSTOM_TOKEN) sentBody = String(init.body);
            return original(url as string, init);
        }) as typeof fetch);

        try {
            const tokens = await oidc().exchangeCodeForTokens(
                'custom',
                'auth-code',
                'https://app.test/cb',
            );
            expect(tokens).toEqual({
                access_token: 'at-1',
                id_token: 'it-1',
            });
            const params = new URLSearchParams(sentBody);
            expect(Object.fromEntries(params)).toEqual({
                grant_type: 'authorization_code',
                code: 'auth-code',
                redirect_uri: 'https://app.test/cb',
                client_id: 'custom-client',
                client_secret: 'custom-secret',
            });
        } finally {
            vi.stubGlobal('fetch', original);
            stubbedResponses.delete(CUSTOM_TOKEN);
        }
    });

    it('returns null (and logs) when the provider rejects the exchange', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        stubbedResponses.set(CUSTOM_TOKEN, () => ({
            ok: false,
            status: 400,
            text: async () => 'invalid_grant',
        }));
        try {
            expect(
                await oidc().exchangeCodeForTokens(
                    'custom',
                    'bad-code',
                    'https://app.test/cb',
                ),
            ).toBeNull();
            expect(warn).toHaveBeenCalledWith(
                '[oidc] token exchange failed',
                expect.objectContaining({ status: 400 }),
            );
        } finally {
            stubbedResponses.delete(CUSTOM_TOKEN);
            warn.mockRestore();
        }
    });

    it('returns null for an unconfigured provider without calling out', async () => {
        expect(
            await oidc().exchangeCodeForTokens('nope', 'code', 'https://x/cb'),
        ).toBeNull();
    });
});

describe('OIDCService.getUserInfo — userinfo endpoint providers', () => {
    it('returns the claims the userinfo endpoint serves', async () => {
        stubbedResponses.set(CUSTOM_USERINFO, () => ({
            ok: true,
            json: async () => ({
                sub: 'custom-sub',
                email: 'u@idp.example',
                email_verified: true,
            }),
        }));
        try {
            expect(await oidc().getUserInfo('custom', 'access-token')).toEqual({
                sub: 'custom-sub',
                email: 'u@idp.example',
                email_verified: true,
            });
        } finally {
            stubbedResponses.delete(CUSTOM_USERINFO);
        }
    });

    it('returns null when the userinfo call is rejected', async () => {
        stubbedResponses.set(CUSTOM_USERINFO, () => ({ ok: false }));
        try {
            expect(await oidc().getUserInfo('custom', 'bad-token')).toBeNull();
        } finally {
            stubbedResponses.delete(CUSTOM_USERINFO);
        }
    });

    it('returns null for an unconfigured provider', async () => {
        expect(await oidc().getUserInfo('nope', 'token')).toBeNull();
    });

    it('returns null for a provider with neither userinfo nor an id_token', async () => {
        expect(await oidc().getUserInfo('apple', 'access-token')).toBeNull();
    });

    it('reads a string-encoded email_verified from userinfo as a boolean', async () => {
        stubbedResponses.set(CUSTOM_USERINFO, () => ({
            ok: true,
            json: async () => ({
                sub: 'custom-sub',
                email: 'u@idp.example',
                email_verified: 'false',
            }),
        }));
        try {
            const info = await oidc().getUserInfo('custom', 'access-token');
            expect(info?.email_verified).toBe(false);
        } finally {
            stubbedResponses.delete(CUSTOM_USERINFO);
        }
    });

    it('passes a timeout signal to every provider call', async () => {
        const signals: unknown[] = [];
        stubbedResponses.set(CUSTOM_USERINFO, () => ({
            ok: true,
            json: async () => ({ sub: 'custom-sub' }),
        }));
        const original = globalThis.fetch;
        vi.stubGlobal('fetch', (async (url: unknown, init?: RequestInit) => {
            signals.push(init?.signal);
            return original(url as string, init);
        }) as typeof fetch);
        try {
            await oidc().getUserInfo('custom', 'access-token');
            expect(signals).toHaveLength(1);
            expect(signals[0]).toBeInstanceOf(AbortSignal);
        } finally {
            vi.stubGlobal('fetch', original);
            stubbedResponses.delete(CUSTOM_USERINFO);
        }
    });
});

describe('OIDCService.getUserInfo (apple)', () => {
    const APPLE_JWKS_URI = 'https://appleid.apple.com/auth/keys';
    const signAppleIdToken = (payload: Record<string, unknown>): string =>
        jwt.sign({ email: 'someone@icloud.example', ...payload }, privateKey, {
            algorithm: 'RS256',
            keyid: KID,
            subject: 'apple-sub-1',
            audience: 'apple-client',
            issuer: 'https://appleid.apple.com',
            expiresIn: '5m',
        });

    beforeAll(() => {
        stubbedResponses.set(APPLE_JWKS_URI, () => ({
            ok: true,
            json: async () => ({ keys: [jwk] }),
        }));
    });
    afterAll(() => {
        stubbedResponses.delete(APPLE_JWKS_URI);
    });

    // Apple sends `email_verified` as the string "true" or "false".
    it('reads email_verified "false" as unverified', async () => {
        const info = await oidc().getUserInfo(
            'apple',
            'access-token',
            signAppleIdToken({ email_verified: 'false' }),
        );
        expect(info?.email_verified).toBe(false);
    });

    it('reads email_verified "true" as verified', async () => {
        const info = await oidc().getUserInfo(
            'apple',
            'access-token',
            signAppleIdToken({ email_verified: 'true' }),
        );
        expect(info?.email_verified).toBe(true);
    });
});

// -- User lookup / creation -------------------------------------------

describe('OIDCService — user lookup', () => {
    const makeUser = async (email: string | null) => {
        const username = `oidc-l-${crypto.randomBytes(4).toString('hex')}`;
        return server.stores.user.create({
            username,
            uuid: crypto.randomUUID(),
            password: null,
            email,
            clean_email: email ? email.replace(/\+.*@/, '@') : null,
            requires_email_confirmation: false,
        });
    };

    it('finds nothing for an unlinked provider sub', async () => {
        expect(
            await oidc().findUserByProviderSub('google', 'no-such-sub'),
        ).toBeNull();
    });

    it('resolves a user through their provider link', async () => {
        const user = await makeUser('linked@example.com');
        await server.stores.oidc.link(user.id, 'google', 'linked-sub', null);
        expect(
            (await oidc().findUserByProviderSub('google', 'linked-sub'))?.id,
        ).toBe(user.id);
        expect(await oidc().getLinkedProviderForUser(user.id)).toBe('google');
    });

    it('reports no linked provider for an unlinked user', async () => {
        const user = await makeUser('unlinked@example.com');
        expect(await oidc().getLinkedProviderForUser(user.id)).toBeNull();
    });

    it('matches on the primary email, then on the canonical form', async () => {
        expect(await oidc().findUserByEmail('')).toBeNull();

        const direct = await makeUser('direct@example.com');
        expect((await oidc().findUserByEmail('direct@example.com'))?.id).toBe(
            direct.id,
        );

        // Signed up as `plain@gmail.com`; the IdP reports a +tagged address.
        const canonical = await makeUser('plain@gmail.com');
        expect((await oidc().findUserByEmail('plain+tag@gmail.com'))?.id).toBe(
            canonical.id,
        );

        expect(await oidc().findUserByEmail('nobody@example.com')).toBeNull();
    });
});

describe('OIDCService.resolveOrCreateUser — account listeners', () => {
    type AccountEvent = EventMap['oidc.account.validate'];

    const makeUser = async (confirmed = true) => {
        const username = `oah-${Math.random().toString(36).slice(2, 10)}`;
        return server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: 'hash',
            email: `${username}@example.com`,
            clean_email: `${username}@example.com`,
            email_confirmed: confirmed,
        } as never);
    };
    const withListener = async <T>(
        listener: (event: AccountEvent) => void | Promise<void>,
        run: () => Promise<T>,
    ): Promise<T> => {
        const fn = (_key: string, event: unknown) =>
            listener(event as AccountEvent);
        server.clients.event.on('oidc.account.validate', fn);
        try {
            return await run();
        } finally {
            server.clients.event.off('oidc.account.validate', fn);
        }
    };

    it('refuses an identity before it is linked, with the listener code', async () => {
        const user = await makeUser();
        const result = await withListener(
            (event) => {
                event.allow = false;
                event.message = 'no';
                event.code = 'organization_account_required';
            },
            () =>
                oidc().resolveOrCreateUser('google', {
                    sub: `refused-${user.uuid}`,
                    email: user.email,
                    email_verified: true,
                }),
        );
        expect(result).toEqual({
            error: 'no',
            code: 'organization_account_required',
        });
        expect(await server.stores.oidc.listByUserId(user.id)).toHaveLength(0);
    });

    it('hands the listener the claims and the linked account without credentials', async () => {
        const user = await makeUser();
        const sub = `linked-${user.uuid}`;
        await server.stores.oidc.link(user.id, 'google', sub, null);
        let seen: AccountEvent | undefined;
        const result = await withListener(
            (event) => {
                seen = { ...event };
            },
            () =>
                oidc().resolveOrCreateUser('google', {
                    sub,
                    email: 'work@corp.example',
                    email_verified: true,
                    hd: 'corp.example',
                }),
        );
        expect(result).toMatchObject({ user: { id: user.id } });
        expect(seen).toMatchObject({
            provider: 'google',
            sub,
            email: 'work@corp.example',
            email_verified: true,
            claims: { hd: 'corp.example' },
            user: { id: user.id, uuid: user.uuid },
        });
        expect(seen!.user).not.toHaveProperty('password');
    });

    it('links an account the listener made ready', async () => {
        const user = await makeUser(false);
        const result = await withListener(
            async (event) => {
                await server.stores.user.update(user.id, {
                    email_confirmed: 1,
                });
                event.accounts_changed = true;
            },
            () =>
                oidc().resolveOrCreateUser('google', {
                    sub: `ready-${user.uuid}`,
                    email: user.email,
                    email_verified: true,
                }),
        );
        expect(result).toMatchObject({ user: { id: user.id } });
    });

    it('answers a linked account as a listener left it', async () => {
        const user = await makeUser();
        const sub = `changed-${user.uuid}`;
        await server.stores.oidc.link(user.id, 'google', sub, null);
        await server.stores.user.update(user.id, {
            requires_password_change: 1,
        });
        const result = await withListener(
            async (event) => {
                await server.stores.user.update(user.id, {
                    requires_password_change: 0,
                });
                event.accounts_changed = true;
            },
            () =>
                oidc().resolveOrCreateUser('google', {
                    sub,
                    email: 'work@corp.example',
                    email_verified: true,
                }),
        );
        expect(
            'user' in result && Boolean(result.user.requires_password_change),
        ).toBe(false);
        expect('user' in result && result.user.password).toBe('hash');
    });

    it('ignores what a listener that throws had set', async () => {
        const user = await makeUser();
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const result = await withListener(
                (event) => {
                    event.allow = false;
                    throw new Error('listener down');
                },
                () =>
                    oidc().resolveOrCreateUser('google', {
                        sub: `throws-${user.uuid}`,
                        email: user.email,
                        email_verified: true,
                    }),
            );
            expect(result).toMatchObject({ user: { id: user.id } });
        } finally {
            error.mockRestore();
        }
    });
});

describe('OIDCService.resolveOrCreateUser — holder checks', () => {
    it('answers a holder check that could not run with a code to try again', async () => {
        const username = `oh-${Math.random().toString(36).slice(2, 10)}`;
        const email = `${username}@example.com`;
        await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: 'hash',
            email,
            clean_email: email,
        } as never);
        const holders = vi
            .spyOn(server.services.signup, 'emailHolders')
            .mockRejectedValue(
                new HttpError(503, 'Try again', {
                    legacyCode: 'service_unavailable',
                }),
            );
        try {
            const result = await oidc().resolveOrCreateUser('google', {
                sub: `holder-${username}`,
                email,
                email_verified: true,
            });
            expect(result).toMatchObject({ code: SIGN_IN_UNAVAILABLE });
            expect(resolutionErrorCode(SIGN_IN_UNAVAILABLE)).toBe(
                SIGN_IN_UNAVAILABLE,
            );
        } finally {
            holders.mockRestore();
        }
    });
});

describe('OIDCStore.linkWhileAddress on an identity linked already', () => {
    const rand = () => Math.random().toString(36).slice(2, 10);
    const confirmedUser = async () => {
        const username = `lw-${rand()}`;
        const email = `${username}@example.com`;
        const user = await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email,
            clean_email: email,
            email_confirmed: true,
        } as never);
        return { id: user.id, email };
    };
    const linkOf = (sub: string) =>
        server.stores.oidc.getByProviderSub('google', sub, { primary: true });

    it('answers true for the same account still at the address', async () => {
        const { id, email } = await confirmedUser();
        const sub = `same-${rand()}`;
        await server.stores.oidc.link(id, 'google', sub, null);
        expect(
            await server.stores.oidc.linkWhileAddress(
                id,
                'google',
                sub,
                email,
            ),
        ).toBe(true);
    });

    it('answers false when the account moved off the address after the insert failed', async () => {
        const { id, email } = await confirmedUser();
        const sub = `moved-${rand()}`;
        await server.stores.oidc.link(id, 'google', sub, null);
        const read = server.stores.oidc.getLinkHoldingAddress.bind(
            server.stores.oidc,
        );
        vi.spyOn(server.stores.oidc, 'getLinkHoldingAddress').mockImplementationOnce(
            async (...args) => {
                const elsewhere = `elsewhere-${rand()}@example.com`;
                await server.stores.user.update(id, {
                    email: elsewhere,
                    clean_email: elsewhere,
                });
                return read(...args);
            },
        );
        try {
            expect(
                await server.stores.oidc.linkWhileAddress(
                    id,
                    'google',
                    sub,
                    email,
                ),
            ).toBe(false);
        } finally {
            vi.restoreAllMocks();
        }
    });

    it('relinks nothing an address change removed after the insert failed', async () => {
        const { id, email } = await confirmedUser();
        const sub = `gone-${rand()}`;
        await server.stores.oidc.link(id, 'google', sub, null);
        const read = server.stores.oidc.getLinkHoldingAddress.bind(
            server.stores.oidc,
        );
        vi.spyOn(server.stores.oidc, 'getLinkHoldingAddress').mockImplementationOnce(
            async (...args) => {
                // As a directory's change of address does.
                await server.stores.oidc.unlinkAllByUserId(id);
                const elsewhere = `elsewhere-${rand()}@example.com`;
                await server.stores.user.update(id, {
                    email: elsewhere,
                    clean_email: elsewhere,
                });
                return read(...args);
            },
        );
        try {
            expect(
                await server.stores.oidc.linkWhileAddress(
                    id,
                    'google',
                    sub,
                    email,
                ),
            ).toBe(false);
        } finally {
            vi.restoreAllMocks();
        }
        expect(await linkOf(sub)).toBeNull();
    });

    it("refuses another account's identity", async () => {
        const owner = await confirmedUser();
        const other = await confirmedUser();
        const sub = `theirs-${rand()}`;
        await server.stores.oidc.link(owner.id, 'google', sub, null);
        await expect(
            server.stores.oidc.linkWhileAddress(
                other.id,
                'google',
                sub,
                other.email,
            ),
        ).rejects.toMatchObject({ statusCode: 409 });
    });
});

describe('OIDCService.resolveOrCreateUser — linked seats', () => {
    const rand = () => Math.random().toString(36).slice(2, 10);
    /** A confirmed account linked to `sub`, at `email`. */
    const linkedAccount = async () => {
        const username = `ls-${rand()}`;
        const email = `${username}@example.com`;
        const user = await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email,
            clean_email: email,
            email_confirmed: true,
        } as never);
        const sub = `seat-${rand()}`;
        await server.stores.oidc.link(user.id, 'google', sub, null);
        return { id: user.id, email, sub };
    };
    /** What a replica that hasn't seen the unlink still answers. */
    const staleReplica = (userId: number) => {
        const read = server.stores.oidc.getByProviderSub.bind(
            server.stores.oidc,
        );
        return vi
            .spyOn(server.stores.oidc, 'getByProviderSub')
            .mockImplementation(async (provider, sub, opts) =>
                opts?.primary
                    ? read(provider, sub, opts)
                    : { user_id: userId, provider, provider_sub: sub },
            );
    };
    const signIn = (sub: string, email: string) =>
        runWithContext(
            { req: { headers: {}, body: {}, ip: '127.0.0.1' } as never },
            () =>
                oidc().resolveOrCreateUser('google', {
                    sub,
                    email,
                    email_verified: true,
                }),
        );

    it.each([
        ['the link is gone', true],
        ['the link is still there', false],
    ])(
        'does not sign a seat in on its old address when %s',
        async (_name, unlinked) => {
            const seat = await linkedAccount();
            const restore = installSeatStub(server as never, [seat.id]);
            const moved = `moved-${rand()}@example.com`;
            await server.stores.user.update(seat.id, {
                email: moved,
                clean_email: moved,
            });
            if (unlinked) await server.stores.oidc.unlinkAllByUserId(seat.id);
            staleReplica(seat.id);
            try {
                const result = await signIn(seat.sub, seat.email);
                expect(
                    'user' in result ? result.user.id : null,
                ).not.toBe(seat.id);
            } finally {
                vi.restoreAllMocks();
                restore();
            }
        },
    );

    it('signs a seat in on its link and address, read from the primary', async () => {
        const seat = await linkedAccount();
        const restore = installSeatStub(server as never, [seat.id]);
        const primary = vi.spyOn(server.stores.oidc, 'getLinkHoldingAddress');
        try {
            const result = await signIn(seat.sub, seat.email);
            expect(result).toMatchObject({ user: { id: seat.id } });
            expect(primary).toHaveBeenCalledTimes(1);
        } finally {
            vi.restoreAllMocks();
            restore();
        }
    });

    it("keeps the replica's answer for an account that is no seat", async () => {
        const account = await linkedAccount();
        const primary = vi.spyOn(server.stores.oidc, 'getLinkHoldingAddress');
        try {
            const result = await signIn(account.sub, account.email);
            expect(result).toMatchObject({ user: { id: account.id } });
            expect(primary).not.toHaveBeenCalled();
        } finally {
            vi.restoreAllMocks();
        }
    });
});

describe('OIDCService.resolveOrCreateUser — a password somebody else set', () => {
    /** An account as staff create one: confirmed, on a password nobody chose. */
    const pendingAccount = async (fields: Record<string, unknown> = {}) => {
        const username = `pw-${Math.random().toString(36).slice(2, 10)}`;
        const email = `${username}@example.com`;
        const { id } = await server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: 'hash',
            email,
            clean_email: email,
            email_confirmed: true,
        } as never);
        await server.stores.user.update(id, {
            requires_password_change: 1,
            temp_password_expires_at: Math.floor(Date.now() / 1000) + 3600,
            pass_recovery_token: uuidv4(),
            ...fields,
        });
        return { id, email, sub: `sub-${username}` };
    };
    const signIn = (sub: string, email: string, provider = 'google') =>
        oidc().resolveOrCreateUser(provider, {
            sub,
            email,
            email_verified: true,
        });
    const stored = async (id: number) =>
        (await server.stores.user.getById(id, { force: true }))!;

    it('removes it at the first sign-in, with its link and sessions', async () => {
        const account = await pendingAccount();
        const revoke = vi.spyOn(
            server.services.auth,
            'revokeInteractiveSessionsForUserId',
        );
        try {
            const result = await signIn(account.sub, account.email);
            expect('user' in result && result.user.id).toBe(account.id);
            expect(
                'user' in result &&
                    Boolean(result.user.requires_password_change),
            ).toBe(false);
            expect(revoke).toHaveBeenCalledWith(account.id);
        } finally {
            revoke.mockRestore();
        }
        const row = await stored(account.id);
        expect(row.password).toBeNull();
        expect(Boolean(row.requires_password_change)).toBe(false);
        expect(row.pass_recovery_token).toBeNull();
        expect(row.temp_password_expires_at).toBeNull();
    });

    it('removes it for an account linked before', async () => {
        const account = await pendingAccount();
        await server.stores.oidc.link(account.id, 'google', account.sub, null);
        await signIn(account.sub, account.email);
        expect((await stored(account.id)).password).toBeNull();
    });

    it('keeps it when a linked identity has another address', async () => {
        const account = await pendingAccount();
        await server.stores.oidc.link(account.id, 'google', account.sub, null);
        await signIn(account.sub, 'someone-else@example.com');
        const row = await stored(account.id);
        expect(row.password).toBe('hash');
        expect(Boolean(row.requires_password_change)).toBe(true);
    });

    it("keeps it on a team's seat, whose team may have reset it", async () => {
        const seat = await pendingAccount();
        const restore = installSeatStub(server as never, [seat.id]);
        try {
            await signIn(seat.sub, seat.email);
        } finally {
            restore();
        }
        const row = await stored(seat.id);
        expect(row.password).toBe('hash');
        expect(Boolean(row.requires_password_change)).toBe(true);
    });

    it('leaves a password the user chose alone', async () => {
        const account = await pendingAccount({ requires_password_change: 0 });
        await signIn(account.sub, account.email);
        expect((await stored(account.id)).password).toBe('hash');
    });

    it('still signs in when it could not be removed', async () => {
        const account = await pendingAccount();
        const drop = vi
            .spyOn(server.stores.user, 'confirmEmailIfCurrent')
            .mockRejectedValueOnce(new Error('db down'));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const result = await signIn(account.sub, account.email);
            expect('user' in result && result.user.id).toBe(account.id);
        } finally {
            drop.mockRestore();
            warn.mockRestore();
        }
        await signIn(account.sub, account.email);
        expect((await stored(account.id)).password).toBeNull();
    });
});

describe('OIDCService.linkProviderToUser — account safety', () => {
    it('refuses to link to a user that no longer exists', async () => {
        expect(
            await oidc().linkProviderToUser(999_999, 'google', {
                sub: 'ghost',
                email: 'ghost@example.com',
                email_verified: true,
            }),
        ).toEqual({ success: false, error: 'User not found.' });
    });

    it('refuses to link to an account whose own email was never confirmed', async () => {
        const username = `oidc-unc-${crypto.randomBytes(4).toString('hex')}`;
        const user = await server.stores.user.create({
            username,
            uuid: crypto.randomUUID(),
            password: null,
            email: `${username}@example.com`,
            requires_email_confirmation: true,
        });
        const result = await oidc().linkProviderToUser(user.id, 'google', {
            sub: `unconfirmed-${username}`,
            email: `${username}@example.com`,
            email_verified: true,
        });
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/not confirmed/i);
    });
});

describe('OIDCService.createUserFromOIDC', () => {
    const req = {
        headers: { 'user-agent': 'test-agent', origin: 'https://app.test' },
        ip: '10.0.0.1',
        socket: { remoteAddress: '10.0.0.1' },
    } as never;

    it('provisions the account, group membership, home tree and provider link', async () => {
        const email = `new-${crypto.randomBytes(4).toString('hex')}@example.com`;
        const signups: unknown[] = [];
        const onSignup = (_k: string, data: unknown) => signups.push(data);
        server.clients.event.on('puter.signup.success', onSignup);

        const result = await runWithContext({ req }, () =>
            oidc().createUserFromOIDC(
                'google',
                { sub: `new-sub-${email}`, email, email_verified: true },
                'ref-code',
            ),
        );

        expect(result.success).toBe(true);
        const user = result.user!;
        expect(user.email).toBe(email);
        // Provider already verified the address, so no email step.
        expect(user.email_confirmed).toBeTruthy();
        expect(user.requires_email_confirmation).toBeFalsy();
        expect(user.password).toBeNull();

        // Linked, grouped, and provisioned.
        expect(
            (await oidc().findUserByProviderSub('google', `new-sub-${email}`))
                ?.id,
        ).toBe(user.id);
        expect(await oidc().getLinkedProviderForUser(user.id)).toBe('google');
        expect(
            await server.stores.fsEntry.getEntryByPath(`/${user.username}`),
        ).toBeTruthy();
        expect(signups).toHaveLength(1);

        server.clients.event.off('puter.signup.success', onSignup);
    });

    it('retries the generated username when its home path is already occupied', async () => {
        // The RNG is input to the candidate generator, not the code under
        // test: compute the same first candidate the service will try.
        const expected = generate_identifier('_', () => 0);

        const occupant = await server.stores.user.create({
            username: `occ_${crypto.randomBytes(4).toString('hex')}`,
            uuid: crypto.randomUUID(),
            password: null,
            email: `occ-${crypto.randomBytes(4).toString('hex')}@example.com`,
        });
        await generateDefaultFsentries(
            server.clients.db,
            server.stores.user,
            occupant,
        );
        const occupantRoot = await server.stores.fsEntry.getRootEntryForUser(
            occupant.id,
        );
        await server.clients.db.write(
            'UPDATE fsentries SET path = ?, name = ? WHERE id = ?',
            [`/${expected}`, expected, occupantRoot!.id],
        );

        // Pin only long enough to reproduce the first candidate; the retry
        // then draws from the real generator so it lands on something free.
        const randomSpy = vi
            .spyOn(Math, 'random')
            .mockReturnValueOnce(0)
            .mockReturnValueOnce(0)
            .mockReturnValueOnce(0);
        try {
            const email = `retry-${crypto.randomBytes(4).toString('hex')}@example.com`;
            const result = await runWithContext({ req }, () =>
                oidc().createUserFromOIDC('google', {
                    sub: `retry-sub-${crypto.randomBytes(4).toString('hex')}`,
                    email,
                    email_verified: true,
                }),
            );

            expect(result.success).toBe(true);
            expect(result.user!.username).not.toBe(expected);
            const root = await server.stores.fsEntry.getEntryByPath(
                `/${result.user!.username}`,
            );
            expect(root?.userId).toBe(result.user!.id);
        } finally {
            randomSpy.mockRestore();
        }
    });

    it('keys the signup abuse signals on req.ip, not the x-forwarded-for header', async () => {
        const forged = 'evil, 198.51.100.1';
        const forgedReq = {
            headers: {
                'user-agent': 'test-agent',
                origin: 'https://app.test',
                'x-forwarded-for': forged,
            },
            ip: '203.0.113.9',
            socket: { remoteAddress: '203.0.113.9' },
        } as never;

        const seen: Array<Record<string, unknown>> = [];
        const record = (_k: string, data: unknown) =>
            seen.push(data as Record<string, unknown>);
        server.clients.event.on('puter.signup.validate', record);
        server.clients.event.on('puter.signup.success', record);
        try {
            const email = `xff-${crypto.randomBytes(4).toString('hex')}@example.com`;
            const result = await runWithContext({ req: forgedReq }, () =>
                oidc().createUserFromOIDC('google', {
                    sub: `xff-${email}`,
                    email,
                    email_verified: true,
                }),
            );
            expect(result.success).toBe(true);
            // Validate hook, success hook and the persisted lookup column all
            // have to agree, or a per-IP counter is written under one key and
            // read under another.
            expect(seen).toHaveLength(2);
            for (const event of seen) {
                expect(event.ip).toBe('203.0.113.9');
                expect(event.source).toBe('oidc');
            }

            const persisted = await server.stores.user.getById(
                result.user!.id,
                { force: true },
            );
            expect(persisted!.signup_ip).toBe('203.0.113.9');
            expect(persisted!.signup_ip_forwarded).toBe('203.0.113.9');
        } finally {
            server.clients.event.off('puter.signup.validate', record);
            server.clients.event.off('puter.signup.success', record);
        }
    });

    it('honours a veto from the signup-validate hook, surfacing its code and trail id', async () => {
        const veto = (_k: string, data: unknown) => {
            const e = data as Record<string, unknown>;
            e.allow = false;
            e.message = 'Signup unavailable';
            e.code = 'blocked_by_policy';
            e.trail_id = 'trail-42';
        };
        server.clients.event.on('puter.signup.validate', veto);
        try {
            const result = await runWithContext({ req }, () =>
                oidc().createUserFromOIDC('google', {
                    sub: 'vetoed-sub',
                    email: 'vetoed@example.com',
                    email_verified: true,
                }),
            );
            expect(result).toMatchObject({
                success: false,
                error: 'Signup unavailable',
                code: 'blocked_by_policy',
                requestCode: 'trail-42',
            });
        } finally {
            server.clients.event.off('puter.signup.validate', veto);
        }
    });

    it('carries phone and card verification requirements onto the new account', async () => {
        const flag = (_k: string, data: unknown) => {
            const e = data as Record<string, unknown>;
            e.requires_phone_verification = true;
            e.requires_card_verification = true;
            e.reputation = 42;
        };
        server.clients.event.on('puter.signup.validate', flag);
        try {
            const email = `flagged-${crypto.randomBytes(4).toString('hex')}@example.com`;
            const result = await runWithContext({ req }, () =>
                oidc().createUserFromOIDC('google', {
                    sub: `flagged-${email}`,
                    email,
                    email_verified: true,
                }),
            );
            expect(result.success).toBe(true);
            expect(result.user?.requires_phone_verification).toBeTruthy();
            expect(result.user?.requires_card_verification).toBeTruthy();
        } finally {
            server.clients.event.off('puter.signup.validate', flag);
        }
    });

    it('refuses an email the email-validate hook rejects', async () => {
        const deny = (_k: string, data: unknown) => {
            const e = data as Record<string, unknown>;
            e.allow = false;
            e.message = 'Disposable addresses are not accepted.';
        };
        server.clients.event.on('email.validate', deny);
        try {
            const result = await runWithContext({ req }, () =>
                oidc().createUserFromOIDC('google', {
                    sub: 'denied-email-sub',
                    email: 'throwaway@example.com',
                    email_verified: true,
                }),
            );
            expect(result).toEqual({
                success: false,
                error: 'Disposable addresses are not accepted.',
            });
        } finally {
            server.clients.event.off('email.validate', deny);
        }
    });

    it('refuses an email whose domain is blocked by config', async () => {
        const cfg = server.services.oidc.config as {
            blockedEmailDomains?: string[];
        };
        const prev = cfg.blockedEmailDomains;
        cfg.blockedEmailDomains = ['blocked.example'];
        try {
            const result = await runWithContext({ req }, () =>
                oidc().createUserFromOIDC('google', {
                    sub: 'blocked-domain-sub',
                    email: 'someone@blocked.example',
                    email_verified: true,
                }),
            );
            expect(result).toEqual({
                success: false,
                error: 'This email is not allowed.',
            });
        } finally {
            cfg.blockedEmailDomains = prev;
        }
    });
});
