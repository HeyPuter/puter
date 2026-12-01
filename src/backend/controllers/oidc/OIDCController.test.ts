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

import { installSeatStub } from '../../testFixtures/seatStub.js';
import type { Request, RequestHandler, Response } from 'express';
import {
    afterAll,
    afterEach,
    beforeAll,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { runWithContext } from '../../core/context.js';
import { PuterRouter } from '../../core/http/PuterRouter.js';
import type { OIDCService } from '../../services/auth/OIDCService.js';
import { PuterServer } from '../../server.js';
import { setupTestServer } from '../../testUtil.js';
import { KNOWN_DEVICE_COOKIE_NAME } from '../auth/knownDevice.js';

const TEST_ORIGIN = 'http://test.local';

// ── Test harness ────────────────────────────────────────────────────
//
// Boots one real PuterServer with a custom OIDC provider configured,
// then re-registers OIDCController's inline lambda routes onto a
// fresh PuterRouter so each handler is reachable. Tests run against
// the live wired OIDCService (real signState / verifyState, real
// findUserByProviderSub / linkProviderToUser, real createUserFromOIDC)
// and AuthService (real session token).
//
// The two methods that hit external HTTP — `exchangeCodeForTokens`
// and `getUserInfo` — are stubbed per-test with `vi.spyOn` so the
// callback flow can be exercised without standing up a fake IdP.

let server: PuterServer;
let router: PuterRouter;

// Stand-in for the abuse extension's signup veto. EventClient has no off(),
// so one shared listener is installed in beforeAll and tests swap the
// override in and out (same pattern as AuthController.test.ts).
type SignupValidateOverride = (data: Record<string, unknown>) => void;
let signupValidateOverride: SignupValidateOverride | null = null;
// Stand-in for the extension that honors signup bonus codes.
let bonusValidateOverride: SignupValidateOverride | null = null;
let bonusCheckOverride: SignupValidateOverride | null = null;
const heardSignupSuccess: Array<Record<string, unknown>> = [];

beforeAll(async () => {
    server = await setupTestServer({
        origin: TEST_ORIGIN,
        // A "custom" OIDC provider just needs static endpoints — no
        // discovery fetch happens. The endpoint URLs aren't actually
        // hit during the tests we keep here (we spy past them when
        // necessary), but they must be set so `getProviderConfig`
        // accepts the entry.
        oidc: {
            providers: {
                custom: {
                    client_id: 'test-client',
                    client_secret: 'test-secret',
                    authorization_endpoint:
                        'https://idp.test.invalid/authorize',
                    token_endpoint: 'https://idp.test.invalid/token',
                    userinfo_endpoint: 'https://idp.test.invalid/userinfo',
                },
            },
        },
    } as never);
    router = new PuterRouter();
    server.controllers.oidc.registerRoutes(router);
    server.clients.event.on(
        'puter.signup.validate',
        (_k: unknown, data: unknown) => {
            if (signupValidateOverride) {
                signupValidateOverride(data as Record<string, unknown>);
            }
        },
    );
    server.clients.event.on(
        'puter.signup-bonus.check',
        (_k: unknown, data: unknown) => {
            bonusCheckOverride?.(data as Record<string, unknown>);
        },
    );
    server.clients.event.on(
        'puter.signup-bonus.validate',
        (_k: unknown, data: unknown) => {
            bonusValidateOverride?.(data as Record<string, unknown>);
        },
    );
    server.clients.event.on(
        'puter.signup.success',
        (_k: unknown, data: unknown) => {
            heardSignupSuccess.push(data as Record<string, unknown>);
        },
    );
});

afterAll(async () => {
    await server?.shutdown();
});

afterEach(() => {
    vi.restoreAllMocks();
    signupValidateOverride = null;
    bonusValidateOverride = null;
    bonusCheckOverride = null;
});

interface CapturedResponse {
    statusCode: number;
    body: unknown;
    redirectStatus?: number;
    redirectUrl?: string;
    headers: Record<string, string>;
    cookies: Array<{ name: string; value: string; opts?: unknown }>;
    /** The known-device cookie a sign-in sets, kept apart from `cookies`. */
    deviceCookie?: string;
    clearedCookies: Array<{ name: string; opts?: unknown }>;
    contentType?: string;
}

const makeReq = (init: {
    body?: unknown;
    query?: Record<string, unknown>;
    params?: Record<string, unknown>;
    headers?: Record<string, string>;
    cookies?: Record<string, string>;
    method?: string;
}): Request => {
    return {
        body: init.body ?? {},
        query: init.query ?? {},
        params: init.params ?? {},
        headers: init.headers ?? {},
        cookies: init.cookies ?? {},
        method: init.method ?? 'GET',
    } as unknown as Request;
};

const makeRes = () => {
    const captured: CapturedResponse = {
        statusCode: 200,
        body: undefined,
        headers: {},
        cookies: [],
        clearedCookies: [],
    };
    const res = {
        json: vi.fn((value: unknown) => {
            captured.body = value;
            return res;
        }),
        send: vi.fn((value: unknown) => {
            captured.body = value;
            return res;
        }),
        status: vi.fn((code: number) => {
            captured.statusCode = code;
            return res;
        }),
        set: vi.fn((key: string, value: string) => {
            if (typeof key === 'string') {
                captured.headers[key.toLowerCase()] = value;
                if (key.toLowerCase() === 'content-type') {
                    captured.contentType = value;
                }
            }
            return res;
        }),
        setHeader: vi.fn(() => res),
        redirect: vi.fn((status: number | string, url?: string) => {
            if (typeof status === 'number' && typeof url === 'string') {
                captured.redirectStatus = status;
                captured.redirectUrl = url;
            } else if (typeof status === 'string') {
                captured.redirectStatus = 302;
                captured.redirectUrl = status;
            }
            return res;
        }),
        cookie: vi.fn((name: string, value: string, opts?: unknown) => {
            if (name === KNOWN_DEVICE_COOKIE_NAME) {
                captured.deviceCookie = value;
            } else {
                captured.cookies.push({ name, value, opts });
            }
            return res;
        }),
        clearCookie: vi.fn((name: string, opts?: unknown) => {
            captured.clearedCookies.push({ name, opts });
            return res;
        }),
        type: vi.fn(() => res),
        once: vi.fn(() => res),
    };
    return { res: res as unknown as Response, captured };
};

const findHandler = (method: string, path: string): RequestHandler => {
    const route = router.routes.find(
        (r) => r.method === method && r.path === path,
    );
    if (!route) throw new Error(`No ${method.toUpperCase()} ${path} route`);
    return route.handler;
};

const callRoute = async (
    method: string,
    path: string,
    req: Request,
    res: Response,
) => {
    const handler = findHandler(method, path);
    // OIDCService.createUserFromOIDC pulls `req` off the request
    // context (for IP / signup-validate hooks). Express middleware
    // sets it in production; the test driver mirrors that here.
    await runWithContext({ req }, () =>
        handler(req, res, () => {
            throw new Error('handler called next() unexpectedly');
        }),
    );
};

const oidc = (): OIDCService => server.services.oidc as unknown as OIDCService;

// ── GET /auth/oidc/providers ────────────────────────────────────────

describe('OIDCController GET /auth/oidc/providers', () => {
    it('lists every provider whose config validates', async () => {
        const { res, captured } = makeRes();
        await callRoute('get', '/auth/oidc/providers', makeReq({}), res);
        // We configured a single `custom` provider; the live service
        // walks the config and returns its id.
        expect(captured.body).toEqual({
            providers: ['custom'],
            signupOidcOnly: false,
        });
    });
});

// ── GET /auth/oidc/:provider/start ──────────────────────────────────

describe('OIDCController GET /auth/oidc/:provider/start', () => {
    it('throws 404 for an unconfigured provider', async () => {
        const { res } = makeRes();
        await expect(
            callRoute(
                'get',
                '/auth/oidc/:provider/start',
                makeReq({ params: { provider: 'no-such-idp' } }),
                res,
            ),
        ).rejects.toMatchObject({ statusCode: 404 });
    });

    it('redirects to the IdP authorization URL with a signed state', async () => {
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/:provider/start',
            makeReq({ params: { provider: 'custom' } }),
            res,
        );

        expect(captured.redirectStatus).toBe(302);
        const url = new URL(captured.redirectUrl ?? '');
        expect(url.origin).toBe('https://idp.test.invalid');
        expect(url.pathname).toBe('/authorize');
        // Authorization URL carries the live-signed state token;
        // pull it back out and confirm the OIDC service can verify it.
        const state = url.searchParams.get('state');
        expect(state).toBeTruthy();
        const decoded = oidc().verifyState(state!);
        expect(decoded).toMatchObject({ provider: 'custom' });
    });

    it('returns 400 for the revalidate flow without user_uuid', async () => {
        const { res } = makeRes();
        await expect(
            callRoute(
                'get',
                '/auth/oidc/:provider/start',
                makeReq({
                    params: { provider: 'custom' },
                    query: { flow: 'revalidate' },
                }),
                res,
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('propagates popup query params (embedded_in_popup/msg_id/opener_origin) into state', async () => {
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/:provider/start',
            makeReq({
                params: { provider: 'custom' },
                query: {
                    embedded_in_popup: 'true',
                    msg_id: 'msg-42',
                    opener_origin: 'http://opener.test',
                },
            }),
            res,
        );
        const state = new URL(captured.redirectUrl ?? '').searchParams.get(
            'state',
        );
        const decoded = oidc().verifyState(state!);
        expect(decoded).toMatchObject({
            provider: 'custom',
            embedded_in_popup: true,
            msg_id: 'msg-42',
            opener_origin: 'http://opener.test',
        });
        // The app redirect baked into state should be the popup landing page.
        expect(String(decoded?.redirect_uri)).toContain(
            '/action/sign-in?embedded_in_popup=true',
        );
        expect(String(decoded?.redirect_uri)).toContain('msg_id=msg-42');
    });

    it.each([
        ['same-origin', true],
        ['cross-site', undefined],
        [undefined, undefined],
    ])('marks a popup flow with a %s start as started in Puter sign-in: %s', async (site, expected) => {
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/:provider/start',
            makeReq({
                params: { provider: 'custom' },
                query: {
                    embedded_in_popup: 'true',
                    msg_id: 'msg-43',
                    opener_origin: 'https://opener.test',
                },
                headers: site ? { 'sec-fetch-site': site } : {},
            }),
            res,
        );
        const state = new URL(captured.redirectUrl ?? '').searchParams.get(
            'state',
        );
        expect(oidc().verifyState(state!)?.startedInPuterSignIn).toBe(
            expected,
        );
    });

    it('propagates referrer into state when supplied', async () => {
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/:provider/start',
            makeReq({
                params: { provider: 'custom' },
                query: { referrer: 'http://ref.test' },
            }),
            res,
        );
        const state = new URL(captured.redirectUrl ?? '').searchParams.get(
            'state',
        );
        const decoded = oidc().verifyState(state!);
        expect(decoded).toMatchObject({ referrer: 'http://ref.test' });
    });

    it('bakes a whitelisted return_to (/app/<name>) into the state redirect_uri', async () => {
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/:provider/start',
            makeReq({
                params: { provider: 'custom' },
                query: { return_to: '/app/my-App_2' },
            }),
            res,
        );
        const state = new URL(captured.redirectUrl ?? '').searchParams.get(
            'state',
        );
        const decoded = oidc().verifyState(state!);
        expect(String(decoded?.redirect_uri)).toBe(
            `${TEST_ORIGIN}/app/my-App_2`,
        );
    });

    it('ignores a non-whitelisted return_to', async () => {
        const bad_values = [
            '/app/evil/extra',
            '/app/',
            '/app/name?x=1',
            '//evil.test',
            '/settings',
            `/app/${'a'.repeat(101)}`,
            '/desktop',
            '/desktop/app/my-App_2',
            '/desktop/app/evil/extra',
            '/desktop/app/',
            '/dashboard/app/name',
        ];
        for (const return_to of bad_values) {
            const { res, captured } = makeRes();
            await callRoute(
                'get',
                '/auth/oidc/:provider/start',
                makeReq({
                    params: { provider: 'custom' },
                    query: { return_to },
                }),
                res,
            );
            const state = new URL(captured.redirectUrl ?? '').searchParams.get(
                'state',
            );
            const decoded = oidc().verifyState(state!);
            expect(String(decoded?.redirect_uri)).toBe(TEST_ORIGIN);
        }
    });

    // A share email lands on `/?shared=…` and its recipient often has to sign
    // in first, so the link has to survive the round trip to the provider.
    describe('share links in return_to', () => {
        const SHARE_UUID = '11111111-2222-3333-4444-555555555555';
        const sharedPath = (name: string) => `/alice/${SHARE_UUID}/${name}`;

        const redirectUriFor = async (return_to: string) => {
            const { res, captured } = makeRes();
            await callRoute(
                'get',
                '/auth/oidc/:provider/start',
                makeReq({
                    params: { provider: 'custom' },
                    query: { return_to },
                }),
                res,
            );
            const state = new URL(captured.redirectUrl ?? '').searchParams.get(
                'state',
            );
            return String(oidc().verifyState(state!)?.redirect_uri);
        };

        const returnToFor = (
            paths: string[],
            path = '/',
            recipientUuid?: string,
        ) => {
            const params = new URLSearchParams();
            for (const p of paths) params.append('shared', p);
            if (recipientUuid) params.set('user_uuid', recipientUuid);
            return `${path}?${params.toString()}`;
        };

        it('carries a share link back to the root', async () => {
            const uri = await redirectUriFor(
                returnToFor([sharedPath('Report.pdf')]),
            );
            const url = new URL(uri);
            expect(url.origin + url.pathname).toBe(`${TEST_ORIGIN}/`);
            expect(url.searchParams.getAll('shared')).toEqual([
                sharedPath('Report.pdf'),
            ]);
        });

        it('carries every item, deduplicated, on any whitelisted page', async () => {
            const uri = await redirectUriFor(
                returnToFor(
                    [
                        sharedPath('a.txt'),
                        sharedPath('b.txt'),
                        sharedPath('a.txt'),
                    ],
                    '/dashboard',
                ),
            );
            const url = new URL(uri);
            expect(url.origin + url.pathname).toBe(`${TEST_ORIGIN}/dashboard`);
            expect(url.searchParams.getAll('shared')).toEqual([
                sharedPath('a.txt'),
                sharedPath('b.txt'),
            ]);
        });

        it('carries a valid recipient account hint with the share', async () => {
            const recipientUuid = uuidv4();
            const uri = await redirectUriFor(
                returnToFor([sharedPath('Report.pdf')], '/', recipientUuid),
            );
            expect(new URL(uri).searchParams.get('user_uuid')).toBe(
                recipientUuid,
            );
        });

        it('carries no more items than a share link may name', async () => {
            const paths = Array.from({ length: 25 }, (_, i) =>
                sharedPath(`file-${i}.txt`),
            );
            const uri = await redirectUriFor(returnToFor(paths));
            expect(new URL(uri).searchParams.getAll('shared')).toEqual(
                paths.slice(0, 20),
            );
        });

        it('refuses a query it does not fully recognize', async () => {
            const bad_values = [
                // not a masked share path: no uuid, no item after it, or a
                // hand-edited absolute path
                returnToFor(['/alice/Documents/Report.pdf']),
                returnToFor([`/alice/${SHARE_UUID}`]),
                returnToFor([`/alice/${SHARE_UUID}/`]),
                returnToFor(['']),
                // a parameter that isn't `shared`, alone or alongside one
                '/?x=1',
                `${returnToFor([sharedPath('a.txt')])}&x=1`,
                `${returnToFor([sharedPath('a.txt')])}&user_uuid=not-a-uuid`,
                `${returnToFor([sharedPath('a.txt')])}&user_uuid=${uuidv4()}&user_uuid=${uuidv4()}`,
                // the root is only a destination when it names something
                '/',
                // still no origin smuggling, share link or not
                `//evil.test${returnToFor([sharedPath('a.txt')])}`,
            ];
            for (const return_to of bad_values) {
                expect(await redirectUriFor(return_to)).toBe(TEST_ORIGIN);
            }
        });
    });

    it('signs revalidate-flow state with user_uuid + flow=revalidate', async () => {
        const userUuid = uuidv4();
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/:provider/start',
            makeReq({
                params: { provider: 'custom' },
                query: { flow: 'revalidate', user_uuid: userUuid },
            }),
            res,
        );
        const state = new URL(captured.redirectUrl ?? '').searchParams.get(
            'state',
        );
        const decoded = oidc().verifyState(state!);
        expect(decoded).toMatchObject({
            flow: 'revalidate',
            user_uuid: userUuid,
            provider: 'custom',
        });
        expect(String(decoded?.redirect_uri)).toContain(
            '/auth/revalidate-done',
        );
    });
});

