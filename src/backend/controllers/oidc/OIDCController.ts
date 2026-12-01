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
import { validate as validateUuid } from 'uuid';
import type { Request, Response } from 'express';
import { HttpError } from '../../core/http/HttpError.js';
import type { PuterRouter } from '../../core/http/PuterRouter.js';
import { PuterController } from '../types.js';
import { SignInRefusedError } from '../../services/auth/SignInService.js';
import { startWebSession } from '../auth/webSession.js';
import {
    completeOidcLoginReturn,
    mintOidcPopupReturn,
    OIDC_POPUP_RETURN_COOKIE_NAME,
    type OidcLoginContinuation,
    startedInPuterSignIn,
} from '../auth/oidcLoginReturn.js';
import type { UserRow } from '../../stores/user/UserStore.js';
import { sessionCookieFlags } from '../../util/cookieFlags.js';
import { secretsEqual } from '../../util/secureCompare.js';
import { normalizeBonusCode } from '../../util/signupBonus.js';
import { parseMaskedSharePath } from '../../services/fs/sharePathMask.js';
import {
    SHARE_DEEP_LINK_ITEMS_LIMIT,
    SHARE_DEEP_LINK_PARAM,
    SHARE_RECIPIENT_PARAM,
} from '../../services/share/shareDeepLink.js';

const REVALIDATION_COOKIE_NAME = 'puter_revalidation';
const REVALIDATION_EXPIRY_SEC = 300;

// Companion cookie that binds an OIDC flow to the browser that started it.
// Expiry mirrors STATE_EXPIRY_SEC in OIDCService — the state and its
// browser-binding cookie must expire together.
const OIDC_NONCE_COOKIE_NAME = 'puter_oidc_nonce';
const OIDC_NONCE_EXPIRY_SEC = 600;

// The popup branch below hard-codes this return target.
const POPUP_RETURN_ACTION = 'sign-in';

const OIDC_ERROR_REDIRECT_MAP: Record<string, Record<string, string>> = {
    login: { account_not_found: 'signup', other: 'login' },
    signup: { account_already_exists: 'login', other: 'signup' },
};

// The `message` query param is clamped to these codes — the GUI maps them to
// display text. Free-text errors (which may describe internals or, for vetoed
// signups, the block reason) never reach the redirect URL.
const ALLOWED_ERRORS = [
    'account_suspended',
    'unauthorized',
    'signup_blocked',
    'signin_blocked',
    'bonus_code_invalid',
] as const;

/**
 * Pick the display code for a failed user resolution.
 *
 * A `code` is only ever set when the signup-validate harness vetoed the signup,
 * but the code it stamps comes from an abuse listener and is not drawn from
 * {@link ALLOWED_ERRORS} — so clamping it directly turns every vetoed OIDC
 * signup into a bare `unauthorized`, which reads as "sign-in broke" and hides
 * both the real cause and the Request Code that support looks the decision up
 * by. Anything unrecognized falls back to the veto's own category instead.
 */
function resolutionErrorCode(code: string | undefined): string {
    if (!code) return 'unauthorized';
    return (ALLOWED_ERRORS as readonly string[]).includes(code)
        ? code
        : 'signup_blocked';
}

/** What a new account created by an OIDC callback inherits from its flow. */
interface OIDCSignupOptions {
    referrer?: string | null;
    bonusCode?: string | null;
}

function signupOptionsFromState(
    stateDecoded: Record<string, unknown>,
): OIDCSignupOptions {
    return {
        referrer: (stateDecoded.referrer as string) ?? null,
        // Normalized when the state was signed; re-checked since this is the
        // value signup acts on.
        bonusCode: normalizeBonusCode(stateDecoded.bonus_code),
    };
}

// GUI pages an OIDC flow may return to: the root (where a share email lands),
// /dashboard, and direct app landings (/app/<name>, mirroring
// APP_NAME_REGEX in AppDriver). Strict whitelist — never a client-supplied URL
// (no open redirect).
function isWhitelistedReturnPath(path: string): boolean {
    return (
        path === '/' ||
        path === '/dashboard' ||
        /^\/app\/[a-zA-Z0-9_-]{1,100}$/.test(path)
    );
}

/**
 * The share items a return target's query names, or null when the query is
 * anything else at all.
 *
 * A share email lands on `/?shared=…`, and its recipient usually has to sign in
 * before they can see what was shared. An OIDC flow leaves the origin and comes
 * back to a URL this server builds, so the parameter travels through the flow
 * or the recipient returns to a bare Home with nothing to say what they were
 * sent.
 *
 * Only `shared` makes the trip, with values shaped like the masked path the
 * mail was built from — the value is user-visible text, so a hand-edited one is
 * refused rather than reflected back into the browser. The mail's one recipient
 * hint (`user_uuid`) rides along when it is a single uuid.
 */
