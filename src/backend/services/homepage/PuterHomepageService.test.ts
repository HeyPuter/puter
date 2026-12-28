/**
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

import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import express, { type Request, type Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PuterHomepageService } from './PuterHomepageService.js';

type EmitAndWait = (key: string, event: unknown, meta: unknown) => unknown;

const makeService = (
    config: Record<string, unknown> = {},
    emitAndWait: EmitAndWait = async () => undefined,
    services: Record<string, unknown> = {},
) => {
    const args = [
        { env: 'prod', domain: 'puter.test', ...config },
        { event: { emitAndWait: vi.fn(emitAndWait) } },
        {},
        services,
    ] as unknown as ConstructorParameters<typeof PuterHomepageService>;
    return new PuterHomepageService(...args);
};

const makeReq = (over: Partial<Request> = {}): Request =>
    ({
        query: {},
        path: '/',
        protocol: 'http',
        hostname: 'req-host.test',
        ...over,
    }) as unknown as Request;

describe('app browser embed shell', () => {
    it.each([
        [{ env: 'dev' }, '/sdk/puter.dev.js'],
        [{ env: 'prod' }, 'https://js.puter.com/v2/'],
        [{ gui_puterjs_bundle: '/custom-sdk.js' }, '/custom-sdk.js'],
    ])('uses the deployment SDK configuration %j', (config, sdkUrl) => {
        const service = makeService({
            ...config,
            api_base_url: 'https://api.deployment.test',
            domain: 'deployment.test',
        });
        const html = service.renderAppBrowserEmbed();
        const configJson = html.match(/id="app-browser-config">(.*?)<\/script>/)![1];
        expect(JSON.parse(configJson)).toEqual({
            apiOrigin: 'https://api.deployment.test', sdkUrl, guestApps: [], hostOrigin: null,
        });
        expect(html).toContain('/dist/apps-embed.min.js');
        expect(html).not.toContain('/dist/bundle.min.js');
        expect(html).not.toContain('gui(');
    });

    it.each([
        [{}, '/dist/apps-embed.min.js'],
        [
            { gui_bundle: 'https://gui-cdn.deployment.test/bundle.min.js' },
            'https://gui-cdn.deployment.test/apps-embed.min.js',
        ],
        [
            { gui_bundle: '/static/bundle.min.js?v=42' },
            '/static/apps-embed.min.js?v=42',
        ],
    ])('loads its script from beside the GUI bundle %j', (config, script) => {
        const html = makeService(config).renderAppBrowserEmbed();
        expect(html).toContain(`<script defer src="${script}"></script>`);
    });

    it('escapes configured values without breaking its JSON bootstrap', () => {
        const sdkUrl = '/sdk.js?value=</script><script>unexpected()</script>';
        const html = makeService({
            gui_params: { title: '<script>unexpected()</script>' },
            gui_puterjs_bundle: sdkUrl,
        }).renderAppBrowserEmbed();
        expect(html).not.toContain('<script>unexpected()');
        const configJson = html.match(/id="app-browser-config">(.*?)<\/script>/)![1];
        expect(JSON.parse(configJson).sdkUrl).toBe(sdkUrl);
    });

    it('carries the apps shown without a session, escaped', () => {
        const guestApps = [
            { name: 'notes', title: '</script><script>unexpected()</script>' },
        ];
        const html = makeService({}).renderAppBrowserEmbed({ guestApps });
        expect(html).not.toContain('<script>unexpected()');
        const configJson = html.match(/id="app-browser-config">(.*?)<\/script>/)![1];
        expect(JSON.parse(configJson).guestApps).toEqual(guestApps);
    });

    it('names the page framing it', () => {
        const html = makeService({}).renderAppBrowserEmbed({ hostOrigin: 'https://notes.deployment.test' });
        const configJson = html.match(/id="app-browser-config">(.*?)<\/script>/)![1];
        expect(JSON.parse(configJson).hostOrigin).toBe('https://notes.deployment.test');
    });
});

describe('feedback embed shell', () => {
    it('carries the framing page and API origin, and loads only its own script', () => {
        const html = makeService({
            api_base_url: 'https://api.deployment.test',
            gui_bundle: '/static/bundle.min.js?v=42',
        }).renderFeedbackEmbed({ hostOrigin: 'https://notes.deployment.test' });
        const configJson = html.match(/id="feedback-embed-config">(.*?)<\/script>/)![1];
        expect(JSON.parse(configJson)).toEqual({
            apiOrigin: 'https://api.deployment.test',
            hostOrigin: 'https://notes.deployment.test',
        });
        expect(html).toContain('<script defer src="/static/feedback-embed.min.js?v=42"></script>');
        expect(html).toContain('<link rel="stylesheet" href="/css/feedback-embed.css">');
        expect(html).toContain('<main id="feedback-embed"></main>');
        expect(html).not.toContain('bundle.min.js');
        expect(html).not.toContain('apps-embed');
    });

    it('carries no framing page when none is allowed', () => {
        const html = makeService({}).renderFeedbackEmbed({ hostOrigin: null });
        const configJson = html.match(/id="feedback-embed-config">(.*?)<\/script>/)![1];
        expect(JSON.parse(configJson).hostOrigin).toBeNull();
    });
});

/** Capture what the service sends, and return the rendered HTML. */
const render = async (
    service: PuterHomepageService,
    req: Request = makeReq(),
    meta: Record<string, unknown> = { title: 'Puter' },
    actor: unknown = null,
): Promise<string> => {
    let sent = '';
    const res = {
        send: (html: string) => {
            sent = html;
        },
    } as unknown as Response;
    await service.send(
        { req, res, actor } as never,
        meta as never,
    );
    return sent;
};

