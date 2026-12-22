import {
    DeleteObjectCommand,
    DeleteObjectsCommand,
    GetObjectCommand,
    HeadObjectCommand,
    PutObjectCommand,
    S3Client,
} from '@aws-sdk/client-s3';
import type { Request, Response } from 'express';
import crypto from 'node:crypto';
import {
    afterAll,
    afterEach,
    beforeAll,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import type { FSController } from '../src/backend/controllers/fs/FSController.ts';
import type { ClientSignedWriteResponse } from '../src/backend/controllers/fs/requestTypes.ts';
import type {
    CompleteWriteRequest,
    SignedWriteRequest,
} from '../src/backend/services/fs/types.ts';
import type { Actor } from '../src/backend/core/actor.ts';
import { runWithContext } from '../src/backend/core/context.ts';
import { PuterServer } from '../src/backend/server.ts';
import { setupTestServer } from '../src/backend/testUtil.ts';
import { generateDefaultFsentries } from '../src/backend/util/userProvisioning.ts';
import {
    handleFsCopyNodeThumbnail,
    handleFsRemoveNodeThumbnail,
    handleThumbnailCreated,
    handleThumbnailRead,
    handleThumbnailUploadPrepare,
    ThumbnailDeleteQueue,
} from './thumbnails.ts';

// 1x1 transparent PNG — smallest valid image sharp will accept.
const TINY_PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const BUCKET = 'puter-local';
const BUCKET_ENDPOINT = 'http://127.0.0.1:4566/puter-local/';

// Keys the extension mints: `thumbnails/<entry uuid>/<uuid>`.
const mintedKey = (entryUuid: string = crypto.randomUUID()) =>
    `thumbnails/${entryUuid}/${crypto.randomUUID()}`;
// Minted before keys were bound to an entry.
const legacyKey = () => `thumbnails/${crypto.randomUUID()}`;
// A presigned upload's key ends in the session it was minted for.
const sessionOf = (key: string) => key.split('/')[2];

const putObject = async (s3: S3Client, key: string, body: Buffer) => {
    await s3.send(
        new PutObjectCommand({
            Bucket: BUCKET,
            Key: key,
            Body: body,
            ContentType: 'image/png',
        }),
    );
};

const objectExists = async (s3: S3Client, key: string) => {
    try {
        await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
        return true;
    } catch {
        return false;
    }
};

const streamToBuffer = async (
    body: { transformToByteArray: () => Promise<Uint8Array> } | undefined,
): Promise<Buffer> => {
    if (!body) throw new Error('s3 GetObject returned no body');
    return Buffer.from(await body.transformToByteArray());
};

describe('thumbnails extension — handleThumbnailCreated', () => {
    let server: PuterServer;
    let s3: S3Client;

    beforeAll(async () => {
        server = await setupTestServer();
        s3 = server.clients.s3.get();
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    const created = async (
        url: unknown,
        uuid?: unknown,
        sessionKey?: string,
    ) => {
        const event: Record<string, unknown> = {
            url,
            uuid,
            ...(sessionKey ? { sessionKey } : {}),
        };
        await handleThumbnailCreated(event, {
            s3,
            bucketName: BUCKET,
            bucketEndpoint: BUCKET_ENDPOINT,
        });
        return event.url;
    };

    it('uploads a valid data: URL thumbnail under a key bound to the entry', async () => {
        const entryUuid = crypto.randomUUID();
        const newUrl = await created(
            `data:image/png;base64,${TINY_PNG_BASE64}`,
            entryUuid,
        );

        expect(typeof newUrl).toBe('string');
        expect(
            (newUrl as string).startsWith(
                `s3://${BUCKET}/thumbnails/${entryUuid}/`,
            ),
        ).toBe(true);

        const key = (newUrl as string).slice(`s3://${BUCKET}/`.length);
        const obj = await s3.send(
            new GetObjectCommand({ Bucket: BUCKET, Key: key }),
        );
        expect(obj.ContentType).toBe('image/png');

        const expected = Buffer.from(TINY_PNG_BASE64, 'base64');
        const actual = await streamToBuffer(obj.Body as never);
        expect(actual.equals(expected)).toBe(true);
    });

    it('sets event.url to null when the data: URL does not decode to a valid image', async () => {
        const url = await created(
            `data:image/png;base64,${Buffer.from('not an image').toString('base64')}`,
            crypto.randomUUID(),
        );
        expect(url).toBeNull();
    });

    it('stores the sniffed image type, not the declared one', async () => {
        const newUrl = await created(
            `data:text/html;base64,${TINY_PNG_BASE64}`,
            crypto.randomUUID(),
        );
        const key = (newUrl as string).slice(`s3://${BUCKET}/`.length);
        const obj = await s3.send(
            new GetObjectCommand({ Bucket: BUCKET, Key: key }),
        );
        expect(obj.ContentType).toBe('image/png');
    });

    it('sets event.url to null for an SVG data: URL', async () => {
        const svg = Buffer.from(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><script>alert(1)</script></svg>',
        ).toString('base64');
        expect(
            await created(`data:image/svg+xml;base64,${svg}`, crypto.randomUUID()),
        ).toBeNull();
    });

    it('sets event.url to null for a data: URL with no entry to bind it to', async () => {
        const url = await created(`data:image/png;base64,${TINY_PNG_BASE64}`);
        expect(url).toBeNull();
    });

    // A documented SDK input: `thumbnail` / `thumbnailGenerator` may return
    // a plain URL. It never names our storage, so it is stored as given.
    it('leaves an external image URL untouched', async () => {
        const original = 'https://example.com/thumb.png';
        expect(await created(original, crypto.randomUUID())).toBe(original);
    });

    it('returns without writing to S3 when event.url is missing', async () => {
        const event: Record<string, unknown> = {};

        await handleThumbnailCreated(event, {
            s3,
            bucketName: BUCKET,
            bucketEndpoint: BUCKET_ENDPOINT,
        });

        expect(event.url).toBeUndefined();
    });

    it('keeps an uploaded pointer minted for the entry, normalised to our bucket', async () => {
        const entryUuid = crypto.randomUUID();
        const key = mintedKey(entryUuid);
        await putObject(s3, key, Buffer.from(TINY_PNG_BASE64, 'base64'));

        expect(
            await created(
                `s3://client-named-bucket/${key}`,
                entryUuid,
                sessionOf(key),
            ),
        ).toBe(`s3://${BUCKET}/${key}`);
    });

    it('drops a stored pointer on a write that completes no upload session', async () => {
        const entryUuid = crypto.randomUUID();
        const key = mintedKey(entryUuid);
        await putObject(s3, key, Buffer.from(TINY_PNG_BASE64, 'base64'));

        expect(await created(`s3://${BUCKET}/${key}`, entryUuid)).toBeNull();
        expect(await objectExists(s3, key)).toBe(true);
    });

    it('keeps the object of a pointer handed back while its delete was queued', async () => {
        const entryUuid = crypto.randomUUID();
        const key = mintedKey(entryUuid);
        const pointer = `s3://${BUCKET}/${key}`;
        await putObject(s3, key, Buffer.from(TINY_PNG_BASE64, 'base64'));
        const deletes = new ThumbnailDeleteQueue(() => ({
            s3,
            bucketName: BUCKET,
        }));
        handleFsRemoveNodeThumbnail(
            { target: { uuid: entryUuid, thumbnail: pointer } },
            { deletes, bucketEndpoint: BUCKET_ENDPOINT },
        );

        const event: Record<string, unknown> = {
            url: pointer,
            uuid: entryUuid,
            sessionKey: sessionOf(key),
        };
        await handleThumbnailCreated(event, {
            s3,
            bucketName: BUCKET,
            bucketEndpoint: BUCKET_ENDPOINT,
            deletes,
        });
        await deletes.drain();

        expect(event.url).toBe(pointer);
        expect(await objectExists(s3, key)).toBe(true);
    });

    // A thumbnail key is visible to anyone who can list the entry holding it.
    // Planting it on a file of one's own used to hand its deletion to them.
    it.each([
        ['a key minted for another entry', () => mintedKey()],
        ['a key that predates entry binding', legacyKey],
    ])('drops a pointer naming %s', async (_label, makeKey) => {
        const key = makeKey();
        await putObject(s3, key, Buffer.from(TINY_PNG_BASE64, 'base64'));

        expect(
            await created(
                `s3://${BUCKET}/${key}`,
                crypto.randomUUID(),
                sessionOf(key) ?? crypto.randomUUID(),
            ),
        ).toBeNull();
        expect(await objectExists(s3, key)).toBe(true);
    });

    it('keeps only the key minted for the completing upload session', async () => {
        const entryUuid = crypto.randomUUID();
        const sessionKey = crypto.randomUUID();
        const own = `thumbnails/${entryUuid}/${sessionKey}`;
        const other = mintedKey(entryUuid);
        await putObject(s3, own, Buffer.from(TINY_PNG_BASE64, 'base64'));
        await putObject(s3, other, Buffer.from(TINY_PNG_BASE64, 'base64'));
        const completed = async (key: string) => {
            const event: Record<string, unknown> = {
                url: `s3://${BUCKET}/${key}`,
                uuid: entryUuid,
                sessionKey,
            };
            await handleThumbnailCreated(event, {
                s3,
                bucketName: BUCKET,
                bucketEndpoint: BUCKET_ENDPOINT,
            });
            return event.url;
        };

        expect(await completed(own)).toBe(`s3://${BUCKET}/${own}`);
        expect(await completed(other)).toBeNull();
    });

    it('drops a pointer whose object was never uploaded', async () => {
        const entryUuid = crypto.randomUUID();
        const key = mintedKey(entryUuid);
        expect(
            await created(`s3://${BUCKET}/${key}`, entryUuid, sessionOf(key)),
        ).toBeNull();
    });

    it('drops and removes an uploaded object over the size bound', async () => {
        const entryUuid = crypto.randomUUID();
        const key = mintedKey(entryUuid);
        await putObject(s3, key, Buffer.alloc(256 * 1024 + 1));

        expect(
            await created(`s3://${BUCKET}/${key}`, entryUuid, sessionOf(key)),
        ).toBeNull();
        expect(await objectExists(s3, key)).toBe(false);
    });
});

describe('thumbnails extension — handleThumbnailUploadPrepare', () => {
    let server: PuterServer;
    let s3Presign: S3Client;

    beforeAll(async () => {
        server = await setupTestServer();
        s3Presign = server.clients.s3.getForPresign();
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    it('returns early when event has no items array', async () => {
        const event: Record<string, unknown> = {};
        await handleThumbnailUploadPrepare(event, {
            s3Presign,
            bucketName: BUCKET,
        });
        // No items property added — handler is a no-op.
        expect(event).toEqual({});
    });

    it('throws when items array contains a non-object entry', async () => {
        await expect(
            handleThumbnailUploadPrepare(
                { items: ['not-an-object'] } as unknown as Record<
                    string,
                    unknown
                >,
                { s3Presign, bucketName: BUCKET },
            ),
        ).rejects.toThrow('thumbnail.upload.prepare item is invalid');
    });

    it('skips items without a contentType (no upload URL minted)', async () => {
        const item: Record<string, unknown> = { contentType: '' };
        await handleThumbnailUploadPrepare(
            { items: [item] },
            { s3Presign, bucketName: BUCKET },
        );
        expect(item.uploadUrl).toBeUndefined();
        expect(item.thumbnailUrl).toBeUndefined();
    });

    it.each([
        ['exceeds the max thumbnail bytes', { size: 999_999_999 }],
        ['is not declared', {}],
        ['is not a whole number', { size: 10.5 }],
    ])('skips items whose size %s', async (_label, sizeField) => {
        const item: Record<string, unknown> = {
            contentType: 'image/png',
            item_uid: crypto.randomUUID(),
            ...sizeField,
        };
        await handleThumbnailUploadPrepare(
            { items: [item] },
            { s3Presign, bucketName: BUCKET },
        );
        expect(item.uploadUrl).toBeUndefined();
        expect(item.thumbnailUrl).toBeUndefined();
    });

    it.each(['text/html', 'image/svg+xml', 'application/octet-stream'])(
        'skips items declared as %s',
        async (contentType) => {
            const item: Record<string, unknown> = {
                contentType,
                size: 1024,
                item_uid: crypto.randomUUID(),
            };
            await handleThumbnailUploadPrepare(
                { items: [item] },
                { s3Presign, bucketName: BUCKET },
            );
            expect(item.uploadUrl).toBeUndefined();
            expect(item.thumbnailUrl).toBeUndefined();
        },
    );

    it('skips items with no entry to bind the key to', async () => {
        const item: Record<string, unknown> = {
            contentType: 'image/png',
            size: 1024,
            item_uid: 'not-a-uuid',
        };
        await handleThumbnailUploadPrepare(
            { items: [item] },
            { s3Presign, bucketName: BUCKET },
        );
        expect(item.uploadUrl).toBeUndefined();
        expect(item.thumbnailUrl).toBeUndefined();
    });

    it('skips items with no upload session to bind the key to', async () => {
        const item: Record<string, unknown> = {
            contentType: 'image/png',
            size: 1024,
            item_uid: crypto.randomUUID(),
        };
        await handleThumbnailUploadPrepare(
            { items: [item] },
            { s3Presign, bucketName: BUCKET },
        );
        expect(item.uploadUrl).toBeUndefined();
        expect(item.thumbnailUrl).toBeUndefined();
    });

    it('mints a size-bound upload URL for a key bound to the entry and session', async () => {
        const entryUuid = crypto.randomUUID();
        const sessionKey = crypto.randomUUID();
        const item: Record<string, unknown> = {
            contentType: 'image/png',
            size: 1024,
            item_uid: entryUuid,
            sessionKey,
        };
        await handleThumbnailUploadPrepare(
            { items: [item] },
            { s3Presign, bucketName: BUCKET },
        );
        expect(typeof item.uploadUrl).toBe('string');
        expect((item.uploadUrl as string).startsWith('http')).toBe(true);
        expect(item.thumbnailUrl).toBe(
            `s3://${BUCKET}/thumbnails/${entryUuid}/${sessionKey}`,
        );
        // A signed `content-length` makes the store refuse any other body size.
        const signedHeaders = new URL(
            item.uploadUrl as string,
        ).searchParams.get('X-Amz-SignedHeaders');
        expect(signedHeaders).toContain('content-length');
    });

    it('lets the event loop turn while it signs a full batch', async () => {
        const items = Array.from({ length: 500 }, () => ({
            contentType: 'image/png',
            size: 1024,
            item_uid: crypto.randomUUID(),
            sessionKey: crypto.randomUUID(),
        })) as Array<Record<string, unknown>>;
        let turned = false;
        setImmediate(() => {
            turned = true;
        });

        const turnedBeforeDone = (async () => {
            await handleThumbnailUploadPrepare(
                { items },
                { s3Presign, bucketName: BUCKET },
            );
            return turned;
        })();

        expect(await turnedBeforeDone).toBe(true);
        expect(
            items.map((item) =>
                (item.thumbnailUrl as string).startsWith(
                    `s3://${BUCKET}/thumbnails/${String(item.item_uid)}/`,
                ),
            ),
        ).toEqual(items.map(() => true));
    });
});

describe('thumbnails extension — handleThumbnailRead', () => {
    let server: PuterServer;
    let s3: S3Client;
    let s3Presign: S3Client;

    beforeAll(async () => {
        server = await setupTestServer();
        s3 = server.clients.s3.get();
        s3Presign = server.clients.s3.getForPresign();
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    it('keeps read URLs stable within an hour and rotates them at the next hour', async () => {
        const key = mintedKey();
        const signedAt = Date.UTC(2026, 9, 26, 10);
        const read = async () => {
            const entry: Record<string, unknown> = {
                thumbnail: `s3://${BUCKET}/${key}`,
            };
            await handleThumbnailRead(entry, {
                s3,
                s3Presign,
                bucketName: BUCKET,
                bucketEndpoint: BUCKET_ENDPOINT,
                fsEntry: server.stores.fsEntry,
            });
            return entry.thumbnail as string;
        };
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            vi.setSystemTime(signedAt + 1000);
            const first = await read();
            vi.setSystemTime(signedAt + 3599_000);
            expect(await read()).toBe(first);
            expect(new URL(first).searchParams.get('X-Amz-Date')).toBe(
                '20261026T100000Z',
            );
            expect(new URL(first).searchParams.get('X-Amz-Expires')).toBe(
                '604800',
            );
            vi.setSystemTime(signedAt + 3600_000);
            expect(await read()).not.toBe(first);
        } finally {
            vi.useRealTimers();
        }
    });

    it('reuses a URL signed this hour and signs afresh under a new signing key', async () => {
        // Short-lived credentials are fetched again on every signing, so a
        // swapped secret shows whether a read was signed or served from cache.
        const creds = { accessKeyId: 'AKIDFIRST', secretAccessKey: 'one' };
        const client = new S3Client({
            region: 'us-west-2',
            endpoint: 'http://127.0.0.1:4566',
            forcePathStyle: true,
            credentials: async () => ({
                ...creds,
                expiration: new Date(Date.now() + 60_000),
            }),
        });
        const keys = [mintedKey(), mintedKey(), mintedKey()];
        const read = async (key: string) => {
            const entry: Record<string, unknown> = {
                thumbnail: `s3://${BUCKET}/${key}`,
            };
            await handleThumbnailRead(entry, {
                s3,
                s3Presign: client,
                bucketName: BUCKET,
                bucketEndpoint: BUCKET_ENDPOINT,
                fsEntry: server.stores.fsEntry,
            });
            return entry.thumbnail as string;
        };
        const listing = () => Promise.all(keys.map(read));

        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            vi.setSystemTime(Date.UTC(2026, 9, 26, 10, 30));
            // A cold client's first listing signs its entries concurrently.
            const first = await listing();
            creds.secretAccessKey = 'two';
            expect(await listing()).toEqual(first);

            creds.accessKeyId = 'AKIDSECOND';
            const rotated = await read(keys[0]);
            expect(rotated).not.toBe(first[0]);
            expect(
                new URL(rotated).searchParams.get('X-Amz-Credential'),
            ).toMatch(/^AKIDSECOND\//);
        } finally {
            vi.useRealTimers();
        }
    });

    // Thumbnails stored before keys were bound to entries keep displaying.
    it.each([
        ['an entry-bound key', () => mintedKey()],
        ['a key that predates entry binding', legacyKey],
    ])(
        'rewrites an s3:// thumbnail naming %s into a presigned https URL',
        async (_label, makeKey) => {
            // Seed an object so the presigned URL points at something real
            // (the signer itself doesn't validate existence, but this keeps
            // the test honest).
            const key = makeKey();
            await s3.send(
                new PutObjectCommand({
                    Bucket: BUCKET,
                    Key: key,
                    Body: Buffer.from(TINY_PNG_BASE64, 'base64'),
                    ContentType: 'image/png',
                }),
            );

            const entry: Record<string, unknown> = {
                thumbnail: `s3://${BUCKET}/${key}`,
            };
            await handleThumbnailRead(entry, {
                s3,
                s3Presign,
                bucketName: BUCKET,
                bucketEndpoint: 'http://127.0.0.1:4566/puter-local/',
                fsEntry: server.stores.fsEntry,
            });

            expect(typeof entry.thumbnail).toBe('string');
            expect((entry.thumbnail as string).startsWith('http')).toBe(true);
        },
    );

    // `fsentries.thumbnail` is writable through the FS API, so a stored
    // pointer is attacker input. Signing one the extension didn't mint would
    // hand out a presigned read of an arbitrary object — including another
    // user's file, whose key is its fsentry uuid in this same bucket.
    it.each([
        // Shaped exactly like an fs object key (and like a legacy thumbnail
        // row) — indistinguishable from a planted pointer, so it fails closed.
        [
            "another user's file object",
            `s3://${BUCKET}/${crypto.randomUUID()}`,
        ],
        [
            'a key outside the thumbnails namespace',
            `s3://${BUCKET}/secrets/dump`,
        ],
        [
            'a namespace-lookalike key',
            `s3://${BUCKET}/thumbnails/../${crypto.randomUUID()}`,
        ],
        ['a non-uuid inside the namespace', `s3://${BUCKET}/thumbnails/etc`],
        [
            'a key nested deeper than the namespace allows',
            `s3://${BUCKET}/${mintedKey()}/${crypto.randomUUID()}`,
        ],
    ])('refuses to presign a pointer naming %s', async (_label, thumbnail) => {
        const entry: Record<string, unknown> = { thumbnail };
        await handleThumbnailRead(entry, {
            s3,
            s3Presign,
            bucketName: BUCKET,
            bucketEndpoint: 'http://127.0.0.1:4566/puter-local/',
            fsEntry: server.stores.fsEntry,
        });
        expect(entry.thumbnail).toBeNull();
    });

    it('signs against its own bucket, ignoring the one in the pointer', async () => {
        const key = mintedKey();
        const entry: Record<string, unknown> = {
            thumbnail: `s3://attacker-named-bucket/${key}`,
        };
        await handleThumbnailRead(entry, {
            s3,
            s3Presign,
            bucketName: BUCKET,
            bucketEndpoint: 'http://127.0.0.1:4566/puter-local/',
            fsEntry: server.stores.fsEntry,
        });
        // Signed for OUR bucket; `attacker-named-bucket` never reached S3.
        const signed = entry.thumbnail as string;
        expect(signed.startsWith('http')).toBe(true);
        expect(signed).not.toContain('attacker-named-bucket');
        expect(signed).toContain(BUCKET);
    });

    it('leaves the thumbnail untouched when not s3/https/data', async () => {
        const entry: Record<string, unknown> = { thumbnail: 'about:blank' };
        await handleThumbnailRead(entry, {
            s3,
            s3Presign,
            bucketName: BUCKET,
            bucketEndpoint: 'http://127.0.0.1:4566/puter-local/',
            fsEntry: server.stores.fsEntry,
        });
        expect(entry.thumbnail).toBe('about:blank');
    });

    it('returns early when the thumbnail is missing or non-string', async () => {
        const entry: Record<string, unknown> = {};
        await handleThumbnailRead(entry, {
            s3,
            s3Presign,
            bucketName: BUCKET,
            bucketEndpoint: 'http://127.0.0.1:4566/puter-local/',
            fsEntry: server.stores.fsEntry,
        });
        expect(entry.thumbnail).toBeUndefined();
    });

    // -- inline data: URL migration --

    // A file whose thumbnail was stored inline, as rows from before storage
    // pointers are. Creating it leaves it in the entry cache.
    const inlineThumbnailEntry = async (thumbnail: string) => {
        const username = `thumb-${Math.random().toString(36).slice(2, 10)}`;
        const user = await server.stores.user.create({
            username,
            uuid: crypto.randomUUID(),
            password: null,
            email: `${username}@test.local`,
            free_storage: 100 * 1024 * 1024,
            requires_email_confirmation: false,
        });
        await generateDefaultFsentries(
            server.clients.db,
            server.stores.user,
            user,
        );
        const documents = (await server.stores.fsEntry.getEntryByPath(
            `/${username}/Documents`,
        ))!;
        return server.stores.fsEntry.createNonFileEntry({
            parent: documents,
            name: 'legacy.png',
            kind: 'empty-file',
            thumbnail,
        });
    };

    // Passes every command through, keeping the keys of the uploads.
    const recordingClient = () => {
        const putKeys: string[] = [];
        const client = {
            send: async (command: unknown) => {
                if (command instanceof PutObjectCommand) {
                    putKeys.push(command.input.Key!);
                }
                return s3.send(command as never);
            },
        } as unknown as S3Client;
        return { client, putKeys };
    };

    // What a listing does: read the entry through the store, then sign it.
    const readThumbnail = async (uuid: string, client: S3Client) => {
        const stored = (await server.stores.fsEntry.getEntryByUuid(uuid))!;
        const entry: Record<string, unknown> = {
            uuid,
            thumbnail: stored.thumbnail,
        };
        await handleThumbnailRead(entry, {
            s3: client,
            s3Presign,
            bucketName: BUCKET,
            bucketEndpoint: BUCKET_ENDPOINT,
            fsEntry: server.stores.fsEntry,
        });
        return entry.thumbnail;
    };

    it('migrates an inline data: URL to storage once, then serves the stored pointer', async () => {
        const entry = await inlineThumbnailEntry(
            `data:image/png;base64,${TINY_PNG_BASE64}`,
        );
        const { client, putKeys } = recordingClient();

        const first = await readThumbnail(entry.uuid, client);
        const second = await readThumbnail(entry.uuid, client);

        expect(putKeys).toHaveLength(1);
        const [key] = putKeys;
        expect(key).toMatch(new RegExp(`^thumbnails/${entry.uuid}/`));
        const pointer = `s3://${BUCKET}/${key}`;
        // The cached entry and the row both hold the new pointer.
        expect(
            (await server.stores.fsEntry.getEntryByUuid(entry.uuid))!.thumbnail,
        ).toBe(pointer);
        expect(
            (await server.stores.fsEntry.getEntryByUuidFromPrimary(entry.uuid))!
                .thumbnail,
        ).toBe(pointer);
        for (const signed of [first, second]) {
            expect(signed).toMatch(/^http/);
            expect(signed).toContain(key);
        }
    });

    it('keeps one object when reads of the same entry migrate it concurrently', async () => {
        const thumbnail = `data:image/png;base64,${TINY_PNG_BASE64}`;
        const entry = await inlineThumbnailEntry(thumbnail);
        const { client, putKeys } = recordingClient();
        const read = async () => {
            const payload: Record<string, unknown> = {
                uuid: entry.uuid,
                thumbnail,
            };
            await handleThumbnailRead(payload, {
                s3: client,
                s3Presign,
                bucketName: BUCKET,
                bucketEndpoint: BUCKET_ENDPOINT,
                fsEntry: server.stores.fsEntry,
            });
            return payload.thumbnail;
        };

        await Promise.all([read(), read()]);

        expect(putKeys).toHaveLength(2);
        const stored = (await server.stores.fsEntry.getEntryByUuidFromPrimary(
            entry.uuid,
        ))!.thumbnail;
        const winner = putKeys.find(
            (key) => stored === `s3://${BUCKET}/${key}`,
        );
        expect(winner).toBeDefined();
        // The losing read's upload is not left behind.
        for (const key of putKeys) {
            expect(await objectExists(s3, key)).toBe(key === winner);
        }
    });

    it.each([
        [
            'does not decode to an image',
            `data:image/png;base64,${Buffer.from('not an image').toString('base64')}`,
        ],
        ['has no payload', 'data:image/png;base64'],
    ])(
        'does not migrate an inline thumbnail that %s',
        async (_label, thumbnail) => {
            const entry = await inlineThumbnailEntry(thumbnail);
            const { client, putKeys } = recordingClient();

            expect(await readThumbnail(entry.uuid, client)).toBe(thumbnail);

            expect(putKeys).toHaveLength(0);
            expect(
                (await server.stores.fsEntry.getEntryByUuidFromPrimary(
                    entry.uuid,
                ))!.thumbnail,
            ).toBe(thumbnail);
        },
    );

    it('leaves an inline data: URL as is when there is no entry to bind it to', async () => {
        const thumbnail = `data:image/png;base64,${TINY_PNG_BASE64}`;
        const entry: Record<string, unknown> = { thumbnail };
        await handleThumbnailRead(entry, {
            s3,
            s3Presign,
            bucketName: BUCKET,
            bucketEndpoint: BUCKET_ENDPOINT,
            fsEntry: server.stores.fsEntry,
        });
        expect(entry.thumbnail).toBe(thumbnail);
    });
});

describe('thumbnails extension — handleFsRemoveNodeThumbnail', () => {
    let server: PuterServer;
    let s3: S3Client;

    beforeAll(async () => {
        server = await setupTestServer();
        s3 = server.clients.s3.get();
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    const remove = async (target: {
        thumbnail?: string | null;
        uuid?: string;
    }) => {
        const deletes = new ThumbnailDeleteQueue(() => ({
            s3,
            bucketName: BUCKET,
        }));
        handleFsRemoveNodeThumbnail(
            { target },
            { deletes, bucketEndpoint: BUCKET_ENDPOINT },
        );
        await deletes.drain();
    };

    it('deletes the object minted for the removed entry', async () => {
        const entryUuid = crypto.randomUUID();
        const key = mintedKey(entryUuid);
        await putObject(s3, key, Buffer.from(TINY_PNG_BASE64, 'base64'));

        await remove({ thumbnail: `s3://${BUCKET}/${key}`, uuid: entryUuid });

        expect(await objectExists(s3, key)).toBe(false);
    });

    // The destructive half of the same confused deputy: the stored pointer
    // decides which object is deleted, so only a key minted for the removed
    // entry may reach DeleteObject.
    it.each([
        // Shaped like an fs object key.
        [
            'an object outside the thumbnails namespace',
            () => crypto.randomUUID(),
        ],
        // Visible to anyone who can list the entry it belongs to.
        ["another entry's thumbnail", () => mintedKey()],
        // Can't be told apart from a planted or shared pointer.
        ['a thumbnail that predates entry binding', legacyKey],
    ])('does not delete %s', async (_label, makeKey) => {
        const victimKey = makeKey();
        await putObject(s3, victimKey, Buffer.from(TINY_PNG_BASE64, 'base64'));

        await remove({
            thumbnail: `s3://${BUCKET}/${victimKey}`,
            uuid: crypto.randomUUID(),
        });

        expect(await objectExists(s3, victimKey)).toBe(true);
    });

    it('does not delete through an external URL that names our key', async () => {
        const entryUuid = crypto.randomUUID();
        const key = mintedKey(entryUuid);
        await putObject(s3, key, Buffer.from(TINY_PNG_BASE64, 'base64'));

        await remove({
            thumbnail: `https://cdn.example.com/${BUCKET}/${key}`,
            uuid: entryUuid,
        });

        expect(await objectExists(s3, key)).toBe(true);
    });

    it('is a no-op when the target has no thumbnail', async () => {
        // Should not throw or attempt a delete.
        await remove({});
    });
});

describe('thumbnails extension — batched deletes', () => {
    type DeleteReply = { Errors?: Array<{ Key?: string; Code?: string }> };

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    /** A store that records each DeleteObjects call and answers with `reply`. */
    const fakeStore = (
        reply: (keys: string[], call: number) => Promise<DeleteReply> = () =>
            Promise.resolve({}),
        replyToSingle?: (key: string) => Promise<unknown>,
    ) => {
        const calls: string[][] = [];
        const singles: string[] = [];
        let inFlight = 0;
        let mostInFlight = 0;
        let singlesInFlight = 0;
        let mostSinglesInFlight = 0;
        const send = vi.fn(async (command: unknown) => {
            if (command instanceof DeleteObjectCommand && replyToSingle) {
                singles.push(command.input.Key!);
                singlesInFlight++;
                mostSinglesInFlight = Math.max(
                    mostSinglesInFlight,
                    singlesInFlight,
                );
                try {
                    return await replyToSingle(command.input.Key!);
                } finally {
                    singlesInFlight--;
                }
            }
            if (!(command instanceof DeleteObjectsCommand)) {
                throw new Error('only DeleteObjects is expected');
            }
            const keys = command.input.Delete!.Objects!.map((o) => o.Key!);
            calls.push(keys);
            inFlight++;
            mostInFlight = Math.max(mostInFlight, inFlight);
            try {
                return await reply(keys, calls.length);
            } finally {
                inFlight--;
            }
        });
        const deletes = new ThumbnailDeleteQueue(() => ({
            s3: { send } as unknown as S3Client,
            bucketName: BUCKET,
        }));
        return {
            calls,
            singles,
            deletes,
            send,
            mostInFlight: () => mostInFlight,
            mostSinglesInFlight: () => mostSinglesInFlight,
        };
    };

    const announce = (deletes: ThumbnailDeleteQueue, count: number) => {
        const keys: string[] = [];
        for (let i = 0; i < count; i++) {
            const uuid = crypto.randomUUID();
            const key = mintedKey(uuid);
            keys.push(key);
            handleFsRemoveNodeThumbnail(
                { target: { uuid, thumbnail: `s3://${BUCKET}/${key}` } },
                { deletes, bucketEndpoint: BUCKET_ENDPOINT },
            );
        }
        return keys;
    };

    it.each([
        [1, 1],
        [800, 1],
        [1000, 1],
        [2500, 3],
    ])(
        'deletes %i removed thumbnails in %i request(s)',
        async (count, requests) => {
            const { calls, deletes } = fakeStore();

            const keys = announce(deletes, count);
            await deletes.drain();

            expect(calls).toHaveLength(requests);
            expect(calls.every((batch) => batch.length <= 1000)).toBe(true);
            expect(calls.flat().sort()).toEqual([...keys].sort());
        },
    );

    it('sends nothing before the listener returns', async () => {
        vi.useFakeTimers();
        const { deletes, send } = fakeStore();

        announce(deletes, 1500);
        expect(send).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(300);
        expect(send).toHaveBeenCalledTimes(2);
    });

    /** A store whose DeleteObjects calls wait in `held` to be answered. */
    const heldStore = () => {
        const held: Array<PromiseWithResolvers<DeleteReply>> = [];
        const store = fakeStore(() => {
            const answer = Promise.withResolvers<DeleteReply>();
            held.push(answer);
            return answer.promise;
        });
        return { ...store, held };
    };
    const turn = () => new Promise((resolve) => setImmediate(resolve));

    it('keeps at most two requests in flight', async () => {
        const { calls, deletes, held, mostInFlight } = heldStore();

        announce(deletes, 5000);
        const drained = deletes.drain();
        for (let answered = 0; answered < 5; answered++) {
            expect(held).toHaveLength(Math.min(2, 5 - answered));
            held.shift()!.resolve({});
            await turn();
        }
        await drained;

        expect(calls).toHaveLength(5);
        expect(mostInFlight()).toBe(2);
    });

    it('retries only the keys the store reports as not deleted', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        let stuck = '';
        const { calls, deletes } = fakeStore(async (keys, call) => {
            if (call > 1) return {};
            stuck = keys[1]!;
            return {
                Errors: [
                    { Key: stuck, Code: 'InternalError' },
                    { Key: keys[2], Code: 'NoSuchKey' },
                ],
            };
        });

        announce(deletes, 3);
        await vi.advanceTimersByTimeAsync(300);
        expect(calls).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(5000);
        expect(calls).toEqual([calls[0], [stuck]]);
    });

    it('gives up on a batch after three failed requests', async () => {
        vi.useFakeTimers();
        const warn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);
        const { calls, deletes } = fakeStore(() =>
            Promise.reject(new Error('store is down')),
        );

        const keys = announce(deletes, 2);
        await vi.advanceTimersByTimeAsync(60_000);

        expect(calls).toEqual([keys, keys, keys]);
        expect(warn).toHaveBeenCalledWith(
            '[thumbnails] left 2 thumbnail object(s) in storage: the store kept failing',
        );
    });

    it('retries the whole batch when a failure names no key', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { calls, deletes } = fakeStore(async (_keys, call) =>
            call > 1 ? {} : { Errors: [{ Code: 'InternalError' }] },
        );

        const keys = announce(deletes, 3);
        await vi.advanceTimersByTimeAsync(6000);

        expect(calls).toEqual([keys, keys]);
    });

    it('deletes one at a time on a store with no multi-object delete', async () => {
        const warn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);
        const answers: Array<PromiseWithResolvers<unknown>> = [];
        const { calls, singles, deletes, mostSinglesInFlight } = fakeStore(
            () =>
                Promise.reject(
                    Object.assign(new Error('not implemented'), {
                        name: 'NotImplemented',
                        $metadata: { httpStatusCode: 501 },
                    }),
                ),
            () => {
                const answer = Promise.withResolvers<unknown>();
                answers.push(answer);
                return answer.promise;
            },
        );

        const keys = announce(deletes, 10);
        let drained = deletes.drain();
        while (singles.length < 10 || answers.length > 0) {
            await turn();
            expect(answers.length).toBeLessThanOrEqual(4);
            answers.shift()?.resolve({});
        }
        await drained;
        const later = announce(deletes, 2);
        drained = deletes.drain();
        await turn();
        for (const answer of answers.splice(0)) answer.resolve({});
        await drained;

        expect(calls).toHaveLength(1);
        expect(singles).toEqual([...keys, ...later]);
        expect(mostSinglesInFlight()).toBe(4);
        expect(warn.mock.calls).toEqual([
            [
                '[thumbnails] the store has no multi-object delete; deleting thumbnails one at a time',
            ],
        ]);
    });

    it('counts keys being sent toward the 20,000 it holds, retries included', async () => {
        vi.useFakeTimers();
        const warn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);
        const { calls, deletes, held } = heldStore();

        const first = announce(deletes, 2000);
        await vi.advanceTimersByTimeAsync(0);
        expect(held).toHaveLength(2);
        const admitted = announce(deletes, 20_000).slice(0, 18_000);
        for (const answer of held.splice(0)) {
            answer.reject(new Error('store is down'));
        }
        await vi.advanceTimersByTimeAsync(0);
        const drained = deletes.drain();
        while (calls.length < 22) {
            await vi.advanceTimersByTimeAsync(0);
            for (const answer of held.splice(0)) answer.resolve({});
        }
        await drained;

        expect(calls.slice(2).flat().sort()).toEqual(
            [...first, ...admitted].sort(),
        );
        expect(warn).toHaveBeenCalledWith(
            '[thumbnails] left 2000 thumbnail object(s) in storage: the delete queue was full',
        );
    });

    it('sends a key announced again while it is being deleted in one request at a time', async () => {
        vi.useFakeTimers();
        const { calls, deletes, held } = heldStore();
        const [key] = announce(deletes, 1);
        await vi.advanceTimersByTimeAsync(300);
        expect(calls).toEqual([[key]]);

        deletes.add(key!);
        await vi.advanceTimersByTimeAsync(300);
        expect(calls).toEqual([[key]]);

        held.shift()!.resolve({});
        await vi.advanceTimersByTimeAsync(300);
        expect(calls).toEqual([[key], [key]]);
    });

    it('does not delete a thumbnail taken back before its delete is sent', async () => {
        const { calls, deletes } = fakeStore();
        const [kept, removed] = announce(deletes, 2);

        expect(deletes.keep(kept!)).toBe(true);
        expect(deletes.keep(kept!)).toBe(false);
        await deletes.drain();

        expect(calls).toEqual([[removed]]);
    });

    it('does not retry a thumbnail taken back while its delete was failing', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { calls, deletes, held } = heldStore();
        const [kept, removed] = announce(deletes, 2);
        await vi.advanceTimersByTimeAsync(300);

        deletes.keep(kept!);
        held.shift()!.reject(new Error('store is down'));
        await vi.advanceTimersByTimeAsync(6000);

        expect(calls).toEqual([[kept, removed], [removed]]);
    });

    it('sends a key taken back and announced again only after its first request settles', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { calls, deletes, held } = heldStore();
        const [key] = announce(deletes, 1);
        await vi.advanceTimersByTimeAsync(300);

        deletes.keep(key!);
        deletes.add(key!);
        await vi.advanceTimersByTimeAsync(300);
        expect(calls).toEqual([[key]]);

        held.shift()!.reject(new Error('store is down'));
        await vi.advanceTimersByTimeAsync(6000);
        expect(calls).toEqual([[key], [key]]);

        held.shift()!.resolve({});
        await vi.advanceTimersByTimeAsync(60_000);
        expect(calls).toEqual([[key], [key]]);
    });

    /** A store with no multi-object delete whose single deletes wait in `held`. */
    const singlesStore = () => {
        const held: Array<PromiseWithResolvers<unknown>> = [];
        const store = fakeStore(
            () =>
                Promise.reject(
                    Object.assign(new Error('not implemented'), {
                        name: 'NotImplemented',
                    }),
                ),
            () => {
                const answer = Promise.withResolvers<unknown>();
                held.push(answer);
                return answer.promise;
            },
        );
        return { ...store, held };
    };

    it('skips a thumbnail taken back before its turn among single deletes', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { singles, deletes, held } = singlesStore();
        const keys = announce(deletes, 10);
        await vi.advanceTimersByTimeAsync(300);
        expect(singles).toEqual(keys.slice(0, 4));

        deletes.keep(keys[8]!);
        while (held.length > 0) {
            held.shift()!.resolve({});
            await vi.advanceTimersByTimeAsync(0);
        }
        await vi.advanceTimersByTimeAsync(60_000);

        expect(singles).toEqual(keys.filter((key) => key !== keys[8]));
    });

    it('starts no more single deletes once the shutdown deadline has passed', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { singles, deletes, held } = singlesStore();
        const keys = announce(deletes, 10);
        const drained = deletes.drain();
        await vi.advanceTimersByTimeAsync(10_000);
        await drained;

        for (const answer of held.splice(0)) answer.resolve({});
        await vi.advanceTimersByTimeAsync(60_000);

        expect(singles).toEqual(keys.slice(0, 4));
    });

    it('stops sending at the shutdown deadline and stays stopped', async () => {
        vi.useFakeTimers();
        const warn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);
        const { calls, deletes, held } = heldStore();

        announce(deletes, 3000);
        const drained = deletes.drain();
        await vi.advanceTimersByTimeAsync(10_000);
        await drained;
        expect(calls).toHaveLength(2);

        held.shift()!.resolve({});
        held.shift()!.reject(new Error('store is down'));
        announce(deletes, 1);
        await vi.advanceTimersByTimeAsync(60_000);

        expect(calls).toHaveLength(2);
        expect(warn.mock.calls.map(([message]) => message)).toEqual([
            '[thumbnails] left 1000 thumbnail object(s) in storage: the server stopped',
            '[thumbnails] failed to delete thumbnails',
            '[thumbnails] left 1000 thumbnail object(s) in storage: the store kept failing',
        ]);
    });

    it('drops keys announced while 20,000 are already queued', async () => {
        vi.useFakeTimers();
        const warn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);
        const { calls, deletes } = fakeStore();

        announce(deletes, 20_003);
        vi.useRealTimers();
        await deletes.drain();

        expect(calls.flat()).toHaveLength(20_000);
        expect(warn.mock.calls).toEqual([
            [
                '[thumbnails] left 3 thumbnail object(s) in storage: the delete queue was full',
            ],
        ]);
    });
});

