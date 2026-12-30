import {
    GetObjectCommand,
    HeadObjectCommand,
    PutObjectCommand,
} from '@aws-sdk/client-s3';
import type { Request, Response } from 'express';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import {
    afterAll,
    afterEach,
    beforeAll,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import { makeActor } from '../src/backend/core/actor.ts';
import { runWithContext } from '../src/backend/core/context.ts';
import type { PuterServer } from '../src/backend/server.ts';
import type { FSEntry } from '../src/backend/stores/fs/FSEntry.ts';
import {
    allocateEphemeralPort,
    createTestUser,
    setupTestServer,
} from '../src/backend/testUtil.ts';
import type { IConfig } from '../src/backend/types.ts';
import { DrawSlots, handlePreview, type PreviewService } from './previews.ts';
import './thumbnails.ts';

const fixture = (name: string) =>
    readFileSync(
        new URL(`./imageMetadata/testFixtures/${name}`, import.meta.url),
    );

let server: PuterServer;
let port: number;
const tokens: Record<string, string> = {};
let previews: PreviewService;
let owner: { id: number; username: string };
let bystander: { id: number; username: string };

const writeAs = async (
    user: { id: number },
    path: string,
    content: Buffer,
    overwrite = false,
) => {
    const { fsEntry } = await server.services.fs.write(user.id, {
        fileMetadata: {
            path,
            size: content.byteLength,
            contentType: 'application/octet-stream',
            overwrite,
            createMissingParents: true,
        },
        fileContent: content,
    } as never);
    return fsEntry;
};
const write = (name: string, content: Buffer, overwrite = false) =>
    writeAs(owner, `/preview_owner/Pictures/${name}`, content, overwrite);

const bigPhoto = (background = '#336699') =>
    sharp({
        create: { width: 2400, height: 1600, channels: 3, background },
    })
        .withExif({ IFD0: { Artist: 'Ada Example' } })
        .jpeg()
        .toBuffer();

const keyOf = (entry: FSEntry) => `previews/${entry.uuid}/1024.webp`;
const stored = async (entry: FSEntry) => {
    try {
        return await server.clients.s3.get().send(
            new HeadObjectCommand({
                Bucket: server.stores.s3Object.resolveBucket(entry.bucket),
                Key: keyOf(entry),
            }),
        );
    } catch {
        return null;
    }
};
const eventsLand = () => new Promise((resolve) => setTimeout(resolve, 50));

beforeAll(async () => {
    port = await allocateEphemeralPort();
    server = await setupTestServer(
        {
            port,
            domain: 'puter.localhost',
            origin: `http://puter.localhost:${port}`,
            api_base_url: `http://api.puter.localhost:${port}`,
            fileLibrary: { metadata: true },
        } as IConfig,
        { listen: true },
    );
    previews = server.services.previews as PreviewService;
    for (const username of ['preview_owner', 'preview_bystander']) {
        const { token } = await createTestUser(server, {
            username,
            password: 'x',
        });
        tokens[username] = token;
    }
    owner = (await server.stores.user.getByUsername('preview_owner'))! as never;
    bystander = (await server.stores.user.getByUsername(
        'preview_bystander',
    ))! as never;
    await server.services.fileSearch.ensureLibrary(owner.id);
});

afterAll(async () => {
    await server?.shutdown();
});

afterEach(() => {
    vi.restoreAllMocks();
    onlyFor(undefined);
});

/** Turns the library on for these accounts only, or for everyone again. */
const onlyFor = (userIds: number[] | undefined) => {
    const { config } = previews as unknown as { config: IConfig };
    config.fileLibrary!.userIds = userIds;
};

describe('turns to draw', () => {
    /** Asks for a drawing that lasts until its `finish` is called. */
    const ask = (slots: DrawSlots, ownerId: number, started: number[]) => {
        let finish!: () => void;
        const done = slots.run(ownerId, () => {
            started.push(ownerId);
            return new Promise<void>((resolve) => (finish = resolve));
        });
        return { done, finish: () => (finish(), done) };
    };

    it('go to other owners before one that has a drawing running', async () => {
        const slots = new DrawSlots();
        const started: number[] = [];
        const asked = [1, 1, 1, 1, 2].map((id) => ask(slots, id, started));
        expect(started).toEqual([1, 1]);
        await asked[0].finish();
        await vi.waitFor(() => expect(started).toEqual([1, 1, 2]));
        await asked[1].finish();
        await vi.waitFor(() => expect(started).toEqual([1, 1, 2, 1]));
        await asked[4].finish();
        await vi.waitFor(() => expect(started).toEqual([1, 1, 2, 1, 1]));
        await Promise.all([asked[2].finish(), asked[3].finish()]);
    });

    it('are refused to an owner with many waiting, not to the others', async () => {
        const slots = new DrawSlots();
        const draw = vi.fn(async () => {});
        const first = [1, 1].map((id) => ask(slots, id, []));
        const waiting = Array.from({ length: 48 }, () => slots.run(1, draw));
        await expect(slots.run(1, draw)).rejects.toMatchObject({
            statusCode: 503,
            legacyCode: 'preview_busy',
        });
        waiting.push(
            slots.run(2, draw),
            slots.run(1, draw, { canRefuse: false }),
        );
        await Promise.all([...first.map((one) => one.finish()), ...waiting]);
        expect(draw).toHaveBeenCalledTimes(50);
    });
});

describe('getPreview', () => {
    it('draws at most 1024 px a side, without the metadata, and keeps it', async () => {
        const entry = await write('big.jpg', await bigPhoto());
        const preview = await previews.getPreview(entry);
        expect(preview!.contentType).toBe('image/webp');
        const drawn = await sharp(preview!.body).metadata();
        expect(drawn).toMatchObject({
            format: 'webp',
            width: 1024,
            height: 683,
        });
        expect(drawn.exif ?? drawn.xmp ?? drawn.iptc).toBeUndefined();

        const download = vi.spyOn(server.stores.s3Object, 'getObjectStream');
        const again = await previews.getPreview(entry);
        expect(download).not.toHaveBeenCalled();
        expect(again!.etag).toBe(preview!.etag);
        expect(again!.body.equals(preview!.body)).toBe(true);
    });

    it('turns a photo upright and never enlarges it', async () => {
        const source = fixture('exif-only.jpg');
        const { width, height } = await sharp(source).metadata();
        const entry = await write('turned.jpg', source);
        const preview = await previews.getPreview(entry);
        const drawn = await sharp(preview!.body).metadata();
        // The fixture is stored on its side (orientation 6).
        expect([drawn.width, drawn.height]).toEqual([height, width]);
        expect(drawn.orientation).toBeUndefined();
        expect(drawn.exif).toBeUndefined();
    });

    it('draws a TIFF', async () => {
        const entry = await write('scan.tif', fixture('tagged.tif'));
        expect((await previews.getPreview(entry))!.body.length).toBeGreaterThan(
            0,
        );
    });

    it('follows an overwrite', async () => {
        const entry = await write('swap.jpg', await bigPhoto('#ff0000'));
        const before = await previews.getPreview(entry);
        const newer = await write('swap.jpg', await bigPhoto('#0000ff'), true);
        const after = await previews.getPreview(newer);
        expect(after!.etag).not.toBe(before!.etag);
        const { dominant } = await sharp(after!.body).stats();
        expect(dominant.b).toBeGreaterThan(dominant.r);
        // Asking with a row read before the overwrite gets the new one too.
        expect((await previews.getPreview(entry))!.etag).toBe(after!.etag);
    });

    it('draws once for everyone asking at the same time', async () => {
        const entry = await write('crowd.jpg', await bigPhoto());
        const download = vi.spyOn(server.stores.s3Object, 'getObjectStream');
        const all = await Promise.all(
            Array.from({ length: 10 }, () => previews.getPreview(entry)),
        );
        expect(download).toHaveBeenCalledTimes(1);
        expect(new Set(all.map((preview) => preview!.etag)).size).toBe(1);
    });

    it('refuses an image with too many pixels', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const bomb = await sharp({
            create: {
                width: 12_000,
                height: 9_000,
                channels: 3,
                background: '#000',
            },
        })
            .png({ compressionLevel: 9 })
            .toBuffer();
        expect(bomb.length).toBeLessThan(1024 * 1024);
        const entry = await write('bomb.png', bomb);
        expect(await previews.getPreview(entry)).toBeNull();
        expect(await stored(entry)).toBeNull();
    });

    it('refuses a file over the size limit without reading it', async () => {
        const entry = await write('huge.jpg', await bigPhoto());
        const head = vi.spyOn(server.clients.s3, 'get');
        expect(
            await previews.getPreview({ ...entry, size: 101 * 1024 * 1024 }),
        ).toBeNull();
        expect(head).not.toHaveBeenCalled();
    });

    it('goes by the bytes, not the name, and remembers what it could not draw', async () => {
        const svg = Buffer.from(
            '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>',
        );
        const entry = await write('drawing.png', svg);
        expect(await previews.getPreview(entry)).toBeNull();
        const download = vi.spyOn(server.stores.s3Object, 'getObjectStream');
        expect(await previews.getPreview(entry)).toBeNull();
        expect(download).not.toHaveBeenCalled();

        const text = await write('notes.txt', Buffer.from('notes'));
        expect(await previews.getPreview(text)).toBeNull();
    });

    it('is off for an owner without a library', async () => {
        const entry = await writeAs(
            bystander,
            '/preview_bystander/Pictures/a.jpg',
            await bigPhoto(),
        );
        expect(await previews.getPreview(entry)).toBeNull();
    });
});

