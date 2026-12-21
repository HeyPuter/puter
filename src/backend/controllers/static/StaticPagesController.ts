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

import type { Request, Response } from 'express';
import { PuterController } from '../types.js';
import type { PuterRouter } from '../../core/http/PuterRouter';
import { HttpError } from '../../core/http/HttpError.js';
import { renderLinkPage } from '../../util/linkPage.js';
import { unsubscribeTokenValid } from '../../util/unsubscribeLink.js';

/**
 * One-off user-facing pages.
 *
 * /robots.txt — static text /sitemap.xml — docs + approved apps /unsubscribe —
 * sets `user.unsubscribed` from a signed email link (GET confirms, POST
 * applies) /confirm-email-by-token — email-link confirmation flow (GET names
 * the account, POST confirms; distinct from the POST /confirm-email JSON API
 * used by the in-app code-entry form)
 *
 * All root-subdomain-only, all unauthenticated (the confirm/unsubscribe tokens
 * in the query string are the auth).
 */
/**
 * Unauthenticated pages reached from a token-bearing email link. Matches what
 * the emailSend extension already applies to its own link pages.
 */
const TOKEN_LINK_LIMIT = {
    scope: 'token-link-page',
    limit: 30,
    window: 60_000,
    key: 'ip' as const,
};

/** A sitemap holds at most 50,000 URLs; one goes to the docs. */
const SITEMAP_MAX_APPS = 49_999;