describe('thumbnails extension — handleFsCopyNodeThumbnail', () => {
    let server: PuterServer;
    let s3: S3Client;

    beforeAll(async () => {
        server = await setupTestServer();
        s3 = server.clients.s3.get();
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    const copyNode = async (
        thumbnail: string | null,
        copyUuid: string,
        client: S3Client = s3,
    ) => {
        const fsEntry = {
            updateEntryThumbnailByUuid: vi.fn().mockResolvedValue(true),
        };
        await handleFsCopyNodeThumbnail(
            { copy: { thumbnail, uuid: copyUuid } },
            {
                s3: client,
                bucketName: BUCKET,
                bucketEndpoint: BUCKET_ENDPOINT,
                fsEntry,
            },
        );
        return fsEntry.updateEntryThumbnailByUuid;
    };

    // The key the copied row was repointed at, asserting it is bound to it.
    const repointedKey = (
        update: Awaited<ReturnType<typeof copyNode>>,
        copyUuid: string,
    ): string => {
        expect(update).toHaveBeenCalledTimes(1);
        const [uuid, pointer] = update.mock.calls[0] as [string, string];
        expect(uuid).toBe(copyUuid);
        expect(pointer).toMatch(
            new RegExp(`^s3://${BUCKET}/thumbnails/${copyUuid}/`),
        );
        return pointer.slice(`s3://${BUCKET}/`.length);
    };

    it.each([
        ['an entry-bound key', () => mintedKey()],
        ['a key that predates entry binding', legacyKey],
    ])(
        'duplicates a thumbnail naming %s under a key bound to the copy',
        async (_label, makeKey) => {
            const sourceKey = makeKey();
            const body = Buffer.from(TINY_PNG_BASE64, 'base64');
            await putObject(s3, sourceKey, body);

            const copyUuid = crypto.randomUUID();
            const update = await copyNode(
                `s3://${BUCKET}/${sourceKey}`,
                copyUuid,
            );

            // The copied row was repointed at a fresh object of its own...
            expect(update).toHaveBeenCalledTimes(1);
            const [updatedUuid, newPointer] = update.mock.calls[0] as [
                string,
                string,
            ];
            expect(updatedUuid).toBe(copyUuid);
            expect(
                newPointer.startsWith(`s3://${BUCKET}/thumbnails/${copyUuid}/`),
            ).toBe(true);

            // ...whose content matches, while the source object survives — so
            // deleting either entry can no longer break the other's thumbnail.
            const newKey = newPointer.slice(`s3://${BUCKET}/`.length);
            const duplicated = await s3.send(
                new GetObjectCommand({ Bucket: BUCKET, Key: newKey }),
            );
            expect(duplicated.ContentType).toBe('image/png');
            expect(
                (await streamToBuffer(duplicated.Body as never)).equals(body),
            ).toBe(true);
            expect(await objectExists(s3, sourceKey)).toBe(true);
        },
    );

    // The SDK puts an endpoint's path in front of every Bucket/Key request but
    // not in front of a CopyObject source, so on such a store HeadObject finds
    // the source and CopyObject reports NoSuchKey.
    it('duplicates through a client whose endpoint carries a path', async () => {
        const endpoint = await s3.config.endpoint!();
        const client = new S3Client({
            region: await s3.config.region(),
            endpoint: `${endpoint.protocol}//${endpoint.hostname}:${endpoint.port}/${BUCKET}`,
            credentials: await s3.config.credentials(),
            forcePathStyle: true,
        });
        const sourceKey = mintedKey();
        const body = Buffer.from(TINY_PNG_BASE64, 'base64');
        await putObject(client, sourceKey, body);

        const copyUuid = crypto.randomUUID();
        const update = await copyNode(
            `s3://${BUCKET}/${sourceKey}`,
            copyUuid,
            client,
        );

        const duplicated = await client.send(
            new GetObjectCommand({
                Bucket: BUCKET,
                Key: repointedKey(update, copyUuid),
            }),
        );
        expect(duplicated.ContentType).toBe('image/png');
        expect(
            (await streamToBuffer(duplicated.Body as never)).equals(body),
        ).toBe(true);
    });

    it("lets either entry's removal leave the other's thumbnail in place", async () => {
        const sourceUuid = crypto.randomUUID();
        const sourceKey = mintedKey(sourceUuid);
        const sourcePointer = `s3://${BUCKET}/${sourceKey}`;
        await putObject(s3, sourceKey, Buffer.from(TINY_PNG_BASE64, 'base64'));
        const remove = async (thumbnail: string, uuid: string) => {
            const deletes = new ThumbnailDeleteQueue(() => ({
                s3,
                bucketName: BUCKET,
            }));
            handleFsRemoveNodeThumbnail(
                { target: { thumbnail, uuid } },
                { deletes, bucketEndpoint: BUCKET_ENDPOINT },
            );
            await deletes.drain();
        };

        // Removing a copy leaves the source's object...
        const firstUuid = crypto.randomUUID();
        const firstKey = repointedKey(
            await copyNode(sourcePointer, firstUuid),
            firstUuid,
        );
        await remove(`s3://${BUCKET}/${firstKey}`, firstUuid);
        expect(await objectExists(s3, firstKey)).toBe(false);
        expect(await objectExists(s3, sourceKey)).toBe(true);

        // ...and removing the source leaves a copy's.
        const secondUuid = crypto.randomUUID();
        const secondKey = repointedKey(
            await copyNode(sourcePointer, secondUuid),
            secondUuid,
        );
        await remove(sourcePointer, sourceUuid);
        expect(await objectExists(s3, sourceKey)).toBe(false);
        expect(await objectExists(s3, secondKey)).toBe(true);
    });

    it('drops the pointer when the shared object is already gone', async () => {
        const copyUuid = crypto.randomUUID();
        const update = await copyNode(
            `s3://${BUCKET}/${mintedKey()}`, // never uploaded
            copyUuid,
        );

        expect(update.mock.calls).toEqual([[copyUuid, null]]);
    });

    // Only reachable for objects uploaded before upload URLs were size-bound;
    // copying one would multiply bytes no allowance counts.
    it('drops the pointer instead of duplicating an object over the size bound', async () => {
        const sourceKey = legacyKey();
        await putObject(s3, sourceKey, Buffer.alloc(256 * 1024 + 1));

        const copyUuid = crypto.randomUUID();
        const update = await copyNode(`s3://${BUCKET}/${sourceKey}`, copyUuid);

        expect(update.mock.calls).toEqual([[copyUuid, null]]);
    });

    it('drops the pointer when the object outgrows the bound after its size was checked', async () => {
        const sourceKey = mintedKey();
        await putObject(s3, sourceKey, Buffer.from(TINY_PNG_BASE64, 'base64'));
        const sent: unknown[] = [];
        // Replaces the object between the HEAD and the GET.
        const racing = {
            send: async (command: unknown) => {
                sent.push(command);
                const result = await s3.send(command as never);
                if (command instanceof HeadObjectCommand) {
                    await putObject(
                        s3,
                        sourceKey,
                        Buffer.alloc(256 * 1024 + 1),
                    );
                }
                return result;
            },
        } as unknown as S3Client;

        const copyUuid = crypto.randomUUID();
        const update = await copyNode(
            `s3://${BUCKET}/${sourceKey}`,
            copyUuid,
            racing,
        );

        expect(update.mock.calls).toEqual([[copyUuid, null]]);
        expect(sent.some((c) => c instanceof PutObjectCommand)).toBe(false);
    });

    it('does not duplicate an object the pointer names but we did not mint', async () => {
        const foreignKey = crypto.randomUUID(); // shaped like an fs object key
        const update = await copyNode(
            `s3://${BUCKET}/${foreignKey}`,
            crypto.randomUUID(),
        );
        expect(update).not.toHaveBeenCalled();
    });

    it('leaves an external image URL to ride along as is', async () => {
        const sourceKey = legacyKey();
        await putObject(s3, sourceKey, Buffer.from(TINY_PNG_BASE64, 'base64'));
        const update = await copyNode(
            `https://cdn.example.com/${BUCKET}/${sourceKey}`,
            crypto.randomUUID(),
        );
        expect(update).not.toHaveBeenCalled();
    });

    it('is a no-op when the copy has no thumbnail', async () => {
        const update = await copyNode(null, crypto.randomUUID());
        expect(update).not.toHaveBeenCalled();
    });
});

// The flow `puter.fs.upload()` runs — start, PUT to the signed URLs, complete
// with the returned pointer — through the real controller and the listeners
// this extension registers.
describe('thumbnails extension — signed batch upload through /fs', () => {
    let server: PuterServer;
    let controller: FSController;
    const png = Buffer.from(TINY_PNG_BASE64, 'base64');

    beforeAll(async () => {
        server = await setupTestServer();
        controller = server.controllers.fs as unknown as FSController;
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    const makeActor = async (): Promise<{ actor: Actor; username: string }> => {
        const username = `thumb-${Math.random().toString(36).slice(2, 10)}`;
        const user = await server.stores.user.create({
            username,
            uuid: crypto.randomUUID(),
            password: null,
            email: `${username}@test.local`,
            free_storage: 100 * 1024 * 1024,
            requires_email_confirmation: false,
        });
        await generateDefaultFsentries(
            server.clients.db,
            server.stores.user,
            user,
        );
        return {
            username,
            actor: {
                user: {
                    id: user.id,
                    uuid: user.uuid,
                    username,
                    email: user.email ?? null,
                    email_confirmed: true,
                } as Actor['user'],
            },
        };
    };

    const call = async <B>(
        actor: Actor,
        handler: (req: Request, res: Response) => Promise<void>,
        body: B,
    ): Promise<unknown> => {
        let captured: unknown;
        const res = {
            json: (value: unknown) => {
                captured = value;
                return res;
            },
            status: () => res,
            setHeader: () => res,
        };
        const req = {
            body,
            query: {},
            headers: { 'content-type': 'application/json' },
            actor,
            user: { id: actor.user!.id, username: actor.user!.username },
        };
        await runWithContext({ actor }, () =>
            handler.call(
                controller,
                req as unknown as Request,
                res as unknown as Response,
            ),
        );
        return captured;
    };

    const upload = async (
        actor: Actor,
        path: string,
        thumbnailData: (
            started: ClientSignedWriteResponse,
        ) => string | undefined,
        overwrite = false,
    ) => {
        const [started] = (await call<SignedWriteRequest[]>(
            actor,
            controller.startBatchWrites,
            [
                {
                    fileMetadata: {
                        path,
                        size: 4,
                        ...(overwrite ? { overwrite: true } : {}),
                    },
                    thumbnailMetadata: {
                        contentType: 'image/png',
                        size: png.length,
                    },
                },
            ],
        )) as ClientSignedWriteResponse[];
        await fetch(started!.url!, { method: 'PUT', body: 'abcd' });
        if (started!.thumbnailUploadUrl) {
            await fetch(started!.thumbnailUploadUrl, {
                method: 'PUT',
                body: png,
                headers: { 'content-type': 'image/png' },
            });
        }
        const thumbnail = thumbnailData(started!);
        await call<CompleteWriteRequest[]>(
            actor,
            controller.completeBatchWrites,
            [
                {
                    uploadId: started!.sessionId,
                    ...(thumbnail === undefined
                        ? {}
                        : { thumbnailData: thumbnail }),
                },
            ],
        );
        return {
            started: started!,
            entry: (await server.stores.fsEntry.getEntryByPath(path))!,
        };
    };

    it('stores the pointer minted for the uploaded entry', async () => {
        const { actor, username } = await makeActor();
        const { started, entry } = await upload(
            actor,
            `/${username}/Documents/photo.png`,
            (s) => s.thumbnailUrl,
        );

        expect(started.thumbnailUrl).toMatch(
            new RegExp(`^s3://${BUCKET}/thumbnails/${entry.uuid}/`),
        );
        expect(entry.thumbnail).toBe(started.thumbnailUrl);
    });

    it("drops a pointer minted for another user's entry", async () => {
        const victim = await makeActor();
        const { entry: victimEntry } = await upload(
            victim.actor,
            `/${victim.username}/Documents/photo.png`,
            (s) => s.thumbnailUrl,
        );

        const attacker = await makeActor();
        const { entry } = await upload(
            attacker.actor,
            `/${attacker.username}/Documents/decoy.png`,
            () => victimEntry.thumbnail!,
        );

        expect(entry.thumbnail).toBeNull();
    });

    it('deletes the thumbnail of an aborted upload', async () => {
        const { actor, username } = await makeActor();
        const s3 = server.clients.s3.get();
        const [started] = (await call<SignedWriteRequest[]>(
            actor,
            controller.startBatchWrites,
            [
                {
                    fileMetadata: {
                        path: `/${username}/Documents/aborted.png`,
                        size: 4,
                    },
                    thumbnailMetadata: {
                        contentType: 'image/png',
                        size: png.length,
                    },
                },
            ],
        )) as ClientSignedWriteResponse[];
        await fetch(started!.thumbnailUploadUrl!, {
            method: 'PUT',
            body: png,
            headers: { 'content-type': 'image/png' },
        });
        const key = started!.thumbnailUrl!.slice(`s3://${BUCKET}/`.length);
        expect(await objectExists(s3, key)).toBe(true);

        await call(actor, controller.abortWrite, {
            uploadId: started!.sessionId,
        });

        await vi.waitFor(async () => {
            expect(await objectExists(s3, key)).toBe(false);
        });
    });

    it('drops a thumbnail uploaded for another session on the same entry', async () => {
        const { actor, username } = await makeActor();
        const path = `/${username}/Documents/twice.png`;
        await upload(actor, path, () => undefined);
        const [first] = (await call<SignedWriteRequest[]>(
            actor,
            controller.startBatchWrites,
            [
                {
                    fileMetadata: { path, size: 4, overwrite: true },
                    thumbnailMetadata: {
                        contentType: 'image/png',
                        size: png.length,
                    },
                },
            ],
        )) as ClientSignedWriteResponse[];
        await fetch(first!.thumbnailUploadUrl!, {
            method: 'PUT',
            body: png,
            headers: { 'content-type': 'image/png' },
        });

        const { entry } = await upload(
            actor,
            path,
            () => first!.thumbnailUrl,
            true,
        );

        expect(entry.thumbnail).toBeNull();
    });

    it('keeps an external image URL as given', async () => {
        const { actor, username } = await makeActor();
        const { entry } = await upload(
            actor,
            `/${username}/Documents/linked.png`,
            () => 'https://example.com/thumb.png',
        );
        expect(entry.thumbnail).toBe('https://example.com/thumb.png');
    });

    it('gives a copy its own thumbnail that survives moves and the source being removed', async () => {
        const { actor, username } = await makeActor();
        const s3 = server.clients.s3.get();
        const fs = server.services.fs;
        const { entry: source } = await upload(
            actor,
            `/${username}/Documents/photo.png`,
            (s) => s.thumbnailUrl,
        );
        const userId = source.userId;
        const sourceKey = source.thumbnail!.slice(`s3://${BUCKET}/`.length);
        const desktop = (await server.stores.fsEntry.getEntryByPath(
            `/${username}/Desktop`,
        ))!;
        // Through the entry cache, which the listener's write refreshes.
        const storedThumbnail = async (uuid: string) =>
            (await server.stores.fsEntry.getEntryByUuid(uuid))?.thumbnail ??
            null;

        const copy = await runWithContext({ actor }, () =>
            fs.copy(userId, { source, destinationParent: desktop }),
        );
        // `fs.copy.node` is fire-and-forget.
        const copyPointer = await vi.waitFor(async () => {
            const pointer = await storedThumbnail(copy.uuid);
            expect(pointer).toMatch(
                new RegExp(`^s3://${BUCKET}/thumbnails/${copy.uuid}/`),
            );
            return pointer!;
        });
        const copyKey = copyPointer.slice(`s3://${BUCKET}/`.length);

        const documents = (await server.stores.fsEntry.getEntryByPath(
            `/${username}/Documents`,
        ))!;
        const moved = await runWithContext({ actor }, () =>
            fs.move(userId, {
                source: copy,
                destinationParent: documents,
                newName: 'moved.png',
            }),
        );
        expect(moved.uuid).toBe(copy.uuid);
        expect(await storedThumbnail(moved.uuid)).toBe(copyPointer);

        await runWithContext({ actor }, () =>
            fs.remove(userId, { entry: source }),
        );
        await vi.waitFor(async () => {
            expect(await objectExists(s3, sourceKey)).toBe(false);
        });
        expect(await objectExists(s3, copyKey)).toBe(true);
    });

    it('deletes the thumbnail object an overwrite drops', async () => {
        const { actor, username } = await makeActor();
        const s3 = server.clients.s3.get();
        const path = `/${username}/Documents/edited.png`;
        const { entry } = await upload(actor, path, (s) => s.thumbnailUrl);
        const key = entry.thumbnail!.slice(`s3://${BUCKET}/`.length);
        expect(await objectExists(s3, key)).toBe(true);

        // An app saving over the file sends no thumbnail.
        await server.services.fs.write(actor.user!.id!, {
            fileMetadata: { path, size: 4, overwrite: true },
            fileContent: 'efgh',
        } as never);

        expect(
            (await server.stores.fsEntry.getEntryByPath(path))?.thumbnail,
        ).toBeNull();
        // `thumbnail.discarded` is fire-and-forget.
        await vi.waitFor(async () => {
            expect(await objectExists(s3, key)).toBe(false);
        });
    });
});