/** Pull the object literal passed to the client-side `gui(...)` bootstrap. */
const guiParamsOf = (html: string): Record<string, unknown> => {
    const match = /gui\((\{.*?\})\);/s.exec(html);
    if (!match) throw new Error('no gui() call in rendered page');
    return JSON.parse(match[1].replaceAll('\\u003c', '<'));
};

afterEach(() => {
    vi.restoreAllMocks();
});

describe('PuterHomepageService.onServerStart', () => {
    const writeManifest = async (contents: string): Promise<string> => {
        const dir = await mkdtemp(path.join(tmpdir(), 'puter-homepage-'));
        await writeFile(path.join(dir, 'puter-gui.json'), contents, 'utf8');
        return dir;
    };

    it('does nothing when no assets root is configured', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        await makeService().onServerStart();
        expect(warn).not.toHaveBeenCalled();
    });

    it('warns rather than throwing when the manifest is unreadable', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        await makeService({
            gui_assets_root: path.join(tmpdir(), 'no-such-gui-root'),
        }).onServerStart();
        expect(warn).toHaveBeenCalledWith(
            '[homepage] failed to load puter-gui.json:',
            expect.anything(),
        );
    });

    it('warns when the manifest has no entry for the configured profile', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const root = await writeManifest('{"production":{}}');
        await makeService({
            gui_assets_root: root,
            gui_profile: 'development',
        }).onServerStart();
        expect(warn).toHaveBeenCalledWith(
            '[homepage] puter-gui.json has no profile "development"',
        );
    });

    it('renders the profile stylesheets when serving unbundled assets', async () => {
        const root = await writeManifest(
            '{"development":{"css_paths":["/src/a.css","/src/b.css"]}}',
        );
        const service = makeService({
            env: 'dev',
            gui_assets_root: root,
        });
        await service.onServerStart();

        const html = await render(service);
        expect(html).toContain('<link rel="stylesheet" href="/src/a.css">');
        expect(html).toContain('<link rel="stylesheet" href="/src/b.css">');
        // Unbundled: no prod css bundle, no gui_env marker.
        expect(html).not.toContain("window.gui_env = 'prod'");
        expect(html).toContain('href="/src/favicons/favicon-16x16.png"');
    });

    it('serves the bundle when dev explicitly opts into bundled assets', async () => {
        const root = await writeManifest(
            '{"development":{"css_paths":["/src/a.css"]}}',
        );
        const service = makeService({
            env: 'dev',
            use_bundled_gui: true,
            gui_assets_root: root,
            gui_css: '/dist/custom.css',
            gui_bundle: '/dist/custom.js',
        });
        await service.onServerStart();

        const html = await render(service);
        expect(html).toContain(
            '<link rel="stylesheet" href="/dist/custom.css">',
        );
        expect(html).toContain('<script src="/dist/custom.js"></script>');
        expect(html).toContain("window.gui_env = 'prod'");
        // Manifest css belongs to the unbundled path only.
        expect(html).not.toContain('/src/a.css');
        // …but the asset dir still follows `env`.
        expect(html).toContain('href="/src/favicons/favicon-16x16.png"');
    });
});

