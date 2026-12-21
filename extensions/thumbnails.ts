import {
    DeleteObjectCommand,
    DeleteObjectsCommand,
    GetObjectCommand,
    HeadObjectCommand,
    PutObjectCommand,
    S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createObjectStoreRequestHandler } from '@heyputer/backend/src/clients/s3/S3Client';
import { extension } from '@heyputer/backend/src/extensions';
import { PuterService } from '@heyputer/backend/src/services/types.js';
import type { FSEntryStore } from '@heyputer/backend/src/stores/fs/FSEntryStore';
import { isMissingObjectError } from '@heyputer/backend/src/stores/fs/S3ObjectStore';
import { BoundedTtlMap } from '@heyputer/backend/src/util/boundedTtlMap.js';
import { runWithConcurrencyLimitSettled } from '@heyputer/backend/src/util/concurrency.js';
import {
    decodeStrictBase64,
    sniffImageMime,
} from '@heyputer/backend/src/util/mediaSniff.js';
import crypto from 'node:crypto';
import type { Readable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import sharp from 'sharp';
const clients = extension.import('client');
const stores = extension.import('store');

type ThumbnailEntryStore = Pick<FSEntryStore, 'updateEntryThumbnailByUuid'>;

// Thumbnails don't count toward storage. One is drawn at up to 128 px a side,
// which is at most 64 KiB of raw pixels.
const MAX_THUMBNAIL_BYTES = 256 * 1024;
const MAX_THUMBNAIL_PIXELS = 64e6;

// Raster types only: objects are served from storage with their stored type,
// and anything a browser runs as a document (HTML, SVG) must never be one.
const THUMBNAIL_CONTENT_TYPES: ReadonlySet<string> = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
]);

// Namespace every object this extension writes. An fs object's key is its
// bare fsentry uuid and the default config points `thumbnailStore.name` at
// the same bucket as `s3_bucket`, so without a prefix of our own there is no
// way to tell a thumbnail we minted from any other object in the deployment.
const THUMBNAIL_KEY_PREFIX = 'thumbnails/';
const UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isUuid = (value: unknown): value is string =>
    typeof value === 'string' && UUID_PATTERN.test(value);

// `thumbnails/<entry uuid>/<random uuid>`: the entry segment binds the object
// to the entry it was minted for, which is what writes and deletes check.
const mintThumbnailKey = (entryUuid: string): string =>
    `${THUMBNAIL_KEY_PREFIX}${entryUuid}/${crypto.randomUUID()}`;

// A presigned upload's key, named after the upload session that may complete
// with it, so the session's end can find and delete it.
const sessionThumbnailKey = (entryUuid: string, sessionKey: string): string =>
    `${THUMBNAIL_KEY_PREFIX}${entryUuid}/${sessionKey}`;

/**
 * Extract the object key from a stored thumbnail pointer, or null when the
 * pointer isn't one this extension minted.
 *
 * `fsentries.thumbnail` is writable through the FS API, so neither half of the
 * stored string is trusted: the bucket is discarded (callers always pass their
 * own) and the key must sit under {@link THUMBNAIL_KEY_PREFIX} as either
 * `<uuid>` (minted before keys were bound to entries) or `<entry uuid>/<uuid>`.
 * Honouring an arbitrary key would lend this extension's storage credentials to
 * whatever object the caller named — in the shared-bucket layout that is every
 * user's file, since an fs object's key is its fsentry uuid. Bare-uuid keys
 * from before the prefix fail the check and are treated as absent; they are
 * indistinguishable from a planted pointer, so there is nothing safer to do
 * with them than stop signing them.
 */
const resolveThumbnailKey = (pointer: string): string | null => {
    let key: string;
    if (pointer.startsWith('s3://')) {
        const rest = pointer.slice('s3://'.length);
        const slash = rest.indexOf('/');
        if (slash === -1) return null;
        key = rest.slice(slash + 1);
    } else {
        let pathname: string;
        try {
            pathname = new URL(pointer).pathname;
        } catch {
            return null;
        }
        const segments = pathname.replace(/^\/+/, '').split('/');
        segments.shift(); // bucket
        key = segments.join('/');
    }
    if (!key.startsWith(THUMBNAIL_KEY_PREFIX)) return null;
    const segments = key.slice(THUMBNAIL_KEY_PREFIX.length).split('/');
    return segments.length <= 2 && segments.every(isUuid) ? key : null;
};

