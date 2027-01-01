// OAuth 2.0 bridge: lets MCP clients (e.g. Claude Code) obtain the caller's
// Puter token automatically instead of pasting it.
//
// The worker IS the authorization server. It never opens a browser — the MCP
// client does, by navigating to /authorize. From there:
//
//   client → GET  /authorize            -> 302 to puter.com/?action=authme&redirectURL=<worker>/oauth/callback?flow=…&forwards_to=<client destination>
//   (user logs in + approves on puter.com; Puter 302s back with ?token=…)
//   puter  → GET  /oauth/callback       -> 302 to <client redirect_uri>?code=…&state=…
//   client → POST /token                -> { access_token: <puter token> }
//   client → MCP calls with Authorization: Bearer <puter token>   (the existing path)
//
// Stateless: the `client_id` (which carries its registered redirect URIs) and
// the short-lived `flow` (authorize→callback) and `code` (callback→token) blobs
// are AES-GCM sealed with a worker secret. PKCE (S256) is enforced when the
// client provides a challenge. A code is bound to the client_id and redirect_uri
// it was issued for, and redeems once: redeemed codes are remembered until they
// expire, in this isolate and, when an `OAUTH_CODES` KV namespace is bound, in
// KV.
//
// Discovery: serves RFC 8414 (authorization-server) and RFC 9728
// (protected-resource) metadata, plus RFC 7591 dynamic client registration.

const DEFAULT_GUI_ORIGIN = 'https://puter.com';
const FLOW_TTL_MS = 10 * 60 * 1000; // authorize -> callback
// Names, on our own callback URL, where the grant is passed on to. The
// consent dialog shows it, and the callback only completes a flow that still
// carries the true one.
const FORWARDS_TO_PARAM = 'forwards_to';
// The longest destination AuthMe's dialog shows.
const MAX_DESTINATION_LENGTH = 255;
const CODE_TTL_MS = 5 * 60 * 1000; // callback  -> token

const guiOrigin = () => globalThis.puter_gui_origin || DEFAULT_GUI_ORIGIN;

// A stable secret is required to seal/unseal across requests and isolates.
// Set it in production: `wrangler secret put OAUTH_SECRET`. The dev fallback
// keeps local `wrangler dev` working but must NOT be relied on in production.
const secretString = () =>
    globalThis.OAUTH_SECRET || 'puter-mcp-dev-insecure-secret-change-me';

/** The origin clients reach this server on. */
export const originOf = (request) => {
    const { origin, hostname } = new URL(request.url);
    if (hostname.endsWith('.workers.dev') && globalThis.OVERRIDE_ORIGIN) {
        return globalThis.OVERRIDE_ORIGIN;
    }
    return origin;
};

// ---- base64url + AES-GCM sealing ------------------------------------------

function b64urlEncode(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
    let s = str.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
}

async function aesKey() {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secretString()));
    return crypto.subtle.importKey('raw', hash, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function seal(obj) {
    const key = await aesKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = new TextEncoder().encode(JSON.stringify(obj));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data));
    const out = new Uint8Array(iv.length + ct.length);
    out.set(iv, 0);
    out.set(ct, iv.length);
    return b64urlEncode(out);
}

async function unseal(blob) {
    const key = await aesKey();
    const raw = b64urlDecode(blob);
    const iv = raw.slice(0, 12);
    const ct = raw.slice(12);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return JSON.parse(new TextDecoder().decode(pt));
}

async function sha256b64url(str) {
    const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
    return b64urlEncode(new Uint8Array(h));
}

// ---- single-use codes -------------------------------------------------------

const redeemedCodes = new Map(); // code id -> expiry (ms)

const codeStore = () => globalThis.OAUTH_CODES;

// KV refuses an expiration TTL under 60 s.
const KV_MIN_TTL_S = 60;

/** Records `codeId` as redeemed; false when it already was. */
async function redeemCode(codeId, expiresAt) {
    const now = Date.now();
    for (const [id, expiry] of redeemedCodes) {
        if (expiry <= now) redeemedCodes.delete(id);
    }
    if (redeemedCodes.has(codeId)) return false;
    redeemedCodes.set(codeId, expiresAt);

    const kv = codeStore();
    if (!kv) return true;
    const key = `oauth-code:${codeId}`;
    try {
        if (await kv.get(key)) return false;
        await kv.put(key, '1', {
            expirationTtl: Math.max(KV_MIN_TTL_S, Math.ceil((expiresAt - now) / 1000)),
        });
    } catch (e) {
        // A failed store leaves the code redeemable on retry.
        redeemedCodes.delete(codeId);
        throw e;
    }
    return true;
}

// ---- response helpers ------------------------------------------------------

// Every OAuth response is per-request (sealed flow/code blobs, one-time auth
// codes, tokens) and MUST NOT be cached. Without this, a caching layer in front
// of the worker (e.g. the puter.com zone) can replay one user's /authorize
// redirect — and thus their stale callback port / code — to everyone.
// RFC 6749 §5.1 also mandates no-store on the token endpoint.
const NO_STORE = {
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    Pragma: 'no-cache',
};