describe('PuterHomepageService.send — puter-in-puter guard', () => {
    it('renders the error page instead of the shell when nested in an app instance', async () => {
        const html = await render(
            makeService(),
            makeReq({ query: { 'puter.app_instance_id': 'x' } as never }),
        );
        expect(html).not.toContain('window.puter_gui_enabled');
        expect(html).toMatch(/<h1>.+<\/h1>/);
    });

    it('shows the supplied message, escaped', async () => {
        const html = await render(
            makeService(),
            makeReq({
                query: {
                    error_from_within_iframe: '1',
                    message: 'boom <script>',
                } as never,
            }),
        );
        expect(html).toContain('<h1>boom &lt;script&gt;</h1>');
        expect(html).not.toContain('window.puter_gui_enabled');
    });
});

describe('PuterHomepageService — gui() parameters', () => {
    it('carries config, request-derived origins and per-page meta', async () => {
        const service = makeService({
            api_base_url: 'https://api.puter.test',
            static_hosting_domain: 'site.puter.test',
        });
        const html = await render(service, makeReq({ path: '/app/x' }), {
            title: 'Editor',
            description: 'desc',
            app: { name: 'editor' },
        });

        const params = guiParamsOf(html);
        expect(params).toMatchObject({
            domain: 'puter.test',
            env: 'prod',
            api_base_url: 'https://api.puter.test',
            api_origin: 'https://api.puter.test',
            hosting_domain: 'site.puter.test',
            asset_dir: '/dist',
            title: 'Editor',
            app: { name: 'editor' },
        });
        // No `config.origin`: fall back to the request's protocol + domain.
        expect(params.app_origin).toBe('http://puter.test');
        expect(params.gui_origin).toBe('http://puter.test');
    });

    it('prefers the configured origin over anything derived from the request', async () => {
        const service = makeService({ origin: 'https://puter.test:8443' });
        const params = guiParamsOf(await render(service));
        expect(params.app_origin).toBe('https://puter.test:8443');
    });

    it('falls back to the request hostname when no domain is configured', async () => {
        const service = makeService({ domain: undefined });
        const params = guiParamsOf(await render(service));
        expect(params.app_origin).toBe('http://req-host.test');
    });

    it('names the configured AuthMe relays', async () => {
        expect(
            guiParamsOf(await render(makeService())).authmeRelayOrigins,
        ).toEqual([]);
        const service = makeService({
            authmeRelayOrigins: ['https://relay.puter.test'],
        });
        expect(guiParamsOf(await render(service)).authmeRelayOrigins).toEqual([
            'https://relay.puter.test',
        ]);
    });

    it('reports captcha requirements from config', async () => {
        expect(
            guiParamsOf(await render(makeService())).captchaRequired,
        ).toEqual({ login: false, signup: false });
        expect(
            guiParamsOf(
                await render(makeService({ captcha: { enabled: true } })),
            ).captchaRequired,
        ).toEqual({ login: true, signup: true });
    });

    it('shows the teams UI to everyone with the deployment switch on', async () => {
        const on = makeService({ gui_params: { teams_ui: true } });
        expect(guiParamsOf(await render(on)).teams_ui).toBe(true);
        expect(guiParamsOf(await render(makeService())).teams_ui).toBe(false);
    });

    it('mirrors the file library switches', async () => {
        const service = makeService({ fileLibrary: { versions: true } });
        expect(guiParamsOf(await render(service)).file_library).toEqual({
            metadata: false,
            versions: true,
            publicLinks: false,
            uploadLinks: false,
        });
    });

    it('says what an upload link may be set to where there are any', async () => {
        const limitsOf = async (uploadLinks: boolean) =>
            guiParamsOf(
                await render(makeService({ fileLibrary: { uploadLinks } })),
            ).upload_link_limits;
        expect(await limitsOf(true)).toMatchObject({
            maxFiles: { default: 100, most: 10_000 },
        });
        expect(await limitsOf(false)).toBeUndefined();
    });

    it('has the file library on only for the accounts listed', async () => {
        const service = makeService({
            fileLibrary: { metadata: true, versions: true, userIds: [7] },
        });
        const libraryOf = async (actor?: { user: { id: number } }) =>
            guiParamsOf(await render(service, makeReq(), undefined, actor))
                .file_library;
        const off = {
            metadata: false,
            versions: false,
            publicLinks: false,
            uploadLinks: false,
        };
        expect(await libraryOf({ user: { id: 7 } })).toEqual({
            ...off,
            metadata: true,
            versions: true,
        });
        expect(await libraryOf({ user: { id: 8 } })).toEqual(off);
        expect(await libraryOf()).toEqual(off);
    });

    it('shows the teams UI per user on the domain allowlist, switch off', async () => {
        const teamsAvailableTo = vi.fn(async () => true);
        const service = makeService(
            { teams_allowed_email_domains: ['puter.com'] },
            undefined,
            { team: { teamsAvailableTo } },
        );

        const staff = { user: { id: 7, email: 'j@puter.com' } };
        expect(
            guiParamsOf(await render(service, makeReq(), undefined, staff))
                .teams_ui,
        ).toBe(true);
        expect(teamsAvailableTo).toHaveBeenCalledWith(7, 'j@puter.com');

        // Anonymous renders hide it; the API decides real access anyway.
        expect(guiParamsOf(await render(service)).teams_ui).toBe(false);

        teamsAvailableTo.mockResolvedValueOnce(false);
        expect(
            guiParamsOf(
                await render(service, makeReq(), undefined, {
                    user: { id: 9, email: 'x@gmail.com' },
                }),
            ).teams_ui,
        ).toBe(false);
    });

    it('advertises notification events only with the fold-in switched on', async () => {
        expect(
            guiParamsOf(await render(makeService())).eventsNotifications,
        ).toBe(false);
        expect(
            guiParamsOf(
                await render(makeService({ events: { enabled: true } })),
            ).eventsNotifications,
        ).toBe(false);
        expect(
            guiParamsOf(
                await render(
                    makeService({ events: { notificationsFoldIn: true } }),
                ),
            ).eventsNotifications,
        ).toBe(false);
        expect(
            guiParamsOf(
                await render(
                    makeService({
                        events: { enabled: true, notificationsFoldIn: true },
                    }),
                ),
            ).eventsNotifications,
        ).toBe(true);
    });

    it('disables temp users when signup is off or the operator asked for it', async () => {
        expect(
            guiParamsOf(await render(makeService())).disable_temp_users,
        ).toBe(false);
        expect(
            guiParamsOf(
                await render(makeService({ disable_user_signup: true })),
            ).disable_temp_users,
        ).toBe(true);
        // An operator-set gui_param must survive the config override.
        expect(
            guiParamsOf(
                await render(
                    makeService({
                        gui_params: { disable_temp_users: true, extra: 1 },
                    }),
                ),
            ),
        ).toMatchObject({ disable_temp_users: true, extra: 1 });
    });

    it('escapes `<` so the params payload cannot break out of the script tag', async () => {
        const service = makeService();
        service.setGuiParam('injected', '</script><img src=x>');
        const html = await render(service);
        expect(html).toContain('\\u003c/script>');
        expect(guiParamsOf(html).injected).toBe('</script><img src=x>');
    });
});

