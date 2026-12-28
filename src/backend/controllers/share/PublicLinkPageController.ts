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
import { Controller, Get } from '../../core/http/decorators.js';
import { fileLibrarySwitches } from '../../util/fileLibrary.js';
import { renderPublicLinkPage } from '../../util/publicLinkPage.js';
import { PuterController } from '../types.js';

/**
 * The page a link that needs no account opens. It never looks at the token, so
 * a dead link and a live one get the same answer here; what the visitor sees
 * comes from `/share/public`.
 */
@Controller('/s')
export class PublicLinkPageController extends PuterController {
    @Get('/:token')
    async getPage(
        _req: Request,
        res: Response,
        next: NextFunction,
    ): Promise<void> {
        // As if there were no such route.
        const { publicLinks, uploadLinks } = fileLibrarySwitches(this.config);
        if (!publicLinks && !uploadLinks) return next();
        const { html, csp } = renderPublicLinkPage({
            title: String(this.config.gui_params?.title ?? 'Puter'),
            apiOrigin: this.config.api_base_url,
            script: this.services.homepage.embedScript('public-link.min.js'),
            uploadSources: uploadLinks
                ? await this.services.fs.getUploadSources()
                : [],
        });
        res.setHeader('Content-Security-Policy', csp);
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        res.type('html').send(html);
    }
}