// ── /auth/oidc/callback/login ───────────────────────────────────────

describe('OIDCController login callback', () => {
    it('redirects with auth_error=1 when the state is invalid', async () => {
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state: 'not-a-real-token' } }),
            res,
        );
        expect(captured.redirectStatus).toBe(302);
        expect(captured.redirectUrl).toContain('auth_error=1');
        expect(captured.redirectUrl).toContain('/action/login?');
    });

    it('redirects with auth_error=1 when code or state is missing', async () => {
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: {} }),
            res,
        );
        expect(captured.redirectStatus).toBe(302);
        expect(captured.redirectUrl).toContain('auth_error=1');
    });

    it('creates a fresh user and sets the session cookie on first sign-in', async () => {
        // Sign a real state token so verifyState succeeds; spy past the
        // two methods that hit external HTTP.
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: 'http://test.local/',
        });
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `oidc-${Math.random().toString(36).slice(2, 8)}@test.local`;

        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'authcode', state } }),
            res,
        );

        // Session cookie was set with the configured cookie name.
        expect(captured.cookies).toHaveLength(1);
        expect(captured.cookies[0]?.value).toBeTruthy();
        expect(captured.deviceCookie).toBeTruthy();
        // Same-origin redirect target is preserved.
        expect(captured.redirectUrl).toBe('http://test.local/');

        // The real OIDCService linked the new user — verify via the
        // live store.
        const linkedUser = await oidc().findUserByProviderSub('custom', sub);
        expect(linkedUser).not.toBeNull();
        expect(linkedUser?.email).toBe(email);
    });

    it('records where the sign-in came from on its session, as password login does', async () => {
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: 'http://test.local/',
        });
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email: `${sub}@test.local`,
            email_verified: true,
        } as never);

        const req = makeReq({
            query: { code: 'authcode', state },
            headers: { 'user-agent': 'oidc-agent', host: 'test.local' },
        });
        Object.assign(req, { ip: '192.0.2.44' });
        const { res } = makeRes();
        await callRoute('get', '/auth/oidc/callback/login', req, res);

        const user = await oidc().findUserByProviderSub('custom', sub);
        const sessions = (await server.stores.session.getByUserId(
            user!.id,
        )) as Array<Record<string, unknown>>;
        expect(sessions).toHaveLength(1);
        expect(sessions[0]).toMatchObject({
            last_ip: '192.0.2.44',
            last_user_agent: 'oidc-agent',
        });
    });

    it('clamps redirect_uri to the configured origin (rejects external)', async () => {
        const state = oidc().signState({
            provider: 'custom',
            // External attacker-supplied target.
            redirect_uri: 'https://evil.test/steal',
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub: `sub-${Math.random().toString(36).slice(2, 8)}`,
            email: `oidc-${Math.random().toString(36).slice(2, 8)}@test.local`,
            email_verified: true,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );

        // Falls back to the configured origin since the requested URL
        // is on a different host.
        expect(captured.redirectUrl).toBe(TEST_ORIGIN);
    });

    it('redirects with auth_error when the token exchange fails', async () => {
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue(null);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.redirectStatus).toBe(302);
        expect(captured.redirectUrl).toContain('auth_error=1');
        expect(captured.redirectUrl).toContain('/action/login?');
    });

    it('redirects with auth_error when userinfo fetch fails', async () => {
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue(null as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.redirectStatus).toBe(302);
        expect(captured.redirectUrl).toContain('auth_error=1');
    });

    it('redirects with auth_error when the provider is unreachable', async () => {
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockRejectedValue(
            new TypeError('fetch failed'),
        );

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.redirectStatus).toBe(302);
        expect(captured.redirectUrl).toContain('auth_error=1');
    });

    it('lands a failed sign-in from the root page on /action/login, not the root', async () => {
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN,
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue(null);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        const url = new URL(captured.redirectUrl ?? '');
        expect(url.origin + url.pathname).toBe(`${TEST_ORIGIN}/action/login`);
        expect(url.searchParams.get('auth_error')).toBe('1');
        expect(url.searchParams.get('message')).toBe('unauthorized');
        expect(url.searchParams.has('action')).toBe(false);
    });

    it('keeps an /app/<name> landing when the token exchange fails', async () => {
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: `${TEST_ORIGIN}/app/some-app`,
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue(null);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        const url = new URL(captured.redirectUrl ?? '');
        expect(url.pathname).toBe('/app/some-app');
        expect(url.searchParams.get('action')).toBe('login');
        expect(url.searchParams.get('auth_error')).toBe('1');
    });

    it('returns a sign-in cancelled at the provider to its popup', async () => {
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: `${TEST_ORIGIN}/action/sign-in?embedded_in_popup=true&msg_id=msg-cancel`,
            embedded_in_popup: true,
            msg_id: 'msg-cancel',
            opener_origin: 'http://opener.test',
        });
        const exchangeSpy = vi.spyOn(oidc(), 'exchangeCodeForTokens');

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            // What a provider sends back when the user declines.
            makeReq({ query: { error: 'access_denied', state } }),
            res,
        );
        expect(exchangeSpy).not.toHaveBeenCalled();
        const url = new URL(captured.redirectUrl ?? '');
        expect(url.searchParams.get('embedded_in_popup')).toBe('true');
        expect(url.searchParams.get('msg_id')).toBe('msg-cancel');
        expect(url.searchParams.get('opener_origin')).toBe('http://opener.test');
        expect(url.searchParams.get('auth_error')).toBe('1');
        const proof = oidc().verifyPopupReturn(
            url.searchParams.get('opener_state')!,
        );
        expect(proof?.msg_id).toBe('msg-cancel');
        expect(proof?.action).toBe(url.searchParams.get('action'));
    });

    it('parses code/state from the POST body (Apple form_post)', async () => {
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
        });
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `oidc-${Math.random().toString(36).slice(2, 8)}@test.local`;
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'post',
            '/auth/oidc/callback/login',
            makeReq({
                method: 'POST',
                body: { code: 'apple-code', state },
                query: {},
            }),
            res,
        );
        expect(captured.cookies).toHaveLength(1);
        expect(captured.redirectUrl).toBe(TEST_ORIGIN + '/');
    });

    it('signs in an existing account via provider/sub link (skips creation)', async () => {
        // Seed by running the linked-sub path first via createUserFromOIDC.
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `oidc-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const created = await runWithContext({ req: makeReq({}) }, () =>
            oidc().createUserFromOIDC('custom', {
                sub,
                email,
                email_verified: true,
            }),
        );
        expect(created.success).toBe(true);
        const firstUserId = created.user!.id;

        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);
        // If the controller hits the creation path, this is a bug — assert
        // we do NOT call createUserFromOIDC again for an already-linked sub.
        const createSpy = vi.spyOn(oidc(), 'createUserFromOIDC');

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.cookies).toHaveLength(1);
        expect(captured.redirectUrl).toBe(TEST_ORIGIN + '/');
        expect(createSpy).not.toHaveBeenCalled();
        // The same user row is reused.
        const reloaded = await oidc().findUserByProviderSub('custom', sub);
        expect(reloaded?.id).toBe(firstUserId);
    });

    it('redirects with auth_error when the user is suspended', async () => {
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `sus-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const created = await runWithContext({ req: makeReq({}) }, () =>
            oidc().createUserFromOIDC('custom', {
                sub,
                email,
                email_verified: true,
            }),
        );
        expect(created.success).toBe(true);
        // Flip the suspended bit on the existing row.
        await server.stores.user.update(created.user!.id, { suspended: 1 });

        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.redirectStatus).toBe(302);
        expect(captured.redirectUrl).toContain('auth_error=1');
        expect(captured.redirectUrl).toContain('message=account_suspended');
        // No session cookie issued for suspended accounts.
        expect(captured.cookies).toHaveLength(0);
    });

    it('redirects back to a share link after sign-in', async () => {
        const shared = '/alice/11111111-2222-3333-4444-555555555555/Report.pdf';
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: `${TEST_ORIGIN}/?shared=${encodeURIComponent(shared)}`,
        });
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `share-${Math.random().toString(36).slice(2, 8)}@test.local`;
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.redirectStatus).toBe(302);
        const url = new URL(captured.redirectUrl ?? '');
        expect(url.origin + url.pathname).toBe(`${TEST_ORIGIN}/`);
        expect(url.searchParams.getAll('shared')).toEqual([shared]);
    });

    it('keeps a share link on the error page so a retry still lands on it', async () => {
        const shared = '/alice/11111111-2222-3333-4444-555555555555/Report.pdf';
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `sus-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const created = await runWithContext({ req: makeReq({}) }, () =>
            oidc().createUserFromOIDC('custom', {
                sub,
                email,
                email_verified: true,
            }),
        );
        await server.stores.user.update(created.user!.id, { suspended: 1 });

        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: `${TEST_ORIGIN}/?shared=${encodeURIComponent(shared)}&user_uuid=${encodeURIComponent(created.user!.uuid)}`,
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        const url = new URL(captured.redirectUrl ?? '');
        expect(url.searchParams.get('auth_error')).toBe('1');
        expect(url.searchParams.get('action')).toBe('login');
        expect(url.searchParams.getAll('shared')).toEqual([shared]);
        expect(url.searchParams.get('user_uuid')).toBe(created.user!.uuid);
    });

    it('redirects back to an /app/<name> landing after sign-in', async () => {
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: `${TEST_ORIGIN}/app/some-app`,
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub: `sub-${Math.random().toString(36).slice(2, 8)}`,
            email: `oidc-${Math.random().toString(36).slice(2, 8)}@test.local`,
            email_verified: true,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.cookies).toHaveLength(1);
        expect(captured.redirectUrl).toBe(`${TEST_ORIGIN}/app/some-app`);
    });

    it('keeps an /app/<name> landing in the error redirect (suspended user)', async () => {
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `sus-app-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const created = await runWithContext({ req: makeReq({}) }, () =>
            oidc().createUserFromOIDC('custom', {
                sub,
                email,
                email_verified: true,
            }),
        );
        expect(created.success).toBe(true);
        await server.stores.user.update(created.user!.id, { suspended: 1 });

        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: `${TEST_ORIGIN}/app/some-app`,
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.redirectStatus).toBe(302);
        const url = new URL(captured.redirectUrl ?? '');
        expect(url.pathname).toBe('/app/some-app');
        expect(url.searchParams.get('auth_error')).toBe('1');
        expect(url.searchParams.get('action')).toBe('login');
        expect(captured.cookies).toHaveLength(0);
    });

    it("attests the login in the proof when Puter's sign-in screen started the popup flow", async () => {
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `oidc-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const popupRedirect = `${TEST_ORIGIN}/action/sign-in?embedded_in_popup=true&msg_id=msg-1`;
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: popupRedirect,
            embedded_in_popup: true,
            msg_id: 'msg-1',
            startedInPuterSignIn: true,
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.redirectUrl).toContain('embedded_in_popup=true');
        expect(captured.redirectUrl).toContain('oidc_login=true');

        // The proof must bind to the account that just completed OIDC so the
        // popup can refuse a proof replayed in another signed-in browser.
        const openerState = new URL(captured.redirectUrl!).searchParams.get(
            'opener_state',
        );
        const proof = oidc().verifyPopupReturn(openerState!);
        expect(proof?.oidc_login).toBe(true);
        const user = await server.stores.user.getByEmail(email);
        expect(user?.uuid).toBeTruthy();
        expect(proof?.user_uuid).toBe(user!.uuid);

        // Session cookie plus the proof's binding companion.
        expect(captured.cookies).toHaveLength(2);
        const binding = captured.cookies.find(
            (c) => c.name === 'puter_oidc_popup_return',
        );
        expect(binding?.value).toBeTruthy();
        expect(proof?.nonce).toBe(binding!.value);
        expect(proof?.action).toBe('sign-in');
    });

    it('leaves the login unattested when the popup flow was started off Puter', async () => {
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `oidc-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: `${TEST_ORIGIN}/action/sign-in?embedded_in_popup=true&msg_id=msg-2`,
            embedded_in_popup: true,
            msg_id: 'msg-2',
            opener_origin: 'https://opener.test',
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        const proof = oidc().verifyPopupReturn(
            new URL(captured.redirectUrl!).searchParams.get('opener_state')!,
        );
        // The popup shows the account picker, which names the site.
        expect(proof?.oidc_login).toBe(false);
        expect(proof?.opener_origin).toBe('https://opener.test');
    });

    it('uses popup-style error URL (msg_id + opener_origin) when the popup-state user is suspended', async () => {
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `pop-sus-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const created = await runWithContext({ req: makeReq({}) }, () =>
            oidc().createUserFromOIDC('custom', {
                sub,
                email,
                email_verified: true,
            }),
        );
        expect(created.success).toBe(true);
        await server.stores.user.update(created.user!.id, { suspended: 1 });

        // State carrying popup metadata so the error-redirect builder
        // takes the popup branch with opener_origin appended.
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: `${TEST_ORIGIN}/action/sign-in?embedded_in_popup=true&msg_id=msg-99`,
            embedded_in_popup: true,
            msg_id: 'msg-99',
            opener_origin: 'http://opener.test',
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.redirectStatus).toBe(302);
        expect(captured.redirectUrl).toContain('embedded_in_popup=true');
        expect(captured.redirectUrl).toContain('msg_id=msg-99');
        expect(captured.redirectUrl).toContain('auth_error=1');
        expect(captured.redirectUrl).toContain('message=account_suspended');
        expect(captured.redirectUrl).toContain(
            `opener_origin=${encodeURIComponent('http://opener.test')}`,
        );

        // The error leg must stamp the action its own redirect names.
        const url = new URL(captured.redirectUrl!);
        const proof = oidc().verifyPopupReturn(
            url.searchParams.get('opener_state')!,
        );
        expect(proof?.oidc_login).toBe(false);
        expect(proof?.action).toBe(url.searchParams.get('action'));
    });

    it('links an OIDC identity to an existing CONFIRMED password account via email match', async () => {
        // Seed a password account whose email is already confirmed —
        // this is the only branch where the controller links an OIDC
        // identity to a pre-existing user it didn't create itself.
        const email = `confirmed-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const existing = await server.stores.user.create({
            username: `confirmed-${Math.random().toString(36).slice(2, 8)}`,
            uuid: uuidv4(),
            password: 'hashed',
            email,
            free_storage: 100 * 1024 * 1024,
        });
        await server.stores.user.update(existing.id, {
            email_confirmed: 1,
            requires_email_confirmation: 0,
        });

        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        // Session cookie issued and the OIDC identity now points at the
        // pre-existing password account (same id).
        expect(captured.cookies).toHaveLength(1);
        const linked = await oidc().findUserByProviderSub('custom', sub);
        expect(linked?.id).toBe(existing.id);
    });

    it('refuses to link to an existing account with an unconfirmed email', async () => {
        // Seed an existing UNCONFIRMED user with the OIDC-claimed email.
        const email = `pending-${Math.random().toString(36).slice(2, 8)}@test.local`;
        await server.stores.user.create({
            username: `pending-${Math.random().toString(36).slice(2, 8)}`,
            uuid: uuidv4(),
            password: 'hashed',
            email,
            free_storage: 100 * 1024 * 1024,
            requires_email_confirmation: true,
        });

        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: 'http://test.local/',
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub: `sub-${Math.random().toString(36).slice(2, 8)}`,
            email,
            email_verified: true,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );

        expect(captured.redirectStatus).toBe(302);
        expect(captured.redirectUrl).toContain('auth_error=1');
    });

    /** A team seat holding `email` unconfirmed, as provisioning leaves it. */
    const seatHolding = async (email: string) => {
        const tag = Math.random().toString(36).slice(2, 8);
        const owner = await server.stores.user.create({
            username: `owner-${tag}`,
            uuid: uuidv4(),
            password: 'hashed',
            email: `owner-${tag}@test.local`,
            free_storage: 100 * 1024 * 1024,
        });
        const seat = await server.stores.user.create({
            username: `seat-${tag}`,
            uuid: uuidv4(),
            password: null,
            email,
            free_storage: 100 * 1024 * 1024,
        });
        installSeatStub(server as never, [seat.id]);
        // Provisioning issues a temporary password once the seat exists.
        await server.stores.user.update(seat.id, { password: 'hashed' });
        return seat;
    };

    const callbackWith = async (
        sub: string,
        claims: Record<string, unknown>,
    ) => {
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: 'http://test.local/',
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            ...claims,
        } as never);
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        return captured;
    };

    it("signs up a provider-verified inbox a seat holds unconfirmed, taking the seat's address", async () => {
        const email = `seat-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const seat = await seatHolding(email);
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;

        const captured = await callbackWith(sub, {
            email,
            email_verified: true,
        });

        expect(captured.cookies).toHaveLength(1);
        const created = await oidc().findUserByProviderSub('custom', sub);
        expect(created?.id).not.toBe(seat.id);
        expect(created?.email).toBe(email);
        const after = await server.stores.user.getById(seat.id, {
            force: true,
        });
        expect(after?.email ?? null).toBeNull();
    });

    it('leaves the seat its address when the provider did not verify the email', async () => {
        const email = `seat-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const seat = await seatHolding(email);

        const captured = await callbackWith(
            `sub-${Math.random().toString(36).slice(2, 8)}`,
            { email },
        );

        expect(captured.redirectUrl).toContain('auth_error=1');
        const after = await server.stores.user.getById(seat.id, {
            force: true,
        });
        expect(after?.email).toBe(email);
    });
});

