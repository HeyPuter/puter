import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import {
    emitGuiItemEvent,
    resolveOrNotFound,
} from '@heyputer/backend/src/controllers/fs/legacyFsHelpers.js';
import {
    FS_READ_CONCURRENT,
    FS_READ_LIMIT,
} from '@heyputer/backend/src/controllers/fs/limits.js';
import type { EventMetadata } from '@heyputer/backend/src/clients/event/types';
import { HttpError } from '@heyputer/backend/src/core/http';
import type {
    ImagePreview,
    PreviewServiceContract,
} from '@heyputer/backend/src/core/previews.js';
import { recordStorageOps } from '@heyputer/backend/src/core/storageOps.js';
import { extension } from '@heyputer/backend/src/extensions';
import { FS_ROUTE_REFUSAL } from '@heyputer/backend/src/services/acl/ACLService.js';
import { PuterService } from '@heyputer/backend/src/services/types.js';
import type { FSEntry } from '@heyputer/backend/src/stores/fs/FSEntry';
import { isMissingObjectError } from '@heyputer/backend/src/stores/fs/S3ObjectStore';
import { BoundedTtlMap } from '@heyputer/backend/src/util/boundedTtlMap.js';
import { settleWithin } from '@heyputer/backend/src/util/concurrency.js';
import {
    fileLibraryFor,
    fileLibrarySwitches,
} from '@heyputer/backend/src/util/fileLibrary.js';
import { sniffImageMime } from '@heyputer/backend/src/util/mediaSniff.js';
import type { Request, Response } from 'express';
import sharp from 'sharp';
import { isFileNamed, readUpTo } from './imageMetadata/imageFiles.js';
import { ThumbnailQueue } from './imageMetadata/thumbnailQueue.js';
import { isTiff } from './imageMetadata/tiff.js';

const PREVIEW_SIDE = 1024;
const PREVIEW_QUALITY = 80;
const PREVIEW_TYPE = 'image/webp';
const MAX_SOURCE_BYTES = 100 * 1024 * 1024;
const MAX_SOURCE_PIXELS = 100e6;
const DRAW_TIMEOUT_SECONDS = 30;
/** A 100 MB source is held in memory while it is drawn. */
const DRAWS_AT_ONCE = 2;
const MAX_WAITING = 64;
/** Of those, for the files of one owner. */
const MAX_WAITING_PER_OWNER = 48;

const PREVIEW_NAME = /\.(jpe?g|jpe|jfif|png|webp|gif|tiff?)$/i;
/** Raster formats only: an SVG can name other files, whatever it is called. */
const DRAWABLE_TYPES: ReadonlySet<string> = new Set([
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
]);

const THUMBNAIL_SIDE = 128;
/** Time for the thumbnail a client sends with its write to be stored. */
const THUMBNAIL_WAIT_MS = 5_000;
const MAX_THUMBNAILS_WAITING = 1000;

const SHUTDOWN_WAIT_MS = 10_000;

const DELETE_DELAY_MS = 250;
const DELETE_RETRY_MS = 5_000;
const DELETE_ATTEMPTS = 3;
const MAX_DELETES_WAITING = 20_000;

/**
 * One key per file, in the file's own bucket: a new preview replaces the old
 * one, and deleting needs no listing. Which contents it was drawn from is kept
 * in the object's metadata.
 */
const previewKey = (entryUuid: string): string =>
    `previews/${entryUuid}/${PREVIEW_SIDE}.webp`;

const isDrawable = (bytes: Buffer): boolean =>
    isTiff(bytes) || DRAWABLE_TYPES.has(sniffImageMime(bytes) ?? '');

interface Drawing {
    body: Buffer;
    /** Of the contents it was drawn from. */
    etag: string;
}

/**
 * Limits how many run at once, and how many may wait for a turn. An owner with
 * one running lets the others go first.
 */
export class DrawSlots {
    /** The owners of those running. */
    #running: number[] = [];
    #waiting: Array<{ ownerId: number; start: () => void }> = [];

    /** `canRefuse`: rather than wait behind too many others. */
    async run<T>(
        ownerId: number,
        draw: () => Promise<T>,
        { canRefuse = true }: { canRefuse?: boolean } = {},
    ): Promise<T> {
        if (this.#running.length < DRAWS_AT_ONCE) {
            this.#running.push(ownerId);
        } else {
            if (canRefuse && this.#isFull(ownerId)) {
                throw new HttpError(503, 'Too many previews are being made', {
                    legacyCode: 'preview_busy',
                });
            }
            await new Promise<void>((start) =>
                this.#waiting.push({ ownerId, start }),
            );
        }
        try {
            return await draw();
        } finally {
            this.#running.splice(this.#running.indexOf(ownerId), 1);
            this.#startNext();
        }
    }