describe('PuterHomepageService — extension hooks', () => {
    it('renders registered service scripts after the boot script', async () => {
        const service = makeService();
        service.registerScript('https://cdn.test/a.js');
        service.registerScript('https://cdn.test/b.js');
        const html = await render(service);
        expect(html).toContain(
            '<script type="module" src="https://cdn.test/a.js"></script>',
        );
        expect(html.indexOf('https://cdn.test/a.js')).toBeGreaterThan(
            html.indexOf('window.addEventListener'),
        );
    });

    it('splices addon markup into the four documented slots', async () => {
        const service = makeService({}, async (_key, event) => {
            const e = event as Record<string, string>;
            e.prependHeadContent = '<!--PREPEND-HEAD-->';
            e.headContent = '<!--HEAD-->';
            e.prependBodyContent = '<!--PREPEND-BODY-->';
            e.bodyContent = '<!--BODY-->';
        });
        const html = await render(service);

        expect(html).toContain('<!--PREPEND-HEAD-->');
        expect(html).toContain('<!--HEAD-->');
        expect(html).toContain('<!--PREPEND-BODY-->');
        expect(html).toContain('<!--BODY-->');
        expect(html.indexOf('<!--PREPEND-HEAD-->')).toBeLessThan(
            html.indexOf('<!--HEAD-->'),
        );
        expect(html.indexOf('<!--PREPEND-BODY-->')).toBeLessThan(
            html.indexOf('<!--BODY-->'),
        );
    });

    it('still renders the shell when an addon listener throws', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const service = makeService({}, async () => {
            throw new Error('addon exploded');
        });
        const html = await render(service);
        expect(html).toContain('window.puter_gui_enabled = true');
        expect(warn).toHaveBeenCalledWith(
            '[homepage] puter.gui.addons emit failed:',
            expect.anything(),
        );
    });
});