function sharedReturnQuery(query: string): {
    paths: string[];
    recipientUuid?: string;
} | null {
    const paths: string[] = [];
    let recipientUuid: string | undefined;
    for (const [key, value] of new URLSearchParams(query)) {
        if (key === SHARE_RECIPIENT_PARAM) {
            if (recipientUuid || !validateUuid(value)) return null;
            recipientUuid = value;
            continue;
        }
        if (key !== SHARE_DEEP_LINK_PARAM) return null;
        const parsed = parseMaskedSharePath(value);
        // The segment after the uuid is the shared item itself. A mask without
        // one addresses the owner's parent directory, which is not the
        // recipient's to open.
        if (!parsed || !parsed.tail) return null;
        // Same rule the link builder follows: the first items are the ones
        // that travel, so what gets highlighted reads as the top of the list.
        if (
            paths.length < SHARE_DEEP_LINK_ITEMS_LIMIT &&
            !paths.includes(value)
        ) {
            paths.push(value);
        }
    }
    return { paths, recipientUuid };
}

/**
 * A client-supplied `return_to` reduced to what will actually be redirected to,
 * or null when it isn't a page an OIDC flow returns to.
 *
 * The path is matched as given, never parsed as a URL: a protocol-relative
 * value (`//evil.test/desktop`) has to fail the whitelist rather than smuggle
 * an origin through as a `pathname`. The query is rebuilt from the values that
 * survived, so nothing reaches the redirect verbatim.
 */
function sanitizeReturnTo(raw: string): string | null {
    const separator = raw.indexOf('?');
    const path = separator === -1 ? raw : raw.slice(0, separator);
    if (!isWhitelistedReturnPath(path)) return null;

    const shared =
        separator === -1
            ? { paths: [] }
            : sharedReturnQuery(raw.slice(separator + 1));
    if (shared === null) return null;
    // The root is only a destination when it names something: on its own it is
    // where the flow already lands.
    if (shared.paths.length === 0) return path === '/' ? null : path;

    const params = new URLSearchParams();
    for (const value of shared.paths)
        params.append(SHARE_DEEP_LINK_PARAM, value);
    if (shared.recipientUuid) {
        params.set(SHARE_RECIPIENT_PARAM, shared.recipientUuid);
    }
    return `${path}?${params.toString()}`;
}

function buildErrorRedirectUrl(
    origin: string,
    sourceFlow: string,
    errorCondition: string,
    message: string,
    stateDecoded?: Record<string, unknown>,
    requestCode?: string,
    // Omitted by callers with no state to attest.
    mintPopupReturn?: (payload: Record<string, unknown>) => string,
): string {
    const targetFlow =
        OIDC_ERROR_REDIRECT_MAP[sourceFlow]?.[errorCondition] ?? sourceFlow;
    const base = origin.replace(/\/$/, '') || '/';
    const clamped = (ALLOWED_ERRORS as readonly string[]).includes(message)
        ? message
        : 'unauthorized';

    // Land back on the whitelisted page the flow started from (e.g. an
    // /app/<name> landing) so the retry — and the eventual success — keeps
    // the user's destination. redirect_uri comes from the signed state and
    // was built server-side, but re-check the path against the whitelist.
    // A share link's items come back too: the retry happens on that page, and
    // its success reloads it, so they have to be on it to survive.
    let pagePath = '/';
    let sharedPaths: string[] = [];
    let shareRecipientUuid: string | undefined;
    if (typeof stateDecoded?.redirect_uri === 'string') {
        try {
            const stateUrl = new URL(stateDecoded.redirect_uri);
            if (isWhitelistedReturnPath(stateUrl.pathname)) {
                pagePath = stateUrl.pathname;
                const shared = sharedReturnQuery(stateUrl.search);
                sharedPaths = shared?.paths ?? [];
                shareRecipientUuid = shared?.recipientUuid;
            }
        } catch {
            // unparsable redirect_uri: fall back to the root page
        }
    }

    let params: URLSearchParams;
    if (stateDecoded?.embedded_in_popup && stateDecoded?.msg_id != null) {
        params = new URLSearchParams({
            embedded_in_popup: 'true',
            msg_id: String(stateDecoded.msg_id),
            auth_error: '1',
            message: clamped,
            action: targetFlow,
        });
        if (stateDecoded?.opener_origin) {
            params.set('opener_origin', String(stateDecoded.opener_origin));
        }
        // Same reasoning as the success leg: the popup cannot tell a verified
        // `opener_origin` from a typed one, so attest it. The error leg is a
        // real return from the provider too — the flow failed, not the hop.
        if (mintPopupReturn) {
            params.set(
                'opener_state',
                mintPopupReturn({
                    opener_origin: stateDecoded?.opener_origin ?? null,
                    msg_id: stateDecoded?.msg_id ?? null,
                    oidc_login: false,
                    // The popup checks this against the action it lands on.
                    action: targetFlow,
                }),
            );
        }
    } else if (pagePath === '/' && sharedPaths.length === 0) {
        // A signed-out visit to the bare root can get a landing page drawn
        // over the GUI, which hides the error. The action page always shows it.
        pagePath = `/action/${targetFlow}`;
        params = new URLSearchParams({ auth_error: '1', message: clamped });
    } else {
        params = new URLSearchParams({
            action: targetFlow,
            auth_error: '1',
            message: clamped,
        });
    }
    if (requestCode) {
        params.set('request_code', requestCode);
    }
    // A retry from the error page keeps the bonus code, unless it's what failed.
    if (
        typeof stateDecoded?.bonus_code === 'string' &&
        clamped !== 'bonus_code_invalid'
    ) {
        params.set('bonusCode', stateDecoded.bonus_code);
    }
    for (const path of sharedPaths) {
        params.append(SHARE_DEEP_LINK_PARAM, path);
    }
    if (shareRecipientUuid) {
        params.set(SHARE_RECIPIENT_PARAM, shareRecipientUuid);
    }
    return `${base}${pagePath}?${params.toString()}`;
}