// -- Browser binding / login-CSRF --------------------------------------

describe('OIDCController signup veto (abuse harness)', () => {
    const vetoWithTrail = (email: string, trailId: string) => {
        signupValidateOverride = (data) => {
            if (data.email !== email) return;
            data.allow = false;
            data.trail_id = trailId;
        };
    };

    const stubIdp = (sub: string, email: string) => {
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);
    };

    it('createUserFromOIDC returns signup_blocked and the trail id as requestCode', async () => {
        const email = `veto-${Math.random().toString(36).slice(2, 8)}@test.local`;
        vetoWithTrail(email, 'trail-svc-1');

        const created = await runWithContext({ req: makeReq({}) }, () =>
            oidc().createUserFromOIDC('custom', {
                sub: `sub-${Math.random().toString(36).slice(2, 8)}`,
                email,
                email_verified: true,
            }),
        );
        expect(created.success).toBe(false);
        expect(created.code).toBe('signup_blocked');
        expect(created.requestCode).toBe('trail-svc-1');
    });

    it('login callback redirects with signup_blocked + request_code when first sign-in is vetoed', async () => {
        const email = `veto-${Math.random().toString(36).slice(2, 8)}@test.local`;
        vetoWithTrail(email, 'trail-login-1');
        stubIdp(`sub-${Math.random().toString(36).slice(2, 8)}`, email);

        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
        });
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );

        expect(captured.redirectStatus).toBe(302);
        expect(captured.redirectUrl).toContain('auth_error=1');
        expect(captured.redirectUrl).toContain('/action/login?');
        expect(captured.redirectUrl).toContain('message=signup_blocked');
        expect(captured.redirectUrl).toContain('request_code=trail-login-1');
        expect(captured.cookies).toHaveLength(0);
    });

    it('signup callback redirects with signup_blocked + request_code when vetoed', async () => {
        const email = `veto-${Math.random().toString(36).slice(2, 8)}@test.local`;
        vetoWithTrail(email, 'trail-signup-1');
        stubIdp(`sub-${Math.random().toString(36).slice(2, 8)}`, email);

        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
        });
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/signup',
            makeReq({ query: { code: 'c', state } }),
            res,
        );

        expect(captured.redirectStatus).toBe(302);
        expect(captured.redirectUrl).toContain('auth_error=1');
        expect(captured.redirectUrl).toContain('/action/signup?');
        expect(captured.redirectUrl).toContain('message=signup_blocked');
        expect(captured.redirectUrl).toContain('request_code=trail-signup-1');
        expect(captured.cookies).toHaveLength(0);
    });

    it('a veto with no trail id still redirects with signup_blocked and no request_code', async () => {
        const email = `veto-${Math.random().toString(36).slice(2, 8)}@test.local`;
        signupValidateOverride = (data) => {
            if (data.email !== email) return;
            data.allow = false;
        };
        stubIdp(`sub-${Math.random().toString(36).slice(2, 8)}`, email);

        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
        });
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/signup',
            makeReq({ query: { code: 'c', state } }),
            res,
        );

        expect(captured.redirectUrl).toContain('message=signup_blocked');
        expect(captured.redirectUrl).not.toContain('request_code');
    });

    it('keeps a veto legible when the listener stamps its own code', async () => {
        const email = `veto-${Math.random().toString(36).slice(2, 8)}@test.local`;
        signupValidateOverride = (data) => {
            if (data.email !== email) return;
            data.allow = false;
            data.code = 'email_reputation_too_low';
            data.trail_id = 'trail-custom-code';
        };
        stubIdp(`sub-${Math.random().toString(36).slice(2, 8)}`, email);

        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
        });
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/signup',
            makeReq({ query: { code: 'c', state } }),
            res,
        );

        // A listener code isn't one of the display codes, but the failure
        // is still a blocked signup — collapsing it to `unauthorized`
        // would tell the user sign-in broke and bury the Request Code
        // support needs.
        expect(captured.redirectUrl).toContain('message=signup_blocked');
        expect(captured.redirectUrl).not.toContain('message=unauthorized');
        expect(captured.redirectUrl).toContain(
            'request_code=trail-custom-code',
        );
    });
});