// The entry a resolved key was minted for. Null for an unbound key, whose
// holder can't be told apart from a row that copied or planted the pointer.
const thumbnailKeyOwner = (key: string): string | null => {
    const segments = key.slice(THUMBNAIL_KEY_PREFIX.length).split('/');
    return segments.length === 2 ? segments[0] : null;
};

// Whether a stored thumbnail names an object in our storage. Anything else is
// an external image URL the client supplied: shown as given, never copied or
// deleted.
const isStoragePointer = (pointer: string, bucketEndpoint: string): boolean =>
    pointer.startsWith('s3://') ||
    // Legacy format — remove after full migration
    (pointer.startsWith('https') &&
        pointer.includes(new URL(bucketEndpoint).hostname));

// S3 client + bucket config — lazily resolved after boot from config.
let s3Client: S3Client | null = null;
let s3PresignClient: S3Client | null = null;
let thumbnailBucketName = 'puter-local';
let extensionBucketEndpoint = 'http://127.0.0.1:4566/puter-local/';

function resolveClients(): { send: S3Client; presign: S3Client } {
    if (s3Client && s3PresignClient) {
        return { send: s3Client, presign: s3PresignClient };
    }

    // Top-level `thumbnailStore` config when the extension should use a
    // dedicated S3 bucket instead of the main one.
    const thumbStore = extension.config.thumbnailStore;

    if (thumbStore?.endpoint && thumbStore.credentials) {
        s3Client = new S3Client({
            region: 'auto',
            endpoint: thumbStore.endpoint,
            credentials: thumbStore.credentials,
            // The SDK's default pool is 50 sockets with no timeouts.
            requestHandler: createObjectStoreRequestHandler(),
        });
        // Dedicated thumbnail buckets use a single endpoint for both
        // server-side ops and browser-facing presigned URLs.
        s3PresignClient = s3Client;
        thumbnailBucketName = thumbStore.name ?? 'puter-local';
        extensionBucketEndpoint = thumbStore.endpoint;
    } else {
        // Fall back to the project's S3 wrapper. `clients.s3` is the Puter
        // `S3Client` wrapper (region-cache + lifecycle), not an AWS
        // `S3Client`. `.get()` is for server-side ops (uses the internal
        // `endpoint`); `.getForPresign()` is for browser-facing presigned
        // URLs (uses `publicEndpoint` when configured — required for
        // self-host where the docker-internal endpoint isn't reachable
        // from the browser).
        const wrapper = clients.s3;
        s3Client = wrapper.get();
        s3PresignClient = wrapper.getForPresign();
    }
    return { send: s3Client, presign: s3PresignClient };
}

function getClient(): S3Client {
    return resolveClients().send;
}

function getPresignClient(): S3Client {
    return resolveClients().presign;
}

// Strictly decode a data: URL and validate the decoded image. Encoded-string
// length lies about decoded byte count (whitespace, padding) and says nothing
// about pixel count — a 2MB PNG can decompress to hundreds of MB of raster.
// The stored type is the sniffed one; the declared type is not trusted.
async function decodeAndValidateThumbnail(
    dataURL: string,
): Promise<{ mimeType: string; data: Buffer } | null> {
    const commaIdx = dataURL.indexOf(',');
    if (commaIdx === -1) return null;

    const data = decodeStrictBase64(dataURL.slice(commaIdx + 1));
    if (!data || data.length > MAX_THUMBNAIL_BYTES) return null;
    const mimeType = sniffImageMime(data);
    if (!mimeType || !THUMBNAIL_CONTENT_TYPES.has(mimeType)) return null;

    try {
        await sharp(data, {
            limitInputPixels: MAX_THUMBNAIL_PIXELS,
            density: 72,
            failOn: 'error',
        }).metadata();
    } catch {
        return null;
    }

    return { mimeType, data };
}