/**
 * True iff `target` parses as a URL whose origin equals `origin`. Used to clamp
 * OIDC redirect targets — `startsWith` would accept
 * `https://puter.com.evil.com` against `https://puter.com`.
 */
function isSameOrigin(target: string, origin: string): boolean {
    if (!origin) return true;
    try {
        return new URL(target).origin === new URL(origin).origin;
    } catch {
        return false;
    }
}

/**
 * OIDC controller — provider listing, auth start, callbacks for
 * login/signup/revalidate, and revalidate-done landing page.
 */
export class OIDCController extends PuterController {
    registerRoutes(router: PuterRouter): void {
        // -- POST /auth/oidc/verify-popup-return ---------------------
        // Public — hand back the facts a popup-return proof attests to.
        //
        // A sign-in popup returning from a provider is told the opener's
        // origin and that a login completed. It cannot check either: the
        // values arrive as query parameters, and a URL built from a verified
        // `state` looks exactly like one anybody can type. The opener's
        // origin decides which app a token gets minted for, so the popup
        // redeems the signed proof here instead of believing the raw
        // parameters.
        //
        // Served on the GUI origin too: the binding cookie is host-only.
        //
        // Unauthenticated on purpose — it reveals nothing the caller did not
        // already hand over, and a proof that isn't this browser's yields
        // nothing.

        router.post(
            '/auth/oidc/verify-popup-return',
            {
                subdomain: ['api', ''],
                rateLimit: {
                    scope: 'oidc-verify-popup-return',
                    limit: 60,
                    window: 60_000,
                },
            },
            async (req: Request, res: Response) => {
                const proof = req.body?.opener_state;
                if (typeof proof !== 'string' || !proof) {
                    throw new HttpError(400, 'Missing `opener_state`', {
                        legacyCode: 'bad_request',
                    });
                }
                const decoded = this.services.oidc.verifyPopupReturn(proof);
                const cookieNonce =
                    req.cookies?.[OIDC_POPUP_RETURN_COOKIE_NAME];

                if (
                    !decoded ||
                    typeof decoded.nonce !== 'string' ||
                    typeof cookieNonce !== 'string' ||
                    !secretsEqual(cookieNonce, decoded.nonce)
                ) {
                    throw new HttpError(400, 'Invalid `opener_state`', {
                        legacyCode: 'bad_request',
                    });
                }
                // Single-use; a rejected call must not burn the cookie.
                res.clearCookie(OIDC_POPUP_RETURN_COOKIE_NAME, { path: '/' });
                res.json({
                    opener_origin: decoded.opener_origin ?? null,
                    msg_id: decoded.msg_id ?? null,
                    action: decoded.action ?? null,
                    oidc_login: decoded.oidc_login === true,
                    user_uuid: decoded.user_uuid ?? null,
                });
            },
        );

        // -- GET /auth/oidc/providers --------------------------------
        // Public — list enabled provider IDs for the frontend.
        //
        // Every render of a login form reads this, and with no actor the
        // bucket is the address: one corporate egress, campus or carrier
        // gateway stands for every person behind it. Size it for that — a
        // large shared address is thousands of people, and a shift or class
        // change bunches their sign-ins into the same minute — but no
        // further. This is login surface, so the ceiling should still bound
        // someone enumerating which identity providers a deployment accepts.

        router.get(
            '/auth/oidc/providers',
            {
                subdomain: 'api',
                rateLimit: {
                    scope: 'oidc-providers',
                    limit: 1_200,
                    window: 60_000,
                    key: 'ip',
                },
            },
            async (_req: Request, res: Response) => {
                const [providers, policy] = await Promise.all([
                    this.services.oidc.getEnabledProviderIds(),
                    this.services.signup.signupPolicy(),
                ]);
                // The signup window drops its email form when this is set.
                res.json({ providers, signupOidcOnly: policy.oidcOnly });
            },
        );

        // -- GET /auth/oidc/:provider/start --------------------------
        // Redirect user to IdP authorization endpoint.

        router.get(
            '/auth/oidc/:provider/start',
            {
                subdomain: '',
                rateLimit: { scope: 'oidc-general', limit: 30, window: 60_000 },
            },
            async (req: Request, res: Response) => {
                const provider = String(req.params.provider);
                const cfg =
                    await this.services.oidc.getProviderConfig(provider);
                if (!cfg)
                    throw new HttpError(404, 'Provider not configured.', {
                        legacyCode: 'not_found',
                    });

                const flow = String(
                    Array.isArray(req.query.flow)
                        ? req.query.flow[0]
                        : (req.query.flow ?? 'login'),
                );
                const origin = (this.config.origin ?? '').replace(/\/$/, '');

                const flowRedirects: Record<string, string> = {
                    login: origin || '/',
                    signup: origin || '/',
                    revalidate: `${origin}/auth/revalidate-done`,
                };

                let appRedirectUri = flowRedirects[flow] ?? (origin || '/');

                // Optional GUI return path so login started from /dashboard,
                // an /app/<name> landing, or a share link lands back there.
                const rawReturnTo = Array.isArray(req.query.return_to)
                    ? req.query.return_to[0]
                    : req.query.return_to;
                const returnTo =
                    typeof rawReturnTo === 'string'
                        ? sanitizeReturnTo(rawReturnTo)
                        : null;
                if ((flow === 'login' || flow === 'signup') && returnTo) {
                    appRedirectUri = `${origin}${returnTo}`;
                }

                // Popup support
                const rawPopup = Array.isArray(req.query.embedded_in_popup)
                    ? req.query.embedded_in_popup[0]
                    : req.query.embedded_in_popup;
                const embeddedInPopup = rawPopup === 'true' || rawPopup === '1';
                const rawMsgId = Array.isArray(req.query.msg_id)
                    ? req.query.msg_id[0]
                    : req.query.msg_id;
                const msgId =
                    rawMsgId != null && rawMsgId !== ''
                        ? String(rawMsgId)
                        : null;
                const rawOpener = Array.isArray(req.query.opener_origin)
                    ? req.query.opener_origin[0]
                    : req.query.opener_origin;
                const openerOrigin =
                    rawOpener != null && rawOpener !== ''
                        ? String(rawOpener)
                        : null;

                if (embeddedInPopup && msgId) {
                    appRedirectUri = `${origin}/action/${POPUP_RETURN_ACTION}?embedded_in_popup=true&msg_id=${encodeURIComponent(msgId)}`;
                    if (openerOrigin) {
                        appRedirectUri += `&opener_origin=${encodeURIComponent(openerOrigin)}`;
                    }
                }

                const rawReferrer = Array.isArray(req.query.referrer)
                    ? req.query.referrer[0]
                    : req.query.referrer;
                const referrer =
                    rawReferrer != null && rawReferrer !== ''
                        ? String(rawReferrer)
                        : null;

                const statePayload: Record<string, unknown> = {
                    provider,
                    redirect_uri: appRedirectUri,
                };
                if (referrer) statePayload.referrer = referrer ?? openerOrigin;
                // Login can create an account too, so both flows carry it. A
                // malformed code is dropped here and never reaches signup.
                const rawBonusCode = Array.isArray(req.query.bonusCode)
                    ? req.query.bonusCode[0]
                    : req.query.bonusCode;
                const bonusCode = normalizeBonusCode(rawBonusCode);
                if (bonusCode && (flow === 'login' || flow === 'signup')) {
                    statePayload.bonus_code = bonusCode;
                }
                if (embeddedInPopup && msgId) {
                    statePayload.embedded_in_popup = true;
                    statePayload.msg_id = msgId;
                    if (openerOrigin) statePayload.opener_origin = openerOrigin;
                    if (startedInPuterSignIn(req, openerOrigin, this.config)) {
                        statePayload.startedInPuterSignIn = true;
                    }
                }
                if (flow === 'revalidate') {
                    const rawUserUuid = Array.isArray(req.query.user_uuid)
                        ? req.query.user_uuid[0]
                        : req.query.user_uuid;
                    if (typeof rawUserUuid !== 'string' || !rawUserUuid)
                        throw new HttpError(
                            400,
                            'user_uuid required for revalidate flow.',
                            { legacyCode: 'bad_request' },
                        );
                    statePayload.user_uuid = rawUserUuid;
                    statePayload.flow = 'revalidate';
                }

                // Bind this flow to the initiating browser: a single-use
                // nonce lives both in the signed `state` and in an HttpOnly
                // companion cookie. The callback requires them to match, so a
                // `state` captured from an attacker's own flow can't be
                // replayed in a victim's browser (login-CSRF / session
                // fixation).
                const browserNonce = crypto
                    .randomBytes(32)
                    .toString('base64url');
                statePayload.nonce = browserNonce;

                const state = this.services.oidc.signState(statePayload);
                const url = await this.services.oidc.getAuthorizationUrl(
                    provider,
                    state,
                    flow,
                );
                if (!url)
                    throw new HttpError(
                        500,
                        'Could not build authorization URL.',
                        { legacyCode: 'internal_error' },
                    );

                res.cookie(OIDC_NONCE_COOKIE_NAME, browserNonce, {
                    // Same flags as the session cookie: SameSite=None;Secure
                    // on HTTPS so the cookie survives Apple's cross-site
                    // form_post callback; Lax on plain-HTTP self-host.
                    ...sessionCookieFlags(this.config),
                    httpOnly: true,
                    maxAge: OIDC_NONCE_EXPIRY_SEC * 1000,
                    path: '/',
                });
                res.redirect(302, url);
            },
        );

        // -- /auth/oidc/callback/login (GET + POST) ----------------

        const cbOpts = {
            subdomain: '',
            rateLimit: { scope: 'oidc-general', limit: 30, window: 60_000 },
        };

        const loginCb = async (req: Request, res: Response) => {
            const origin = this.config.origin ?? '';
            const result = await this.#processCallback(req, res, 'login');
            if ('error' in result) {
                console.warn(`OIDC login callback error: ${result.error}`);
                return res.redirect(
                    302,
                    buildErrorRedirectUrl(
                        origin,
                        'login',
                        'other',
                        result.error,
                        result.stateDecoded,
                        undefined,
                        (p) => this.#mintPopupReturn(res, p),
                    ),
                );
            }

            const { provider, userinfo, stateDecoded } = result;

            const resolved = await this.#resolveOrCreateOIDCUser(
                provider,
                userinfo,
                signupOptionsFromState(stateDecoded),
            );
            if ('error' in resolved) {
                console.warn(
                    `OIDC login user resolution error: ${resolved.error}`,
                );
                return res.redirect(
                    302,
                    buildErrorRedirectUrl(
                        origin,
                        'login',
                        'other',
                        resolutionErrorCode(resolved.code),
                        stateDecoded,
                        resolved.requestCode,
                        (p) => this.#mintPopupReturn(res, p),
                    ),
                );
            }
            const user = resolved.user;

            if (user.suspended) {
                console.warn(
                    `Suspended user tried to login via oidc: ${user.username}`,
                );
                return res.redirect(
                    302,
                    buildErrorRedirectUrl(
                        origin,
                        'login',
                        'other',
                        'account_suspended',
                        stateDecoded,
                        undefined,
                        (p) => this.#mintPopupReturn(res, p),
                    ),
                );
            }

            await this.#finishLogin(
                req,
                res,
                user,
                stateDecoded,
                'login',
                resolved.created ? 'signup' : 'oidc',
            );
        };
        router.get('/auth/oidc/callback/login', cbOpts, loginCb);
        router.post('/auth/oidc/callback/login', cbOpts, loginCb);

        // -- /auth/oidc/callback/signup (GET + POST) ----------------

        const signupCb = async (req: Request, res: Response) => {
            const origin = this.config.origin ?? '';
            const result = await this.#processCallback(req, res, 'signup');
            if ('error' in result) {
                console.warn(`OIDC signup callback error: ${result.error}`);
                return res.redirect(
                    302,
                    buildErrorRedirectUrl(
                        origin,
                        'signup',
                        'other',
                        'unauthorized',
                        result.stateDecoded,
                        undefined,
                        (p) => this.#mintPopupReturn(res, p),
                    ),
                );
            }

            const { provider, userinfo, stateDecoded } = result;

            const resolved = await this.#resolveOrCreateOIDCUser(
                provider,
                userinfo,
                signupOptionsFromState(stateDecoded),
            );
            if ('error' in resolved) {
                console.warn(
                    `OIDC signup user resolution error: ${resolved.error}`,
                );
                return res.redirect(
                    302,
                    buildErrorRedirectUrl(
                        origin,
                        'signup',
                        'other',
                        resolutionErrorCode(resolved.code),
                        stateDecoded,
                        resolved.requestCode,
                        (p) => this.#mintPopupReturn(res, p),
                    ),
                );
            }
            const user = resolved.user;

            if (user.suspended) {
                return res.redirect(
                    302,
                    buildErrorRedirectUrl(
                        origin,
                        'signup',
                        'other',
                        'account_suspended',
                        stateDecoded,
                        undefined,
                        (p) => this.#mintPopupReturn(res, p),
                    ),
                );
            }

            await this.#finishLogin(
                req,
                res,
                user,
                stateDecoded,
                'signup',
                resolved.created ? 'signup' : 'oidc',
            );
        };
        router.get('/auth/oidc/callback/signup', cbOpts, signupCb);
        router.post('/auth/oidc/callback/signup', cbOpts, signupCb);

        // -- /auth/oidc/callback/revalidate (GET + POST) ------------

        const revalidateCb = async (
            req: Request,
            res: Response,
        ): Promise<void> => {
            const result = await this.#processCallback(req, res, 'revalidate');
            if ('error' in result) {
                res.status(400).send(result.error);
                return;
            }

            const { provider, userinfo, stateDecoded } = result;
            if (
                stateDecoded.flow !== 'revalidate' ||
                typeof stateDecoded.user_uuid !== 'string' ||
                stateDecoded.user_uuid.length === 0
            ) {
                res.status(400).send('Invalid revalidate state.');
                return;
            }

            const user = await this.services.oidc.findUserByProviderSub(
                provider,
                userinfo.sub,
            );
            if (!user) {
                res.status(400).send('No account found.');
                return;
            }
            if (user.uuid !== stateDecoded.user_uuid) {
                res.status(403).send(
                    'Wrong account. Sign in with the account linked to this session.',
                );
                return;
            }

            const token = this.services.oidc.signRevalidation(user.uuid);
            res.cookie(REVALIDATION_COOKIE_NAME, token, {
                // Revalidation flow is same-site only — `lax` even on HTTPS.
                ...sessionCookieFlags(this.config, { crossSite: false }),
                httpOnly: true,
                maxAge: REVALIDATION_EXPIRY_SEC * 1000,
                path: '/',
            });

            const origin = (this.config.origin ?? '').replace(/\/$/, '');
            const requested =
                (stateDecoded.redirect_uri as string) ||
                `${origin}/auth/revalidate-done`;
            const target = isSameOrigin(requested, origin)
                ? requested
                : `${origin}/auth/revalidate-done`;
            res.redirect(302, target);
        };
        router.get('/auth/oidc/callback/revalidate', cbOpts, revalidateCb);
        router.post('/auth/oidc/callback/revalidate', cbOpts, revalidateCb);

        // -- GET /auth/revalidate-done -------------------------------
        // Landing page after revalidation; posts to opener for popup flow.
        //
        // Deliberately not on the `oidc-general` bucket the start/callback
        // routes share: those exchange codes with an identity provider, this
        // one is a constant HTML page that touches nothing. Sharing a bucket
        // meant everyone reachable through one address — an office, a school,
        // a carrier gateway — competed for the same 30 popup closes a minute.
        // The replacement is sized for the humans behind one such address
        // re-validating at once, not for a fleet: it is still auth surface,
        // and one page view per revalidation is a low-volume event.

        router.get(
            '/auth/revalidate-done',
            {
                subdomain: '',
                rateLimit: {
                    scope: 'oidc-revalidate-done',
                    limit: 600,
                    window: 60_000,
                },
            },
            (_req: Request, res: Response) => {
                const origin = this.config.origin ?? '';
                res.set('Content-Type', 'text/html; charset=utf-8');
                res.send(`<!DOCTYPE html><html><head><title>Re-validated</title></head><body><script>
(function(){
var origin = ${JSON.stringify(origin)};
if (window.opener) {
  try { window.opener.postMessage({ type: 'puter-revalidate-done' }, origin); } catch (e) {}
  window.close();
} else {
  document.body.innerHTML = '<p>Re-validated. You can close this tab.</p>';
}
})();
</script><p>Re-validated. Closing&hellip;</p></body></html>`);
            },
        );
    }

    // -- Shared helpers ----------------------------------------------

    /** Sign a popup-return proof, bound to this browser and this popup. */
    #mintPopupReturn(res: Response, payload: Record<string, unknown>): string {
        return mintOidcPopupReturn(res, payload, {
            config: this.config,
            oidc: this.services.oidc,
        });
    }

    /**
     * Resolve an OIDC callback to a Puter user. In order:
     *
     * 1. Existing link on (provider, sub) → that user.
     * 2. Email matches an existing account whose email is CONFIRMED → link
     *    (provider, sub) to that user.
     * 3. Email matches an account whose email is UNCONFIRMED → refuse. We don't
     *    know who owns an unconfirmed address, so linking would let whoever
     *    controls the OIDC identity hijack a pending signup. The exception is a
     *    team seat's address with a provider-verified email: the seat gives it
     *    up and step 4 runs.
     * 4. Otherwise create a new user and link.
     *
     * Step 2 also requires `email_verified !== false` on the OIDC side,
     * otherwise a malicious IdP could claim someone else's email.
     *
     * The email-match path does NOT touch the existing user's password, so
     * password login keeps working.
     */
    async #resolveOrCreateOIDCUser(
        provider: string,
        userinfo: { sub: string; email?: unknown; [k: string]: unknown },
        signup: OIDCSignupOptions = {},
        attempt = 0,
    ): Promise<
        | { error: string; code?: string; requestCode?: string }
        | {
              user: import('../../stores/user/UserStore.js').UserRow;
              /** Created by this callback, so its sign-in is the signup's. */
              created?: boolean;
          }
    > {
        // 1. Existing provider/sub link.
        const linked = await this.services.oidc.findUserByProviderSub(
            provider,
            userinfo.sub,
        );
        if (linked) return { user: linked };

        // 2/3. Email match branch.
        const claimedEmail =
            typeof userinfo.email === 'string' ? userinfo.email : null;
        if (claimedEmail) {
            // On the retry after a lost race, read the primary — the winning
            // row may be younger than the replica snapshot.
            const byEmail = await this.services.oidc.findUserByEmail(
                claimedEmail,
                { force: attempt > 0 },
            );
            // A seat's unconfirmed address was typed by its team; an inbox the
            // provider verified takes it back and signs up fresh.
            const releasedFromSeat =
                byEmail !== null &&
                !byEmail.email_confirmed &&
                userinfo.email_verified === true &&
                (await this.services.team?.releaseUnconfirmedSeatEmail(
                    byEmail.id,
                ));
            if (byEmail && !releasedFromSeat) {
                if (!byEmail.email_confirmed) {
                    return {
                        error: 'An account with this email exists but the email is not yet confirmed. Please sign in with your password to confirm it first.',
                    };
                }
                const outcome = await this.services.oidc.linkProviderToUser(
                    byEmail.id,
                    provider,
                    userinfo as { sub: string; email?: string },
                );
                if (!outcome.success) {
                    return {
                        error: outcome.error ?? 'Failed to link provider.',
                    };
                }
                return { user: byEmail };
            }
        }

        // 3. Fresh account.
        const outcome = await this.services.oidc.createUserFromOIDC(
            provider,
            userinfo as { sub: string; email?: string },
            signup.referrer ?? null,
            { bonusCode: signup.bonusCode ?? null },
        );
        // A concurrent callback (a second tab, a provider retry) created the
        // account between step 2 and the insert. Nothing went wrong for the
        // user — start over and we'll find the winner at step 1 or 2. One retry
        // only: a second miss means something other than a race is going on.
        if (outcome.raced && attempt === 0) {
            return this.#resolveOrCreateOIDCUser(
                provider,
                userinfo,
                signup,
                attempt + 1,
            );
        }
        if (!outcome.success || !outcome.user) {
            return {
                error: outcome.error ?? 'Account creation failed.',
                code: outcome.code,
                requestCode: outcome.requestCode,
            };
        }
        return { user: outcome.user, created: true };
    }

    async #processCallback(
        req: Request,
        res: Response,
        flow: string,
    ): Promise<
        // `stateDecoded` is set once the state is verified for this browser,
        // so the error page can return to where the flow started.
        | { error: string; stateDecoded?: Record<string, unknown> }
        | {
              provider: string;
              userinfo: { sub: string; [k: string]: unknown };
              stateDecoded: Record<string, unknown>;
          }
    > {
        // Apple uses response_mode=form_post, so params arrive in the body.
        const src = req.method === 'POST' && req.body ? req.body : req.query;
        const code = String(
            Array.isArray(src.code) ? src.code[0] : (src.code ?? ''),
        );
        const state = String(
            Array.isArray(src.state) ? src.state[0] : (src.state ?? ''),
        );
        if (!state) return { error: 'Missing code or state.' };

        const stateDecoded = this.services.oidc.verifyState(state);
        if (!stateDecoded || !stateDecoded.provider)
            return { error: 'Invalid or expired state.' };

        // Enforce the browser binding set at /start. Every state minted by
        // the current /start carries a nonce, so this covers all live flows.
        // States signed before this shipped have no nonce and pass through
        // until they expire (STATE_EXPIRY, 10 min) so in-flight logins don't
        // break on deploy — a caller can't forge a nonce-less state because
        // /start always adds one and the state is server-signed.
        const expectedNonce =
            typeof stateDecoded.nonce === 'string' ? stateDecoded.nonce : '';
        if (expectedNonce) {
            const cookieNonce = req.cookies?.[OIDC_NONCE_COOKIE_NAME];
            // Single-use: drop the cookie regardless of the outcome.
            res.clearCookie(OIDC_NONCE_COOKIE_NAME, { path: '/' });
            if (
                typeof cookieNonce !== 'string' ||
                !secretsEqual(cookieNonce, expectedNonce)
            ) {
                return {
                    error: 'This sign-in could not be verified for your browser. Please start again.',
                };
            }
        }

        // A provider that declines (the user cancelled) returns the state
        // without a code.
        if (!code) return { error: 'Missing code or state.', stateDecoded };

        const provider = String(stateDecoded.provider);
        const callbackUrl = this.services.oidc.getCallbackUrl(flow);
        if (!callbackUrl) return { error: 'Invalid flow.', stateDecoded };

        try {
            const tokens = await this.services.oidc.exchangeCodeForTokens(
                provider,
                code,
                callbackUrl,
            );
            if (!tokens || !tokens.access_token)
                return { error: 'Token exchange failed.', stateDecoded };

            const userinfo = await this.services.oidc.getUserInfo(
                provider,
                tokens.access_token,
                typeof tokens.id_token === 'string'
                    ? tokens.id_token
                    : undefined,
            );
            if (!userinfo || !userinfo.sub)
                return { error: 'Could not get user info.', stateDecoded };

            return { provider, userinfo, stateDecoded };
        } catch (e) {
            // Network failures reaching the provider; the user can retry.
            console.warn(`[oidc] ${provider} request failed`, e);
            return {
                error: 'Could not reach the sign-in provider. Please try again.',
                stateDecoded,
            };
        }
    }

    async #finishLogin(
        req: Request,
        res: Response,
        user: UserRow,
        stateDecoded: Record<string, unknown>,
        sourceFlow: 'login' | 'signup',
        method: 'oidc' | 'signup',
    ): Promise<void> {
        const origin = (this.config.origin ?? '').replace(/\/$/, '');
        const continuation: OidcLoginContinuation = {
            userUuid: user.uuid,
            redirectUri:
                typeof stateDecoded.redirect_uri === 'string'
                    ? stateDecoded.redirect_uri
                    : origin || '/',
            embeddedInPopup: stateDecoded.embedded_in_popup === true,
            startedInPuterSignIn: stateDecoded.startedInPuterSignIn === true,
            openerOrigin:
                typeof stateDecoded.opener_origin === 'string'
                    ? stateDecoded.opener_origin
                    : null,
            messageId:
                stateDecoded.msg_id == null
                    ? null
                    : String(stateDecoded.msg_id),
        };
        if (user.otp_enabled) {
            const challenge = this.services.token.sign(
                'otp',
                {
                    purpose: 'otp-login',
                    user_uid: user.uuid,
                    jti: crypto.randomUUID(),
                    oidcContinuation: continuation,
                },
                { expiresIn: '5m' },
            );
            res.set('Cache-Control', 'no-store');
            res.set('Referrer-Policy', 'no-referrer');
            let retryUrl = `${origin}/action/login`;
            if (continuation.embeddedInPopup) {
                const retry = new URL(
                    buildErrorRedirectUrl(
                        origin,
                        'login',
                        'other',
                        'unauthorized',
                        stateDecoded,
                        undefined,
                        (payload) => this.#mintPopupReturn(res, payload),
                    ),
                );
                retry.searchParams.delete('auth_error');
                retry.searchParams.delete('message');
                retryUrl = retry.href;
            }
            const fragment = new URLSearchParams({
                token: challenge,
                retryUrl,
            });
            res.redirect(302, `${origin}/action/oidc-2fa#${fragment}`);
            return;
        }
        try {
            await startWebSession(
                req,
                res,
                user,
                {
                    config: this.config,
                    auth: this.services.auth,
                    signIn: this.services.signIn,
                    token: this.services.token,
                    kv: this.stores.kv,
                    user: this.stores.user,
                },
                method,
            );
        } catch (e) {
            // A sign-in that has to be made again lands back on its page.
            const retry = e instanceof HttpError && e.code === 'signin_retry';
            if (!(e instanceof SignInRefusedError) && !retry) throw e;
            return res.redirect(
                302,
                buildErrorRedirectUrl(
                    origin,
                    sourceFlow,
                    'other',
                    retry ? 'unauthorized' : 'signin_blocked',
                    stateDecoded,
                    retry ? undefined : (e as SignInRefusedError).requestCode,
                    (p) => this.#mintPopupReturn(res, p),
                ),
            );
        }
        res.redirect(
            302,
            completeOidcLoginReturn(res, user, continuation, {
                config: this.config,
                oidc: this.services.oidc,
            }),
        );
    }
}