describe('OIDCController sign-in validate', () => {
    const stubIdp = (sub: string, email: string) => {
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);
    };

    const onValidate = (listener: (data: Record<string, unknown>) => void) => {
        const handler = async (_key: string, data: unknown) =>
            listener(data as Record<string, unknown>);
        server.clients.event.on('puter.signin.validate', handler);
        return () => server.clients.event.off('puter.signin.validate', handler);
    };

    it('a refused sign-in redirects with signin_blocked and the request code, minting nothing', async () => {
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `oidc-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const created = await runWithContext({ req: makeReq({}) }, () =>
            oidc().createUserFromOIDC('custom', {
                sub,
                email,
                email_verified: true,
            }),
        );
        const user = created.user!;
        stubIdp(sub, email);
        const seen: Array<Record<string, unknown>> = [];
        const stop = onValidate((data) => {
            if ((data.user as { uuid?: string }).uuid !== user.uuid) return;
            seen.push({ ...data });
            data.allow = false;
            data.trail_id = 'trail-oidc-1';
        });
        try {
            const state = oidc().signState({
                provider: 'custom',
                redirect_uri: TEST_ORIGIN + '/',
            });
            const { res, captured } = makeRes();
            await callRoute(
                'get',
                '/auth/oidc/callback/login',
                makeReq({ query: { code: 'c', state } }),
                res,
            );
            expect(seen).toHaveLength(1);
            expect(seen[0]).toMatchObject({
                method: 'oidc',
                data: {},
                account: { oidc_linked: true },
            });
            expect(captured.redirectStatus).toBe(302);
            expect(captured.redirectUrl).toContain('/action/login?');
            expect(captured.redirectUrl).toContain('message=signin_blocked');
            expect(captured.redirectUrl).toContain('request_code=trail-oidc-1');
            expect(captured.cookies).toHaveLength(0);
            expect(captured.deviceCookie).toBeUndefined();
        } finally {
            stop();
        }
    });

    it('a sign-in that has to be made again redirects back to its page with no session', async () => {
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `oidc-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const created = await runWithContext({ req: makeReq({}) }, () =>
            oidc().createUserFromOIDC('custom', {
                sub,
                email,
                email_verified: true,
            }),
        );
        const user = created.user!;
        await server.stores.user.update(user.id, {
            phone: '+14155550123',
            requires_phone_verification: 1,
        });
        stubIdp(sub, email);
        // The proof on file is given while this sign-in opens its session.
        const create = server.services.auth.createSessionToken.bind(
            server.services.auth,
        );
        vi.spyOn(
            server.services.auth,
            'createSessionToken',
        ).mockImplementationOnce(async (...args) => {
            await server.stores.user.update(user.id, {
                requires_phone_verification: 0,
            });
            return create(...(args as Parameters<typeof create>));
        });
        const sessions = async () =>
            ((await server.stores.session.getByUserId(user.id)) as unknown[])
                .length;
        const before = await sessions();
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
        });
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.redirectStatus).toBe(302);
        expect(
            new URL(String(captured.redirectUrl), TEST_ORIGIN).pathname,
        ).toBe('/action/login');
        expect(captured.redirectUrl).toContain('message=unauthorized');
        expect(captured.cookies).toHaveLength(0);
        expect(await sessions()).toBe(before);
    });

    it('never asks puter.signin.attempt listeners', async () => {
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `oidc-${Math.random().toString(36).slice(2, 8)}@test.local`;
        await runWithContext({ req: makeReq({}) }, () =>
            oidc().createUserFromOIDC('custom', {
                sub,
                email,
                email_verified: true,
            }),
        );
        stubIdp(sub, email);
        let attempts = 0;
        const refuse = async (_key: string, data: unknown) => {
            attempts++;
            (data as { allow: boolean }).allow = false;
        };
        server.clients.event.on('puter.signin.attempt', refuse);
        try {
            const state = oidc().signState({
                provider: 'custom',
                redirect_uri: TEST_ORIGIN + '/',
            });
            const { res, captured } = makeRes();
            await callRoute(
                'get',
                '/auth/oidc/callback/login',
                makeReq({ query: { code: 'c', state } }),
                res,
            );
            expect(attempts).toBe(0);
            expect(captured.cookies).toHaveLength(1);
        } finally {
            server.clients.event.off('puter.signin.attempt', refuse);
        }
    });

    it('is not asked about the sign-in that creates the account', async () => {
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `oidc-${Math.random().toString(36).slice(2, 8)}@test.local`;
        stubIdp(sub, email);
        const seen: unknown[] = [];
        const stop = onValidate((data) => {
            if ((data.user as { email?: string }).email === email)
                seen.push(data);
        });
        try {
            const state = oidc().signState({
                provider: 'custom',
                redirect_uri: TEST_ORIGIN + '/',
            });
            const { res, captured } = makeRes();
            await callRoute(
                'get',
                '/auth/oidc/callback/signup',
                makeReq({ query: { code: 'c', state } }),
                res,
            );
            expect(captured.cookies).toHaveLength(1);
            expect(seen).toHaveLength(0);
        } finally {
            stop();
        }
    });
});