describe('PuterHomepageService — social image validation', () => {
    const ogImage = (html: string): string =>
        /<meta property="og:image" content="([^"]*)">/.exec(html)![1];

    it('falls back to the bundled screenshot when unset', async () => {
        expect(ogImage(await render(makeService()))).toBe(
            '/dist/images/screenshot.png',
        );
    });

    it('accepts an absolute https image URL', async () => {
        expect(
            ogImage(
                await render(makeService(), makeReq(), {
                    title: 'Puter',
                    social_media_image: 'https://cdn.test/card.png',
                }),
            ),
        ).toBe('https://cdn.test/card.png');
    });

    it('rejects a non-http scheme, an unparsable URL, and a non-image extension', async () => {
        for (const raw of [
            'javascript:alert(1)//x.png',
            'not a url',
            'https://cdn.test/card.svg',
        ]) {
            expect(
                ogImage(
                    await render(makeService(), makeReq(), {
                        title: 'Puter',
                        social_media_image: raw,
                    }),
                ),
                raw,
            ).toBe('/dist/images/screenshot.png');
        }
    });
});

describe('PuterHomepageService — head metadata', () => {
    it('escapes meta values and flattens newlines in descriptions', async () => {
        const html = await render(makeService(), makeReq(), {
            title: 'Ti<tle>',
            description: 'line one\nline two',
            company: 'A & B',
            canonical_url: 'https://puter.test/?a=1&b=2',
        });
        expect(html).toContain('<title>Ti&lt;tle&gt;</title>');
        expect(html).toContain('content="line one line two"');
        expect(html).toContain('content="A &amp; B"');
        expect(html).toContain(
            '<link rel="canonical" href="https://puter.test/?a=1&amp;b=2">',
        );
        // No explicit short description — falls back to the long one.
        expect(html).toContain(
            '<meta property="og:description" content="line one line two">',
        );
    });

    it('uses the short description for social cards when supplied', async () => {
        const html = await render(makeService(), makeReq(), {
            title: 'Puter',
            description: 'long',
            short_description: 'short',
        });
        expect(html).toContain(
            '<meta property="og:description" content="short">',
        );
        expect(html).toContain('<meta name="description" content="long">');
    });
});

