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
import type { FSService } from '../../../../../services/fs/FSService.js';
import type { FSEntryStore } from '../../../../../stores/fs/FSEntryStore.js';
import type { S3ObjectStore } from '../../../../../stores/fs/S3ObjectStore.js';
import { sniffImageMime } from '../../../../../util/mediaSniff.js';
import type { LoadedFile } from '../../../../util/fileInput.js';
import { resolvePuterFileParts, type PuterFilePart } from './puterFileParts.js';

// Chat Completions doesn't support file inputs, so we inline files as
// base64 data URLs. 5MB is the practical cap before token counts and
// request payloads get out of hand.
export const MAX_FILE_SIZE = 5 * 1_000_000;

/** The image types every vision model reads. */
const COMMON_IMAGE_MIME_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
]);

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
 * outright. A request over the caps in {@link resolvePuterFileParts} fails.
 */
export async function processPuterPathUploads(
    messages: Array<{ content?: unknown }>,
    stores: { fsEntry: FSEntryStore; s3Object: S3ObjectStore },
    fsService: FSService,
    actor: Actor | undefined,
    modelReadsImages = true,
): Promise<void> {
    const files = await resolvePuterFileParts<ContentPart>(
        messages,
        stores,
        fsService,
        actor,
        MAX_FILE_SIZE,
    );
    await Promise.all(files.map((file) => processPart(file, modelReadsImages)));
}

/**
 * The type to send a file as. A model refuses the whole request over a part it
 * can't read, so a guessed type counts only for an image it is sure to read.
 */
function sendableMimeType(
    loaded: LoadedFile,
    modelReadsImages: boolean,
): string {
    if (!loaded.mimeTypeGuessed) {
        return loaded.mimeType ?? 'application/octet-stream';
    }
    const sniffed = modelReadsImages ? sniffImageMime(loaded.buffer) : null;
    return sniffed && COMMON_IMAGE_MIME_TYPES.has(sniffed)
        ? sniffed
        : 'application/octet-stream';
}

async function processPart(
    { part, load }: PuterFilePart<ContentPart>,
    modelReadsImages: boolean,
): Promise<void> {
    delete part.puter_path;

    try {
        const loaded = await load();
        const mimeType = sendableMimeType(loaded, modelReadsImages);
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
