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

import type { NextFunction, Request, Response } from 'express';
import { contentType as contentTypeFromMime } from 'mime-types';
import { Controller, Get } from '../../core/http/decorators.js';
import type { RouteOptions } from '../../core/http/types.js';
import {
    isLinkNotFound,
    isLinkUnchecked,
    type OpenLink,
} from '../../services/share/PublicLinkService.js';
import type { OpenUploadLink } from '../../services/share/UploadLinkService.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import {
    applyInlineContentSecurity,
    INLINE_SANDBOX_CSP,
} from '../../util/inlineContentSecurity.js';
import { parsePublicLinkToken } from '../../util/publicLinkToken.js';
import { pageEnvelope, parsePageQuery } from '../../util/pagination.js';
import { resolveReadRange, sendDownload } from '../fs/legacyFsHelpers.js';
import { PuterController } from '../types.js';
import {
    PUBLIC_LINK_CONTENT_CONCURRENT,
    PUBLIC_LINK_CONTENT_LIMIT,
    PUBLIC_LINK_LIMIT,
} from './limits.js';

const ITEMS_DEFAULT_LIMIT = 50;
const ITEMS_LIMIT_CAP = 200;

/** Types a browser shows without running anything in them. */
const INERT_CONTENT_TYPE =
    /^(image\/(?!svg)|video\/|audio\/|text\/plain\b|application\/pdf\b)/i;

/** On every answer, refusals included. The address itself is the access. */
export const publicLinkHeaders = (
    _req: Request,
    res: Response,
    next: NextFunction,
): void => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    next();
};

const JSON_ROUTE: RouteOptions = {
    subdomain: 'api',
    rateLimit: PUBLIC_LINK_LIMIT,
    middleware: [publicLinkHeaders],
};
const CONTENT_ROUTE: RouteOptions = {
    subdomain: 'api',
    rateLimit: PUBLIC_LINK_CONTENT_LIMIT,
    concurrent: PUBLIC_LINK_CONTENT_CONCURRENT,
    middleware: [publicLinkHeaders],
};

/** All anyone is told about an item: no owner, path or metadata. */
const publicItem = (entry: FSEntry) => ({
    uid: entry.uuid,
    name: entry.name,
    isDir: Boolean(entry.isDir),
    size: entry.isDir ? null : entry.size,
    type: entry.isDir ? 'folder' : contentTypeFromMime(entry.name) || null,
});

/**
 * All a visitor is told about a link that takes files. The username is there so
 * that nobody sends anything believing it goes to someone else. `full` goes by
 * the link's own limits: an account out of room is not a visitor's to know.
 */
const publicUploadLink = (link: OpenUploadLink) => ({
    mode: 'upload',
    title: link.title,
    username: link.owner.user.username,
    maxFileSize: link.maxFileSize,
    full: link.files >= link.maxFiles || link.bytes >= link.maxTotalSize,
    expiresAt: new Date(link.expiresAt).toISOString(),
});

/**
 * What a link that needs no account shows. No route here is gated on an actor:
 * `PublicLinkService` decides from the token, and answers every refusal alike.
 */
@Controller('/share/public')
export class PublicLinkController extends PuterController {
    /** GET /share/public/:token -- the shared item, or what a link takes. */
    @Get('/:token', JSON_ROUTE)
    async getLink(req: Request, res: Response): Promise<void> {
        let link: OpenLink;
        try {
            link = await this.#open(req);
        } catch (err) {
            if (!isLinkNotFound(err)) throw err;
            // Only the link's row says which kind it is. The owner of one that
            // takes files pays for those that arrive, not for this.
            res.json(
                publicUploadLink(
                    await this.services.uploadLink.open(req.params.token),
                ),
            );
            return;
        }
        res.json({
            ...publicItem(link.root),
            expiresAt:
                link.expiresAt === null
                    ? null
                    : new Date(link.expiresAt).toISOString(),
        });
    }

    /**
     * GET /share/public/:token/items -- a page of the shared folder, or of the
     * folder under it that `folder` names.
     */
    @Get('/:token/items', JSON_ROUTE)
    async listItems(req: Request, res: Response): Promise<void> {
        const link = await this.#open(req);
        const { publicLink } = this.services;
        const folder = await publicLink.item(
            link,
            req.query.folder ?? link.root.uuid,
        );
        const { limit = ITEMS_DEFAULT_LIMIT, cursor } = parsePageQuery(
            req.query as Record<string, unknown>,
            { cap: ITEMS_LIMIT_CAP },
        );
        const page = await publicLink.list(link, folder, { limit, cursor });
        res.json(pageEnvelope(page, publicItem));
    }

    /** GET /share/public/:token/preview/:uid -- a file's preview image. */
    @Get('/:token/preview/:uid', CONTENT_ROUTE)
    async getPreview(req: Request, res: Response): Promise<void> {
        const link = await this.#open(req);
        const entry = await this.services.publicLink.item(link, req.params.uid);
        const preview = await this.services.publicLink.preview(entry);
        res.setHeader('Content-Type', preview.contentType);
        res.setHeader('Content-Length', String(preview.body.length));
        res.end(preview.body);
    }

    /** GET /share/public/:token/file/:uid -- a file's bytes, ranges included. */
    @Get('/:token/file/:uid', CONTENT_ROUTE)
    async getFile(req: Request, res: Response): Promise<void> {
        let entry: FSEntry;
        try {
            const link = await this.#open(req);
            entry = await this.services.publicLink.item(link, req.params.uid);
        } catch (err) {
            // Someone whose page was open when the link ended, or who has to try
            // again, sees that there, rather than JSON.
            const token = String(req.params.token);
            if (
                (isLinkNotFound(err) || isLinkUnchecked(err)) &&
                req.headers['sec-fetch-dest'] === 'document' &&
                parsePublicLinkToken(token)
            ) {
                res.redirect(
                    302,
                    `${this.config.origin}/s/${encodeURIComponent(token)}`,
                );
                return;
            }
            throw err;
        }
        const download = await this.services.publicLink.content(
            entry,
            resolveReadRange(
                req.headers.range,
                req.query as Record<string, unknown>,
            ),
        );
        // The uploader chose the type, so anything not known to be inert is
        // kept from running on this origin.
        if (
            !applyInlineContentSecurity(res, download.contentType) &&
            !INERT_CONTENT_TYPE.test(download.contentType ?? '')
        ) {
            res.setHeader('Content-Security-Policy', INLINE_SANDBOX_CSP);
        }
        const wantsAttachment = ['1', 'true'].includes(
            String(req.query.download),
        );
        void sendDownload(res, entry, download, {
            disposition: wantsAttachment ? 'attachment' : 'inline',
            contentType: download.contentType,
        });
    }

    /** The owner pays for the answer, whoever is asking. */
    async #open(req: Request): Promise<OpenLink> {
        const link = await this.services.publicLink.open(req.params.token);
        req.egressActor = link.owner;
        return link;
    }
}