describe('PuterHomepageService — pre-paint session gate', () => {
    /** The gate's inline script, extracted so it can be run against a fake DOM. */
    const gateScript = (html: string): string => {
        const head = html.slice(0, html.indexOf('</head>'));
        const block = [...head.matchAll(/<script>([\s\S]*?)<\/script>/g)]
            .map((m) => m[1])
            .find((body) => body.includes('has-stored-session'));
        if (!block) throw new Error('no session gate script in rendered head');
        return block;
    };

    /** Run the gate with a given localStorage, and report the <html> classes. */
    const runGate = (
        html: string,
        storage: { getItem: (k: string) => string | null },
        search = '',
    ): string[] => {
        const classes = new Set<string>();
        const documentElement = {
            classList: {
                add: (c: string) => classes.add(c),
                remove: (c: string) => classes.delete(c),
            },
        };
        // eslint-disable-next-line no-new-func
        new Function(
            'localStorage',
            'document',
            'window',
            'location',
            gateScript(html),
        )(storage, { documentElement }, { addEventListener: () => {} }, { search });
        return [...classes];
    };

    it('hides opted-in markup for a browser holding a session token', async () => {
        const html = await render(makeService());
        expect(html).toContain(
            'html.has-stored-session .hide-if-logged-in{display:none!important}',
        );
        expect(
            runGate(html, { getItem: (k) => (k === 'auth_token_v2' ? 'tok' : null) }),
        ).toEqual(['has-stored-session']);
    });

    it('leaves the markup visible for anonymous visitors and crawlers', async () => {
        const html = await render(makeService());
        expect(runGate(html, { getItem: () => null })).toEqual([]);
    });

    it('hides it when the link names an account saved in this browser', async () => {
        const html = await render(makeService());
        const uuid = 'a1b2c3d4-0000-4000-8000-00000000beef';
        const gate = (search: string, saved: unknown) =>
            runGate(
                html,
                {
                    getItem: (k) =>
                        k === 'logged_in_users' ? JSON.stringify(saved) : null,
                },
                search,
            );
        const saved = [{ uuid, auth_token: 'tok' }];
        const hidden = ['has-stored-session'];

        expect(gate(`?topup=&user_uuid=${uuid}`, saved)).toEqual(hidden);
        expect(gate(`?user_uuid=${uuid.toUpperCase()}`, saved)).toEqual(hidden);

        expect(gate('', saved)).toEqual([]);
        expect(gate('?user_uuid=', saved)).toEqual([]);
        expect(gate('?user_uuid=someone-else', saved)).toEqual([]);
        expect(gate(`?user_uuid=${uuid}`, [{ uuid }])).toEqual([]);
        expect(gate(`?user_uuid=${uuid}`, null)).toEqual([]);
    });

    it('ignores a value under the retired token key', async () => {
        const html = await render(makeService());
        expect(
            runGate(html, { getItem: (k) => (k === 'auth_token' ? 'old' : null) }),
        ).toEqual([]);
    });

    it('fails open when storage is unreadable', async () => {
        const html = await render(makeService());
        expect(
            runGate(html, {
                getItem: () => {
                    throw new Error('storage blocked');
                },
            }),
        ).toEqual([]);
    });

    it('hands the markup back if the GUI never settles the guess', async () => {
        const html = await render(makeService());
        const classes = new Set<string>(['has-stored-session']);
        const listeners: Array<() => void> = [];
        const timers: Array<() => void> = [];
        const win: Record<string, unknown> = {
            addEventListener: (_e: string, fn: () => void) => listeners.push(fn),
        };
        // eslint-disable-next-line no-new-func
        new Function(
            'localStorage',
            'document',
            'window',
            'setTimeout',
            gateScript(html),
        )(
            { getItem: () => 'tok' },
            {
                documentElement: {
                    classList: {
                        add: (c: string) => classes.add(c),
                        remove: (c: string) => classes.delete(c),
                    },
                },
            },
            win,
            (fn: () => void) => timers.push(fn),
        );
        listeners.forEach((fn) => fn()); // window 'load'
        timers.forEach((fn) => fn()); // the failsafe deadline
        expect([...classes]).toEqual([]);

        // ...and stands down once `initgui` has ruled on the token.
        const settled = new Set<string>(['has-stored-session']);
        const settledTimers: Array<() => void> = [];
        const settledListeners: Array<() => void> = [];
        // eslint-disable-next-line no-new-func
        new Function(
            'localStorage',
            'document',
            'window',
            'setTimeout',
            gateScript(html),
        )(
            { getItem: () => 'tok' },
            {
                documentElement: {
                    classList: {
                        add: (c: string) => settled.add(c),
                        remove: (c: string) => settled.delete(c),
                    },
                },
            },
            {
                addEventListener: (_e: string, fn: () => void) =>
                    settledListeners.push(fn),
                __puter_session_settled: true,
            },
            (fn: () => void) => settledTimers.push(fn),
        );
        settledListeners.forEach((fn) => fn());
        settledTimers.forEach((fn) => fn());
        expect([...settled]).toEqual(['has-stored-session']);
    });

    it('renders the gate ahead of any extension-contributed markup', async () => {
        const service = makeService({}, async (_key, event) => {
            const e = event as { prependHeadContent: string; prependBodyContent: string };
            e.prependHeadContent += '<meta name="from-extension">';
            e.prependBodyContent += '<main class="hide-if-logged-in">landing</main>';
        });
        const html = await render(service);
        expect(html.indexOf('has-stored-session')).toBeLessThan(
            html.indexOf('<meta name="from-extension">'),
        );
        expect(html.indexOf('has-stored-session')).toBeLessThan(
            html.indexOf('<main class="hide-if-logged-in">'),
        );
    });
});

