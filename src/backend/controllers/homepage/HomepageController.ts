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

import express from 'express';
import path from 'node:path';
import { PuterController } from '../types.js';
import { rememberDevice } from '../auth/knownDevice.js';
import { owesProofOnFile } from '../auth/webSession.js';
import { isPlainUserActor } from '../../core/actor.js';
import type { PuterRouter } from '../../core/http/PuterRouter';
import { HttpError } from '../../core/http/HttpError.js';
import {
    embedHostOrigin,
    type EmbedFramingConfig,
} from '../../util/embedHost.js';
import type { UserRow } from '../../stores/user/UserStore';
import type {
    PuterHomepageService,
    PageMeta,
    PopupFrame,
    ShellContext,
} from '../../services/homepage/PuterHomepageService';

/**
 * GUI popups a first-party page can show in a frame at `/embed/<action>`,
 * instead of opening `/action/<action>` in a window, plus the upgrade and
 * top-up dialogs, which it would otherwise open in a dashboard tab, and the
 * email confirmation, which it otherwise can't show.
 */
export const FRAMED_POPUP_ACTIONS = [
    'sign-in',
    'show-open-file-picker',
    'show-save-file-picker',
    'show-directory-picker',
    'upgrade',
    'top-up',
    'request-email-confirmation',
    'attach-custom-domain',
    'detach-custom-domain',
] as const;

/** `frame-ancestors` for an `/embed/*` page: the GUI and {@link embedHostOrigin}. */
export function embedFrameAncestors(
    config: EmbedFramingConfig,
    referer: string | undefined,
): string {
    const host = embedHostOrigin(config, referer);
    return host ? `'self' ${host}` : "'self'";
}

/**
 * Routes that render the Puter GUI shell, plus a catch-all static fallback
 * under `<gui_assets_root>/src` for non-dist/src paths (images, fonts, lib
 * files referenced from the shell).
 *
 * All root-subdomain-only. Registered last in the controller list so the static
 * catch-all doesn't shadow specific API routes.
 */
export class HomepageController extends PuterController {
    registerRoutes(router: PuterRouter) {
        const homepage = this.services
            .homepage as unknown as PuterHomepageService;

        const defaultMeta = (req: express.Request): PageMeta => ({
            title: String(this.config.gui_params?.title ?? 'Puter'),
            description: String(
                this.config.gui_params?.short_description ?? '',
            ),
            short_description: String(
                this.config.gui_params?.short_description ?? '',
            ),
            company: 'Puter Technologies Inc.',
            canonical_url: `${req.protocol}://${this.config.domain ?? req.hostname}${req.path}`,
            social_media_image: String(
                this.config.gui_params?.social_media_image ?? '',
            ),
        });

        const sendShell = async (
            req: express.Request,
            res: express.Response,
            metaOverrides: Partial<PageMeta> = {},
            popupFrame?: PopupFrame,
        ) => {
            const meta = { ...defaultMeta(req), ...metaOverrides };
            const actor =
                (
                    req as express.Request & {
                        actor?: Parameters<typeof homepage.send>[0]['actor'];
                    }
                ).actor ?? null;
            this.#seedKnownDevice(req, res, actor);
            await homepage.send(
                {
                    req,
                    res,
                    actor,
                    guiTokenDigest: this.#guiTokenDigest(req, actor),
                },
                meta,
                popupFrame,
            );
        };

        // -- Root + path-aliased shell routes ------------------------

        router.get('/', {}, (req, res) => sendShell(req, res));

        /**
         * Headers shared by the `/embed/*` pages; false when the request was
         * redirected instead. SDK bootstrap parameters must not change an
         * embed's account or API origin, so a query string is dropped. Checked
         * on the raw URL; `req.query` drops pairs past the parser's limit.
         */
        const prepareEmbed = (
            req: express.Request,
            res: express.Response,
            path: string,
        ): boolean => {
            if (req.originalUrl.includes('?')) {
                res.redirect(path);
                return false;
            }
            res.removeHeader('X-Frame-Options');
            res.setHeader(
                'Content-Security-Policy',
                `frame-ancestors ${embedFrameAncestors(this.config, req.get('referer'))}`,
            );
            res.setHeader('Cache-Control', 'no-store');
            return true;
        };

        router.get('/embed/apps', {}, async (req, res) => {
            if (!prepareEmbed(req, res, '/embed/apps')) return;
            // Shown to visitors without a session; a signed-in embed fetches
            // its own list, so a failure here only costs signed-out visitors.
            const guestApps = await this.services.recommendedApps
                .getRecommendedApps()
                .catch((): Array<Record<string, unknown>> => []);
            res.send(
                homepage.renderAppBrowserEmbed({
                    guestApps,
                    hostOrigin: embedHostOrigin(
                        this.config,
                        req.get('referer'),
                    ),
                }),
            );
        });

        router.get('/embed/feedback', {}, (req, res) => {
            if (!prepareEmbed(req, res, '/embed/feedback')) return;
            // The feedback is recorded against this origin, which
            // frame-ancestors has just pinned to the actual framing page.
            res.send(
                homepage.renderFeedbackEmbed({
                    hostOrigin: embedHostOrigin(
                        this.config,
                        req.get('referer'),
                    ),
                }),
            );
        });

        // The GUI runs the popup's own boot, answering the framing page
        // instead of an opener.
        for (const action of FRAMED_POPUP_ACTIONS) {
            const embedPath = `/embed/${action}`;
            router.get(embedPath, {}, async (req, res) => {
                // Routes match case-insensitively and with a trailing slash,
                // and the shell boots the desktop for any other spelling, so
                // only the exact one may be framed.
                if (req.originalUrl !== embedPath) {
                    res.redirect(embedPath);
                    return;
                }
                if (!prepareEmbed(req, res, embedPath)) return;
                await sendShell(
                    req,
                    res,
                    {},
                    {
                        hostOrigin: embedHostOrigin(
                            this.config,
                            req.get('referer'),
                        ),
                    },
                );
            });
        }

        // Old settings links land on the dashboard's Home tab.
        router.get('/settings', {}, (_req, res) =>
            res.redirect('/dashboard#home'),
        );
        router.get('/settings/*splat', {}, (_req, res) =>
            res.redirect('/dashboard#home'),
        );

        router.get('/dashboard', {}, (req, res) => sendShell(req, res));
        router.get('/dashboard/', {}, (req, res) => sendShell(req, res));

        const queryOf = (req: express.Request) => {
            const separator = req.originalUrl.indexOf('?');
            return separator === -1 ? '' : req.originalUrl.slice(separator);
        };

        // Old desktop links land on the dashboard, query intact.
        router.get('/desktop', {}, (req, res) =>
            res.redirect(`/${queryOf(req)}`),
        );
        router.get('/desktop/', {}, (req, res) =>
            res.redirect(`/${queryOf(req)}`),
        );

        // Old change-username links land on the dashboard's Account tab.
        router.get('/action/change-username', {}, (_req, res) =>
            res.redirect('/dashboard#account'),
        );
        router.get('/action/*splat', {}, (req, res) => sendShell(req, res));

        // Old links to a user's public folder land on the dashboard.
        router.get('/@:username', {}, (_req, res) => res.redirect('/'));

        // Apps have no page here. An old `puter.fs.getShareLink()` link names
        // its file in `?file=`, which the dashboard's Files tab shows.
        const appPage = (req: express.Request, res: express.Response) => {
            const file = req.query.file;
            if (typeof file !== 'string' || file === '') {
                throw new HttpError(404, 'Not Found', {
                    legacyCode: 'not_found',
                });
            }
            res.redirect(`/dashboard?file=${encodeURIComponent(file)}`);
        };
        router.get('/app/:name', {}, appPage);
        router.get('/desktop/app/:name', {}, appPage);

        // Old /show links open the path in the dashboard's Files tab, query intact.
        router.get('/show/*splat', {}, (req, res) => {
            const filePath = req.path.slice('/show'.length);
            res.redirect(`/dashboard${queryOf(req)}#files${filePath}`);
        });

        // -- /sw.js - the service worker, scoped to the whole origin --

        router.get('/sw.js', { subdomain: '' }, async (_req, res) => {
            const source = await homepage.serviceWorkerSource();
            if (source === null) {
                res.status(404).send('Not found');
                return;
            }
            res.set('Content-Type', 'text/javascript; charset=utf-8');
            res.set('Cache-Control', 'no-cache');
            res.set('Service-Worker-Allowed', '/');
            res.send(source);
        });

        // -- Fallback static mount -----------------------------------
        // Serves lingering GUI assets (images, fonts, lib files, etc.)
        // out of <gui_assets_root>/src. Falls through to the 404 handler
        // when the file doesn't exist.
        if (this.config.gui_assets_root) {
            router.use(
                '/',
                { subdomain: '' },
                express.static(path.join(this.config.gui_assets_root, 'src')),
            );
        }
    }

