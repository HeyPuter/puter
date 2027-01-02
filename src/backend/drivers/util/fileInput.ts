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

import { posix as pathPosix } from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { Actor } from '../../core/actor.js';
import { Context } from '../../core/context.js';
import { HttpError } from '../../core/http/HttpError.js';
import type { FSService } from '../../services/fs/FSService.js';
import { expandTildePath, resolveNode } from '../../services/fs/resolveNode.js';
import { hasNoBackingS3Object, type FSEntry } from '../../stores/fs/FSEntry.js';
import type { FSEntryStore } from '../../stores/fs/FSEntryStore.js';
import type { S3ObjectStore } from '../../stores/fs/S3ObjectStore.js';
import { mimeFromName } from '../../util/fileSigning.js';
import { secureFetch } from '../../util/secureHttp.js';
import { dataUriBytes, parseDataUri } from './dataUri.js';
import { inputFetchError } from './upstreamErrors.js';

/**
 * Resolve a file-like input sent through the drivers API into a Buffer.
 *
 * Puter-js sends driver args as plain JSON (no multipart). `audio`, `source`,
 * and similar file fields arrive as one of: • a data URL string
 * (`data:image/png;base64,...`) • a web URL string
 * (`https://example.com/image.png`) • a plain path string
 * (`/alice/music/sample.mp3`) • an object with `{ path?, uid?, uuid? }`
 *
 * This helper collapses those shapes into `{ buffer, filename, mimeType }`.
 * Drivers that can hand a stream to their downstream (a mail transport, an
 * upload) use {@link openFileInputStream} instead and never hold the file.
 */

export interface LoadedFile {
    buffer: Buffer;
    filename: string;
    mimeType: string | null;
    /** True for a generic or empty header, false for an absent one. */
    mimeTypeWasGeneric?: boolean;
    // When the input was an FS reference (path/uid), carries the entry back
    // so drivers can do FS-specific things (e.g. S3 CopyObject for OCR) — null
    // for data-URL inputs.
    fsEntry: {
        uuid: string;
        path: string;
        bucket: string | null;
        bucketRegion: string | null;
        size: number | null;
        sqlId: number | null; // null in case of base64 URL or a future dynamodb FS.
        /** The file's owner, who is not necessarily the actor that read it. */
        userId: number;
    } | null;
}

/** A file input resolved and access-checked, its bytes read on demand. */
export interface ResolvedFileInput {
    filename: string;
    fsEntry: LoadedFile['fsEntry'];
    /**
     * Reads the bytes; later calls share the first read. `maxBytes` lowers the
     * cap for a Puter file read.
     */
    load(maxBytes?: number): Promise<LoadedFile>;
}

/**
 * A Puter FS reference as drivers receive it: a path string or `{ path?, uid?,
 * uuid? }`.
 */
export type FileInputRef =
    string | { path?: string; uid?: string; uuid?: string };

export interface OpenedFileInput {
    body: Readable;
    /** Object size when the store reports it; null when it does not. */
    contentLength: number | null;
    filename: string;
    mimeType: string;
    mimeTypeWasGeneric: boolean;
    fsEntry: NonNullable<LoadedFile['fsEntry']>;
}

/** How long a file input given as a web URL may take to download. */
const WEB_FILE_INPUT_TIMEOUT_MS = 60_000;

/**
 * What storage and web servers send for a file nobody gave a type; S3's own
 * default is the `binary/` spelling.
 */
const GENERIC_MIME_TYPES = new Set([
    'application/octet-stream',
    'binary/octet-stream',
]);

/** The declared type if it is a specific one, else what the name suggests. */
function resolveMimeType(
    declared: string | null | undefined,
    filename: string,
): { mimeType: string; mimeTypeWasGeneric: boolean } {
    const essence = declared?.split(';')[0]!.trim().toLowerCase();
    if (declared && essence && !GENERIC_MIME_TYPES.has(essence)) {
        return { mimeType: declared, mimeTypeWasGeneric: false };
    }
    return {
        mimeType: mimeFromName(filename) ?? 'application/octet-stream',
        mimeTypeWasGeneric: declared != null,
    };
}

