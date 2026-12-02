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

import type { Actor } from '../../../../../core/actor.js';
import { HttpError } from '../../../../../core/http/HttpError.js';
import type { FSService } from '../../../../../services/fs/FSService.js';
import type { FSEntryStore } from '../../../../../stores/fs/FSEntryStore.js';
import type { S3ObjectStore } from '../../../../../stores/fs/S3ObjectStore.js';
import {
    resolveFileInput,
    type LoadedFile,
} from '../../../../util/fileInput.js';
import {
    AI_CHAT_MAX_PUTER_FILE_BYTES,
    AI_CHAT_MAX_PUTER_FILE_PARTS,
} from '../../../shared/aiLimits.js';

export interface PuterFilePart<Part> {
    part: Part;
    path: string;
    /** Reads the file; rejects with why the part can't be resolved. */
    load(): Promise<LoadedFile>;
}

/**
 * The `puter_path` parts of one chat request, each resolved and access-checked
 * but not yet read. A request over the part count or combined stored size is
 * refused before any file is read, and each file is read up to the size it was
 * counted at. A part that fails to resolve adds nothing to the combined size,
 * and its `load()` rejects with the reason.
 */
export async function resolvePuterFileParts<
    Part extends { puter_path?: string },
>(
    messages: Array<{ content?: unknown }>,
    stores: { fsEntry: FSEntryStore; s3Object: S3ObjectStore },
    fsService: FSService,
    actor: Actor | undefined,
    maxFileBytes: number,
): Promise<Array<PuterFilePart<Part>>> {
    const parts: Part[] = [];
    for (const message of messages) {
        if (!Array.isArray(message.content)) continue;
        for (const part of message.content as Part[]) {
            if (part?.puter_path) parts.push(part);
        }
    }
    if (parts.length > AI_CHAT_MAX_PUTER_FILE_PARTS) {
        throw new HttpError(
            400,
            `At most ${AI_CHAT_MAX_PUTER_FILE_PARTS} content parts can be Puter files`,
            { legacyCode: 'bad_request' },
        );
    }
    if (!actor?.user?.id) {
        const unauthenticated = new Error(
            'unauthenticated caller cannot resolve puter_path',
        );
        return parts.map((part) => ({
            part,
            path: part.puter_path!,
            load: () => Promise.reject(unauthenticated),
        }));
    }

    const resolved = await Promise.allSettled(
        parts.map((part) =>
            resolveFileInput(stores, fsService, actor, part.puter_path, {
                maxBytes: maxFileBytes,
            }),
        ),
    );
    // A row without a size counts at the per-file cap it can be read up to.
    const totalBytes = resolved.reduce((sum, file) => {
        if (file.status !== 'fulfilled' || !file.value.fsEntry) return sum;
        return sum + (file.value.fsEntry.size ?? maxFileBytes);
    }, 0);
    if (totalBytes > AI_CHAT_MAX_PUTER_FILE_BYTES) {
        throw new HttpError(
            413,
            `Puter files in one request exceed ${AI_CHAT_MAX_PUTER_FILE_BYTES} bytes combined`,
            { legacyCode: 'input_too_large' },
        );
    }
    return parts.map((part, i) => {
        const file = resolved[i]!;
        return {
            part,
            path: part.puter_path!,
            load:
                file.status === 'fulfilled'
                    ? () =>
                          file.value.load(file.value.fsEntry?.size ?? undefined)
                    : () => Promise.reject(file.reason),
        };
    });
}
