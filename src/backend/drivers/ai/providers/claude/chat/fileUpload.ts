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

import Anthropic, { toFile } from '@anthropic-ai/sdk';
import type { Actor } from '../../../../../core/actor.js';
import type { FSService } from '../../../../../services/fs/FSService.js';
import type { FSEntryStore } from '../../../../../stores/fs/FSEntryStore.js';
import type { S3ObjectStore } from '../../../../../stores/fs/S3ObjectStore.js';
import {
    resolvePuterFileParts,
    type PuterFilePart,
} from '../../../interfaces/chat/utils/puterFileParts.js';

export const FILES_API_BETA = 'files-api-2025-04-14';
// Claude's documented per-file cap is 500MB, but pulling huge objects
// through base64 token counting is impractical — cap at 30MB like v1.
const MAX_FILE_SIZE = 30 * 1_000_000;

interface ContentPart {
    puter_path?: string;
    type?: string;
    text?: string;
    source?: { type: string; file_id: string };
}

export interface ClaudeUploadResult {
    /** File IDs uploaded this request; caller deletes them after completion. */
    fileIds: string[];
    /**
     * Puts every rewritten part back to the `puter_path` it arrived as. Call it
     * when the request fails: the driver hands the same message objects to the
     * next fallback route, which cannot resolve our `file_id`s.
     */
    restore: () => void;
}

/**
 * Resolve any `puter_path` content parts by uploading the referenced FS entries
 * to Anthropic's Files API and rewriting each part to reference the returned
 * `file_id`. Parts that fail (too large, missing, etc.) are swapped for an
 * inline `text` error so the model can explain rather than the whole request
 * failing. A request over the caps in {@link resolvePuterFileParts} fails.
 *
 * Callers MUST pass `betas: [FILES_API_BETA]` on the subsequent
 * `beta.messages.create`/`.stream` call when any files were uploaded, and
 * should clean up via `anthropic.beta.files.delete(id)` in their finally path.
 */
export async function processPuterPathUploads(
    anthropic: Anthropic,
    messages: Array<{ content?: unknown }>,
    stores: { fsEntry: FSEntryStore; s3Object: S3ObjectStore },
    fsService: FSService,
    actor: Actor | undefined,
): Promise<ClaudeUploadResult> {
    const files = await resolvePuterFileParts<ContentPart>(
        messages,
        stores,
        fsService,
        actor,
        MAX_FILE_SIZE,
    );
    if (files.length === 0) return { fileIds: [], restore: () => {} };

    const fileIds: string[] = [];
    const restores: Array<() => void> = [];
    await Promise.all(
        files.map((file) => processPart(file, anthropic, fileIds, restores)),
    );
    return {
        fileIds,
        restore: () => {
            for (const undo of restores) undo();
        },
    };
}

async function processPart(
    { part, path, load }: PuterFilePart<ContentPart>,
    anthropic: Anthropic,
    fileIds: string[],
    restores: Array<() => void>,
): Promise<void> {
    // Only the path needs to come back: `type`/`source` on success and
    // `type`/`text` on failure are the sole fields written below, and the
    // next provider's uploader keys off `puter_path` alone. Undoing those by
    // name rather than snapshotting the part keeps nothing else alive.
    restores.push(() => {
        delete part.type;
        delete part.text;
        delete part.source;
        part.puter_path = path;
    });
    delete part.puter_path;

    try {
        const loaded = await load();
        const mimeType = loaded.mimeType ?? 'application/octet-stream';
        const uploaded = await anthropic.beta.files.upload({
            file: await toFile(loaded.buffer, loaded.filename, {
                type: mimeType,
            }),
            betas: [FILES_API_BETA],
        });
        fileIds.push(uploaded.id);

        part.type = contentBlockTypeForMime(mimeType);
        part.source = { type: 'file', file_id: uploaded.id };
    } catch (err) {
        // Anthropic SDK errors carry `status`; our own HttpError carries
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

// Mirrors the table at https://docs.claude.com/en/docs/build-with-claude/files
function contentBlockTypeForMime(mimeType: string): string {
    if (mimeType.startsWith('image/')) return 'image';
    if (mimeType.startsWith('text/')) return 'document';
    if (mimeType === 'application/pdf' || mimeType === 'application/x-pdf') {
        return 'document';
    }
    return 'container_upload';
}

function setTextError(part: ContentPart, reason: string): void {
    delete part.source;
    part.type = 'text';
    part.text = `{error: ${reason}; the user did not write this message}`;
}
