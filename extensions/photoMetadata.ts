import { extension } from '@heyputer/backend/src/extensions';
import {
    FILE_METADATA_SCAN_TASK,
    SCANNED_FILE_NAME,
    type FileMetadataScanPayload,
} from '@heyputer/backend/src/services/fileMetadata/scanTask.js';
import {
    postponeRun,
    type PostponedState,
} from '@heyputer/backend/src/services/backgroundTasks/BackgroundTaskService.js';
import type { JobRunContext } from '@heyputer/backend/src/services/jobs/JobScheduler.js';
import { PuterService } from '@heyputer/backend/src/services/types.js';
import type { EmbeddedMetadata } from '@heyputer/backend/src/stores/fileMetadata/types.js';
import { runApartFromRequest } from '@heyputer/backend/src/core/context.js';
import type { FSEntry } from '@heyputer/backend/src/stores/fs/FSEntry.js';
import { isMissingObjectError } from '@heyputer/backend/src/stores/fs/S3ObjectStore';
import { BoundedTtlMap } from '@heyputer/backend/src/util/boundedTtlMap.js';
import {
    runWithConcurrencyLimit,
    runWithConcurrencyLimitSettled,
    settleWithin,
} from '@heyputer/backend/src/util/concurrency.js';
import {
    fileLibraryFor,
    fileLibrarySwitches,
} from '@heyputer/backend/src/util/fileLibrary.js';
import { HttpError } from '@heyputer/backend/src/core/http';
import { readImageBlocks } from './imageMetadata/containers.js';
import { FileRanges } from './imageMetadata/fileRanges.js';
import {
    hasOwnBytes,
    isFileNamed,
    readUpTo,
} from './imageMetadata/imageFiles.js';
import { emptyEmbedded, toEmbeddedMetadata } from './imageMetadata/parse.js';

/** Holds all the metadata of most photos. */
const FIRST_READ_BYTES = 256 * 1024;
/** The least read at a time after that, as only so many reads are made. */
const READ_BYTES = 1024 * 1024;
/** Most of a file read for its metadata. */
const MAX_READ_BYTES = 8 * 1024 * 1024;
const MAX_READS = 8;

const EXTRACTIONS_AT_ONCE = 4;
/** Files waiting in memory; past it they go to the background task's table. */
const MAX_WAITING = 1000;
const RETRY_DELAY_MS = 60_000;
/** Copies made within this time are looked up together. */
const COPY_CHECK_MS = 2_000;
const MAX_COPIES_WAITING = 5000;
const SHUTDOWN_WAIT_MS = 10_000;

const SCAN_PAGE = 500;
/** Files read before a scan saves how far it got. */
const SCAN_BATCH = 20;
/** Paths are at most 4096 characters, so no folder is deeper. */
const SCAN_DEPTH = 2048;
/** Files in a row that couldn't be read before a scan takes storage as down. */
const SCAN_MAX_FAILURES = 20;

interface FileToRead {
    entry: FSEntry;
    /** ETag of the bytes its stored metadata was read from. */
    contentKey: string | null;
}

interface ScanState extends PostponedState {
    path?: string;
    cursor?: string;
    /** The path of the last file read of the page at `cursor`. */
    after?: string;
}

/**
 * Fills in what a photo says about itself (XMP, IPTC, EXIF) once it is written,
 * for owners with a library. Files are only read, never changed.
 */