describe('PuterHomepageService service worker', () => {
    const makeGuiRoot = async (): Promise<string> => {
        const root = await mkdtemp(path.join(tmpdir(), 'puter-sw-'));
        await mkdir(path.join(root, 'src'));
        await mkdir(path.join(root, 'dist'));
        await writeFile(path.join(root, 'src', 'sw.js'), '// src worker\n');
        await writeFile(path.join(root, 'dist', 'sw.js'), '// dist worker\n');
        return root;
    };

    it('has no source without a GUI assets root or a built worker', async () => {
        expect(await makeService().serviceWorkerSource()).toBeNull();
        const root = await mkdtemp(path.join(tmpdir(), 'puter-sw-'));
        expect(
            await makeService({ gui_assets_root: root }).serviceWorkerSource(),
        ).toBeNull();
    });

    it('serves the built worker in prod and the source copy in dev', async () => {
        const root = await makeGuiRoot();
        expect(
            await makeService({ gui_assets_root: root }).serviceWorkerSource(),
        ).toBe('// dist worker\n');
        expect(
            await makeService({
                gui_assets_root: root,
                env: 'dev',
            }).serviceWorkerSource(),
        ).toBe('// src worker\n');
    });

    it('imports each registered script on its own, once, ahead of the worker', async () => {
        const root = await makeGuiRoot();
        const service = makeService({ gui_assets_root: root });
        service.registerServiceWorkerScript('/ext/a.js');
        service.registerServiceWorkerScript('/ext/b.js?v=2');
        service.registerServiceWorkerScript('/ext/a.js');
        const source = (await service.serviceWorkerSource()) ?? '';
        const lines = source.split('\n');
        expect(lines[0]).toMatch(/^try \{ importScripts\("\/ext\/a\.js"\); \}/);
        expect(lines[1]).toMatch(
            /^try \{ importScripts\("\/ext\/b\.js\?v=2"\); \}/,
        );
        expect(lines.slice(2).join('\n')).toBe('// dist worker\n');

        // A first script that fails to load leaves the second one loading.
        const loaded: string[] = [];
        const importScripts = (url: string) => {
            if (url === '/ext/a.js') throw new Error('network');
            loaded.push(url);
        };
        const quiet = { error: () => {} };
        new Function('importScripts', 'console', source)(importScripts, quiet);
        expect(loaded).toEqual(['/ext/b.js?v=2']);
    });

    it('takes only same-origin absolute paths as worker scripts', () => {
        const service = makeService();
        for (const bad of [
            'ext/a.js',
            '//example.com/a.js',
            'https://example.com/a.js',
            '/\\example.com/a.js',
            '/a b.js',
        ]) {
            expect(() => service.registerServiceWorkerScript(bad)).toThrow();
        }
    });
});