    #isFull(ownerId: number): boolean {
        const own = this.#waiting.filter((one) => one.ownerId === ownerId);
        return (
            this.#waiting.length >= MAX_WAITING ||
            own.length >= MAX_WAITING_PER_OWNER
        );
    }

    #startNext(): void {
        const other = this.#waiting.findIndex(
            ({ ownerId }) => !this.#running.includes(ownerId),
        );
        const [next] = this.#waiting.splice(Math.max(other, 0), 1);
        if (!next) return;
        this.#running.push(next.ownerId);
        next.start();
    }
}

export class PreviewService
    extends PuterService
    implements PreviewServiceContract
{
    #slots = new DrawSlots();
    /** By file and ETag, so everyone after the first waits for the same one. */
    #drawing = new Map<string, Promise<ImagePreview | null>>();
    /** Contents that can't be drawn, so they aren't downloaded each time. */
    #undrawable = new BoundedTtlMap<string, true>({
        maxEntries: 10_000,
        ttlMs: 60 * 60_000,
    });
    #deletes = new Map<string, { entry: FSEntry; attempts: number }>();
    #deleteTimer: NodeJS.Timeout | null = null;
    #flushing: Promise<void> = Promise.resolve();
    #unthumbed = new ThumbnailQueue({
        delayMs: THUMBNAIL_WAIT_MS,
        limit: MAX_THUMBNAILS_WAITING,
        without: async (uuids) => {
            const { fsEntry } = this.stores;
            const rows = await fsEntry.getEntriesByUuidsFromPrimary(uuids);
            return new Set(
                rows.filter((row) => !row.thumbnail).map((row) => row.uuid),
            );
        },
        draw: (uuid) => this.redrawThumbnail(uuid),
    });
    #stopped = false;

    /** Whether the account can ask for previews at all. */
    isOnFor(userId: number | undefined): boolean {
        const { metadata, publicLinks } = fileLibraryFor(this.config, userId);
        return metadata || publicLinks;
    }

    override onServerStart(): void {
        const { event } = this.clients;
        const { metadata, versions, publicLinks } = fileLibrarySwitches(
            this.config,
        );
        if (metadata || versions) {
            event.on('fs.write.file', (_key, { entry }) =>
                this.#noteOverwritten(entry),
            );
        }
        if (metadata) {
            event.on('fs.create.file', (_key, { entry }) =>
                this.#noteCreated(entry),
            );
        }
        if (!metadata && !publicLinks) return;
        event.on('fs.remove.node', (_key, { entry }) =>
            this.#noteGone(entry, entry.name),
        );
        // Under a name that has no previews, nothing would delete it later.
        event.on('fs.rename', (_key, { entry, old_name }) => {
            if (!PREVIEW_NAME.test(entry.name)) {
                return this.#noteGone(entry, old_name);
            }
        });
        event.on('fs.move.node', (_key, { node, fromPath }) => {
            if (!PREVIEW_NAME.test(node.name)) {
                return this.#noteGone(node, fromPath);
            }
        });
        event.on('fs.purge.files', (_key, { entries }) =>
            this.#deleteNow(entries),
        );
    }

    override async onServerShutdown(): Promise<void> {
        this.#stopped = true;
        // One that finds its file gone still has a preview to delete.
        await settleWithin(
            Promise.allSettled([
                this.#unthumbed.stop(),
                ...this.#drawing.values(),
            ]),
            SHUTDOWN_WAIT_MS,
        );
        await this.flushDeletes();
    }

    async getPreview(entry: FSEntry): Promise<ImagePreview | null> {
        if (!isFileNamed(entry, PREVIEW_NAME)) return null;
        if ((entry.size ?? 0) > MAX_SOURCE_BYTES) return null;
        if (!(await this.#hasPreviews(entry.userId))) return null;

        const [source, stored] = await Promise.all([
            this.#sourceNow(entry),
            this.#readStored(entry),
        ]);
        if (!source || source.size === 0 || source.size > MAX_SOURCE_BYTES) {
            return null;
        }
        if (stored?.sourceEtag === source.etag) {
            return this.#toPreview(stored.body, source.etag);
        }

        const key = `${entry.uuid}:${source.etag}`;
        if (this.#undrawable.has(key)) return null;
        const drawing = this.#drawing.get(key);
        if (drawing) return drawing;
        const drawn = this.#slots.run(entry.userId, () => this.#draw(entry));
        this.#drawing.set(key, drawn);
        try {
            return await drawn;
        } finally {
            this.#drawing.delete(key);
        }
    }

    /**
     * Whose files have previews. A link can show anyone's; otherwise they are
     * for libraries.
     */
    async #hasPreviews(ownerId: number): Promise<boolean> {
        return (
            fileLibraryFor(this.config, ownerId).publicLinks ||
            this.services.fileSearch.hasLibrary(ownerId)
        );
    }

    #toPreview(body: Buffer, sourceEtag: string): ImagePreview {
        return {
            body,
            contentType: PREVIEW_TYPE,
            etag: `"${sourceEtag}-${PREVIEW_SIDE}"`,
        };
    }

    #location(entry: FSEntry): { bucket: string; region: string } {
        const { s3Object } = this.stores;
        return {
            bucket: s3Object.resolveBucket(entry.bucket),
            region: s3Object.resolveRegion(entry.bucketRegion),
        };
    }

    /** The contents `entry` holds now; null once they are gone. */
    async #sourceNow(
        entry: FSEntry,
    ): Promise<{ etag: string; size: number } | null> {
        const { bucket, region } = this.#location(entry);
        try {
            const head = await this.stores.s3Object.headObject(
                bucket,
                entry.uuid,
                region,
            );
            const etag = unquoted(head.etag);
            return etag ? { etag, size: head.size ?? 0 } : null;
        } catch (err) {
            if (isMissingObjectError(err)) return null;
            throw err;
        }
    }

    async #readStored(
        entry: FSEntry,
    ): Promise<{ body: Buffer; sourceEtag: string } | null> {
        const { bucket, region } = this.#location(entry);
        recordStorageOps('read');
        try {
            const object = await this.clients.s3.get(region).send(
                new GetObjectCommand({
                    Bucket: bucket,
                    Key: previewKey(entry.uuid),
                }),
            );
            const body = await object.Body?.transformToByteArray();
            const sourceEtag = object.Metadata?.source;
            if (!body?.length || !sourceEtag) return null;
            return { body: Buffer.from(body), sourceEtag };
        } catch (err) {
            if (isMissingObjectError(err)) return null;
            throw err;
        }
    }

    async #draw(entry: FSEntry): Promise<ImagePreview | null> {
        const drawn = await this.#drawAt(entry, PREVIEW_SIDE);
        if (!drawn) return null;
        await this.#store(entry, drawn);
        return this.#toPreview(drawn.body, drawn.etag);
    }

    /** What `entry` holds now, at most `side` px a side; null if it can't be. */
    async #drawAt(entry: FSEntry, side: number): Promise<Drawing | null> {
        const { bucket, region } = this.#location(entry);
        let bytes: Buffer;
        let etag: string;
        try {
            const source = await this.stores.s3Object.getObjectStream(
                { bucket, objectKey: entry.uuid },
                region,
            );
            // Of the bytes drawn, which may be newer than the ones asked about.
            etag = unquoted(source.etag);
            const read = await readUpTo(source.body, MAX_SOURCE_BYTES);
            if (!etag || !read.complete) return null;
            bytes = read.bytes;
        } catch (err) {
            if (isMissingObjectError(err)) return null;
            throw err;
        }

        const body = await this.#render(entry, bytes, side);
        if (body) return { body, etag };
        this.#undrawable.set(`${entry.uuid}:${etag}`, true);
        return null;
    }

    /** Null for bytes that aren't an image this will draw. */
    async #render(
        entry: FSEntry,
        bytes: Buffer,
        side: number,
    ): Promise<Buffer | null> {
        if (!isDrawable(bytes)) return null;
        try {
            // sharp writes no metadata unless asked to.
            return await sharp(bytes, {
                limitInputPixels: MAX_SOURCE_PIXELS,
                failOn: 'error',
            })
                .autoOrient()
                .resize(side, side, { fit: 'inside', withoutEnlargement: true })
                .webp({ quality: PREVIEW_QUALITY })
                .timeout({ seconds: DRAW_TIMEOUT_SECONDS })
                .toBuffer();
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            console.warn(`[previews] can't draw ${entry.uuid}: ${reason}`);
            return null;
        }
    }

    /** A preview that can't be kept is still shown, and drawn again. */
    async #store(entry: FSEntry, { body, etag }: Drawing): Promise<void> {
        const { bucket, region } = this.#location(entry);
        recordStorageOps('write');
        try {
            await this.clients.s3.get(region).send(
                new PutObjectCommand({
                    Bucket: bucket,
                    Key: previewKey(entry.uuid),
                    Body: body,
                    ContentType: PREVIEW_TYPE,
                    Metadata: { source: etag },
                }),
            );
            // Whatever deletes a file drops its object first and its preview
            // after that. With the object still there, that is yet to come;
            // without it, it came before this preview did.
            const [source, row] = await Promise.all([
                this.#sourceNow(entry),
                this.stores.fsEntry.getEntryByUuidFromPrimary(entry.uuid),
            ]);
            if (row && source?.etag === etag) return;
        } catch (err) {
            console.warn(`[previews] could not keep ${entry.uuid}`, err);
        }
        this.#queueDelete(entry);
    }

    // -- Deleting ----------------------------------------------------------

    /**
     * Whether files of the owner's may have a preview stored. With previews off
     * for them by now, that takes having been given a library: having had only
     * public links isn't known.
     */
    async #mayHaveStored(ownerId: number): Promise<boolean> {
        return (
            (await this.#hasPreviews(ownerId)) ||
            this.services.fileSearch.wasGivenLibrary(ownerId)
        );
    }

    /** `name` is one the file had while it may have been given a preview. */
    async #noteGone(entry: FSEntry, name: string): Promise<void> {
        if (!isFileNamed({ ...entry, name }, PREVIEW_NAME)) return;
        if (await this.#mayHaveStored(entry.userId)) this.#queueDelete(entry);
    }

    /** Deleting a folder announces its files one by one, so they are batched. */
    #queueDelete(entry: FSEntry, attempts = 0): void {
        if (this.#deletes.size >= MAX_DELETES_WAITING) {
            console.warn(`[previews] left ${entry.uuid}: too many to delete`);
            return;
        }
        this.#deletes.set(entry.uuid, { entry, attempts });
        if (this.#deleteTimer || this.#stopped) return;
        this.#deleteTimer = setTimeout(
            () => void this.flushDeletes(),
            attempts > 0 ? DELETE_RETRY_MS : DELETE_DELAY_MS,
        );
        this.#deleteTimer.unref();
    }

    /** Send what is queued, after any batch already on its way. */
    async flushDeletes(): Promise<void> {
        if (this.#deleteTimer) clearTimeout(this.#deleteTimer);
        this.#deleteTimer = null;
        const previous = this.#flushing;
        this.#flushing = (async () => {
            await previous;
            await this.#deleteQueued();
        })();
        await this.#flushing;
    }

    async #deleteQueued(): Promise<void> {
        if (this.#deletes.size === 0) return;
        const batch = [...this.#deletes.values()];
        this.#deletes.clear();
        const kept = await this.#deleteStored(batch.map(({ entry }) => entry));
        for (const { entry, attempts } of batch) {
            if (!kept.has(entry.uuid)) continue;
            if (this.#stopped || attempts + 1 >= DELETE_ATTEMPTS) {
                console.warn(`[previews] could not delete ${entry.uuid}`);
            } else {
                this.#queueDelete(entry, attempts + 1);
            }
        }
    }

    /** Returns the uuids whose preview may still be stored. */
    async #deleteStored(entries: FSEntry[]): Promise<Set<string>> {
        const places = new Map<
            string,
            { bucket: string; region: string; uuids: string[] }
        >();
        for (const entry of entries) {
            const at = this.#location(entry);
            const id = `${at.region}/${at.bucket}`;
            const place = places.get(id) ?? { ...at, uuids: [] };
            place.uuids.push(entry.uuid);
            places.set(id, place);
        }
        const kept = new Set<string>();
        await Promise.all(
            [...places.values()].map(async ({ bucket, region, uuids }) => {
                const undeleted = new Set(
                    await this.stores.s3Object.deleteObjects(
                        { bucket, objectKeys: uuids.map(previewKey) },
                        region,
                    ),
                );
                for (const uuid of uuids) {
                    if (undeleted.has(previewKey(uuid))) kept.add(uuid);
                }
            }),
        );
        return kept;
    }

    /**
     * The purge that announced `entries` waits for this and keeps the rows of
     * all of them if it throws, so a preview left over is tried again here.
     */
    async #deleteNow(entries: FSEntry[]): Promise<void> {
        const named = entries.filter((entry) =>
            isFileNamed(entry, PREVIEW_NAME),
        );
        const owners = [...new Set(named.map(({ userId }) => userId))];
        const mayHave = await Promise.all(
            owners.map((ownerId) => this.#mayHaveStored(ownerId)),
        );
        const images = named.filter(
            ({ userId }) => mayHave[owners.indexOf(userId)],
        );
        if (images.length === 0) return;
        const kept = await this.#deleteStored(images);
        for (const entry of images) {
            if (kept.has(entry.uuid)) this.#queueDelete(entry, 1);
        }
    }

    // -- Thumbnails --------------------------------------------------------

    /**
     * An overwrite drops the old thumbnail, and one made on the server, as
     * restoring a version is, brings none of its own. Anyone's file can be
     * restored, with or without a library.
     */
    async #noteOverwritten(entry: FSEntry): Promise<void> {
        const { versions } = fileLibraryFor(this.config, entry.userId);
        if (versions) this.#noteWithoutThumbnail(entry);
        else await this.#noteCreated(entry);
    }

    /** Uploads by scripts and other servers bring no thumbnail either. */
    async #noteCreated(entry: FSEntry): Promise<void> {
        if (!isFileNamed(entry, PREVIEW_NAME)) return;
        if (!(await this.services.fileSearch.hasLibrary(entry.userId))) return;
        this.#noteWithoutThumbnail(entry);
    }

    /**
     * Past the queue's limit a file is left to the next browser that shows it,
     * which draws and saves one.
     */
    #noteWithoutThumbnail(entry: FSEntry): void {
        if (!isFileNamed(entry, PREVIEW_NAME) || isAppData(entry)) return;
        if ((entry.size ?? 0) > MAX_SOURCE_BYTES) return;
        this.#unthumbed.add(entry.uuid);
    }

    /** Give the file a thumbnail if it has none. */
    async redrawThumbnail(entryUuid: string): Promise<void> {
        const entry =
            await this.stores.fsEntry.getEntryByUuidFromPrimary(entryUuid);
        if (!entry || entry.thumbnail || isAppData(entry)) return;
        // From the file itself: its owner may have no previews. Waits its turn
        // however many people are waiting for one.
        const drawn = await this.#slots.run(
            entry.userId,
            () => this.#drawAt(entry, THUMBNAIL_SIDE),
            { canRefuse: false },
        );
        if (!drawn) return;

        // The same steps as a thumbnail a client sends: the event stores it and
        // swaps in a pointer to it.
        const event = {
            url: `data:${PREVIEW_TYPE};base64,${drawn.body.toString('base64')}`,
            uuid: entry.uuid,
        };
        const meta: EventMetadata = {};
        await this.clients.event.emitAndWait('thumbnail.created', event, meta);
        if (meta.listener_failed || !event.url) return;
        const stored = await this.stores.fsEntry.updateEntryThumbnailByUuid(
            entry.uuid,
            event.url,
            { modified: entry.modified, thumbnail: null },
        );
        if (!stored || !(await this.#sourceNow(entry))) {
            this.clients.event.emit('thumbnail.discarded', event, {});
            return;
        }
        await emitGuiItemEvent(this.clients.event, 'outer.gui.item.updated', {
            ...entry,
            thumbnail: event.url,
        });
    }
}