// A storage pointer a client hands back after a presigned upload is kept only
// if it names a key minted for this entry and an object within the size bound.
async function vetUploadedThumbnail(
    pointer: string,
    entryUuid: unknown,
    sessionKey: unknown,
    deps: { s3: S3Client; bucketName: string },
): Promise<string | null> {
    const key = resolveThumbnailKey(pointer);
    if (!key || !isUuid(entryUuid) || thumbnailKeyOwner(key) !== entryUuid) {
        return null;
    }
    // A completing upload session takes only the key minted for it.
    if (
        sessionKey !== undefined &&
        (!isUuid(sessionKey) ||
            key !== sessionThumbnailKey(entryUuid, sessionKey))
    ) {
        return null;
    }

    let size: number | undefined;
    try {
        const head = await deps.s3.send(
            new HeadObjectCommand({ Bucket: deps.bucketName, Key: key }),
        );
        size = head.ContentLength;
    } catch (err) {
        if (!isMissingObjectError(err)) {
            console.warn(
                '[thumbnails] failed to check uploaded thumbnail',
                err,
            );
        }
        return null;
    }
    if (typeof size !== 'number') return null;
    if (size > MAX_THUMBNAIL_BYTES) {
        // Only reachable on a store that doesn't enforce the signed length.
        // The key is this entry's own, so removing it is safe.
        try {
            await deps.s3.send(
                new DeleteObjectCommand({ Bucket: deps.bucketName, Key: key }),
            );
        } catch (err) {
            console.warn(
                '[thumbnails] failed to remove oversized thumbnail',
                err,
            );
        }
        return null;
    }
    return `s3://${deps.bucketName}/${key}`;
}

// -- thumbnail.created -----------------------------------------------
// Intercept data-URL thumbnails before they hit the DB: upload to S3
// and replace the URL with an s3:// pointer bound to the entry.

export async function handleThumbnailCreated(
    event: Record<string, unknown>,
    deps: {
        s3: S3Client;
        bucketName: string;
        bucketEndpoint: string;
        deletes?: ThumbnailDeleteQueue;
    },
): Promise<void> {
    const url = event.url;
    if (typeof url !== 'string') return;

    if (!url.startsWith('data:')) {
        if (isStoragePointer(url, deps.bucketEndpoint)) {
            // The object may have been discarded moments ago and still be
            // waiting for its delete.
            const key = resolveThumbnailKey(url);
            const wasQueued = key ? deps.deletes?.keep(key) : false;
            event.url = await vetUploadedThumbnail(
                url,
                event.uuid,
                event.sessionKey,
                deps,
            );
            if (!event.url && key && wasQueued) deps.deletes?.add(key);
        }
        return;
    }

    const entryUuid = event.uuid;
    if (!isUuid(entryUuid)) {
        event.url = null;
        return;
    }

    const decoded = await decodeAndValidateThumbnail(url);
    if (!decoded) {
        event.url = null;
        return;
    }

    const key = mintThumbnailKey(entryUuid);
    event.url = `s3://${deps.bucketName}/${key}`;

    await deps.s3.send(
        new PutObjectCommand({
            Bucket: deps.bucketName,
            Key: key,
            Body: decoded.data,
            ContentType: decoded.mimeType,
        }),
    );
}

const PRESIGNS_PER_TURN = 32;

export const handleThumbnailUploadPrepare = async (
    event: Record<string, unknown>,
    deps: { s3Presign: S3Client; bucketName: string },
): Promise<void> => {
    if (!event || !Array.isArray(event.items)) return;
    const presignClient = deps.s3Presign;

    const items = event.items as Array<Record<string, unknown>>;
    for (const [index, item] of items.entries()) {
        if (!item || typeof item !== 'object') {
            throw new Error('thumbnail.upload.prepare item is invalid');
        }
        // Signing never waits on I/O, so a large batch would otherwise hold
        // the event loop until every URL is signed.
        if (index > 0 && index % PRESIGNS_PER_TURN === 0) await nextTurn();

        const contentType =
            typeof item.contentType === 'string' ? item.contentType.trim() : '';
        const baseType = contentType.split(';')[0].trim().toLowerCase();
        if (!THUMBNAIL_CONTENT_TYPES.has(baseType)) continue;

        const size = item.size;
        if (
            typeof size !== 'number' ||
            !Number.isInteger(size) ||
            size < 0 ||
            size > MAX_THUMBNAIL_BYTES
        )
            continue;
        if (!isUuid(item.item_uid) || !isUuid(item.sessionKey)) continue;

        const key = sessionThumbnailKey(item.item_uid, item.sessionKey);
        const command = new PutObjectCommand({
            Bucket: deps.bucketName,
            Key: key,
            ContentType: contentType,
            // Signing covers `content-length`, so a body of any other size
            // fails the signature instead of landing.
            ContentLength: size,
        });
        item.uploadUrl = await getSignedUrl(presignClient, command, {
            expiresIn: 900,
        });
        item.thumbnailUrl = `s3://${deps.bucketName}/${key}`;
    }
};