type FileInputStores = { fsEntry: FSEntryStore; s3Object: S3ObjectStore };

interface FileInputOptions {
    maxBytes?: number;
    acceptWebInput?: true;
}

export async function loadFileInput(
    stores: FileInputStores,
    fsService: FSService,
    actor: Actor,
    input: unknown,
    options: FileInputOptions = {},
): Promise<LoadedFile> {
    const resolved = await resolveFileInput(
        stores,
        fsService,
        actor,
        input,
        options,
    );
    return resolved.load();
}

/**
 * {@link loadFileInput} without the read: a Puter FS reference is resolved and
 * access-checked, and its bytes are read only when `load()` is called. Data and
 * web URLs carry their bytes, so those are read up front.
 */
export async function resolveFileInput(
    stores: FileInputStores,
    fsService: FSService,
    actor: Actor,
    input: unknown,
    options: FileInputOptions = {},
): Promise<ResolvedFileInput> {
    if (!input) {
        throw new HttpError(400, 'Missing file input', {
            legacyCode: 'bad_request',
        });
    }
    requireActorUser(actor);

    // Data URL — decode base64/plain inline.
    if (typeof input === 'string' && input.startsWith('data:')) {
        const uri = parseDataUri(input, 'application/octet-stream');
        if (!uri)
            throw new HttpError(400, 'Invalid data URL', {
                legacyCode: 'bad_request',
            });
        const buffer = dataUriBytes(uri);
        assertMax(buffer, options.maxBytes);
        return alreadyLoaded({
            buffer,
            filename: filenameFromMime(uri.mimeType),
            mimeType: uri.mimeType,
            fsEntry: null,
        });
    }

    // Web URL — fetch via SSRF-guarded secureFetch.
    if (
        typeof input === 'string' &&
        (input.startsWith('https://') || input.startsWith('http://')) &&
        options.acceptWebInput
    ) {
        return alreadyLoaded(await fetchWebFileInput(input, options.maxBytes));
    }

    // Path string or object reference → resolve into FSEntry; S3 read on load.
    const entry = await resolveFileInputEntry(
        stores,
        fsService,
        actor,
        input as FileInputRef,
    );
    if (options.maxBytes && (entry.size ?? 0) > options.maxBytes) {
        throw fileInputTooLarge(options.maxBytes);
    }
    let loading: Promise<LoadedFile> | undefined;
    return {
        filename: entry.name,
        fsEntry: fsEntryInfo(entry),
        load: (maxBytes) =>
            (loading ??= (async () => {
                const limit =
                    maxBytes === undefined
                        ? options.maxBytes
                        : Math.min(maxBytes, options.maxBytes ?? maxBytes);
                const opened = await openEntryStream(stores, entry, {
                    maxBytes: limit,
                });
                const buffer = await collectStream(opened.body, limit);
                return {
                    buffer,
                    filename: opened.filename,
                    mimeType: opened.mimeType,
                    mimeTypeWasGeneric: opened.mimeTypeWasGeneric,
                    fsEntry: opened.fsEntry,
                };
            })()),
    };
}

/**
 * A web URL input's bytes, fetched within {@link WEB_FILE_INPUT_TIMEOUT_MS} and
 * dropped if the caller hangs up first.
 */