describe('PuterHomepageService — signed-out homepage cache', () => {
    const homeReq = (over: Record<string, unknown> = {}) =>
        makeReq({
            method: 'GET',
            originalUrl: '/',
            acceptsEncodings: (...encodings: string[]) => encodings[0],
            ...over,
        } as never);

    /** Sends the shell and records what reached the response. */
    const sendHome = async (
        service: PuterHomepageService,
        req: Request = homeReq(),
        ctx: Record<string, unknown> = {},
    ) => {
        const sent: {
            body?: string | Buffer;
            headers: Record<string, string>;
        } = { headers: {} };
        const res = {
            vary: () => res,
            type: () => res,
            setHeader: (name: string, value: string) => {
                sent.headers[name] = value;
                return res;
            },
            send: (body: string | Buffer) => {
                sent.body = body;
            },
        } as unknown as Response;
        await service.send(
            { req, res, actor: null, guiTokenDigest: null, ...ctx } as never,
            { title: 'Puter' } as never,
        );
        return sent;
    };

    const addonBody = () => {
        let renders = 0;
        const emit = vi.fn(async (_key: string, event: unknown) => {
            (event as { bodyContent: string }).bodyContent +=
                `<p>render ${++renders}</p>`;
        });
        return emit;
    };

    afterEach(() => {
        vi.useRealTimers();
    });

    it('renders once and sends the same gzipped page to every visitor', async () => {
        const emit = addonBody();
        const service = makeService({}, emit);

        const first = await sendHome(service);
        const second = await sendHome(service);

        expect(emit).toHaveBeenCalledTimes(1);
        expect(first.headers['Content-Encoding']).toBe('gzip');
        expect(second.body).toBe(first.body);
        const html = gunzipSync(first.body as Buffer).toString('utf8');
        expect(html).toContain('<p>render 1</p>');
        expect(html).toContain('window.puter_gui_enabled');
    });

    it('sends the cached page uncompressed to a client without gzip', async () => {
        const service = makeService({}, addonBody());
        await sendHome(service);
        const plain = await sendHome(
            service,
            homeReq({ acceptsEncodings: () => 'identity' }),
        );
        expect(plain.headers['Content-Encoding']).toBeUndefined();
        expect(plain.body).toContain('<p>render 1</p>');
    });

    it.each([
        ['gzip, deflate, br, zstd', 'gzip'],
        ['br, gzip;q=0.5', undefined],
        ['identity;q=1, gzip;q=0.1', undefined],
        ['', undefined],
    ])(
        'negotiates Accept-Encoding %j to %s',
        async (acceptEncoding, encoding) => {
            const real = Object.create(express.request) as Request;
            real.headers = { 'accept-encoding': acceptEncoding };
            const service = makeService({}, addonBody());
            const sent = await sendHome(
                service,
                homeReq({
                    acceptsEncodings: real.acceptsEncodings.bind(real),
                }),
            );
            expect(sent.headers['Content-Encoding']).toBe(encoding);
        },
    );

    it('renders concurrent first visits once', async () => {
        const emit = addonBody();
        const service = makeService({}, emit);
        await Promise.all([sendHome(service), sendHome(service)]);
        expect(emit).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['a signed-in visitor', {}, { actor: { user: { id: 1 } } }],
        ['a session cookie', {}, { guiTokenDigest: undefined }],
        ['a popup embed', {}, { popupFrame: { hostOrigin: null } }],
        [
            'a query string',
            {
                originalUrl: '/?embedded_in_popup=true',
                query: { embedded_in_popup: 'true' },
            },
            {},
        ],
        ['an empty query string', { originalUrl: '/?&' }, {}],
        ['another path', { path: '/settings' }, {}],
        ['a HEAD request', { method: 'HEAD' }, {}],
    ])('renders every time for %s', async (_label, reqOver, ctx) => {
        const emit = addonBody();
        const service = makeService({}, emit);
        const req = homeReq(reqOver);
        const { popupFrame, ...rest } = ctx as { popupFrame?: unknown };
        for (let i = 0; i < 2; i++) {
            const res = { send: () => undefined } as unknown as Response;
            await service.send(
                { req, res, actor: null, guiTokenDigest: null, ...rest } as never,
                { title: 'Puter' } as never,
                popupFrame as never,
            );
        }
        expect(emit).toHaveBeenCalledTimes(2);
    });

    it("doesn't keep a page an addon failed to render into", async () => {
        let renders = 0;
        const emit = vi.fn(
            async (
                _key: string,
                event: unknown,
                meta: { listener_failed?: boolean },
            ) => {
                if (++renders === 1) {
                    meta.listener_failed = true;
                    return;
                }
                (event as { bodyContent: string }).bodyContent +=
                    '<p>addon</p>';
            },
        );
        const service = makeService({}, emit as never);

        const first = await sendHome(service);
        const second = await sendHome(service);
        const third = await sendHome(service);

        expect(emit).toHaveBeenCalledTimes(2);
        const html = (sent: { body?: string | Buffer }) =>
            gunzipSync(sent.body as Buffer).toString('utf8');
        expect(html(first)).not.toContain('<p>addon</p>');
        expect(html(second)).toContain('<p>addon</p>');
        expect(third.body).toBe(second.body);
    });

    it('a failed render that outlived its entry leaves the newer page cached', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        let failFirst!: (e: Error) => void;
        let renders = 0;
        const emit = vi.fn(async () => {
            if (++renders === 1)
                await new Promise((_resolve, reject) => {
                    failFirst = reject;
                });
        });
        const service = makeService({}, emit as never);

        const slow = sendHome(service);
        await vi.waitFor(() => expect(emit).toHaveBeenCalledTimes(1));
        vi.setSystemTime(Date.now() + 60_001);
        await sendHome(service);
        // The emit failure is caught, so the stale render still answers.
        failFirst(new Error('listener exploded'));
        await slow;
        await sendHome(service);

        expect(emit).toHaveBeenCalledTimes(2);
    });

    it('keeps a page per host', async () => {
        const emit = addonBody();
        const service = makeService({}, emit);
        await sendHome(service, homeReq({ hostname: 'a.test' }));
        await sendHome(service, homeReq({ hostname: 'b.test' }));
        await sendHome(service, homeReq({ hostname: 'a.test' }));
        expect(emit).toHaveBeenCalledTimes(2);
    });

    it('renders again once the page is a minute old', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const emit = addonBody();
        const service = makeService({}, emit);
        await sendHome(service);
        vi.setSystemTime(Date.now() + 60_001);
        const later = await sendHome(service);
        expect(emit).toHaveBeenCalledTimes(2);
        expect(gunzipSync(later.body as Buffer).toString('utf8')).toContain(
            '<p>render 2</p>',
        );
    });
});