const SIGNING_PERIOD_MS = 3_600_000;
const SIGNED_URL_CACHE_ENTRIES = 5_000;
// Read URLs signed this hour, per signing client. A URL is the same all hour,
// so a repeat listing reuses it; the key names the signing key too, so a
// credential rotation signs afresh.
const signedReadUrls = new WeakMap<S3Client, BoundedTtlMap<string, string>>();

const signThumbnailRead = async (
    client: S3Client,
    bucket: string,
    key: string,
): Promise<string> => {
    // Registered before any await, so a listing's concurrent signings share it.
    let cache = signedReadUrls.get(client);
    if (!cache) {
        cache = new BoundedTtlMap({
            maxEntries: SIGNED_URL_CACHE_ENTRIES,
            ttlMs: SIGNING_PERIOD_MS,
        });
        signedReadUrls.set(client, cache);
    }
    const period = Math.floor(Date.now() / SIGNING_PERIOD_MS);
    const { accessKeyId } = await client.config.credentials();
    const cacheKey = `${accessKeyId}\0${period}\0${bucket}\0${key}`;
    const cached = cache.get(cacheKey);
    if (cached) return cached;
    const url = await getSignedUrl(
        client,
        new GetObjectCommand({ Bucket: bucket, Key: key }),
        {
            expiresIn: 604800,
            signingDate: new Date(period * SIGNING_PERIOD_MS),
        },
    );
    cache.set(cacheKey, url);
    return url;
};

export const handleThumbnailRead = async (
    entry: Record<string, unknown>,
    deps: {
        s3: S3Client;
        s3Presign: S3Client;
        bucketName: string;
        bucketEndpoint: string;
        fsEntry: ThumbnailEntryStore;
    },
): Promise<void> => {
    const thumb = entry.thumbnail;
    if (typeof thumb !== 'string' || !thumb) return;
    const presignClient = deps.s3Presign;

    if (isStoragePointer(thumb, deps.bucketEndpoint)) {
        const key = resolveThumbnailKey(thumb);
        if (!key) {
            // Not a pointer we minted — refuse to sign it rather than hand
            // out a presigned read of whatever object it names.
            entry.thumbnail = null;
            return;
        }
        entry.thumbnail = await signThumbnailRead(
            presignClient,
            deps.bucketName,
            key,
        );
    } else if (thumb.startsWith('data')) {
        // Move an inline thumbnail into storage. The row only takes the new
        // pointer while it still holds this data URL, so of concurrent reads
        // one wins and the rest discard their upload.
        const uuid = entry.uuid ?? entry.uid;
        if (!isUuid(uuid)) return;
        // Same bar as an upload; anything else stays inline, unmigrated.
        const decoded = await decodeAndValidateThumbnail(thumb);
        if (!decoded) return;
        const key = mintThumbnailKey(uuid);

        await deps.s3.send(
            new PutObjectCommand({
                Bucket: deps.bucketName,
                Key: key,
                Body: decoded.data,
                ContentType: decoded.mimeType,
            }),
        );

        let migrated: boolean;
        try {
            migrated = await deps.fsEntry.updateEntryThumbnailByUuid(
                uuid,
                `s3://${deps.bucketName}/${key}`,
                { thumbnail: thumb },
            );
        } catch (err) {
            // The row may or may not point at the object now, so keep it.
            console.warn('[thumbnails] inline migration failed', err);
            return;
        }
        if (!migrated) {
            try {
                await deps.s3.send(
                    new DeleteObjectCommand({
                        Bucket: deps.bucketName,
                        Key: key,
                    }),
                );
            } catch (err) {
                console.warn(
                    '[thumbnails] failed to remove unused thumbnail',
                    err,
                );
            }
            return;
        }

        entry.thumbnail = await signThumbnailRead(
            presignClient,
            deps.bucketName,
            key,
        );
    }
};