function json(status, obj) {
    return new Response(JSON.stringify(obj), {
        status,
        headers: { 'content-type': 'application/json', 'Access-Control-Allow-Origin': '*', ...NO_STORE },
    });
}

function redirect(location) {
    return new Response(null, {
        status: 302,
        headers: { Location: location, 'Access-Control-Allow-Origin': '*', ...NO_STORE },
    });
}

function redirectWithParams(baseUrl, params) {
    const u = new URL(baseUrl);
    for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
    }
    return redirect(u.href);
}

// ---- metadata (RFC 8414 / RFC 9728) ---------------------------------------

function authServerMetadata(event) {
    const origin = originOf(event.request);
    return json(200, {
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256', 'plain'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: ['puter'],
    });
}

function protectedResourceMetadata(event) {
    const origin = originOf(event.request);
    return json(200, {
        resource: origin,
        authorization_servers: [origin],
    });
}

// ---- redirect URIs ---------------------------------------------------------

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const bareHost = (hostname) => hostname.toLowerCase().replace(/\.+$/, '');

// The GUI origin's host; it and its subdomains are this deployment's own.
function deploymentDomain() {
    try {
        return bareHost(new URL(guiOrigin()).hostname);
    } catch {
        return bareHost(new URL(DEFAULT_GUI_ORIGIN).hostname);
    }
}

// AuthMe refuses to hand a grant to the deployment's own hosts; so do we.
function isDeploymentHost(url) {
    const host = bareHost(url.hostname);
    if (LOOPBACK_HOSTS.has(host)) return false;
    const domain = deploymentDomain();
    return host === domain || host.endsWith(`.${domain}`);
}

// Registrable redirect URI: absolute, with a host the consent dialog can name,
// no fragment, plain http only on loopback, not on the deployment's own hosts.
function parseRedirectUri(value) {
    if (typeof value !== 'string' || value.includes('#')) return null;
    try {
        const url = new URL(value);
        if (!url.host) return null;
        if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) return null;
        if (destinationOf(value).length > MAX_DESTINATION_LENGTH) return null;
        return isDeploymentHost(url) ? null : url;
    } catch {
        return null;
    }
}

// What `forwards_to` calls a redirect URI's destination. A custom scheme opens
// an app, whatever its host says, so it is named with the scheme.
function destinationOf(redirectUri) {
    const { protocol, host } = new URL(redirectUri);
    return protocol === 'https:' || protocol === 'http:' ? host : `${protocol}//${host}`;
}

// Exact match, except a loopback redirect may use any port (RFC 8252 §7.3).
// Re-parsed so a client_id sealed under older rules is held to the current ones.
function isRegisteredRedirect(registered, redirectUri) {
    const wanted = parseRedirectUri(redirectUri);
    if (!wanted) return false;
    if (registered.includes(redirectUri)) return true;
    if (!LOOPBACK_HOSTS.has(wanted.hostname)) return false;
    wanted.port = '';
    return registered.some((uri) => {
        const url = new URL(uri);
        url.port = '';
        return url.href === wanted.href;
    });
}

// ---- endpoints -------------------------------------------------------------

// GET /authorize — kick off the flow by sending the browser to Puter's authme.
async function authorize(event) {
    const p = new URL(event.request.url).searchParams;
    const responseType = p.get('response_type');
    const redirectUri = p.get('redirect_uri');
    const clientState = p.get('state') || '';
    const codeChallenge = p.get('code_challenge') || '';
    const codeChallengeMethod = p.get('code_challenge_method') || (codeChallenge ? 'plain' : '');

    if (responseType !== 'code' || !redirectUri) {
        return json(400, {
            error: 'invalid_request',
            error_description: 'response_type=code and redirect_uri are required',
        });
    }

    // Answer these directly; an unmatched redirect_uri must never be redirected to.
    const clientId = p.get('client_id') || '';
    let client;
    try {
        client = await unseal(clientId);
    } catch {
        return json(400, {
            error: 'invalid_request',
            error_description: 'unknown client_id; register the client again',
        });
    }
    if (!Array.isArray(client?.redirectUris) || !isRegisteredRedirect(client.redirectUris, redirectUri)) {
        return json(400, {
            error: 'invalid_request',
            error_description: 'redirect_uri is not registered for this client_id',
        });
    }

    const flow = await seal({
        clientIdHash: await sha256b64url(clientId),
        redirectUri,
        clientState,
        codeChallenge,
        codeChallengeMethod,
        ts: Date.now(),
    });

    const callbackUrl = `${originOf(event.request)}/oauth/callback?flow=${encodeURIComponent(flow)}`
        + `&${FORWARDS_TO_PARAM}=${encodeURIComponent(destinationOf(redirectUri))}`;
    const dest = `${guiOrigin()}/?action=authme&redirectURL=${encodeURIComponent(callbackUrl)}`;
    return redirect(dest);
}

