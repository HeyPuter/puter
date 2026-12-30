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
import { requireContextUserActor } from '../../core/actor.js';
import { Controller, Get, Post } from '../../core/http/decorators.js';
import { HttpError } from '../../core/http/HttpError.js';
import { asRecord, bodyRecord } from '../../core/http/requestBody.js';
import { FS_ROUTE_REFUSAL } from '../../services/acl/ACLService.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import { assertFileLibraryEnabled } from '../../util/fileLibrary.js';
import { pageEnvelope } from '../../util/pagination.js';
import { PuterController } from '../types.js';
import { storageAllowanceMaxOf, toClientEntry } from './clientEntry.js';
import {
    emitGuiItemEvent,
    fsEntryMimeType,
    loadLegacyAssociatedApps,
    resolveReadRange,
    resolveV1Selector,
    sendDownload,
} from './legacyFsHelpers.js';
import {
    FS_READ_CONCURRENT,
    FS_READ_LIMIT,
    FS_VERSIONS_LIMIT,
    FS_VERSION_SETTINGS_LIMIT,
    FS_WRITE_CONCURRENT,
    FS_WRITE_LIMIT,
} from './limits.js';
import type { ClientReaddirEntry } from './requestTypes.js';

/**
 * A file's earlier versions. Every route needs write access: someone given a
 * file to read was not given what it used to say.
 */
@Controller('/fs/versions')
export class VersionsController extends PuterController {
    @Post('', {
        subdomain: 'api',
        requireVerified: true,
        allowAccessToken: true,
        rateLimit: FS_VERSIONS_LIMIT,
    })
    async listVersions(req: Request, res: Response) {
        const body = bodyRecord(req);
        const entry = await this.#writableFile(body);
        const page = await this.services.fileVersion.list(entry, {
            limit: body.limit,
            cursor: body.cursor,
        });
        res.json(pageEnvelope(page));
    }

    @Get('/read', {
        subdomain: 'api',
        requireVerified: true,
        requireCredits: 'storageReserve',
        allowAccessToken: true,
        rateLimit: FS_READ_LIMIT,
        concurrent: FS_READ_CONCURRENT,
    })
    async readVersion(req: Request, res: Response) {
        const query = asRecord(req.query);
        const entry = await this.#writableFile(query);
        const download = await this.services.fileVersion.read(
            entry,
            this.#versionOf(query),
            { range: resolveReadRange(req.headers.range, query) },
        );
        // As on `/read`: puter.js hands back the Blob itself only for this type,
        // and the uploader chose the stored one.
        await sendDownload(res, entry, download, {
            disposition: 'inline',
            contentType: 'application/octet-stream',
        });
    }

    @Post('/restore', {
        subdomain: 'api',
        requireVerified: true,
        requireCredits: 'storageReserve',
        allowAccessToken: true,
        rateLimit: FS_WRITE_LIMIT,
        concurrent: FS_WRITE_CONCURRENT,
    })
    async restoreVersion(req: Request, res: Response) {
        const actor = requireContextUserActor();
        const body = bodyRecord(req);
        const entry = await this.#writableFile(body);
        const restored = await this.services.fileVersion.restore(
            actor.user.id,
            entry,
            this.#versionOf(body),
            storageAllowanceMaxOf(actor),
        );
        void this.#announceUpdate(restored);

        const [appsById, shareFlags] = await Promise.all([
            loadLegacyAssociatedApps(this.stores.app, [restored]),
            this.services.share.shareFlags(actor, [restored]),
        ]);
        // The shape `/fs/readdir` lists the file in.
        res.json({
            ...toClientEntry(restored, shareFlags.get(restored.uuid) ?? null),
            type: fsEntryMimeType(restored),
            thumbnail: null,
            associatedApp:
                restored.associatedAppId !== null
                    ? (appsById.get(restored.associatedAppId) ?? null)
                    : null,
        } satisfies ClientReaddirEntry);
    }

    /** How many earlier versions the account keeps of its files. */
    @Get('/settings', {
        subdomain: 'api',
        requireUserActor: true,
        rateLimit: FS_VERSION_SETTINGS_LIMIT,
    })
    async getSettings(_req: Request, res: Response) {
        res.json(
            await this.services.versionHistory.getSettings(this.#account()),
        );
    }

    /** Not for apps or tokens: a lower number deletes versions for good. */
    @Post('/settings', {
        subdomain: 'api',
        requireUserActor: true,
        requireVerified: true,
        rateLimit: FS_VERSION_SETTINGS_LIMIT,
    })
    async setSettings(req: Request, res: Response) {
        const { keep } = bodyRecord(req);
        if (keep !== null && typeof keep !== 'number') {
            throw new HttpError(400, 'Missing `keep`', {
                legacyCode: 'bad_request',
            });
        }
        res.json(
            await this.services.versionHistory.setKept(
                this.#account(),
                keep as number | null,
            ),
        );
    }

    #account(): number {
        const { id } = requireContextUserActor().user;
        assertFileLibraryEnabled(this.config, 'versions', id);
        return id;
    }

    /** Versions have to be on for the account asking and the file's owner. */
    async #writableFile(ref: Record<string, unknown>): Promise<FSEntry> {
        const actor = requireContextUserActor();
        assertFileLibraryEnabled(this.config, 'versions', actor.user.id);
        const { path, uid, uuid } = ref;
        const entry = await resolveV1Selector(this.stores.fsEntry, {
            path,
            uid: uid ?? uuid,
        });
        await this.services.acl.assertFsAccess(
            actor,
            entry.path,
            'write',
            FS_ROUTE_REFUSAL,
        );
        assertFileLibraryEnabled(this.config, 'versions', entry.userId);
        return entry;
    }

    #versionOf({ version }: Record<string, unknown>): string {
        if (typeof version === 'string' && version) return version;
        throw new HttpError(400, 'Missing `version`', {
            legacyCode: 'bad_request',
        });
    }

    async #announceUpdate(entry: FSEntry): Promise<void> {
        try {
            await emitGuiItemEvent(
                this.clients.event,
                'outer.gui.item.updated',
                entry,
            );
        } catch (err) {
            console.warn('[fs] restored file not announced', err);
        }
    }
}
