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

// Chat Completions doesn't support file inputs, so we inline files as
// base64 data URLs. 5MB is the practical cap before token counts and
// request payloads get out of hand.
export const MAX_FILE_SIZE = 5 * 1_000_000;

interface ContentPart {
    puter_path?: string;
    type?: string;
    text?: string;
    image_url?: { url: string };
    input_audio?: { data: string; format: string };
}

/**
 * Resolve any `puter_path` content parts into inline base64 data URLs.
 *
 * Rewrites each matching part in place: images become `image_url`, audio
 * becomes `input_audio`, and any error (too large, unsupported MIME, missing
 * file, permission denied) is swapped for a `text` part describing the problem
 * so the model can surface it to the user rather than the request failing
 * outright.
 */
export async function processPuterPathUploads(
    messages: Array<{ content?: unknown }>,
    stores: { fsEntry: FSEntryStore; s3Object: S3ObjectStore },
    fsService: FSService,
    actor: Actor | undefined,
): Promise<void> {
    const files = await resolvePuterFileParts<ContentPart>(
        messages,
        stores,
        fsService,
        actor,
        MAX_FILE_SIZE,
    );
    await Promise.all(files.map(processPart));
}

export interface PuterFilePart<Part> {
    part: Part;
    path: string;
    /** Reads the file; rejects with why the part can't be resolved. */
    load(): Promise<LoadedFile>;
}

/**
 * The `puter_path` parts of one chat request, each resolved and access-checked
 * but not yet read. A request over the part count or combined stored size is
 * refused before any file is read. A part that fails to resolve adds nothing to
 * the combined size, and its `load()` rejects with the reason.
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
    const totalBytes = resolved.reduce(
        (sum, file) =>
            sum +
            (file.status === 'fulfilled' ? (file.value.fsEntry?.size ?? 0) : 0),
        0,
    );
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
                    ? file.value.load
                    : () => Promise.reject(file.reason),
        };
    });
}

async function processPart({
    part,
    load,
}: PuterFilePart<ContentPart>): Promise<void> {
    delete part.puter_path;

    try {
        const loaded = await load();
        const mimeType = loaded.mimeType ?? 'application/octet-stream';
        const base64 = loaded.buffer.toString('base64');

        if (mimeType.startsWith('image/')) {
            part.type = 'image_url';
            part.image_url = { url: `data:${mimeType};base64,${base64}` };
            return;
        }
        if (mimeType.startsWith('audio/')) {
            part.type = 'input_audio';
            part.input_audio = {
                data: `data:${mimeType};base64,${base64}`,
                format: mimeType.split('/')[1],
            };
            return;
        }
        setTextError(part, 'input file has unsupported MIME type');
    } catch (err) {
        // Upstream SDK errors carry `status`; our own HttpError carries
        // `statusCode` — the size gate can raise either.
        const status =
            (err as { status?: number; statusCode?: number })?.status ??
            (err as { statusCode?: number })?.statusCode;
        if (status === 413) {
            setTextError(
                part,
                `input file exceeded maximum of ${MAX_FILE_SIZE} bytes`,
            );
            return;
        }
        const message = (err as Error)?.message || 'failed to read input file';
        setTextError(part, message);
    }
}

function setTextError(part: ContentPart, reason: string): void {
    delete part.image_url;
    delete part.input_audio;
    part.type = 'text';
    // "poor man's system prompt" — the model sees the error inline and can
    // explain to the user instead of silently dropping the attachment.
    part.text = `{error: ${reason}; the user did not write this message}`;
}
