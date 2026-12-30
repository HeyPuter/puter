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

import { encode } from 'html-entities';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Request, Response } from 'express';
import type { EventMetadata } from '../../clients/event/types.js';
import { BoundedTtlMap } from '../../util/boundedTtlMap.js';
import { fileLibraryFor } from '../../util/fileLibrary.js';
import { PuterService } from '../types.js';
import { UPLOAD_LINK_LIMITS } from '../share/uploadLink.js';
import { notificationsFoldInEnabled } from '../notification/notificationSocket.js';
import type { Actor } from '../../core/actor';

interface Manifest {
    css_paths?: string[];
    js_paths?: string[];
    lib_paths?: string[];
    index?: string;
    [k: string]: unknown;
}

export interface PageMeta {
    title: string;
    description?: string;
    short_description?: string;
    company?: string;
    canonical_url?: string;
    social_media_image?: string;
    icon?: string;
    app?: { name?: string; [k: string]: unknown } | null;
}

/**
 * A GUI popup a first-party page frames at `/embed/<action>`. `hostOrigin` is
 * that page, read from the referrer and pinned with frame-ancestors; null when
 * no allowed page frames it.
 */
export interface PopupFrame {
    hostOrigin: string | null;
}

export interface ShellContext {
    req: Request;
    res: Response;
    actor?: Actor | null;
    /**
     * `AuthService.guiTokenDigest` for the request's session cookie, or null
     * when it carries none. Omitted when the caller doesn't work it out.
     */
    guiTokenDigest?: string | null;
}

interface PuterGuiAddonsEvent {
    req: Request;
    path: string;
    logged_in_user: Actor['user'] | null;
    guiParams: Record<string, unknown>;
    /** Extensions may append to these — rendered into the shell HTML. */
    bodyContent: string;
    headContent: string;
    prependHeadContent: string;
    /**
     * Scripts/markup that must run BEFORE the `gui(...)` bootstrap. Useful for
     * loading jQuery or third-party SDKs (Stripe.js) that the GUI code expects
     * to be present on window.
     */
    prependBodyContent: string;
}

/**
 * Pre-paint gate for server-rendered anonymous markup.
 *
 * The shell is rendered from the session cookie alone, and a browser drops that
 * cookie on quit while the GUI's localStorage token lives on. So a returning
 * user is served the anonymous markup extensions splice in - the marketing
 * homepage, an `/app/<name>` landing - and the GUI only tears it down once
 * `whoami` answers, a network round-trip after first paint. That teardown is
 * the flash.
 *
 * This runs in `<head>`, before any of that markup is parsed, so a browser
 * holding a token never paints it: the rule is already in the cascade when the
 * element arrives. `initgui` removes the nodes for good once `whoami` confirms
 * the session, and puts them back if it doesn't (see `has-stored-session`
 * there).
 *
 * Anonymous markup opts in with `class="hide-if-logged-in"`.
 *
 * SEO: the HTML is byte-identical for every client - nothing branches on
 * user-agent. A crawler has no stored token, so it never adds the class and
 * sees the landing exactly as served. Storage being unreadable (private modes,
 * blocked site data) fails open the same way.
 *
 * A browser with saved accounts but none active holds no token; it counts as
 * signed in on a link whose `user_uuid` names one of them, which `initgui`
 * signs in as.
 *
 * The key is the one `gui/src/globals.js` boots `window.auth_token` from
 * (`AUTH_TOKEN_KEY_V2`); the retired `auth_token` key can no longer
 * authenticate, so a value under it must not hide anything.
 */
const SESSION_GATE = `
    <style>html.has-stored-session .hide-if-logged-in{display:none!important}</style>
    <script>
    (function () {
        // A link naming an account saved here signs in as it.
        function namesSavedAccount() {
            var uuid = new URLSearchParams(location.search).get('user_uuid');
            return !!uuid && JSON.parse(localStorage.getItem('logged_in_users')).some(function (user) {
                return !!user.auth_token && user.uuid.toLowerCase() === uuid.toLowerCase();
            });
        }
        try {
            if (!localStorage.getItem('auth_token_v2') && !namesSavedAccount()) return;
        } catch (e) {
            // Storage unreadable - fail open and show the markup.
            return;
        }
        document.documentElement.classList.add('has-stored-session');
        // Self-healing: the token is only a guess until \`whoami\` rules on it,
        // and \`initgui\` is what settles the guess. If it never gets there -
        // bundle blocked, boot threw - hiding the markup would leave a blank
        // page for good, so hand it back.
        window.addEventListener('load', function () {
            setTimeout(function () {
                if (window.__puter_session_settled) return;
                document.documentElement.classList.remove('has-stored-session');
            }, 12000);
        });
    })();
    </script>`;