    /**
     * Records the device behind a signed-in GUI page load, so browsers signed
     * in before devices were recorded count as known. Top-level loads only: a
     * framed page can't keep the SameSite=Lax cookie. The cookie is set before
     * the page is sent; the record update runs on without holding the page.
     */
    #seedKnownDevice(
        req: express.Request,
        res: express.Response,
        actor: ShellContext['actor'],
    ): void {
        if (req.tokenSource !== 'cookie') return;
        if (req.headers['sec-fetch-dest'] !== 'document') return;
        if (!actor || !isPlainUserActor(actor)) return;
        if (actor.session?.kind !== 'web' || actor.session.parentUid) return;
        if (actor.session.openedOwingProofOnFile) return;
        if (owesProofOnFile(actor.user)) return;
        const { uuid, hasPassword, email } = actor.user;
        if (!uuid || (!hasPassword && !email)) return;
        void (async () => {
            try {
                await rememberDevice(req, res, uuid, {
                    config: this.config,
                    token: this.services.token,
                    kv: this.stores.kv,
                });
            } catch (e) {
                console.warn('[known-device] page-load record failed:', e);
            }
        })();
    }

    /**
     * Lets the GUI skip `/get-gui-token`, which reads the session cookie: the
     * digest of the token it would hand over, null when there is no session
     * cookie (either name the auth probe reads), and undefined (the GUI asks)
     * when a cookie didn't resolve to a session.
     */
    #guiTokenDigest(
        req: express.Request,
        actor: ShellContext['actor'],
    ): string | null | undefined {
        if (req.tokenSource === 'cookie') {
            if (!actor || !isPlainUserActor(actor) || !actor.session?.uid) {
                return undefined;
            }
            return this.services.auth.guiTokenDigest(
                actor.user as UserRow,
                actor.session.uid,
            );
        }
        const cookies = (req.cookies ?? {}) as Record<string, unknown>;
        const hasSessionCookie = [
            this.config.cookie_name,
            'puter_token_v2',
        ].some(
            (name) =>
                !!name &&
                typeof cookies[name] === 'string' &&
                cookies[name] !== '',
        );
        return hasSessionCookie ? undefined : null;
    }
}