const escapeHtml = (value: string) =>
    value.replace(
        /[&<>"']/g,
        (c) =>
            ({
                '&': '&amp;',
                '<': '&lt;',
                '>': '&gt;',
                '"': '&quot;',
                "'": '&#39;',
            })[c] as string,
    );

/** Token-bearing link pages: never cached, never leaked as a Referer. */
const protectTokenLinkResponse = (res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
};

export class StaticPagesController extends PuterController {
    registerRoutes(router: PuterRouter) {
        const origin = this.config.origin;
        const page = (
            icon: string,
            title: string,
            msg: string,
            color: string,
            action = '',
        ) => renderLinkPage(this.config, { icon, title, msg, color, action });
        const err = (msg: string) =>
            page('&#10005;', 'Something went wrong', msg, '#e53e3e');
        const ok = (msg: string) => page('&#10003;', 'Success', msg, '#38a169');

        // -- /robots.txt ---------------------------------------------
        router.get('/robots.txt', {}, (req, res) => {
            const domain = this.config.domain ?? req.hostname;
            const disallowed = [
                'AhrefsBot',
                'BLEXBot',
                'DotBot',
                'ia_archiver',
                'MJ12bot',
                'SearchmetricsBot',
                'SemrushBot',
            ];
            const body =
                disallowed
                    .map((ua) => `User-agent: ${ua}\nDisallow: /\n`)
                    .join('\n') +
                `\nSitemap: ${req.protocol}://${domain}/sitemap.xml\n`;
            res.type('text/plain').send(body);
        });

        // -- /sitemap.xml --------------------------------------------
        router.get(
            '/sitemap.xml',
            {
                // Unauthenticated and runs a full-table scan over approved
                // apps on every request, with no response cache in front.
                rateLimit: {
                    scope: 'sitemap',
                    limit: 10,
                    window: 60_000,
                    key: 'ip',
                },
            },
            async (req, res) => {
                const domain = this.config.domain ?? req.hostname;
                const origin = `${req.protocol}://${domain}`;
                const names = await this.stores.app.listApprovedNames({
                    limit: SITEMAP_MAX_APPS,
                });
                const urls = [
                    `<url><loc>${req.protocol}://docs.${domain}/</loc></url>`,
                    ...names.map(
                        (name) => `<url><loc>${origin}/app/${name}</loc></url>`,
                    ),
                ];
                const body =
                    '<?xml version="1.0" encoding="UTF-8"?>' +
                    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
                    urls.join('') +
                    '</urlset>';
                res.type('application/xml').send(body);
            },
        );

        // -- /unsubscribe --------------------------------------------
        // Mail scanners and link previews fetch GET links, so GET only asks
        // and the form's POST makes the change. A link must carry a token
        // that verifies for its user_uuid; one without changes nothing.
        const accountSettings = `<a href="${origin}/dashboard#account">account settings</a>`;
        const resubscribe = `You can turn them back on in your ${accountSettings}.`;
        const linkNotValid = page(
            '!',
            'Link not valid',
            `This unsubscribe link isn't valid. To stop notification emails, <a href="${origin}/action/login">log in</a> and turn them off in your ${accountSettings}.`,
            '#dd6b20',
        );

        /** The link's user and token, or null unless the token verifies. */
        const signedLink = (req: Request) => {
            const userUuid =
                typeof req.query.user_uuid === 'string'
                    ? req.query.user_uuid
                    : '';
            const token =
                typeof req.query.token === 'string' ? req.query.token : '';
            if (
                !userUuid ||
                !token ||
                !unsubscribeTokenValid(
                    userUuid,
                    token,
                    this.config.jwt_secret_v2,
                )
            ) {
                return null;
            }
            return { userUuid, token };
        };

        router.get(
            '/unsubscribe',
            { rateLimit: TOKEN_LINK_LIMIT },
            async (req, res) => {
                protectTokenLinkResponse(res);
                const link = signedLink(req);
                if (!link) {
                    res.status(403).send(linkNotValid);
                    return;
                }
                const user = await this.stores.user.getByUuid(link.userUuid);
                if (!user) {
                    res.send(err('User not found.'));
                    return;
                }
                if (user.unsubscribed) {
                    res.send(
                        ok(`You are already unsubscribed. ${resubscribe}`),
                    );
                    return;
                }
                const formAction = `/unsubscribe?user_uuid=${encodeURIComponent(link.userUuid)}&amp;token=${encodeURIComponent(link.token)}`;
                res.send(
                    page(
                        '&#9993;',
                        'Unsubscribe',
                        'Stop notification and marketing emails to this account?',
                        '#3182ce',
                        `<form method="post" action="${formAction}"><button type="submit">Unsubscribe</button></form>`,
                    ),
                );
            },
        );

        router.post(
            '/unsubscribe',
            { rateLimit: TOKEN_LINK_LIMIT },
            async (req, res) => {
                protectTokenLinkResponse(res);
                const link = signedLink(req);
                if (!link) {
                    res.status(403).send(linkNotValid);
                    return;
                }
                const user = await this.stores.user.getByUuid(link.userUuid);
                if (!user) {
                    res.send(err('User not found.'));
                    return;
                }
                if (!user.unsubscribed) {
                    await this.stores.user.update(user.id, {
                        unsubscribed: 1,
                    });
                }
                res.send(
                    ok(
                        `You have successfully unsubscribed from notification and marketing emails. ${resubscribe}`,
                    ),
                );
            },
        );

        // -- /confirm-email-by-token ---------------------------------
        // GET only names the account and asks; the form's POST confirms, so
        // a link fetched by a mail scanner or opened by someone else's hand
        // confirms nothing.

        /** The link's user and token, or the page to answer with instead. */
        const confirmLink = async (req: Request) => {
            const userUuid =
                typeof req.query.user_uuid === 'string'
                    ? req.query.user_uuid
                    : undefined;
            const token =
                typeof req.query.token === 'string'
                    ? req.query.token
                    : undefined;
            if (!userUuid) return { page: err('user_uuid is required') };
            if (!token) return { page: err('token is required') };

            const user = await this.stores.user.getByProperty(
                'uuid',
                userUuid,
                { force: true },
            );
            if (!user) return { page: err('user not found.') };
            if (user.email_confirmed) {
                return { page: ok('Email already confirmed.') };
            }
            if (user.email_confirm_token !== token) {
                return { page: err('invalid token.') };
            }
            return { user, userUuid, token };
        };

        router.get(
            '/confirm-email-by-token',
            { rateLimit: TOKEN_LINK_LIMIT },
            async (req, res) => {
                protectTokenLinkResponse(res);
                const link = await confirmLink(req);
                if ('page' in link) {
                    res.send(link.page);
                    return;
                }
                const username = escapeHtml(String(link.user.username ?? ''));
                const formAction = `/confirm-email-by-token?user_uuid=${encodeURIComponent(link.userUuid)}&amp;token=${encodeURIComponent(link.token)}`;
                res.send(
                    page(
                        '&#9993;',
                        'Confirm your email',
                        `Confirm this email address for the Puter account <strong>${username}</strong>? If you didn't create this account, ignore this page.`,
                        '#3182ce',
                        `<form method="post" action="${formAction}"><button type="submit">Confirm email</button></form>`,
                    ),
                );
            },
        );

        router.post(
            '/confirm-email-by-token',
            { rateLimit: TOKEN_LINK_LIMIT },
            async (req, res) => {
                protectTokenLinkResponse(res);
                const link = await confirmLink(req);
                if ('page' in link) {
                    res.send(link.page);
                    return;
                }

                try {
                    await this.services.signup.confirmEmail(link.user);
                } catch (e) {
                    if (!(e instanceof HttpError)) throw e;
                    res.send(err(e.message));
                    return;
                }

                res.send(ok('Your email has been successfully confirmed.'));
            },
        );
    }
}