// GET /oauth/callback — Puter redirected here with ?token=… ; mint an auth code.
async function callback(event) {
    const params = new URL(event.request.url).searchParams;
    const flowBlob = params.get('flow');
    const token = params.get('token');

    let flow;
    try {
        flow = await unseal(flowBlob);
    } catch {
        return json(400, { error: 'invalid_request', error_description: 'invalid or missing flow' });
    }
    if (!flow || Date.now() - flow.ts > FLOW_TTL_MS) {
        return json(400, { error: 'invalid_request', error_description: 'authorization flow expired' });
    }
    // Answered directly: a flow that names another destination, or none, was
    // not approved for this one and must not be redirected to it.
    if (params.get(FORWARDS_TO_PARAM) !== destinationOf(flow.redirectUri)) {
        return json(400, {
            error: 'invalid_request',
            error_description: 'authorization flow does not name its destination',
        });
    }

    // No token => user declined the authme consent (or Puter returned nothing).
    if (!token) {
        return redirectWithParams(flow.redirectUri, { error: 'access_denied', state: flow.clientState });
    }

    const code = await seal({
        id: crypto.randomUUID(),
        clientIdHash: flow.clientIdHash,
        redirectUri: flow.redirectUri,
        token,
        codeChallenge: flow.codeChallenge,
        codeChallengeMethod: flow.codeChallengeMethod,
        ts: Date.now(),
    });
    return redirectWithParams(flow.redirectUri, { code, state: flow.clientState });
}

async function parseForm(request) {
    const ct = request.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
        const obj = await request.json().catch(() => ({}));
        return new URLSearchParams(Object.entries(obj).map(([k, v]) => [k, String(v)]));
    }
    return new URLSearchParams(await request.text());
}

// POST /token — exchange the auth code (+PKCE) for the Puter token.
async function token(event) {
    const form = await parseForm(event.request);
    if (form.get('grant_type') !== 'authorization_code') {
        return json(400, { error: 'unsupported_grant_type' });
    }

    const code = form.get('code') || '';
    const verifier = form.get('code_verifier') || '';

    let payload;
    try {
        payload = await unseal(code);
    } catch {
        return json(400, { error: 'invalid_grant', error_description: 'invalid authorization code' });
    }
    if (!payload || Date.now() - payload.ts > CODE_TTL_MS) {
        return json(400, { error: 'invalid_grant', error_description: 'authorization code expired' });
    }
    if (
        !payload.id ||
        !payload.clientIdHash ||
        (await sha256b64url(form.get('client_id') || '')) !== payload.clientIdHash ||
        form.get('redirect_uri') !== payload.redirectUri
    ) {
        return json(400, {
            error: 'invalid_grant',
            error_description: 'authorization code was issued to another client_id or redirect_uri',
        });
    }

    // PKCE: enforce only if the client supplied a challenge at /authorize.
    if (payload.codeChallenge) {
        const ok = payload.codeChallengeMethod === 'S256'
            ? (await sha256b64url(verifier)) === payload.codeChallenge
            : verifier === payload.codeChallenge;
        if (!ok) {
            return json(400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
        }
    }

    if (!(await redeemCode(payload.id, payload.ts + CODE_TTL_MS))) {
        return json(400, { error: 'invalid_grant', error_description: 'authorization code already used' });
    }

    // The access token IS the Puter token — the bearer path consumes it as-is.
    return json(200, { access_token: payload.token, token_type: 'Bearer', scope: 'puter' });
}

// POST /register — dynamic client registration (RFC 7591). Registration is
// open; the client_id is the sealed list of redirect URIs /authorize accepts.
async function register(event) {
    let body;
    try {
        body = await event.request.json();
    } catch {
        body = null;
    }
    const redirectUris = body?.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length === 0 || !redirectUris.every(parseRedirectUri)) {
        return json(400, {
            error: 'invalid_redirect_uri',
            error_description: 'redirect_uris must be absolute URLs without a fragment, with a host of at most 255 characters, not on this deployment\'s hosts; http is only allowed for loopback',
        });
    }
    return json(201, {
        client_id: await seal({ redirectUris }),
        client_id_issued_at: Math.floor(Date.now() / 1000),
        redirect_uris: redirectUris,
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
    });
}

/** Attach the OAuth routes to the (already-initialized) router. */
export default function registerOAuthRoutes(router) {
    router.get('/.well-known/oauth-authorization-server', authServerMetadata);
    router.get('/.well-known/oauth-protected-resource', protectedResourceMetadata);
    // Path-suffixed variants some clients probe (resource = the /mcp endpoint).
    router.get('/.well-known/oauth-authorization-server/mcp', authServerMetadata);
    router.get('/.well-known/oauth-protected-resource/mcp', protectedResourceMetadata);
    router.post('/register', register);
    router.get('/authorize', authorize);
    router.get('/oauth/callback', callback);
    router.post('/token', token);
}
