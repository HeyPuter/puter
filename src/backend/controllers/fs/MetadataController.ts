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
import type { Actor } from '../../core/actor.js';
import { Controller, Post } from '../../core/http/decorators.js';
import { HttpError } from '../../core/http/HttpError.js';
import { bodyRecord } from '../../core/http/requestBody.js';
import {
    type AclMode,
    FS_ROUTE_REFUSAL,
} from '../../services/acl/ACLService.js';
import {
    assertChangesFitCall,
    parseMetadataChanges,
} from '../../services/fileMetadata/metadataRules.js';
import type { MetadataSetResult } from '../../services/fileMetadata/FileMetadataService.js';
import { assertActorCanUseStorage } from '../../services/metering/enforcement.js';
import { maskEntryPath } from '../../services/fs/sharePathMask.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import { runWithConcurrencyLimit } from '../../util/concurrency.js';
import { assertFileLibraryEnabled } from '../../util/fileLibrary.js';
import { PuterController } from '../types.js';
import { resolveV1Selector } from './legacyFsHelpers.js';
import {
    FS_HELPER_LIMIT,
    FS_METADATA_SET_CONCURRENT,
    FS_MUTATE_LIMIT,
    FS_STAT_LIMIT,
} from './limits.js';

const MAX_SET_ITEMS = 500;
const RESOLVE_CONCURRENCY = 16;

/** Metadata on files and folders. */
@Controller('/fs')
export class MetadataController extends PuterController {
    @Post('/metadata/get', {
        subdomain: 'api',
        requireVerified: true,
        allowAccessToken: true,
        rateLimit: FS_STAT_LIMIT,
    })
    async getMetadata(req: Request, res: Response) {
        this.#assertEnabled(req);
        const entry = await this.#entryFor(req, bodyRecord(req), 'read');
        res.json(await this.services.fileMetadata.describe(entry));
    }

    @Post('/metadata/set', {
        subdomain: 'api',
        requireVerified: true,
        allowAccessToken: true,
        rateLimit: FS_MUTATE_LIMIT,
        concurrent: FS_METADATA_SET_CONCURRENT,
    })
    async setMetadata(req: Request, res: Response) {
        this.#assertEnabled(req);
        const body = bodyRecord(req);
        const changes = parseMetadataChanges(body.changes);
        const refs = itemRefs(body);
        assertChangesFitCall(changes, refs.length);

        const resolved = await runWithConcurrencyLimit(
            refs,
            RESOLVE_CONCURRENCY,
            async (ref) => {
                try {
                    return await this.#entryFor(req, ref, 'write');
                } catch (err) {
                    if (err instanceof HttpError) return err;
                    throw err;
                }
            },
        );
        const entries = resolved.filter(
            (item): item is FSEntry => !isError(item),
        );
        if (entries.length > 0) await this.#assertCredits(req);
        const results = await this.services.fileMetadata.set(
            entries,
            changes,
            this.#actor(req).user.id ?? null,
        );
        const done = results.values();
        res.json({
            items: resolved.map((item, index) =>
                isError(item)
                    ? // Only what the caller sent: they may not know the item.
                      { ...refs[index], error: errorBody(item) }
                    : setItem(done.next().value!),
            ),
        });
    }

    /** Read the embedded metadata of images that were there already. */
    @Post('/metadata/scan', {
        subdomain: 'api',
        requireVerified: true,
        allowAccessToken: true,
        rateLimit: FS_HELPER_LIMIT,
    })
    async scan(req: Request, res: Response) {
        this.#assertEnabled(req);
        const folder = await this.#folderFor(req, bodyRecord(req), 'write');
        await this.#assertCredits(req);
        await this.services.fileMetadata.queueScan(folder);
        res.json({ queued: true });
    }

    // -- Helpers ----------------------------------------------------------

    /** `requireCredits`, once the owner is known to have the feature too. */
    #assertCredits(req: Request): Promise<void> {
        return assertActorCanUseStorage(
            this.services.metering,
            req.actor,
            this.config,
            { req, events: this.clients.event },
        );
    }

    #actor(req: Request): Actor {
        if (req.actor) return req.actor;
        throw new HttpError(401, 'Unauthorized', {
            legacyCode: 'unauthorized',
        });
    }

    #assertEnabled(req: Request): void {
        const { user } = this.#actor(req);
        assertFileLibraryEnabled(this.config, 'metadata', user.id);
    }

    /** Refused as well while metadata is off for the entry's owner. */
    async #entryFor(
        req: Request,
        ref: Record<string, unknown>,
        mode: AclMode,
    ): Promise<FSEntry> {
        const actor = this.#actor(req);
        const entry = await resolveV1Selector(this.stores.fsEntry, ref);
        await this.services.acl.assertFsAccess(
            actor,
            entry.path,
            mode,
            FS_ROUTE_REFUSAL,
        );
        assertFileLibraryEnabled(this.config, 'metadata', entry.userId);
        return entry;
    }

    async #folderFor(
        req: Request,
        ref: Record<string, unknown>,
        mode: AclMode,
    ): Promise<FSEntry> {
        const entry = await this.#entryFor(req, ref, mode);
        if (entry.isDir) return entry;
        throw new HttpError(400, 'Target is not a directory', {
            legacyCode: 'dest_is_not_a_directory',
        });
    }
}

type ItemRef = { path: string } | { uid: string };

/** The items `set` names, each by path or uid. */
const itemRefs = (body: Record<string, unknown>): ItemRef[] => {
    const listOf = (key: 'paths' | 'uids'): string[] => {
        const list = body[key] ?? [];
        if (
            Array.isArray(list) &&
            list.every((item) => typeof item === 'string')
        ) {
            return list;
        }
        throw new HttpError(400, `\`${key}\` must be a list of strings`, {
            legacyCode: 'bad_request',
        });
    };
    const refs = [
        ...listOf('paths').map((path) => ({ path })),
        ...listOf('uids').map((uid) => ({ uid })),
    ];
    if (refs.length === 0 || refs.length > MAX_SET_ITEMS) {
        throw new HttpError(
            400,
            `Name between 1 and ${MAX_SET_ITEMS} items in \`paths\` or \`uids\``,
            { legacyCode: 'bad_request' },
        );
    }
    return refs;
};

const isError = (item: FSEntry | HttpError): item is HttpError =>
    item instanceof HttpError;

const errorBody = (err: HttpError) => ({
    code: err.legacyCode ?? 'internal_error',
    message: err.message,
});

const setItem = (result: MetadataSetResult) => {
    const { entry } = result;
    const item = { path: maskEntryPath(entry), uid: entry.uuid };
    return 'error' in result
        ? { ...item, error: errorBody(result.error) }
        : { ...item, values: result.values };
};