async function fetchWebFileInput(
    url: string,
    maxBytes: number | undefined,
): Promise<LoadedFile> {
    const timeout = AbortSignal.timeout(WEB_FILE_INPUT_TIMEOUT_MS);
    const requestSignal = Context.get('abortSignal');
    const signal = requestSignal
        ? AbortSignal.any([requestSignal, timeout])
        : timeout;
    try {
        const response = await secureFetch(url, { signal });
        if (!response.ok) {
            await response.body?.cancel();
            throw new HttpError(
                400,
                `Failed to fetch URL (status ${response.status})`,
                { legacyCode: 'bad_request' },
            );
        }
        const buffer = await readBoundedBody(response, maxBytes);
        const filename = inferFilenameFromUrlOrPath(url);
        const declared = response.headers.get('content-type')?.split(';')[0];
        return {
            buffer,
            filename,
            ...resolveMimeType(declared?.trim(), filename),
            fsEntry: null,
        };
    } catch (err) {
        throw inputFetchError(
            err,
            'URL',
            WEB_FILE_INPUT_TIMEOUT_MS,
            requestSignal,
        );
    }
}

const alreadyLoaded = (loaded: LoadedFile): ResolvedFileInput => ({
    filename: loaded.filename,
    fsEntry: loaded.fsEntry,
    load: () => Promise.resolve(loaded),
});

/**
 * Resolve a Puter FS reference to its entry, with the checks every driver read
 * needs: it must be a file (not a directory, symlink or shortcut) and `actor`
 * must be allowed to read it.
 */
export async function resolveFileInputEntry(
    stores: FileInputStores,
    fsService: FSService,
    actor: Actor,
    input: FileInputRef,
): Promise<FSEntry> {
    requireActorUser(actor);
    const username = actor.user?.username;
    const expandPath = (path: string | undefined) =>
        path !== undefined ? expandTildePath(path, username) : undefined;
    const ref: { path?: string; uid?: string; uuid?: string } =
        typeof input === 'string'
            ? { path: expandPath(input) }
            : {
                  path: expandPath(
                      typeof input.path === 'string' ? input.path : undefined,
                  ),
                  uid: typeof input.uid === 'string' ? input.uid : undefined,
                  uuid: typeof input.uuid === 'string' ? input.uuid : undefined,
              };

    const entry = await resolveNode(stores.fsEntry, ref, { required: true });
    if (!entry)
        throw new HttpError(404, 'File not found', { legacyCode: 'not_found' });
    if (entry.isDir)
        throw new HttpError(400, 'Expected a file, got a directory', {
            legacyCode: 'bad_request',
        });
    if (entry.isShortcut || entry.isSymlink) {
        throw new HttpError(
            400,
            'Cannot load content of a symlink or shortcut directly',
            { legacyCode: 'shortcut_target_not_found' },
        );
    }
    // ACL gate: resolveNode does global UID/UUID/ID/path lookups, no
    // namespace check. Without this check, an attacker controlling
    // `path`/`uid`/`uuid` (e.g. AI chat `puter_path` content parts) could
    // exfiltrate any user's file. Must run before any read of the object.
    await fsService.checkFSAccess(entry, actor, 'read');
    return entry;
}

/**
 * Open a Puter FS reference as a stream of its bytes. Nothing is buffered: the
 * caller pipes `body` wherever it goes and owns its lifetime. A known size over
 * `maxBytes` is refused (413) before a byte is read; a size that is only
 * discovered while reading is the caller's to enforce.
 */
export async function openFileInputStream(
    stores: FileInputStores,
    fsService: FSService,
    actor: Actor,
    input: FileInputRef,
    options: { maxBytes?: number } = {},
): Promise<OpenedFileInput> {
    const entry = await resolveFileInputEntry(stores, fsService, actor, input);
    return openEntryStream(stores, entry, options);
}

const fsEntryInfo = (entry: FSEntry): NonNullable<LoadedFile['fsEntry']> => ({
    uuid: entry.uuid,
    path: entry.path,
    bucket: entry.bucket,
    bucketRegion: entry.bucketRegion,
    size: entry.size,
    sqlId: entry.id,
    userId: entry.userId,
});