export const handleFsCopyNodeThumbnail = async (
    payload: { copy?: { thumbnail?: string | null; uuid?: string } | null },
    deps: {
        s3: S3Client;
        bucketName: string;
        bucketEndpoint: string;
        fsEntry: ThumbnailEntryStore;
    },
): Promise<void> => {
    const copy = payload.copy;
    const thumbnailUrl = copy?.thumbnail;
    if (!copy || !isUuid(copy.uuid) || typeof thumbnailUrl !== 'string') return;
    if (!isStoragePointer(thumbnailUrl, deps.bucketEndpoint)) return;

    // Same trust rule as the read and remove paths: only touch objects this
    // extension minted.
    const sourceKey = resolveThumbnailKey(thumbnailUrl);
    if (!sourceKey) return;

    // The copied row points at the SAME object as its source. Give the copy
    // an object of its own, bound to it, so removing either entry leaves the
    // other's thumbnail alone.
    const newKey = mintThumbnailKey(copy.uuid);
    try {
        // Nothing larger than an upload may produce gets duplicated; such an
        // object came in through an unbounded upload URL.
        const head = await deps.s3.send(
            new HeadObjectCommand({ Bucket: deps.bucketName, Key: sourceKey }),
        );
        if (
            typeof head.ContentLength !== 'number' ||
            head.ContentLength > MAX_THUMBNAIL_BYTES
        ) {
            throw new Error('thumbnail exceeds the size bound');
        }
        // Read and rewrite rather than CopyObject: a copy source skips any path
        // in the client's endpoint, so it can miss an object Bucket/Key reach.
        const source = await deps.s3.send(
            new GetObjectCommand({ Bucket: deps.bucketName, Key: sourceKey }),
        );
        // The object can be replaced after the HEAD; bound what gets buffered.
        if ((source.ContentLength ?? 0) > MAX_THUMBNAIL_BYTES) {
            (source.Body as Readable | undefined)?.destroy();
            throw new Error('thumbnail exceeds the size bound');
        }
        const body = await source.Body?.transformToByteArray();
        if (!body) throw new Error('thumbnail has no body');
        await deps.s3.send(
            new PutObjectCommand({
                Bucket: deps.bucketName,
                Key: newKey,
                Body: body,
                ContentType: source.ContentType,
            }),
        );
    } catch (err) {
        // The shared object is gone or oversized — drop the pointer rather
        // than leave the row advertising a thumbnail it doesn't have.
        await deps.fsEntry.updateEntryThumbnailByUuid(copy.uuid, null);
        console.warn('[thumbnails] failed to duplicate thumbnail on copy', err);
        return;
    }

    await deps.fsEntry.updateEntryThumbnailByUuid(
        copy.uuid,
        `s3://${deps.bucketName}/${newKey}`,
    );
};

/** Keys in one DeleteObjects request; the API takes no more. */
const DELETE_BATCH_KEYS = 1000;
const DELETE_FLUSH_DELAY_MS = 250;
const DELETE_RETRY_DELAY_MS = 5000;
const DELETE_FLUSHES_IN_FLIGHT = 2;
const DELETE_QUEUE_MAX_KEYS = 20_000;
const DELETE_ATTEMPTS = 3;
const DELETE_DRAIN_TIMEOUT_MS = 10_000;

/** Single deletes in flight on a store with no multi-object delete. */
const DELETE_SINGLE_CONCURRENCY = 4;

const lacksMultiDelete = (err: unknown): boolean => {
    const e = err as {
        name?: unknown;
        Code?: unknown;
        $metadata?: { httpStatusCode?: unknown };
    } | null;
    const status = e?.$metadata?.httpStatusCode;
    return (
        status === 501 ||
        status === 405 ||
        e?.name === 'NotImplemented' ||
        e?.Code === 'NotImplemented' ||
        e?.name === 'MethodNotAllowed' ||
        e?.Code === 'MethodNotAllowed'
    );
};

/**
 * Deletes thumbnail objects in batches: a removed folder announces its entries
 * one at a time, hundreds in a burst. A key the store fails to delete is tried
 * `DELETE_ATTEMPTS` times; keys past `DELETE_QUEUE_MAX_KEYS` are dropped.
 */