export class PhotoMetadataService extends PuterService {
    /** The newest row of each file waiting, oldest first. */
    #waiting = new Map<string, FSEntry>();
    #running = new Map<string, Promise<void>>();
    /** Copies to look at soon; true to read them whatever they were given. */
    #copies = new Map<string, { copy: FSEntry; sourceIsBusy: boolean }>();
    #copyTimer: NodeJS.Timeout | null = null;
    #stopped = false;
    #reported = new BoundedTtlMap<string, true>({
        maxEntries: 10_000,
        ttlMs: 24 * 60 * 60_000,
    });

    override onServerStart(): void {
        if (!fileLibrarySwitches(this.config).metadata) return;
        this.services.backgroundTasks.register(FILE_METADATA_SCAN_TASK, {
            run: (payload, ctx) =>
                this.#scan(payload as FileMetadataScanPayload, ctx),
        });
        this.clients.event.on('fs.create.file', (_key, { entry }) =>
            this.#noteCreated(entry),
        );
        this.clients.event.on('fs.write.file', (_key, { entry }) =>
            this.#noteOverwritten(entry),
        );
        this.clients.event.on('fs.copy.node', (_key, { source, copy }) =>
            this.#noteCopied(source as FSEntry, copy as FSEntry),
        );
    }

    /** What is still waiting goes to the background task, for another node. */
    override async onServerShutdown(): Promise<void> {
        this.#stopped = true;
        if (this.#copyTimer) clearTimeout(this.#copyTimer);
        const waiting = [
            ...this.#waiting.values(),
            ...[...this.#copies.values()].map(({ copy }) => copy),
        ];
        this.#waiting.clear();
        this.#copies.clear();
        await settleWithin(
            Promise.all([
                ...this.#running.values(),
                runWithConcurrencyLimitSettled(waiting, 16, (entry) =>
                    this.#defer(entry),
                ),
            ]),
            SHUTDOWN_WAIT_MS,
        );
    }

    /** Resolves once nothing is waiting or being read in this process. */
    async idle(): Promise<void> {
        await this.#checkCopies();
        while (this.#running.size > 0) {
            await Promise.all(this.#running.values());
        }
    }

    async #noteCreated(entry: FSEntry): Promise<void> {
        if (!isFileNamed(entry, SCANNED_FILE_NAME)) return;
        if (!(await this.services.fileSearch.hasLibrary(entry.userId))) return;
        await this.#enqueue(entry);
    }

    async #noteOverwritten(entry: FSEntry): Promise<void> {
        if (!hasOwnBytes(entry)) return;
        if (!(await this.services.fileSearch.hasLibrary(entry.userId))) return;
        if ((await this.#toRead([entry])).length > 0) {
            await this.#enqueue(entry);
        }
    }

    /**
     * Those of `entries` that are photos by name, or were when they were last
     * read: what they said then has to go once they hold something else. With
     * the ETag of the bytes each was read from.
     */
    async #toRead(entries: FSEntry[]): Promise<FileToRead[]> {
        const files = entries.filter(hasOwnBytes);
        const rows = await this.stores.fileMetadata.getRows(
            files.map((entry) => entry.id),
        );
        return files
            .filter(
                (entry) =>
                    isFileNamed(entry, SCANNED_FILE_NAME) ||
                    rows.get(entry.id)?.embedded,
            )
            .map((entry) => ({
                entry,
                contentKey: rows.get(entry.id)?.contentKey ?? null,
            }));
    }

    /**
     * A copy is given what its source has stored, and only needs reading if
     * that was nothing, was about to change, or is of other bytes.
     */
    async #noteCopied(source: FSEntry, copy: FSEntry): Promise<void> {
        const sourceIsBusy =
            this.#waiting.has(source.uuid) || this.#running.has(source.uuid);
        if (!sourceIsBusy && !isFileNamed(copy, SCANNED_FILE_NAME)) return;
        if (!(await this.services.fileSearch.hasLibrary(copy.userId))) return;
        if (this.#stopped || this.#copies.size >= MAX_COPIES_WAITING) {
            await this.#defer(copy, { delayMs: RETRY_DELAY_MS });
            return;
        }
        this.#copies.set(copy.uuid, { copy, sourceIsBusy });
        // Files of several accounts are looked at and read together.
        this.#copyTimer ??= runApartFromRequest(() =>
            setTimeout(() => void this.#checkCopies(), COPY_CHECK_MS).unref(),
        );
    }

    async #checkCopies(): Promise<void> {
        if (this.#copyTimer) clearTimeout(this.#copyTimer);
        this.#copyTimer = null;
        const copies = [...this.#copies.values()];
        this.#copies.clear();
        if (copies.length === 0) return;
        try {
            const rows = await this.stores.fileMetadata.getRows(
                copies.map(({ copy }) => copy.id),
                { primary: true },
            );
            const unread = await runWithConcurrencyLimit(
                copies,
                SCAN_BATCH,
                async ({ copy, sourceIsBusy }) =>
                    sourceIsBusy ||
                    this.services.fileMetadata.isUnread({
                        ...copy,
                        contentKey: rows.get(copy.id)?.contentKey ?? null,
                    }),
            );
            for (const [index, { copy }] of copies.entries()) {
                if (unread[index]) await this.#enqueue(copy);
            }
        } catch (err) {
            console.warn('[photo-metadata] copies left unread', err);
        }
    }

    async #enqueue(entry: FSEntry): Promise<void> {
        const full =
            this.#waiting.size >= MAX_WAITING && !this.#waiting.has(entry.uuid);
        if (this.#stopped || full) {
            await this.#defer(entry);
            return;
        }
        this.#waiting.set(entry.uuid, entry);
        this.#startWaiting();
    }

    #startWaiting(): void {
        for (const [uuid, entry] of this.#waiting) {
            if (this.#running.size >= EXTRACTIONS_AT_ONCE) return;
            // Written again while being read: its turn comes after.
            if (this.#running.has(uuid)) continue;
            this.#waiting.delete(uuid);
            this.#running.set(
                uuid,
                runApartFromRequest(() => this.#runOne(entry)),
            );
        }
    }

    async #runOne(entry: FSEntry): Promise<void> {
        try {
            await this.#extract(entry);
        } catch (err) {
            console.warn(`[photo-metadata] will retry ${entry.uuid}`, err);
            try {
                await this.#defer(entry, { delayMs: RETRY_DELAY_MS });
            } catch (deferErr) {
                console.warn(
                    `[photo-metadata] gave up on ${entry.uuid}`,
                    deferErr,
                );
            }
        } finally {
            this.#running.delete(entry.uuid);
            this.#startWaiting();
        }
    }

    /** The scan task takes a single file as its root too. */
    async #defer(
        entry: FSEntry,
        { delayMs = 0, isFree }: { delayMs?: number; isFree?: boolean } = {},
    ): Promise<void> {
        const payload: FileMetadataScanPayload = {
            rootUid: entry.uuid,
            isFree,
        };
        await this.services.backgroundTasks.invoke(
            FILE_METADATA_SCAN_TASK,
            entry.uuid,
            payload,
            { delayMs },
        );
    }

    /** `#extract`, unless the file still has the bytes it was read from. */
    async #extractUnread(
        { entry, contentKey }: FileToRead,
        isFree: boolean | undefined,
    ): Promise<void> {
        const { fileMetadata } = this.services;
        if (
            contentKey === null ||
            (await fileMetadata.isUnread({ ...entry, contentKey }))
        ) {
            await this.#extract(entry, isFree);
        }
    }

    /**
     * Read `entry`'s metadata and store it. An image with none stores its size,
     * and what isn't one only that it was read, so what an overwritten file
     * said is gone.
     */
    async #extract(entry: FSEntry, isFree?: boolean): Promise<void> {
        const found = await this.#readEmbedded(entry);
        if (!found) return;
        // Refused if the file was overwritten meanwhile; that write has an
        // extraction of its own.
        await this.services.fileMetadata.setEmbedded(
            entry,
            found.embedded,
            found.etag,
            { isFree },
        );
    }

    /** Null when the file went, or changed while it was being read. */
    async #readEmbedded(
        entry: FSEntry,
    ): Promise<{ embedded: EmbeddedMetadata; etag: string } | null> {
        const first = await this.#readRange(entry, 0, FIRST_READ_BYTES);
        if (!first?.etag) return null;
        const { etag, size } = first;
        const file = new FileRanges(size);
        file.add(0, first.bytes);
        let loaded = first.bytes.length;
        try {
            let blocks = readImageBlocks(file);
            for (let reads = 1; file.missing && reads < MAX_READS; reads++) {
                const { offset, length } = file.missing;
                if (loaded + length > MAX_READ_BYTES) break;
                const wanted = Math.min(
                    Math.max(length, READ_BYTES),
                    MAX_READ_BYTES - loaded,
                    size - offset,
                );
                const part = await this.#readRange(entry, offset, wanted);
                if (part?.etag !== etag) return null;
                if (part.bytes.length < length) break;
                file.add(offset, part.bytes);
                loaded += part.bytes.length;
                blocks = readImageBlocks(file);
            }
            if (!blocks) return { embedded: emptyEmbedded(), etag };
            const { embedded, problems } = toEmbeddedMetadata(blocks);
            if (problems.length > 0) this.#report(entry, etag, problems);
            return { embedded, etag };
        } catch (err) {
            if (!(err instanceof RangeError)) throw err;
            // The parsers check their bounds; a miss is one bad file.
            this.#report(entry, etag, [err.message]);
            return { embedded: emptyEmbedded(), etag };
        }
    }

    #report(entry: FSEntry, etag: string, problems: string[]): void {
        const key = `${entry.uuid}:${etag}`;
        if (!this.#reported.shouldEmit(key)) return;
        console.warn(
            `[photo-metadata] unreadable metadata in ${entry.uuid}: ${problems.join('; ')}`,
        );
    }

    /**
     * Bytes from the object itself rather than `fs.readContent`, which drops an
     * entry whose object is gone.
     */
    async #readRange(
        entry: FSEntry,
        offset: number,
        length: number,
    ): Promise<{ bytes: Buffer; etag: string | null; size: number } | null> {
        const { s3Object } = this.stores;
        try {
            const part = await s3Object.getObjectStream(
                {
                    bucket: s3Object.resolveBucket(entry.bucket),
                    objectKey: entry.uuid,
                    // The store refuses every range on an empty object.
                    range: entry.size
                        ? `bytes=${offset}-${offset + length - 1}`
                        : undefined,
                },
                s3Object.resolveRegion(entry.bucketRegion),
            );
            const { bytes } = await readUpTo(part.body, length);
            const total = Number(part.contentRange?.split('/')[1]);
            return {
                bytes,
                etag: part.etag,
                size: Number.isSafeInteger(total)
                    ? total
                    : (part.contentLength ?? bytes.length),
            };
        } catch (err) {
            if (isMissingObjectError(err)) return null;
            throw err;
        }
    }

    // -- Files already there ----------------------------------------------

    async #scan(
        { rootUid, isFree }: FileMetadataScanPayload,
        ctx: JobRunContext,
    ): Promise<void> {
        const root =
            await this.stores.fsEntry.getEntryByUuidFromPrimary(rootUid);
        if (!root) return;
        const state = (ctx.state ?? {}) as ScanState;
        // Servers don't all learn at once that an account was added to the list.
        if (!fileLibraryFor(this.config, root.userId).metadata) {
            await this.#putOff(root, state, ctx, 'not on for its owner here');
            return;
        }
        if (root.isDir) await this.#scanFolder(root, state, ctx, isFree);
        else await this.#scanFile(root, state, ctx, isFree);
    }

    async #putOff(
        root: FSEntry,
        state: ScanState,
        ctx: JobRunContext,
        reason: unknown,
    ): Promise<void> {
        const task = `[photo-metadata] scan of ${root.uuid}`;
        await postponeRun(ctx, state, task, reason);
    }

    async #scanFile(
        entry: FSEntry,
        state: ScanState,
        ctx: JobRunContext,
        isFree: boolean | undefined,
    ): Promise<void> {
        const [file] = await this.#toRead([entry]);
        if (!file) return;
        try {
            await this.#extractUnread(file, isFree);
        } catch (err) {
            await this.#putOff(entry, state, ctx, err);
        }
    }

    async #scanFolder(
        root: FSEntry,
        state: ScanState,
        ctx: JobRunContext,
        isFree: boolean | undefined,
    ): Promise<void> {
        // A folder renamed since the last run starts over: the cursor is a path.
        let at: ScanState =
            state.path === root.path
                ? state
                : { path: root.path, putOffSince: state.putOffSince };
        const reached = async (cursor?: string, after?: string) => {
            at = { path: root.path, cursor, after };
            await ctx.saveState(at);
        };
        let failures = 0;
        let isStorageDown = false;
        const read = async (file: FileToRead) => {
            ctx.signal.throwIfAborted();
            try {
                await this.#extractUnread(file, isFree);
                failures = 0;
            } catch (err) {
                failures += 1;
                isStorageDown ||= failures >= SCAN_MAX_FAILURES;
                if (isStorageDown) throw err;
                await this.#defer(file.entry, {
                    delayMs: RETRY_DELAY_MS,
                    isFree,
                });
            }
        };
        do {
            ctx.signal.throwIfAborted();
            const page = await this.#listPage(root, at.cursor);
            // The page is read again if that file is no longer there.
            const done =
                page.entries.findIndex(({ path }) => path === at.after) + 1;
            const files = await this.#toRead(page.entries.slice(done));
            for (let i = 0; i < files.length; i += SCAN_BATCH) {
                const batch = files.slice(i, i + SCAN_BATCH);
                try {
                    await runWithConcurrencyLimit(
                        batch,
                        EXTRACTIONS_AT_ONCE,
                        read,
                    );
                } catch (err) {
                    if (!isStorageDown) throw err;
                    await this.#putOff(root, at, ctx, err);
                    return;
                }
                await reached(at.cursor, batch.at(-1)!.entry.path);
            }
            await reached(page.cursor);
        } while (at.cursor);
    }

    async #listPage(
        root: FSEntry,
        cursor: string | undefined,
    ): Promise<{ entries: FSEntry[]; cursor?: string }> {
        const list = (from: string | undefined) =>
            this.stores.fsEntry.listDescendantsPage(root.userId, root.path, {
                limit: SCAN_PAGE,
                cursor: from,
                maxDepth: SCAN_DEPTH,
            });
        try {
            return await list(cursor);
        } catch (err) {
            // A cursor saved under a secret that has since changed.
            if (cursor && err instanceof HttpError && err.statusCode === 400) {
                return await list(undefined);
            }
            throw err;
        }
    }
}

extension.registerService('photoMetadata', PhotoMetadataService);