/** {@link openFileInputStream} for an entry that is already resolved. */
async function openEntryStream(
    stores: FileInputStores,
    entry: FSEntry,
    options: { maxBytes?: number },
): Promise<OpenedFileInput> {
    const fsEntry = fsEntryInfo(entry);
    // Empty files (created via `touch`) have no backing S3 object —
    // getObjectStream would throw NoSuchKey, so return empty content.
    if (hasNoBackingS3Object(entry)) {
        return {
            body: Readable.from([]),
            contentLength: 0,
            filename: entry.name,
            ...resolveMimeType(null, entry.name),
            fsEntry,
        };
    }
    const { body, contentType, contentLength } =
        await stores.s3Object.getObjectStream(
            {
                bucket: stores.s3Object.resolveBucket(entry.bucket),
                objectKey: entry.uuid,
            },
            stores.s3Object.resolveRegion(entry.bucketRegion),
        );
    if (
        contentLength &&
        options.maxBytes !== undefined &&
        contentLength > options.maxBytes
    ) {
        body.destroy();
        throw fileInputTooLarge(options.maxBytes);
    }
    return {
        body,
        contentLength: contentLength ?? null,
        filename: entry.name,
        ...resolveMimeType(contentType, entry.name),
        fsEntry,
    };
}

/** Buffers `body`, refusing to hold more than `maxBytes` of it. */
async function collectStream(
    body: Readable,
    maxBytes: number | undefined,
    tooLargeError: (maxBytes: number) => Error = fileInputTooLarge,
): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of body) {
        const buf = Buffer.isBuffer(chunk)
            ? chunk
            : Buffer.from(chunk as Uint8Array);
        total += buf.byteLength;
        if (maxBytes !== undefined && total > maxBytes) {
            body.destroy();
            throw tooLargeError(maxBytes);
        }
        chunks.push(buf);
    }
    return Buffer.concat(chunks, total);
}

/**
 * Buffers a fetched body under the same cap, refusing a declared length over it
 * before reading a byte.
 */
export async function readBoundedBody(
    response: Response,
    maxBytes: number | undefined,
    tooLargeError: (maxBytes: number) => Error = fileInputTooLarge,
): Promise<Buffer> {
    const declaredLength = Number(response.headers.get('content-length'));
    if (maxBytes && declaredLength > maxBytes) {
        await response.body?.cancel();
        throw tooLargeError(maxBytes);
    }
    return response.body
        ? collectStream(
              Readable.fromWeb(response.body as WebReadableStream),
              maxBytes,
              tooLargeError,
          )
        : Buffer.alloc(0);
}

function requireActorUser(actor: Actor): void {
    if (!Number.isFinite(Number(actor?.user?.id ?? NaN))) {
        throw new HttpError(401, 'Unauthorized', {
            legacyCode: 'unauthorized',
        });
    }
}

export function fileInputTooLarge(maxBytes: number): HttpError {
    return new HttpError(413, `File exceeds max size (${maxBytes} bytes)`, {
        legacyCode: 'input_too_large',
    });
}

function assertMax(buffer: Buffer, maxBytes?: number): void {
    if (maxBytes && buffer.byteLength > maxBytes) {
        throw new HttpError(413, `Input exceeds max size (${maxBytes} bytes)`, {
            legacyCode: 'input_too_large',
        });
    }
}

/**
 * MIME types whose subtype isn't the file extension. Upstreams like OpenAI's
 * audio API pick the decoder from the extension and reject `input.mpeg`.
 */
const EXT_BY_MIME: Record<string, string> = {
    'audio/mpeg': 'mp3',
    'audio/x-wav': 'wav',
    'audio/wave': 'wav',
    'audio/x-m4a': 'm4a',
};

function filenameFromMime(mime: string): string {
    const ext =
        EXT_BY_MIME[mime.toLowerCase()] ??
        mime.split('/')[1]?.split('+')[0] ??
        'bin';
    return `input.${ext}`;
}

export function inferFilenameFromUrlOrPath(
    value: string,
    fallback = 'input',
): string {
    try {
        const url = new URL(value);
        const basename = pathPosix.basename(url.pathname);
        if (basename) return basename;
    } catch {
        // Not a URL; try treating as a file path.
    }
    const basename = pathPosix.basename(value);
    return basename || fallback;
}