describe('OIDCController browser binding', () => {
    const NONCE_COOKIE = 'puter_oidc_nonce';

    const stubIdP = (sub: string, email: string) => {
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);
    };

    it('/start sets an HttpOnly nonce cookie matching the nonce embedded in state', async () => {
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/:provider/start',
            makeReq({ params: { provider: 'custom' } }),
            res,
        );

        const nonceCookie = captured.cookies.find(
            (c) => c.name === NONCE_COOKIE,
        );
        expect(nonceCookie).toBeTruthy();
        expect(nonceCookie?.value).toBeTruthy();
        expect((nonceCookie?.opts as { httpOnly?: boolean })?.httpOnly).toBe(
            true,
        );

        // The cookie value must equal the nonce baked into the signed state.
        const state = new URL(captured.redirectUrl ?? '').searchParams.get(
            'state',
        );
        const decoded = oidc().verifyState(state!);
        expect(decoded?.nonce).toBe(nonceCookie?.value);
    });

    it('completes login when the nonce cookie matches the state nonce', async () => {
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `bind-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const nonce = 'browser-nonce-match';
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
            nonce,
        });
        stubIdP(sub, email);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({
                query: { code: 'c', state },
                cookies: { [NONCE_COOKIE]: nonce },
            }),
            res,
        );

        // Session cookie issued; single-use nonce cookie cleared.
        expect(captured.cookies).toHaveLength(1);
        expect(captured.redirectUrl).toBe(TEST_ORIGIN + '/');
        expect(
            captured.clearedCookies.some((c) => c.name === NONCE_COOKIE),
        ).toBe(true);
    });

    it('rejects login (no session cookie) when the nonce cookie is absent — the login-CSRF case', async () => {
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
            nonce: 'attacker-flow-nonce',
        });
        // If enforcement were missing, this would resolve a user and set a
        // session cookie for the victim's browser. It must not get that far.
        const exchangeSpy = vi.spyOn(oidc(), 'exchangeCodeForTokens');

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            // Victim's browser has no nonce cookie for the attacker's flow.
            makeReq({ query: { code: 'c', state }, cookies: {} }),
            res,
        );

        expect(captured.redirectStatus).toBe(302);
        expect(captured.redirectUrl).toContain('auth_error=1');
        expect(captured.cookies).toHaveLength(0);
        // We bail before ever exchanging the code.
        expect(exchangeSpy).not.toHaveBeenCalled();
    });

    it('rejects login when the nonce cookie does not match the state nonce', async () => {
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
            nonce: 'expected-nonce',
        });
        const exchangeSpy = vi.spyOn(oidc(), 'exchangeCodeForTokens');

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({
                query: { code: 'c', state },
                cookies: { [NONCE_COOKIE]: 'a-different-nonce' },
            }),
            res,
        );

        expect(captured.redirectUrl).toContain('auth_error=1');
        expect(captured.cookies).toHaveLength(0);
        expect(exchangeSpy).not.toHaveBeenCalled();
    });

    it("doesn't return a sign-in that fails the browser check to the state's popup", async () => {
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: `${TEST_ORIGIN}/action/sign-in?embedded_in_popup=true&msg_id=msg-other`,
            embedded_in_popup: true,
            msg_id: 'msg-other',
            opener_origin: 'http://opener.test',
            nonce: 'expected-nonce',
        });

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state }, cookies: {} }),
            res,
        );

        const url = new URL(captured.redirectUrl ?? '');
        expect(url.pathname).toBe('/action/login');
        expect(url.searchParams.has('msg_id')).toBe(false);
        expect(url.searchParams.has('opener_state')).toBe(false);
    });

    it('rejects the revalidate callback (400) when the nonce cookie is missing', async () => {
        const state = oidc().signState({
            provider: 'custom',
            flow: 'revalidate',
            user_uuid: uuidv4(),
            nonce: 'reval-nonce',
        });
        const exchangeSpy = vi.spyOn(oidc(), 'exchangeCodeForTokens');

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/revalidate',
            makeReq({ query: { code: 'c', state }, cookies: {} }),
            res,
        );

        expect(captured.statusCode).toBe(400);
        expect(exchangeSpy).not.toHaveBeenCalled();
    });

    it('lets legacy nonce-less state through (deploy grace) without touching the nonce cookie', async () => {
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `legacy-${Math.random().toString(36).slice(2, 8)}@test.local`;
        // No `nonce` field — mimics a state signed before this shipped.
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
        });
        stubIdP(sub, email);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/login',
            makeReq({ query: { code: 'c', state }, cookies: {} }),
            res,
        );

        // Proceeds as before; no nonce cookie is cleared for legacy states.
        expect(captured.cookies).toHaveLength(1);
        expect(captured.redirectUrl).toBe(TEST_ORIGIN + '/');
        expect(
            captured.clearedCookies.some((c) => c.name === NONCE_COOKIE),
        ).toBe(false);
    });
});

// ── /auth/oidc/callback/signup ──────────────────────────────────────

describe('OIDCController signup callback', () => {
    it('redirects to action=signup with auth_error on invalid state', async () => {
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/signup',
            makeReq({ query: { code: 'c', state: 'not-a-token' } }),
            res,
        );
        expect(captured.redirectStatus).toBe(302);
        expect(captured.redirectUrl).toContain('auth_error=1');
        expect(captured.redirectUrl).toContain('/action/signup?');
    });

    it('creates a fresh user on first signup', async () => {
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
        });
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `signup-${Math.random().toString(36).slice(2, 8)}@test.local`;
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/signup',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.cookies).toHaveLength(1);
        expect(captured.redirectUrl).toBe(TEST_ORIGIN + '/');
    });

    it('signs in to an already-linked account on signup, returning as a login would', async () => {
        // Seed an account linked on (provider, sub) so the signup callback
        // resolves to `linked-sub` rather than creating a new user.
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `existing-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const created = await runWithContext({ req: makeReq({}) }, () =>
            oidc().createUserFromOIDC('custom', {
                sub,
                email,
                email_verified: true,
            }),
        );
        expect(created.success).toBe(true);

        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/signup',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.cookies).toHaveLength(1);
        expect(captured.redirectUrl).toBe(TEST_ORIGIN + '/');
    });

    it('redirects to action=signup with auth_error when user resolution fails (unconfirmed email)', async () => {
        // Seed an UNCONFIRMED password account so the email-match path
        // in #resolveOrCreateOIDCUser refuses to link.
        const email = `pending-${Math.random().toString(36).slice(2, 8)}@test.local`;
        await server.stores.user.create({
            username: `pending-${Math.random().toString(36).slice(2, 8)}`,
            uuid: uuidv4(),
            password: 'hashed',
            email,
            free_storage: 100 * 1024 * 1024,
            requires_email_confirmation: true,
        });

        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub: `sub-${Math.random().toString(36).slice(2, 8)}`,
            email,
            email_verified: true,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/signup',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.redirectStatus).toBe(302);
        expect(captured.redirectUrl).toContain('/action/signup?');
        expect(captured.redirectUrl).toContain('auth_error=1');
        expect(captured.cookies).toHaveLength(0);
    });

    it('redirects suspended users to action=signup with message=account_suspended', async () => {
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `sus-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const created = await runWithContext({ req: makeReq({}) }, () =>
            oidc().createUserFromOIDC('custom', {
                sub,
                email,
                email_verified: true,
            }),
        );
        expect(created.success).toBe(true);
        await server.stores.user.update(created.user!.id, { suspended: 1 });

        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/signup',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.redirectStatus).toBe(302);
        expect(captured.redirectUrl).toContain('/action/signup?');
        expect(captured.redirectUrl).toContain('message=account_suspended');
        expect(captured.cookies).toHaveLength(0);
    });
});

// ── /auth/oidc/callback/revalidate ──────────────────────────────────

describe('OIDCController revalidate callback', () => {
    it('returns 400 on invalid state', async () => {
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/revalidate',
            makeReq({ query: { code: 'c', state: 'not-a-token' } }),
            res,
        );
        expect(captured.statusCode).toBe(400);
    });

    it('returns 400 when the state has the wrong flow', async () => {
        // verifyState succeeds, but state.flow !== 'revalidate'.
        const state = oidc().signState({
            provider: 'custom',
            flow: 'login',
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub: 'whatever',
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/revalidate',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.statusCode).toBe(400);
    });

    it('returns 400 when no account exists for the OIDC sub', async () => {
        const state = oidc().signState({
            provider: 'custom',
            flow: 'revalidate',
            user_uuid: uuidv4(),
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub: `unlinked-${Math.random().toString(36).slice(2, 8)}`,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/revalidate',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.statusCode).toBe(400);
    });

    it('returns 400 when code or state is missing on the revalidate callback', async () => {
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/revalidate',
            makeReq({ query: {} }),
            res,
        );
        // processCallback returns `error: 'Missing code or state.'`,
        // which the revalidate handler renders as a 400 text response.
        expect(captured.statusCode).toBe(400);
        expect(String(captured.body)).toContain('Missing');
    });

    it('returns 400 when the userinfo request cannot reach the provider', async () => {
        const state = oidc().signState({
            provider: 'custom',
            flow: 'revalidate',
            user_uuid: uuidv4(),
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockRejectedValue(
            new TypeError('fetch failed'),
        );

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/revalidate',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.statusCode).toBe(400);
        expect(String(captured.body)).toContain('Please try again');
    });

    it('returns 403 when the OIDC sub resolves to a different account than the session', async () => {
        // The linked account exists, but state.user_uuid points at someone else.
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `reval-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const created = await runWithContext({ req: makeReq({}) }, () =>
            oidc().createUserFromOIDC('custom', {
                sub,
                email,
                email_verified: true,
            }),
        );
        expect(created.success).toBe(true);

        const state = oidc().signState({
            provider: 'custom',
            flow: 'revalidate',
            // Mismatched uuid — caller is trying to revalidate someone
            // else's session with this OIDC identity.
            user_uuid: uuidv4(),
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/revalidate',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.statusCode).toBe(403);
    });

    it('happy path: sets the revalidation cookie and redirects to redirect-done', async () => {
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `reval-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const created = await runWithContext({ req: makeReq({}) }, () =>
            oidc().createUserFromOIDC('custom', {
                sub,
                email,
                email_verified: true,
            }),
        );
        expect(created.success).toBe(true);
        const userUuid = created.user!.uuid;

        const state = oidc().signState({
            provider: 'custom',
            flow: 'revalidate',
            user_uuid: userUuid,
            redirect_uri: `${TEST_ORIGIN}/auth/revalidate-done`,
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/revalidate',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        expect(captured.redirectStatus).toBe(302);
        expect(captured.redirectUrl).toBe(
            `${TEST_ORIGIN}/auth/revalidate-done`,
        );
        // puter_revalidation cookie is set with httpOnly + 5 min max age.
        expect(captured.cookies).toHaveLength(1);
        expect(captured.cookies[0]?.name).toBe('puter_revalidation');
        expect(captured.cookies[0]?.value).toBeTruthy();
        const opts = captured.cookies[0]?.opts as {
            httpOnly: boolean;
            maxAge: number;
            path: string;
        };
        expect(opts.httpOnly).toBe(true);
        expect(opts.maxAge).toBe(300 * 1000);
        expect(opts.path).toBe('/');
    });

    it('falls back to /auth/revalidate-done when state.redirect_uri is cross-origin', async () => {
        const sub = `sub-${Math.random().toString(36).slice(2, 8)}`;
        const email = `reval-${Math.random().toString(36).slice(2, 8)}@test.local`;
        const created = await runWithContext({ req: makeReq({}) }, () =>
            oidc().createUserFromOIDC('custom', {
                sub,
                email,
                email_verified: true,
            }),
        );
        expect(created.success).toBe(true);
        const userUuid = created.user!.uuid;

        const state = oidc().signState({
            provider: 'custom',
            flow: 'revalidate',
            user_uuid: userUuid,
            // Attacker-controlled host.
            redirect_uri: 'https://evil.test/take-the-cookie',
        });
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
        } as never);

        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/revalidate',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        // Same-origin clamp falls back to the canonical landing page.
        expect(captured.redirectUrl).toBe(
            `${TEST_ORIGIN}/auth/revalidate-done`,
        );
    });
});

// ── GET /auth/revalidate-done ───────────────────────────────────────

describe('OIDCController GET /auth/revalidate-done', () => {
    it('renders the postMessage HTML body with the configured origin', async () => {
        const { res, captured } = makeRes();
        await callRoute('get', '/auth/revalidate-done', makeReq({}), res);
        expect(captured.contentType).toContain('text/html');
        const body = String(captured.body);
        expect(body).toContain('puter-revalidate-done');
        // The configured origin is JSON-stringified into the inline script.
        expect(body).toContain(JSON.stringify(TEST_ORIGIN));
    });
});

// ── POST /auth/oidc/verify-popup-return ─────────────────────────────

/**
 * The proof exists because the popup return leg states two things the popup
 * cannot check — the opener's origin and that a login completed — and a URL
 * built from a verified `state` is byte-identical to one anybody can type. The
 * opener's origin picks the app a token is minted for, so it has to be attested
 * rather than read.
 */
describe('OIDCController POST /auth/oidc/verify-popup-return', () => {
    const NONCE = 'binding-nonce';

    const mint = (payload: Record<string, unknown>) =>
        server.services.oidc.signPopupReturn({
            nonce: NONCE,
            action: 'sign-in',
            ...payload,
        });

    const redeemWith = (openerState: unknown, nonce: string | null = NONCE) =>
        makeReq({
            body: { opener_state: openerState },
            cookies: nonce === null ? {} : { puter_oidc_popup_return: nonce },
        });

    const redeem = async (openerState: unknown) => {
        const { res, captured } = makeRes();
        await callRoute(
            'post',
            '/auth/oidc/verify-popup-return',
            redeemWith(openerState),
            res,
        );
        return captured;
    };

    it('hands back what a genuine proof attests', async () => {
        const proof = mint({
            opener_origin: 'https://opener.test',
            msg_id: '77',
            oidc_login: true,
        });
        const captured = await redeem(proof);
        expect(captured.body).toEqual({
            opener_origin: 'https://opener.test',
            msg_id: '77',
            action: 'sign-in',
            oidc_login: true,
            user_uuid: null,
        });
    });

    it('hands back the account a proof is bound to', async () => {
        // The popup compares this against its current user to reject a proof
        // replayed from another account's login.
        const proof = mint({
            opener_origin: 'https://opener.test',
            msg_id: '77',
            oidc_login: true,
            user_uuid: 'user-A',
        });
        const captured = await redeem(proof);
        expect(captured.body).toMatchObject({ user_uuid: 'user-A' });
    });

    it('rejects a proof signed with someone else’s key', async () => {
        const forged = jwt.sign(
            {
                opener_origin: 'https://console.puter.com',
                oidc_login: true,
                purpose: 'popup-return',
                nonce: NONCE,
            },
            'not-the-server-secret',
            { keyid: 'v2' },
        );
        await expect(
            callRoute(
                'post',
                '/auth/oidc/verify-popup-return',
                redeemWith(forged),
                makeRes().res,
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('rejects an expired proof', async () => {
        // Comfortably past `TokenService`'s 30s clock tolerance — the proof is
        // redeemed on the very next request, so a stale one is never genuine.
        const stale = server.services.token.sign(
            'oidc-state',
            {
                opener_origin: 'https://opener.test',
                oidc_login: true,
                purpose: 'popup-return',
                nonce: NONCE,
            },
            { expiresIn: -600 },
        );
        await expect(
            callRoute(
                'post',
                '/auth/oidc/verify-popup-return',
                redeemWith(stale),
                makeRes().res,
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('rejects a missing or non-string proof', async () => {
        for (const bad of [undefined, null, '', 42, {}]) {
            await expect(
                callRoute(
                    'post',
                    '/auth/oidc/verify-popup-return',
                    redeemWith(bad),
                    makeRes().res,
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        }
    });

    it('reports oidc_login false when the proof does not claim a login', async () => {
        // The error leg mints one of these: a real return, but nothing was
        // signed in on it, so it must not suppress the account picker.
        const proof = mint({
            opener_origin: 'https://opener.test',
            msg_id: '77',
            oidc_login: false,
        });
        expect((await redeem(proof)).body).toMatchObject({ oidc_login: false });
    });

    it('rejects an authorization state presented as a proof', async () => {
        const state = server.services.oidc.signState({
            provider: 'google',
            redirect_uri: 'https://puter.test/action/sign-in',
            embedded_in_popup: true,
            msg_id: '77',
            opener_origin: 'https://opener.test',
            nonce: NONCE,
        });
        await expect(
            callRoute(
                'post',
                '/auth/oidc/verify-popup-return',
                redeemWith(state),
                makeRes().res,
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('rejects a proof redeemed without its binding cookie', async () => {
        const proof = mint({
            opener_origin: 'https://opener.test',
            msg_id: '77',
            oidc_login: true,
        });
        for (const cookie of [null, 'a-different-nonce']) {
            await expect(
                callRoute(
                    'post',
                    '/auth/oidc/verify-popup-return',
                    redeemWith(proof, cookie),
                    makeRes().res,
                ),
            ).rejects.toMatchObject({ statusCode: 400 });
        }
    });

    it('clears the binding cookie so a proof redeems once', async () => {
        const proof = mint({
            opener_origin: 'https://opener.test',
            msg_id: '77',
            oidc_login: true,
        });
        const { res, captured } = makeRes();
        await callRoute(
            'post',
            '/auth/oidc/verify-popup-return',
            redeemWith(proof),
            res,
        );
        expect(captured.clearedCookies).toContainEqual(
            expect.objectContaining({ name: 'puter_oidc_popup_return' }),
        );
    });

    it('leaves the binding cookie in place when redemption fails', async () => {
        // A junk POST must not consume a cookie an in-flight return needs.
        const { res, captured } = makeRes();
        await expect(
            callRoute(
                'post',
                '/auth/oidc/verify-popup-return',
                redeemWith('not.a.proof'),
                res,
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(captured.clearedCookies).toEqual([]);
    });
});

// ── rate-limit scopes ───────────────────────────────────────────────

describe('OIDCController rate limits', () => {
    const rateLimitOf = (method: string, path: string) => {
        const route = router.routes.find(
            (r) => r.method === method && r.path === path,
        );
        if (!route) throw new Error(`No ${method.toUpperCase()} ${path} route`);
        return route.options.rateLimit as { scope: string; limit: number };
    };

    it('keeps the revalidate landing page off the identity-provider bucket', () => {
        // `/auth/revalidate-done` serves a constant HTML page; the start and
        // callback routes exchange codes with an identity provider. Sharing
        // a scope made the cheap page inherit the flow routes' tight ceiling,
        // which one shared address can exhaust on its own.
        const done = rateLimitOf('get', '/auth/revalidate-done');
        const start = rateLimitOf('get', '/auth/oidc/:provider/start');
        expect(done.scope).not.toBe(start.scope);
        expect(done.scope).toBe('oidc-revalidate-done');
        expect(done.limit).toBeGreaterThan(start.limit);
    });

    it('sizes the public provider list for a shared address, not a fleet', () => {
        // Unauthenticated and keyed on IP, so the bucket covers every client
        // behind one NAT or campus, not one browser. It is still login
        // surface, so it stays bounded well below the ceilings given to
        // static reads like icons or version info.
        expect(rateLimitOf('get', '/auth/oidc/providers').limit).toBe(1_200);
    });
});

// -- Signup bonus codes ----------------------------------------------

describe('OIDC signup bonus codes', () => {
    const rand = () => Math.random().toString(36).slice(2, 8);

    const startState = async (query: Record<string, unknown>) => {
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/:provider/start',
            makeReq({ params: { provider: 'custom' }, query }),
            res,
        );
        const state = new URL(captured.redirectUrl ?? '').searchParams.get(
            'state',
        );
        return oidc().verifyState(state!) as Record<string, unknown>;
    };

    const stubIdp = (sub: string, email: string) => {
        vi.spyOn(oidc(), 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access',
            id_token: 'id',
        } as never);
        vi.spyOn(oidc(), 'getUserInfo').mockResolvedValue({
            sub,
            email,
            email_verified: true,
        } as never);
    };

    const openCheck = (data: Record<string, unknown>) => {
        data.valid = true;
        data.display = { title: 'T', description: 'D' };
    };

    const signupCallback = async (bonusCode: string) => {
        const state = oidc().signState({
            provider: 'custom',
            redirect_uri: TEST_ORIGIN + '/',
            bonus_code: bonusCode,
        });
        const { res, captured } = makeRes();
        await callRoute(
            'get',
            '/auth/oidc/callback/signup',
            makeReq({ query: { code: 'c', state } }),
            res,
        );
        return captured;
    };

    it('carries a canonical code in the signed state', async () => {
        const decoded = await startState({
            flow: 'signup',
            bonusCode: 'Startup3M-ABCD1234',
        });
        expect(decoded.bonus_code).toBe('startup3mabcd1234');
    });

    it('drops a malformed code at start', async () => {
        const decoded = await startState({ flow: 'signup', bonusCode: 'a:b' });
        expect(decoded).not.toHaveProperty('bonus_code');
    });

    it('creates the account with the requirements an accepted code raises', async () => {
        const email = `bonus-${rand()}@test.local`;
        stubIdp(`sub-${rand()}`, email);
        bonusCheckOverride = openCheck;
        let seen: Record<string, unknown> | null = null;
        bonusValidateOverride = (data) => {
            seen = { ...data };
            data.accepted = true;
            data.requires_phone_verification = true;
        };

        const captured = await signupCallback('startup3mabcd1234');

        expect(captured.cookies).toHaveLength(1);
        expect(seen).toMatchObject({
            code: 'startup3mabcd1234',
            source: 'oidc',
            email,
        });
        const user = await server.stores.user.findEmailOwner(email, {
            force: true,
        });
        expect(Boolean(user!.requires_phone_verification)).toBe(true);
        const deadline = Date.now() + 2000;
        let success: Record<string, unknown> | undefined;
        while (!success && Date.now() < deadline) {
            success = heardSignupSuccess.find((e) => e.email === email);
            if (!success) await new Promise((r) => setTimeout(r, 10));
        }
        expect(success?.bonus_code).toBe('startup3mabcd1234');
    });

    it('refuses a dead code before the validate hook runs', async () => {
        const email = `bonus-${rand()}@test.local`;
        stubIdp(`sub-${rand()}`, email);
        let validated = false;
        signupValidateOverride = (data) => {
            if (data.email === email) validated = true;
        };

        const captured = await signupCallback('startup3mabcd1234');

        expect(captured.redirectUrl).toContain('message=bonus_code_invalid');
        expect(validated).toBe(false);
    });

    it('refuses the account when nothing accepts the code, without echoing it', async () => {
        const email = `bonus-${rand()}@test.local`;
        stubIdp(`sub-${rand()}`, email);

        const captured = await signupCallback('startup3mabcd1234');

        expect(captured.redirectUrl).toContain('message=bonus_code_invalid');
        expect(captured.redirectUrl).not.toContain('bonusCode=');
        expect(captured.cookies).toHaveLength(0);
        expect(
            await server.stores.user.findEmailOwner(email, { force: true }),
        ).toBeFalsy();
    });

    it('keeps the code on the retry redirect when something else failed', async () => {
        const email = `bonus-${rand()}@test.local`;
        stubIdp(`sub-${rand()}`, email);
        bonusCheckOverride = openCheck;
        signupValidateOverride = (data) => {
            if (data.email === email) data.allow = false;
        };

        const captured = await signupCallback('startup3mabcd1234');

        expect(captured.redirectUrl).toContain('message=signup_blocked');
        expect(captured.redirectUrl).toContain('bonusCode=startup3mabcd1234');
    });
});