const unquoted = (etag: string | null | undefined): string =>
    etag?.replace(/^W\/|"/g, '') ?? '';

const isAppData = (entry: FSEntry): boolean =>
    entry.path.split('/')[2] === 'AppData';

extension.registerService('previews', PreviewService);

const services = extension.import('service');
const stores = extension.import('store');

export const handlePreview = async (
    req: Request,
    res: Response,
): Promise<void> => {
    const previews = services.previews as PreviewService;
    if (!previews.isOnFor(req.actor?.user.id)) {
        throw new HttpError(404, 'Not found', { legacyCode: 'not_enabled' });
    }
    const { uid } = req.query;
    if (typeof uid !== 'string' || !uid) {
        throw new HttpError(400, '`uid` is required', {
            legacyCode: 'bad_request',
        });
    }
    const entry = await resolveOrNotFound(stores.fsEntry, { uid });
    await services.acl.assertFsAccess(
        req.actor!,
        entry.path,
        'read',
        FS_ROUTE_REFUSAL,
    );
    const preview = await previews.getPreview(entry);
    if (!preview) {
        throw new HttpError(404, 'There is no preview of this file', {
            legacyCode: 'preview_unavailable',
        });
    }
    res.setHeader('Content-Type', preview.contentType);
    // Kept by the reader's browser, but asked about each time: access may end.
    res.setHeader('Cache-Control', 'private, no-cache');
    res.setHeader('ETag', preview.etag);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(preview.body);
};

extension.get(
    '/fs/preview',
    {
        subdomain: 'api',
        requireVerified: true,
        requireCredits: 'storageReserve',
        allowAccessToken: true,
        rateLimit: FS_READ_LIMIT,
        concurrent: FS_READ_CONCURRENT,
    },
    handlePreview,
);