describe('deleting', () => {
    it("takes a file's preview with it, and leaves the others", async () => {
        const gone = await write('trip/gone.jpg', await bigPhoto());
        const kept = await write('kept.jpg', await bigPhoto());
        await previews.getPreview(gone);
        await previews.getPreview(kept);
        const folder = await server.stores.fsEntry.getEntryByPath(
            '/preview_owner/Pictures/trip',
        );
        await server.services.fs.remove(owner.id, {
            entry: folder!,
            recursive: true,
            systemInitiated: true,
        });
        await eventsLand();
        await previews.flushDeletes();
        expect(await stored(gone)).toBeNull();
        expect(await stored(kept)).toBeTruthy();
    });

    it('covers an account that had previews and is off the list now', async () => {
        const entry = await write('left.jpg', await bigPhoto());
        await previews.getPreview(entry);
        expect(await stored(entry)).toBeTruthy();
        onlyFor([]);
        await server.services.fs.remove(owner.id, { entry });
        await eventsLand();
        await previews.flushDeletes();
        expect(await stored(entry)).toBeNull();
    });

    it('drops the preview of a file renamed to something without one', async () => {
        const entry = await write('was.jpg', await bigPhoto());
        await previews.getPreview(entry);
        await server.services.fs.rename(owner.id, entry, 'was.bin');
        await eventsLand();
        await previews.flushDeletes();
        expect(await stored(entry)).toBeNull();
    });

    it('covers a file deleted while its preview was being drawn', async () => {
        const entry = await write('racing.jpg', await bigPhoto());
        const real = server.stores.fsEntry.getEntryByUuidFromPrimary.bind(
            server.stores.fsEntry,
        );
        vi.spyOn(
            server.stores.fsEntry,
            'getEntryByUuidFromPrimary',
        ).mockImplementation(async (uuid) =>
            uuid === entry.uuid ? null : real(uuid),
        );
        expect(await previews.getPreview(entry)).toBeTruthy();
        await previews.flushDeletes();
        expect(await stored(entry)).toBeNull();
    });

    /** Runs `then` once the photo has been read, before it is drawn. */
    const whileDrawing = (then: (entryUuid: string) => Promise<void>) => {
        const { s3Object } = server.stores;
        const real = s3Object.getObjectStream.bind(s3Object);
        vi.spyOn(s3Object, 'getObjectStream').mockImplementationOnce(
            async (input, region) => {
                const read = await real(input, region);
                const body = await Readable.from(read.body).toArray();
                await then(input.objectKey);
                return { ...read, body: Readable.from(body) };
            },
        );
    };

    it('covers an account deleted while its preview was being drawn', async () => {
        const entry = await write('purged.jpg', await bigPhoto());
        const { s3Object, fsEntry } = server.stores;
        // Deleting an account drops the object, then what was made from it,
        // and the row last.
        whileDrawing(async (objectKey) => {
            await s3Object.deleteObjects(
                {
                    bucket: s3Object.resolveBucket(entry.bucket),
                    objectKeys: [objectKey],
                },
                s3Object.resolveRegion(entry.bucketRegion),
            );
            await server.clients.event.emitAndWaitConcurrently(
                'fs.purge.files',
                { entries: [entry] },
                {},
            );
        });
        await previews.getPreview(entry);
        expect(
            await fsEntry.getEntryByUuidFromPrimary(entry.uuid),
        ).toBeTruthy();
        await previews.flushDeletes();
        expect(await stored(entry)).toBeNull();
    });

    it('goes with the account', async () => {
        await createTestUser(server, {
            username: 'preview_leaver',
            password: 'x',
        });
        const leaver = await server.stores.user.getByUsername('preview_leaver');
        await server.services.fileSearch.ensureLibrary(leaver!.id);
        const entry = await writeAs(
            leaver!,
            '/preview_leaver/Pictures/a.jpg',
            await bigPhoto(),
        );
        await previews.getPreview(entry);
        expect(await stored(entry)).toBeTruthy();
        await server.services.fs.removeAllForUser(leaver!.id);
        expect(await stored(entry)).toBeNull();
    });

    it('is not looked for when the account never had any', async () => {
        await createTestUser(server, {
            username: 'preview_none',
            password: 'x',
        });
        const leaver = await server.stores.user.getByUsername('preview_none');
        const photo = await bigPhoto();
        for (const name of ['a.jpg', 'b.jpg']) {
            await writeAs(leaver!, `/preview_none/Pictures/${name}`, photo);
        }
        const deletes = vi.spyOn(server.stores.s3Object, 'deleteObjects');
        const lookups = vi.spyOn(server.stores.fileSearch, 'getLibraries');
        await server.services.fs.removeAllForUser(leaver!.id);
        const keys = deletes.mock.calls.flatMap(([input]) => input.objectKeys);
        expect(keys).toHaveLength(2);
        expect(keys.join()).not.toContain('previews/');
        expect(lookups.mock.calls.length).toBeLessThanOrEqual(1);
    });

    it('is deleted later when it cannot go with the account', async () => {
        await createTestUser(server, {
            username: 'preview_stuck',
            password: 'x',
        });
        const leaver = await server.stores.user.getByUsername('preview_stuck');
        await server.services.fileSearch.ensureLibrary(leaver!.id);
        const [entry, ...others] = await Promise.all(
            ['a.jpg', 'b.jpg', 'c.txt'].map(async (name) =>
                writeAs(
                    leaver!,
                    `/preview_stuck/Pictures/${name}`,
                    await bigPhoto(),
                ),
            ),
        );
        await previews.getPreview(entry!);

        const { s3Object, fsEntry } = server.stores;
        const real = s3Object.deleteObjects.bind(s3Object);
        const failing = vi
            .spyOn(s3Object, 'deleteObjects')
            .mockImplementation(async (input, region) =>
                input.objectKeys[0]!.startsWith('previews/')
                    ? input.objectKeys
                    : real(input, region),
            );
        await server.services.fs.removeAllForUser(leaver!.id);
        for (const { uuid } of [entry!, ...others]) {
            expect(await fsEntry.getEntryByUuidFromPrimary(uuid)).toBeNull();
        }
        expect(await stored(entry!)).toBeTruthy();

        failing.mockRestore();
        await previews.flushDeletes();
        expect(await stored(entry!)).toBeNull();
    });
});