interface CachedShell {
    html: string;
    gzip: Buffer;
}

// The signed-out homepage is the same for every visitor to a host, so it's
// rendered and gzipped once a minute instead of on every request.
const ANONYMOUS_HOME_TTL_MS = 60_000;

/**
 * Serves the root HTML shell that bootstraps the Puter GUI.
 *
 * Extensions contribute by:
 *
 * - `registerScript(url)` — adds a `<script type="module" src=...>` tag after the
 *   GUI init script.
 * - `setGuiParam(key, value)` — injects a value into the client-side `gui()`
 *   call.
 * - `registerServiceWorkerScript(path)` — loads a same-origin script into the
 *   service worker at `/sw.js` (see `src/gui/src/sw.js` for its contract).
 * - Listening for `puter.gui.addons` — mutate the event object's `bodyContent` /
 *   `headContent` / `prependHeadContent` strings to splice arbitrary markup
 *   into the shell. A signed-out `GET /` with no query is rendered once a
 *   minute per host, so a listener must not vary that page per request.
 */
export class PuterHomepageService extends PuterService {
    #anonymousHome = new BoundedTtlMap<string, Promise<CachedShell>>({
        maxEntries: 4,
        ttlMs: ANONYMOUS_HOME_TTL_MS,
    });
    #manifest: Manifest | null = null;
    #serviceScripts: string[] = [];
    #workerScripts: string[] = [];
    #workerSource: string | null = null;
    #guiParams: Record<string, unknown> = {};

    override async onServerStart(): Promise<void> {
        const root = this.config.gui_assets_root;
        if (!root) return;
        try {
            const raw = await readFile(
                path.join(root, 'puter-gui.json'),
                'utf8',
            );
            const parsed = JSON.parse(raw) as Record<string, Manifest>;
            const profile = this.config.gui_profile ?? 'development';
            this.#manifest = parsed[profile] ?? null;
            if (!this.#manifest) {
                console.warn(
                    `[homepage] puter-gui.json has no profile "${profile}"`,
                );
            }
        } catch (e) {
            console.warn('[homepage] failed to load puter-gui.json:', e);
        }
    }

    registerScript(url: string): void {
        this.#serviceScripts.push(url);
    }

    setGuiParam(key: string, val: unknown): void {
        this.#guiParams[key] = val;
    }

    /**
     * `guestApps` is what the embed shows a visitor without a session.
     * `hostOrigin` is the first-party page framing it, named to the apps it
     * opens; null when no allowed page frames it.
     */
    renderAppBrowserEmbed({
        guestApps = [],
        hostOrigin = null,
    }: {
        guestApps?: Array<Record<string, unknown>>;
        hostOrigin?: string | null;
    } = {}): string {
        return this.#renderEmbed({
            rootId: 'app-browser',
            rootClass: 'dashboard',
            stylesheet: 'apps-embed.css',
            script: 'apps-embed.min.js',
            config: {
                apiOrigin: this.config.api_base_url,
                sdkUrl:
                    this.config.env === 'dev'
                        ? '/sdk/puter.dev.js'
                        : (this.config.gui_puterjs_bundle ??
                          'https://js.puter.com/v2/'),
                guestApps,
                hostOrigin,
            },
        });
    }

    /**
     * `hostOrigin` is the first-party page framing the dialog, which the
     * feedback is sent for; null when no allowed page frames it.
     */
    renderFeedbackEmbed({ hostOrigin }: { hostOrigin: string | null }): string {
        return this.#renderEmbed({
            rootId: 'feedback-embed',
            stylesheet: 'feedback-embed.css',
            script: 'feedback-embed.min.js',
            config: { apiOrigin: this.config.api_base_url, hostOrigin },
        });
    }

    #renderEmbed({
        rootId,
        rootClass,
        stylesheet,
        script,
        config,
    }: {
        rootId: string;
        rootClass?: string;
        stylesheet: string;
        script: string;
        config: Record<string, unknown>;
    }): string {
        const configJson = JSON.stringify(config).replace(/</g, '\\u003c');

        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex">
    <title>${encode(String(this.config.gui_params?.title ?? 'Puter'))}</title>
    <link rel="stylesheet" href="/css/normalize.css">
    <link rel="stylesheet" href="/css/dashboard.css">
    <link rel="stylesheet" href="/css/${stylesheet}">
</head>
<body>
    <main id="${rootId}"${rootClass ? ` class="${rootClass}"` : ''}></main>
    <script type="application/json" id="${rootId}-config">${configJson}</script>
    <script defer src="${encode(this.embedScript(script))}"></script>
</body>
</html>`;
    }

    /**
     * Scripts of the standalone pages are built beside the GUI bundle, so they
     * are served from wherever `gui_bundle` is, with the same query.
     */
    embedScript(name: string): string {
        const base = 'http://relative.invalid';
        const bundle = new URL(
            this.config.gui_bundle ?? '/dist/bundle.min.js',
            base,
        );
        const script = new URL(name, bundle);
        script.search = bundle.search;
        return script.origin === base
            ? `${script.pathname}${script.search}`
            : script.href;
    }

    /** `scriptPath` is a same-origin absolute path, like `/ext/push/worker.js`. */
    registerServiceWorkerScript(scriptPath: string): void {
        if (
            typeof scriptPath !== 'string' ||
            !scriptPath.startsWith('/') ||
            scriptPath.startsWith('//') ||
            /[\\\s]/.test(scriptPath)
        ) {
            throw new Error(
                `service worker script must be a path: ${scriptPath}`,
            );
        }
        if (!this.#workerScripts.includes(scriptPath))
            this.#workerScripts.push(scriptPath);
    }

    /** `/sw.js`: the GUI's `sw.js` after one import per registered script. */
    async serviceWorkerSource(): Promise<string | null> {
        const root = this.config.gui_assets_root;
        if (!root) return null;
        const env = this.config.env ?? 'prod';
        let source = env === 'dev' ? null : this.#workerSource;
        if (source === null) {
            try {
                source = await readFile(
                    path.join(root, env === 'dev' ? 'src' : 'dist', 'sw.js'),
                    'utf8',
                );
            } catch {
                return null;
            }
            if (env !== 'dev') this.#workerSource = source;
        }
        const prelude = this.#workerScripts
            .map(
                (p) =>
                    `try { importScripts(${JSON.stringify(p)}); } catch (e) { console.error('service worker script failed to load', e); }\n`,
            )
            .join('');
        return prelude + source;
    }

    /**
     * Render and send the shell HTML. Returns the rendered string so callers
     * that want to cache or post-process can opt in; `res.send` is already
     * called on the happy path.
     */
    async send(
        ctx: ShellContext,
        meta: PageMeta,
        popupFrame?: PopupFrame,
    ): Promise<void> {
        const { req, res, actor, guiTokenDigest } = ctx;

        // Easter egg: puter-in-puter detection → render error page instead.
        if (
            req.query['puter.app_instance_id'] ||
            req.query['error_from_within_iframe']
        ) {
            const eggs = [
                'puter in puter?',
                'Infinite recursion!',
                "what'chu cookin'?",
            ];
            const msg =
                (typeof req.query.message === 'string' && req.query.message) ||
                eggs[Math.floor(Math.random() * eggs.length)];
            res.send(this.#renderError(msg));
            return;
        }

        if (
            req.method === 'GET' &&
            req.path === '/' &&
            !actor &&
            guiTokenDigest === null &&
            !popupFrame &&
            !req.originalUrl.includes('?')
        ) {
            const page = await this.#anonymousHomePage(req, meta);
            res.vary('Accept-Encoding').type('html');
            // Listed first, gzip wins ties, so the browsers that send
            // `gzip, deflate, br` get the stored copy; one preferring br or
            // identity gets HTML for the middleware to encode.
            if (req.acceptsEncodings('gzip', 'br', 'identity') === 'gzip') {
                // Already encoded, so the compression middleware passes it through.
                res.setHeader('Content-Encoding', 'gzip');
                res.send(page.gzip);
            } else {
                res.send(page.html);
            }
            return;
        }

        const { html } = await this.#renderShell(
            { req, actor: actor ?? null, guiTokenDigest },
            meta,
            popupFrame,
        );
        res.send(html);
    }

    // -- Internals ----------------------------------------------------

    /**
     * One render per host at a time. A failed render, or one missing an addon's
     * markup, is served to the requests already waiting on it and not kept.
     */
    #anonymousHomePage(req: Request, meta: PageMeta): Promise<CachedShell> {
        const key = `${req.protocol}://${req.hostname}`;
        const cached = this.#anonymousHome.get(key);
        if (cached) return cached;
        const forget = () => {
            if (this.#anonymousHome.get(key) === rendering)
                this.#anonymousHome.delete(key);
        };
        const rendering: Promise<CachedShell> = (async () => {
            try {
                const { html, complete } = await this.#renderShell(
                    { req, actor: null, guiTokenDigest: null },
                    meta,
                );
                if (!complete) forget();
                return { html, gzip: gzipSync(html) };
            } catch (e) {
                forget();
                throw e;
            }
        })();
        this.#anonymousHome.set(key, rendering);
        return rendering;
    }

    async #renderShell(
        ctx: Pick<ShellContext, 'req' | 'guiTokenDigest'> & {
            actor: Actor | null;
        },
        meta: PageMeta,
        popupFrame?: PopupFrame,
    ): Promise<{ html: string; complete: boolean }> {
        const { req, actor, guiTokenDigest } = ctx;
        const env = this.config.env ?? 'prod';
        const bundled = env !== 'dev' || this.config.use_bundled_gui === true;
        const assetDir = env === 'dev' ? '/src' : '/dist';

        const captchaEnabled = Boolean(this.config.captcha?.enabled);
        const captchaRequired = {
            login: captchaEnabled,
            signup: captchaEnabled,
        };

        // Payload delivered to the client-side `gui(…)` boot function.
        // Order: extension-registered params → built-in config params →
        // per-request meta (so page-specific values win).
        const fileLibrary = fileLibraryFor(this.config, actor?.user.id);
        const guiParams: Record<string, unknown> = {
            ...this.#guiParams,
            ...(this.config.gui_params ?? {}),
            // The config flag wins, but an operator-set
            // `gui_params.disable_temp_users` must survive the override.
            disable_temp_users: Boolean(
                this.config.disable_user_signup ||
                this.config.gui_params?.disable_temp_users,
            ),
            // Deployment-wide switch, or per user via the domain allowlist.
            teams_ui: await this.#teamsUiFor(actor),
            file_library: fileLibrary,
            ...(fileLibrary.uploadLinks
                ? { upload_link_limits: UPLOAD_LINK_LIMITS }
                : {}),
            domain: this.config.domain,
            env,
            api_base_url: this.config.api_base_url,
            api_origin: this.config.api_base_url,
            app_origin: this.#originFromRequest(req),
            gui_origin: this.#originFromRequest(req),
            hosting_domain: this.config.static_hosting_domain,
            // The GUI loads the SDK itself in bundled mode, so it needs this
            // to serve its own build rather than the public CDN.
            puterjs_bundle:
                this.config.gui_puterjs_bundle ?? 'https://js.puter.com/v2/',
            asset_dir: assetDir,
            captchaRequired,
            // Whether notifications are dispatched through the events layer,
            // and so whether the GUI may take them from `puter.events`
            // instead of the socket wire.
            eventsNotifications: notificationsFoldInEnabled(this.config),
            ...meta,
            // After `meta`, so nothing page-specific can name the opener or
            // the pages a sign-in popup hands a session.
            ...(popupFrame ? { embed_host_origin: popupFrame.hostOrigin } : {}),
            first_party_session_origins:
                this.config.first_party_session_origins ?? [],
            authmeRelayOrigins: this.config.authmeRelayOrigins ?? [],
        };
        // Only ever this request's; without one the GUI asks for its token as
        // it always has.
        if (guiTokenDigest === undefined) delete guiParams.guiTokenDigest;
        else guiParams.guiTokenDigest = guiTokenDigest;

        const event: PuterGuiAddonsEvent = {
            req,
            path: req.path,
            logged_in_user: actor?.user ?? null,
            guiParams: { ...guiParams },
            bodyContent: '',
            headContent: '',
            prependHeadContent: '',
            prependBodyContent: '',
        };

        // Set when a listener throws, so the page is missing its markup.
        const emitMeta: EventMetadata = {};
        let complete = true;
        try {
            // emitAndWait — extensions mutate `bodyContent` / `headContent` /
            // `prependHeadContent` / `prependBodyContent` on `event`, and
            // `#buildHtml` reads those fields below. Plain `emit` would
            // return before the listeners ran.
            await this.clients.event.emitAndWait(
                'puter.gui.addons',
                event,
                emitMeta,
            );
            complete = emitMeta.listener_failed !== true;
        } catch (e) {
            complete = false;
            console.warn('[homepage] puter.gui.addons emit failed:', e);
        }

        const html = this.#buildHtml({
            meta,
            assetDir,
            bundled,
            manifest: this.#manifest,
            event,
            guiParams,
        });
        return { html, complete };
    }

    #buildHtml(args: {
        meta: PageMeta;
        assetDir: string;
        bundled: boolean;
        manifest: Manifest | null;
        event: PuterGuiAddonsEvent;
        guiParams: Record<string, unknown>;
    }): string {
        const { meta, assetDir, bundled, manifest, event, guiParams } = args;
        const e = encode;
        const title = meta.title;
        const description = meta.description ?? '';
        const shortDescription = meta.short_description ?? description;
        const company = meta.company ?? 'Puter Technologies Inc.';
        const canonical = meta.canonical_url ?? '';
        const socialImage = this.#validSocialImage(
            meta.social_media_image,
            assetDir,
        );

        const guiBundle = this.config.gui_bundle ?? '/dist/bundle.min.js';
        const guiCss = this.config.gui_css ?? '/dist/bundle.min.css';
        const puterJsBundle =
            this.config.gui_puterjs_bundle ?? 'https://js.puter.com/v2/';

        const manifestCss =
            !bundled && manifest?.css_paths
                ? manifest.css_paths
                      .map((p) => `<link rel="stylesheet" href="${p}">`)
                      .join('\n')
                : '';

        const serviceScriptTags = this.#serviceScripts
            .map((url) => `<script type="module" src="${url}"></script>`)
            .join('\n');

        const guiParamsJson = JSON.stringify(guiParams).replace(
            /</g,
            '\\u003c',
        );

        return `<!DOCTYPE html>
<html lang="en">
<head>
    <title>${e(title)}</title>
    ${SESSION_GATE}
    ${event.prependHeadContent}

    <link rel="preload" href="${guiBundle}" as="script" />
    ${bundled ? `<link rel="preload" href="${puterJsBundle}" as="script">` : ''}

    <meta name="author" content="${e(company)}">
    <meta name="description" content="${e(description.replace(/\n/g, ' ').trim())}">
    <meta name="facebook-domain-verification" content="e29w3hjbnnnypf4kzk2cewcdaxym1y" />
    <link rel="canonical" href="${e(canonical)}">

    <meta property="og:url" content="${e(canonical)}">
    <meta property="og:type" content="website">
    <meta property="og:title" content="${e(title)}">
    <meta property="og:description" content="${e(shortDescription.replace(/\n/g, ' ').trim())}">
    <meta property="og:image" content="${e(socialImage)}">

    <meta name="twitter:card" content="summary_large_image">
    <meta property="twitter:domain" content="puter.com">
    <meta property="twitter:url" content="${e(canonical)}">
    <meta name="twitter:title" content="${e(title)}">
    <meta name="twitter:description" content="${e(shortDescription.replace(/\n/g, ' ').trim())}">
    <meta name="twitter:image" content="${e(socialImage)}">

    <link rel="apple-touch-icon" sizes="57x57" href="${assetDir}/favicons/apple-icon-57x57.png">
    <link rel="apple-touch-icon" sizes="60x60" href="${assetDir}/favicons/apple-icon-60x60.png">
    <link rel="apple-touch-icon" sizes="72x72" href="${assetDir}/favicons/apple-icon-72x72.png">
    <link rel="apple-touch-icon" sizes="76x76" href="${assetDir}/favicons/apple-icon-76x76.png">
    <link rel="apple-touch-icon" sizes="114x114" href="${assetDir}/favicons/apple-icon-114x114.png">
    <link rel="apple-touch-icon" sizes="120x120" href="${assetDir}/favicons/apple-icon-120x120.png">
    <link rel="apple-touch-icon" sizes="144x144" href="${assetDir}/favicons/apple-icon-144x144.png">
    <link rel="apple-touch-icon" sizes="152x152" href="${assetDir}/favicons/apple-icon-152x152.png">
    <link rel="apple-touch-icon" sizes="180x180" href="${assetDir}/favicons/apple-icon-180x180.png">
    <link rel="icon" type="image/png" sizes="192x192" href="${assetDir}/favicons/android-icon-192x192.png">
    <link rel="icon" type="image/png" sizes="32x32" href="${assetDir}/favicons/favicon-32x32.png">
    <link rel="icon" type="image/png" sizes="96x96" href="${assetDir}/favicons/favicon-96x96.png">
    <link rel="icon" type="image/png" sizes="16x16" href="${assetDir}/favicons/favicon-16x16.png">
    <link rel="manifest" href="${assetDir}/manifest.json">
    <meta name="msapplication-TileColor" content="#ffffff">
    <meta name="msapplication-TileImage" content="${assetDir}/favicons/ms-icon-144x144.png">
    <meta name="theme-color" content="#ffffff">
    ${bundled ? `<link rel="stylesheet" href="${guiCss}">` : ''}

    <script>
        if ( ! window.service_script ) {
            window.service_script_api_promise = (() => {
                let resolve, reject;
                const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
                promise.resolve = resolve;
                promise.reject = reject;
                return promise;
            })();
            window.service_script = async fn => {
                try { await fn(await window.service_script_api_promise); }
                catch (e) { console.error('service_script(ERROR)', e); }
            };
        }
    </script>

    ${manifestCss}

    ${event.headContent}
</head>
<body>
    ${event.prependBodyContent}
    <script>window.puter_gui_enabled = true;</script>
    ${bundled ? "<script>window.gui_env = 'prod';</script>" : ''}

    <script src="${guiBundle}"></script>
    <script type="module">
    window.addEventListener('load', function() {
        gui(${guiParamsJson});
    });
    </script>
    ${serviceScriptTags}
    <div id="templates" style="display: none;"></div>

    ${event.bodyContent}
</body>
</html>`;
    }

    #renderError(message: string): string {
        return `<!DOCTYPE html>
<html>
<head>
    <style>
        body {
            box-sizing: border-box;
            margin: 0; height: 100vh; width: 100vw;
            background-color: #2f70ab; color: #f2f7f7;
            font-family: "Inter", "Helvetica Neue", HelveticaNeue, Helvetica, Arial, sans-serif;
            display: flex; align-items: center; justify-content: center;
        }
    </style>
</head>
<body>
    <h1>${encode(String(message), { mode: 'nonAsciiPrintable' })}</h1>
</body>
</html>`;
    }

    /**
     * The deployment-wide switch shows the teams UI to everyone; otherwise a
     * signed-in user on the domain allowlist (or already in a team) gets it.
     * The API gates real access either way — this only decides the render.
     */
    async #teamsUiFor(actor: Actor | null): Promise<boolean> {
        if (this.config.gui_params?.teams_ui === true) return true;
        const domains = this.config.teams_allowed_email_domains;
        if (!Array.isArray(domains) || domains.length === 0) return false;
        const user = actor?.user;
        if (typeof user?.id !== 'number') return false;
        try {
            return (
                (await this.services.team?.teamsAvailableTo(
                    user.id,
                    user.email ?? null,
                )) ?? false
            );
        } catch {
            return false;
        }
    }

    #originFromRequest(req: Request): string {
        // Prefer the pre-computed `config.origin` (protocol + domain + port).
        // Without it, non-80/443 deployments end up with URLs missing the
        // port, which breaks every self-referential fetch the GUI makes
        // (`/get-gui-token`, `/login`, `/signup`, …).
        if (this.config.origin) return this.config.origin;
        const domain = this.config.domain ?? req.hostname;
        return `${req.protocol}://${domain}`;
    }

    #validSocialImage(raw: string | undefined, assetDir: string): string {
        const fallback = `${assetDir}/images/screenshot.png`;
        if (!raw) return fallback;
        try {
            const url = new URL(raw);
            if (url.protocol !== 'http:' && url.protocol !== 'https:')
                return fallback;
        } catch {
            return fallback;
        }
        if (!/\.(png|jpg|jpeg|gif|webp)$/i.test(raw)) return fallback;
        return raw;
    }
}
