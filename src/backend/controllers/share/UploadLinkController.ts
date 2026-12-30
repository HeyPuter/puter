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
import { Controller, Delete, Post } from '../../core/http/decorators.js';
import type { RouteOptions } from '../../core/http/types.js';
import { emitGuiItemEvent } from '../fs/legacyFsHelpers.js';
import { PuterController } from '../types.js';
import { UPLOAD_LINK_FINISH_LIMIT, UPLOAD_LINK_START_LIMIT } from './limits.js';
import { publicLinkHeaders } from './PublicLinkController.js';

const FINISH_ROUTE: RouteOptions = {
    subdomain: 'api',
    rateLimit: UPLOAD_LINK_FINISH_LIMIT,
    middleware: [publicLinkHeaders],
};

/**
 * Files sent through a link by people without an account. No route here is
 * gated on an actor: `UploadLinkService` decides from the token, and no answer
 * says where a file went or what is there.
 */
@Controller('/share/public')
export class UploadLinkController extends PuterController {
    /** POST /share/public/:token/uploads -- `{ name, size }` of one file. */
    @Post('/:token/uploads', {
        subdomain: 'api',
        rateLimit: UPLOAD_LINK_START_LIMIT,
        middleware: [publicLinkHeaders],
    })
    async startUpload(req: Request, res: Response): Promise<void> {
        res.json(
            await this.services.uploadLink.start(req.params.token, req.body),
        );
    }

    /** POST /share/public/:token/uploads/:id/complete -- `{ parts }`. */
    @Post('/:token/uploads/:id/complete', FINISH_ROUTE)
    async completeUpload(req: Request, res: Response): Promise<void> {
        const entry = await this.services.uploadLink.complete(
            req.params.token,
            req.params.id,
            req.body?.parts,
        );
        if (entry) {
            try {
                await emitGuiItemEvent(
                    this.clients.event,
                    'outer.gui.item.added',
                    entry,
                );
            } catch (err) {
                console.warn('[share] received file not announced:', err);
            }
        }
        res.json({});
    }

    /** DELETE /share/public/:token/uploads/:id */
    @Delete('/:token/uploads/:id', FINISH_ROUTE)
    async abortUpload(req: Request, res: Response): Promise<void> {
        await this.services.uploadLink.abort(req.params.token, req.params.id);
        res.json({});
    }
}