export class ThumbnailDeleteQueue {
    /** Keys waiting to be sent, in insertion order. */
    #pending = new Set<string>();
    /** Keys in a request now. One is never in two requests at once. */
    #sending = new Set<string>();
    /** Keys taken back while in a request; that request is not retried. */
    #recalled = new Set<string>();
    /** Failed attempts per key, whether it is waiting or being sent. */
    #attempts = new Map<string, number>();
    #inFlight = new Set<Promise<void>>();
    #timer: NodeJS.Timeout | null = null;
    #timerDueAt = 0;
    #mode: 'running' | 'draining' | 'stopped' = 'running';
    /** Keys refused at the cap since the last flush reported them. */
    #overflowed = 0;
    #singleDeletes = false;
    #store: () => { s3: S3Client; bucketName: string };

    constructor(store: () => { s3: S3Client; bucketName: string }) {
        this.#store = store;
    }

    /** Queues `key` and returns; the delete is sent on a later turn. */
    add(key: string): void {
        if (this.#mode === 'stopped' || this.#pending.has(key)) return;
        if (this.#isFull()) {
            this.#overflowed++;
            return;
        }
        this.#pending.add(key);
        this.#schedule(
            this.#pending.size >= DELETE_BATCH_KEYS ? 0 : DELETE_FLUSH_DELAY_MS,
        );
    }