describe('thumbnails', () => {
    it('are redrawn for a file left without one', async () => {
        const entry = await write('restored.jpg', await bigPhoto());
        await previews.redrawThumbnail(entry.uuid);
        const updated = await server.stores.fsEntry.getEntryByUuidFromPrimary(
            entry.uuid,
        );
        expect(updated!.thumbnail).toMatch(/^s3:\/\//);
        const key = updated!.thumbnail!.replace(/^s3:\/\/[^/]+\//, '');
        const object = await server.clients.s3.get().send(
            new GetObjectCommand({
                Bucket: server.stores.s3Object.resolveBucket(entry.bucket),
                Key: key,
            }),
        );
        const drawn = await sharp(
            Buffer.from(await object.Body!.transformToByteArray()),
        ).metadata();
        expect([drawn.width, drawn.height]).toEqual([128, 85]);

        const created = vi.spyOn(server.clients.event, 'emitAndWait');
        await previews.redrawThumbnail(entry.uuid);
        expect(created).not.toHaveBeenCalled();
    });

    it('give way to one a browser saved meanwhile', async () => {
        const entry = await write('opened.jpg', await bigPhoto());
        const { fsEntry } = server.stores;
        const theirs = `s3://elsewhere/thumbnails/${entry.uuid}/theirs`;
        const real = server.clients.event.emitAndWait.bind(
            server.clients.event,
        );
        vi.spyOn(server.clients.event, 'emitAndWait').mockImplementationOnce(
            (async (...args: Parameters<typeof real>) => {
                await fsEntry.updateEntryThumbnailByUuid(entry.uuid, theirs);
                return real(...args);
            }) as never,
        );
        const emitted = vi.spyOn(server.clients.event, 'emit');
        await previews.redrawThumbnail(entry.uuid);
        expect(
            (await fsEntry.getEntryByUuidFromPrimary(entry.uuid))!.thumbnail,
        ).toBe(theirs);
        expect(emitted.mock.calls.map(([name]) => name)).toContain(
            'thumbnail.discarded',
        );
    });

    it('are not stored for contents that changed meanwhile', async () => {
        const entry = await write('moving.jpg', await bigPhoto());
        vi.spyOn(
            server.stores.fsEntry,
            'getEntryByUuidFromPrimary',
        ).mockResolvedValue({ ...entry, modified: 1 });
        const discarded = vi.spyOn(server.clients.event, 'emit');
        await previews.redrawThumbnail(entry.uuid);
        vi.mocked(
            server.stores.fsEntry.getEntryByUuidFromPrimary,
        ).mockRestore();
        const now = await server.stores.fsEntry.getEntryByUuidFromPrimary(
            entry.uuid,
        );
        expect(now!.thumbnail).toBeNull();
        expect(discarded.mock.calls.map(([name]) => name)).toContain(
            'thumbnail.discarded',
        );
    });
});

describe('GET /fs/preview', () => {
    const get = async (username: string, query: Record<string, unknown>) => {
        const user = await server.stores.user.getByUsername(username);
        const actor = makeActor({ user: user! });
        const headers: Record<string, string> = {};
        let body: Buffer | undefined;
        const res = {
            setHeader: (name: string, value: string) => {
                headers[name.toLowerCase()] = value;
            },
            send: (sent: Buffer) => {
                body = sent;
            },
        } as unknown as Response;
        await runWithContext({ actor }, () =>
            handlePreview({ query, actor } as unknown as Request, res),
        );
        return { headers, body };
    };

    it('serves the preview to someone who may read the file', async () => {
        const entry = await write('served.jpg', await bigPhoto());
        const { headers, body } = await get('preview_owner', {
            uid: entry.uuid,
        });
        expect(headers).toMatchObject({
            'content-type': 'image/webp',
            'cache-control': 'private, no-cache',
        });
        expect(headers.etag).toMatch(/^"[^"]+"$/);
        expect((await sharp(body).metadata()).width).toBe(1024);
    });

    const request = (path: string, headers: Record<string, string> = {}) =>
        new Promise<{ status: number; headers: http.IncomingHttpHeaders }>(
            (resolve, reject) => {
                const req = http.get(
                    {
                        host: '127.0.0.1',
                        port,
                        path,
                        headers: {
                            host: `api.puter.localhost:${port}`,
                            ...headers,
                        },
                    },
                    (res) => {
                        res.resume();
                        res.on('end', () =>
                            resolve({
                                status: res.statusCode ?? 0,
                                headers: res.headers,
                            }),
                        );
                    },
                );
                req.on('error', reject);
            },
        );

    it('answers over HTTP, with 304 for a copy that is still good', async () => {
        const entry = await write('http.jpg', await bigPhoto());
        const path = `/fs/preview?uid=${entry.uuid}`;
        expect((await request(path)).status).toBe(401);
        const authorization = `Bearer ${tokens.preview_owner}`;
        const first = await request(path, { authorization });
        expect(first.status).toBe(200);
        expect(first.headers['content-type']).toBe('image/webp');
        expect(first.headers['x-content-type-options']).toBe('nosniff');
        const again = await request(path, {
            authorization,
            'if-none-match': first.headers.etag!,
        });
        expect(again.status).toBe(304);
    });

    it('refuses everyone else, before drawing anything', async () => {
        const entry = await write('private.jpg', await bigPhoto());
        const draw = vi.spyOn(previews, 'getPreview');
        await expect(
            get('preview_bystander', { uid: entry.uuid }),
        ).rejects.toMatchObject({
            statusCode: expect.toSatisfy((s: number) => s === 403 || s === 404),
        });
        expect(draw).not.toHaveBeenCalled();
    });

    it('is for the accounts listed, and files of theirs', async () => {
        const mine = await write('listed.jpg', await bigPhoto());
        const theirs = await writeAs(
            bystander,
            '/preview_bystander/Pictures/unlisted.jpg',
            await bigPhoto(),
        );
        const sharer = await server.stores.user.getById(bystander.id);
        await server.services.share.share(makeActor({ user: sharer! }), {
            uid: theirs.uuid,
            recipient: { username: owner.username },
            mode: 'read',
        });
        await server.services.fileSearch.ensureLibrary(bystander.id);
        const see = (username: string, { uuid }: FSEntry) =>
            get(username, { uid: uuid });
        expect((await see('preview_owner', theirs)).body).toBeTruthy();

        onlyFor([owner.id]);
        expect((await see('preview_owner', mine)).body).toBeTruthy();
        await expect(see('preview_owner', theirs)).rejects.toMatchObject({
            statusCode: 404,
            legacyCode: 'preview_unavailable',
        });
        await expect(see('preview_bystander', theirs)).rejects.toMatchObject({
            statusCode: 404,
            legacyCode: 'not_enabled',
        });
    });

    it('says when there is no preview, no file or no uid', async () => {
        const text = await write('plain.txt', Buffer.from('plain'));
        await expect(
            get('preview_owner', { uid: text.uuid }),
        ).rejects.toMatchObject({
            statusCode: 404,
            legacyCode: 'preview_unavailable',
        });
        await expect(
            get('preview_owner', {
                uid: '00000000-0000-4000-8000-000000000000',
            }),
        ).rejects.toMatchObject({ statusCode: 404 });
        await expect(get('preview_owner', {})).rejects.toMatchObject({
            statusCode: 400,
        });
    });
});

describe('an old preview object', () => {
    it('without a recorded source is drawn again', async () => {
        const entry = await write('foreign.jpg', await bigPhoto());
        await server.clients.s3.get().send(
            new PutObjectCommand({
                Bucket: server.stores.s3Object.resolveBucket(entry.bucket),
                Key: keyOf(entry),
                Body: Buffer.from('stale'),
            }),
        );
        const preview = await previews.getPreview(entry);
        expect((await sharp(preview!.body).metadata()).format).toBe('webp');
    });
});