    /**
     * Takes `key` back out, for an object that is in use again. True when it
     * was waiting; a request already sent is not recalled.
     */
    keep(key: string): boolean {
        if (this.#sending.has(key)) this.#recalled.add(key);
        else this.#attempts.delete(key);
        return this.#pending.delete(key);
    }

    /**
     * Sends what is queued once, without retries. Past the deadline nothing
     * more is sent and the queue stays stopped.
     */
    async drain(): Promise<void> {
        if (this.#mode === 'stopped') return;
        this.#mode = 'draining';
        if (this.#timer) clearTimeout(this.#timer);
        this.#timer = null;
        const drained = (async () => {
            while (this.#mode === 'draining') {
                this.#flush();
                if (this.#inFlight.size === 0) return;
                await Promise.race(this.#inFlight);
            }
        })();
        let deadline: NodeJS.Timeout | undefined;
        try {
            await Promise.race([
                drained,
                new Promise((resolve) => {
                    deadline = setTimeout(resolve, DELETE_DRAIN_TIMEOUT_MS);
                    deadline.unref?.();
                }),
            ]);
        } finally {
            clearTimeout(deadline);
            if (this.#pending.size === 0 && this.#inFlight.size === 0) {
                this.#mode = 'running';
            } else {
                this.#mode = 'stopped';
                if (this.#pending.size > 0) {
                    this.#abandon(this.#pending.size, 'the server stopped');
                }
                this.#pending.clear();
            }
        }
    }

    #isFull(): boolean {
        return this.#pending.size + this.#sending.size >= DELETE_QUEUE_MAX_KEYS;
    }

    #schedule(delayMs: number): void {
        if (this.#mode !== 'running') return;
        const dueAt = Date.now() + delayMs;
        if (this.#timer) {
            if (this.#timerDueAt <= dueAt) return;
            clearTimeout(this.#timer);
        }
        this.#timerDueAt = dueAt;
        this.#timer = setTimeout(() => {
            this.#timer = null;
            this.#flush();
        }, delayMs);
        this.#timer.unref?.();
    }

    #flush(): void {
        if (this.#mode === 'stopped') return;
        if (this.#overflowed > 0) {
            this.#abandon(this.#overflowed, 'the delete queue was full');
            this.#overflowed = 0;
        }
        while (this.#inFlight.size < DELETE_FLUSHES_IN_FLIGHT) {
            const batch: string[] = [];
            for (const key of this.#pending) {
                if (this.#sending.has(key)) continue;
                batch.push(key);
                if (batch.length === DELETE_BATCH_KEYS) break;
            }
            if (batch.length === 0) return;
            for (const key of batch) {
                this.#pending.delete(key);
                this.#sending.add(key);
            }
            const sent: Promise<void> = (async () => {
                try {
                    await this.#send(batch);
                } finally {
                    this.#inFlight.delete(sent);
                }
            })();
            this.#inFlight.add(sent);
        }
    }

    async #send(batch: string[]): Promise<void> {
        let undeleted: Set<string>;
        try {
            undeleted = this.#singleDeletes
                ? await this.#deleteEach(batch)
                : await this.#deleteTogether(batch);
        } catch (err) {
            console.warn('[thumbnails] failed to delete thumbnails', err);
            undeleted = new Set(batch);
        }

        let abandoned = 0;
        let refused = 0;
        for (const key of batch) {
            this.#sending.delete(key);
            const recalled = this.#recalled.delete(key);
            if (recalled || !undeleted.has(key)) {
                // Announced again while it was being sent: still to delete.
                if (!this.#pending.has(key)) this.#attempts.delete(key);
                continue;
            }
            const attempts = (this.#attempts.get(key) ?? 0) + 1;
            const again = this.#pending.has(key);
            if (this.#mode !== 'running' || attempts >= DELETE_ATTEMPTS) {
                abandoned++;
            } else if (again || !this.#isFull()) {
                this.#attempts.set(key, attempts);
                this.#pending.add(key);
                continue;
            } else {
                refused++;
            }
            this.#pending.delete(key);
            this.#attempts.delete(key);
        }
        if (abandoned > 0) this.#abandon(abandoned, 'the store kept failing');
        if (refused > 0) this.#abandon(refused, 'the delete queue was full');
        if (this.#pending.size > 0) {
            this.#schedule(undeleted.size > 0 ? DELETE_RETRY_DELAY_MS : 0);
        }
    }

    /** One request for the batch; returns the keys the store kept. */
    async #deleteTogether(batch: string[]): Promise<Set<string>> {
        const { s3, bucketName } = this.#store();
        let failures: Array<{ Key?: string; Code?: string }>;
        try {
            const response = await s3.send(
                new DeleteObjectsCommand({
                    Bucket: bucketName,
                    Delete: {
                        Objects: batch.map((key) => ({ Key: key })),
                        Quiet: true,
                    },
                }),
            );
            failures = response.Errors ?? [];
        } catch (err) {
            if (!lacksMultiDelete(err)) throw err;
            this.#singleDeletes = true;
            console.warn(
                '[thumbnails] the store has no multi-object delete; deleting thumbnails one at a time',
            );
            return this.#deleteEach(batch);
        }
        // A failure that names no key could be any of them.
        if (failures.some((failure) => !failure.Key)) return new Set(batch);
        return new Set(
            failures.flatMap((failure) =>
                failure.Key && failure.Code !== 'NoSuchKey'
                    ? [failure.Key]
                    : [],
            ),
        );
    }

    async #deleteEach(batch: string[]): Promise<Set<string>> {
        const { s3, bucketName } = this.#store();
        const results = await runWithConcurrencyLimitSettled(
            batch,
            DELETE_SINGLE_CONCURRENCY,
            async (key) => {
                // Checked as each request starts: a batch takes a while.
                if (this.#mode === 'stopped') throw new Error('stopped');
                if (this.#recalled.has(key)) return;
                await s3.send(
                    new DeleteObjectCommand({ Bucket: bucketName, Key: key }),
                );
            },
        );
        const undeleted = new Set<string>();
        results.forEach((result, index) => {
            if (
                result.status === 'rejected' &&
                !isMissingObjectError(result.reason)
            ) {
                undeleted.add(batch[index]!);
            }
        });
        if (undeleted.size > 0) {
            console.warn(
                `[thumbnails] failed to delete ${undeleted.size} thumbnail(s)`,
            );
        }
        return undeleted;
    }

    #abandon(count: number, reason: string): void {
        console.warn(
            `[thumbnails] left ${count} thumbnail object(s) in storage: ${reason}`,
        );
    }
}

/** Queues the removed entry's thumbnail object for deletion; no I/O. */
export const handleFsRemoveNodeThumbnail = (
    payload: { target: { thumbnail?: string | null; uuid?: string } },
    deps: { deletes: ThumbnailDeleteQueue; bucketEndpoint: string },
): void => {
    const { thumbnail: thumbnailUrl, uuid } = payload.target;
    if (!thumbnailUrl || !isStoragePointer(thumbnailUrl, deps.bucketEndpoint))
        return;

    // The pointer decides which object gets deleted, and a key is visible to
    // anyone who can list the entry holding it. Only a key minted for this
    // entry is deleted; an unbound one may be shared or planted, so it stays.
    const key = resolveThumbnailKey(thumbnailUrl);
    if (!key || thumbnailKeyOwner(key) !== uuid) return;

    deps.deletes.add(key);
};

/** Queues the thumbnails of upload sessions that ended uncompleted; no I/O. */
export const handleThumbnailUploadDiscarded = (
    payload: { items?: Array<{ uuid?: unknown; sessionKey?: unknown }> },
    deps: { deletes: ThumbnailDeleteQueue },
): void => {
    if (!Array.isArray(payload?.items)) return;
    for (const item of payload.items) {
        if (!isUuid(item?.uuid) || !isUuid(item.sessionKey)) continue;
        deps.deletes.add(sessionThumbnailKey(item.uuid, item.sessionKey));
    }
};

const thumbnailDeletes = new ThumbnailDeleteQueue(() => {
    const s3 = getClient();
    return { s3, bucketName: thumbnailBucketName };
});

// Removals announced as the server stops would otherwise never be sent.
class ThumbnailDeleteDrainService extends PuterService {
    override async onServerShutdown(): Promise<void> {
        await thumbnailDeletes.drain();
    }
}
extension.registerService('thumbnailDeleteDrain', ThumbnailDeleteDrainService);

extension.on(
    'thumbnail.created',
    async (_key, event: Record<string, unknown>) => {
        await handleThumbnailCreated(event, {
            s3: getClient(),
            bucketName: thumbnailBucketName,
            bucketEndpoint: extensionBucketEndpoint,
            deletes: thumbnailDeletes,
        });
    },
);

// -- thumbnail.upload.prepare ----------------------------------------
// Generate pre-signed upload URLs so the client can PUT directly to S3.

extension.on(
    'thumbnail.upload.prepare',
    async (_key, event: Record<string, unknown>) => {
        await handleThumbnailUploadPrepare(event, {
            s3Presign: getPresignClient(),
            bucketName: thumbnailBucketName,
        });
    },
);

// -- thumbnail.read --------------------------------------------------
// Convert s3:// or legacy https:// thumbnails to signed URLs.

extension.on('thumbnail.read', async (_key, entry: Record<string, unknown>) => {
    await handleThumbnailRead(entry, {
        s3: getClient(),
        s3Presign: getPresignClient(),
        bucketName: thumbnailBucketName,
        bucketEndpoint: extensionBucketEndpoint,
        fsEntry: stores.fsEntry,
    });
});

// -- fs.copy.node ----------------------------------------------------
// A copied entry initially shares its source's thumbnail object; duplicate
// it so removing either entry can't break the other's thumbnail.

extension.on('fs.copy.node', async (_key, payload) => {
    await handleFsCopyNodeThumbnail(
        payload as {
            copy?: { thumbnail?: string | null; uuid?: string } | null;
        },
        {
            s3: getClient(),
            bucketName: thumbnailBucketName,
            bucketEndpoint: extensionBucketEndpoint,
            fsEntry: stores.fsEntry,
        },
    );
});

// -- fs.remove.node --------------------------------------------------
// Delete S3 thumbnail when the file is removed.

extension.on('fs.remove.node', (_key, payload) => {
    resolveClients();
    handleFsRemoveNodeThumbnail(payload, {
        deletes: thumbnailDeletes,
        bucketEndpoint: extensionBucketEndpoint,
    });
});

// -- thumbnail.upload.discarded --------------------------------------
// An upload session was aborted or expired; delete the thumbnail it may have
// uploaded.

extension.on('thumbnail.upload.discarded', (_key, payload) => {
    resolveClients();
    handleThumbnailUploadDiscarded(payload, { deletes: thumbnailDeletes });
});

// -- thumbnail.discarded ---------------------------------------------
// An overwrite or a newer thumbnail replaced this one; delete its object.

extension.on('thumbnail.discarded', (_key, { uuid, url }) => {
    resolveClients();
    handleFsRemoveNodeThumbnail(
        { target: { uuid, thumbnail: url } },
        { deletes: thumbnailDeletes, bucketEndpoint: extensionBucketEndpoint },
    );
});
