import { readFileSync } from 'node:fs';
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
    type MockInstance,
} from 'vitest';
import { makeActor } from '../src/backend/core/actor.ts';
import { runWithContext } from '../src/backend/core/context.ts';
import type { PuterServer } from '../src/backend/server.ts';
import {
    databaseNow,
    passTaskTime,
} from '../src/backend/services/backgroundTasks/backgroundTasksTestUtil.ts';
import { FILE_METADATA_SCAN_TASK } from '../src/backend/services/fileMetadata/scanTask.ts';
import type { EmbeddedMetadata } from '../src/backend/stores/fileMetadata/types.ts';
import type { FSEntry } from '../src/backend/stores/fs/FSEntry.ts';
import { createTestUser, setupTestServer } from '../src/backend/testUtil.ts';
import type { IConfig } from '../src/backend/types.ts';
import type { PhotoMetadataService } from './photoMetadata.ts';
import './photoMetadata.ts';

const fixture = (name: string) =>
    readFileSync(
        new URL(`./imageMetadata/testFixtures/${name}`, import.meta.url),
    );
const EMPTY = { fields: {} };

type SetEmbedded = (
    entry: FSEntry,
    embedded: EmbeddedMetadata,
    contentKey: string,
    handlerDepth?: number,
) => Promise<boolean>;

let server: PuterServer;
let photos: PhotoMetadataService;
let owner: { id: number; username: string };
let bystander: { id: number; username: string };
let setEmbedded: MockInstance<SetEmbedded>;

const write = async (path: string, content: Buffer, overwrite = false) => {
    const { fsEntry } = await server.services.fs.write(owner.id, {
        fileMetadata: {
            path,
            size: content.byteLength,
            contentType: 'image/jpeg',
            overwrite,
            createMissingParents: true,
        },
        fileContent: content,
    } as never);
    return fsEntry;
};

/** Events are not awaited by the write, so give them a turn first. */
const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    await photos.idle();
};

const etagOf = async (entry: FSEntry) => {
    const { s3Object } = server.stores;
    const object = await s3Object.getObjectStream(
        {
            bucket: s3Object.resolveBucket(entry.bucket),
            objectKey: entry.uuid,
        },
        s3Object.resolveRegion(entry.bucketRegion),
    );
    object.body.destroy();
    return object.etag;
};

const storedFor = (uuid: string) =>
    setEmbedded.mock.calls.filter(([entry]) => entry.uuid === uuid);

const run = async (rootUid: string) => {
    await server.services.backgroundTasks.invoke(
        FILE_METADATA_SCAN_TASK,
        rootUid,
        { rootUid },
    );
    await server.services.backgroundTasks.sweep(FILE_METADATA_SCAN_TASK);
};

beforeAll(async () => {
    server = await setupTestServer({
        fileLibrary: { metadata: true },
    } as IConfig);
    photos = (server.services as unknown as { photoMetadata: never })
        .photoMetadata;
    for (const username of ['photo_owner', 'photo_bystander']) {
        await createTestUser(server, { username, password: 'x' });
    }
    owner = (await server.stores.user.getByUsername('photo_owner'))! as never;
    bystander = (await server.stores.user.getByUsername(
        'photo_bystander',
    ))! as never;
    await server.services.fileSearch.ensureLibrary(owner.id);
});

afterAll(async () => {
    await server?.shutdown();
});

beforeEach(() => {
    setEmbedded = vi
        .spyOn(server.services.fileMetadata, 'setEmbedded')
        .mockResolvedValue(true) as never;
});

afterEach(async () => {
    await settle();
    vi.restoreAllMocks();
});

describe('photos as they are written', () => {
    it('stores what a new photo carries, with the ETag of its bytes', async () => {
        const entry = await write(
            '/photo_owner/Pictures/new.jpg',
            fixture('all-blocks.jpg'),
        );
        await settle();
        const calls = storedFor(entry.uuid);
        expect(calls).toHaveLength(1);
        const [, embedded, contentKey] = calls[0]!;
        expect(embedded.fields.title).toBeTruthy();
        expect(embedded.gps).toBeTruthy();
        expect(JSON.stringify(embedded.fields)).not.toMatch(
            /latitude|longitude|gps/i,
        );
        expect(contentKey).toBe(await etagOf(entry));
    });

    it('replaces what the old contents said when a photo is overwritten', async () => {
        const path = '/photo_owner/Pictures/over.jpg';
        const entry = await write(path, fixture('all-blocks.jpg'));
        await settle();
        setEmbedded.mockClear();

        await write(path, Buffer.from('no longer a picture'), true);
        await settle();
        const calls = storedFor(entry.uuid);
        expect(calls).toHaveLength(1);
        expect(calls[0]![1]).toEqual(EMPTY);
        expect(calls[0]![2]).toBe(await etagOf(entry));
    });

    it('leaves other files, and owners without a library, alone', async () => {
        const read = vi.spyOn(server.stores.s3Object, 'getObjectStream');
        await write('/photo_owner/Documents/notes.txt', Buffer.from('notes'));
        await server.services.fs.write(bystander.id, {
            fileMetadata: {
                path: '/photo_bystander/Pictures/a.jpg',
                size: fixture('all-blocks.jpg').byteLength,
                contentType: 'image/jpeg',
            },
            fileContent: fixture('all-blocks.jpg'),
        } as never);
        await settle();
        expect(read).not.toHaveBeenCalled();
        expect(setEmbedded).not.toHaveBeenCalled();
    });

    it('drops a read that spans an overwrite', async () => {
        const { s3Object } = server.stores;
        const real = s3Object.getObjectStream.bind(s3Object);
        // The metadata sits behind a large block, so it takes a second read.
        const jpeg = fixture('all-blocks.jpg');
        const filler = Buffer.alloc(65_533);
        filler.writeUInt16BE(65_533, 0);
        const comments = Array.from({ length: 40 }, () =>
            Buffer.concat([Buffer.from([0xff, 0xfe]), filler]),
        );
        const large = Buffer.concat([
            jpeg.subarray(0, 2),
            ...comments,
            jpeg.subarray(2),
        ]);
        let reads = 0;
        vi.spyOn(s3Object, 'getObjectStream').mockImplementation(
            async (...args) => {
                const part = await real(...args);
                reads += 1;
                return reads > 1 ? { ...part, etag: '"newer"' } : part;
            },
        );
        const entry = await write('/photo_owner/Pictures/span.jpg', large);
        await settle();
        expect(reads).toBeGreaterThan(1);
        expect(storedFor(entry.uuid)).toHaveLength(0);
    });

    it('reads the start of a photo, and more only if it has to', async () => {
        const KB = 1024;
        const read = vi.spyOn(server.stores.s3Object, 'getObjectStream');
        const ranges = () =>
            read.mock.calls.splice(0).map(([{ range }]) => range);
        const pixels = Buffer.alloc(3000 * KB);
        const jpeg = await write(
            '/photo_owner/Pictures/large.jpg',
            Buffer.concat([fixture('all-blocks.jpg'), pixels]),
        );
        await settle();
        expect(ranges()).toEqual([`bytes=0-${256 * KB - 1}`]);
        expect(storedFor(jpeg.uuid)[0]![1].fields.title).toBeTruthy();

        // As the image chunk of a WebP, with its metadata after it.
        const webp = fixture('xmp-exif.webp');
        const at = webp.indexOf('VP8 ', 12, 'latin1');
        const length = webp.readUInt32LE(at + 4);
        const end = at + 8 + length + (length % 2);
        const head = Buffer.from(webp.subarray(0, end));
        head.writeUInt32LE(end - at - 8 + pixels.length, at + 4);
        const late = await write(
            '/photo_owner/Pictures/late.webp',
            Buffer.concat([head, pixels, webp.subarray(end)]),
        );
        await settle();
        const [first, ...rest] = ranges();
        expect(first).toBe(`bytes=0-${256 * KB - 1}`);
        expect(rest).toHaveLength(1);
        expect(
            Object.keys(storedFor(late.uuid)[0]![1].fields).length,
        ).toBeGreaterThan(2);
    });

    it('reads metadata that starts past the first piece', async () => {
        const jpeg = fixture('all-blocks.jpg');
        const filler = Buffer.alloc(65_533);
        filler.writeUInt16BE(65_533, 0);
        const comments = Array.from({ length: 40 }, () =>
            Buffer.concat([Buffer.from([0xff, 0xfe]), filler]),
        );
        const entry = await write(
            '/photo_owner/Pictures/deep.jpg',
            Buffer.concat([jpeg.subarray(0, 2), ...comments, jpeg.subarray(2)]),
        );
        await settle();
        expect(storedFor(entry.uuid)[0]![1].fields.title).toBeTruthy();
    });

    it('queues a task for a photo it could not read', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(server.stores.s3Object, 'getObjectStream').mockRejectedValue(
            new Error('storage is down'),
        );
        const invoke = vi
            .spyOn(server.services.backgroundTasks, 'invoke')
            .mockResolvedValue();
        const entry = await write(
            '/photo_owner/Pictures/later.jpg',
            fixture('exif-only.jpg'),
        );
        await settle();
        expect(invoke).toHaveBeenCalledWith(
            FILE_METADATA_SCAN_TASK,
            entry.uuid,
            { rootUid: entry.uuid },
            { delayMs: 60_000 },
        );
    });
});

describe('what a file then reads as', () => {
    const values = async (entry: FSEntry) =>
        (await server.services.fileMetadata.getValuesFor([entry])).get(
            entry.uuid,
        );

    beforeEach(() => {
        setEmbedded.mockRestore();
    });

    it('follows its contents, and keeps what people set', async () => {
        const path = '/photo_owner/Pictures/real.jpg';
        const entry = await write(path, fixture('all-blocks.jpg'));
        await settle();
        const first = (await values(entry))!;
        expect(first).toMatchObject({ width: 48, height: 32 });
        expect(first.title).toBeTruthy();

        await server.services.fileMetadata.set(
            [entry],
            new Map([['department', { value: 'Archives' }]]),
            owner.id,
        );
        await write(path, fixture('plain.jpg'), true);
        await settle();
        const second = (await values(entry))!;
        expect(second).toMatchObject({ width: 48, department: 'Archives' });
        expect(second.title).toBeUndefined();

        await write(path, Buffer.from('not a picture'), true);
        await settle();
        expect(await values(entry)).toEqual({ department: 'Archives' });
    });

    it('follows its contents under any name', async () => {
        const photo = async (name: string) => {
            const entry = await write(
                `/photo_owner/Renamed/${name}.jpg`,
                fixture('all-blocks.jpg'),
            );
            await settle();
            const renamed = await server.services.fs.rename(
                owner.id,
                entry,
                `${name}.bin`,
            );
            await settle();
            expect((await values(renamed))!.title).toBeTruthy();
            return renamed;
        };
        const overwrite = async (entry: FSEntry, isNoticed: boolean) => {
            const hasLibrary = vi.spyOn(
                server.services.fileSearch,
                'hasLibrary',
            );
            if (!isNoticed) hasLibrary.mockResolvedValue(false);
            await write(entry.path, Buffer.from('not a picture'), true);
            await settle();
            hasLibrary.mockRestore();
        };

        const noticed = await photo('noticed');
        await overwrite(noticed, true);
        expect(await values(noticed)).toBeUndefined();

        const scanned = await photo('scanned');
        await overwrite(scanned, false);
        expect((await values(scanned))!.title).toBeTruthy();
        const folder = await server.stores.fsEntry.getEntryByPath(
            '/photo_owner/Renamed',
        );
        await run(folder!.uuid);
        expect(await values(scanned)).toBeUndefined();

        const checked = await photo('checked');
        await overwrite(checked, false);
        const rows = await server.stores.fileMetadata.getRows([checked.id]);
        await server.services.fileMetadata.scanUnread([
            { ...checked, contentKey: rows.get(checked.id)!.contentKey },
        ]);
        await server.services.backgroundTasks.sweep(FILE_METADATA_SCAN_TASK);
        expect(await values(checked)).toBeUndefined();
    });

    it('is not changed by a read that finishes after an overwrite', async () => {
        const path = '/photo_owner/Pictures/late.jpg';
        const entry = await write(path, fixture('plain.jpg'));
        await settle();
        const oldETag = (await etagOf(entry))!;
        await write(path, fixture('all-blocks.jpg'), true);
        await settle();
        const now = await values(entry);
        expect(now).toMatchObject({
            title: 'Harvest fair, Montréal',
            department: 'Library & Archives',
            assetId: 'AC-0001',
        });
        expect(
            await server.services.fileMetadata.setEmbedded(
                entry,
                { fields: { title: 'stale' } },
                oldETag,
            ),
        ).toBe(false);
        expect(await values(entry)).toEqual(now);
    });
});

describe('copies', () => {
    const copyTo = async (source: FSEntry, newName: string) => {
        const parent = await server.stores.fsEntry.getEntryByPath(
            '/photo_owner/Pictures',
        );
        return server.services.fs.copy(owner.id, {
            source,
            destinationParent: parent!,
            newName,
        });
    };

    it("keep their source's metadata without reading the photo again", async () => {
        setEmbedded.mockRestore();
        const source = await write(
            '/photo_owner/Pictures/source.jpg',
            fixture('all-blocks.jpg'),
        );
        await settle();
        const again = vi.spyOn(server.services.fileMetadata, 'setEmbedded');
        const copy = await copyTo(source, 'copied.jpg');
        await settle();
        expect(again).not.toHaveBeenCalled();
        const read = await server.services.fileMetadata.getValuesFor([
            source,
            copy,
        ]);
        expect(read.get(copy.uuid)).toBeTruthy();
        expect(read.get(copy.uuid)).toEqual(read.get(source.uuid));
    });

    it('are read when their source has nothing stored', async () => {
        const source = await write(
            '/photo_owner/Pictures/unread.jpg',
            fixture('all-blocks.jpg'),
        );
        await settle();
        const copy = await copyTo(source, 'unread-copy.jpg');
        await settle();
        expect(storedFor(copy.uuid)).toHaveLength(1);
    });

    it('are read when what their source has stored is of other bytes', async () => {
        const source = await write(
            '/photo_owner/Pictures/replaced.jpg',
            fixture('all-blocks.jpg'),
        );
        await settle();
        await server.stores.fileMetadata.writeRows([
            {
                entryId: source.id,
                entryUuid: source.uuid,
                revision: null,
                custom: {},
                embedded: null,
                contentKey: 'before',
            },
        ]);
        const copy = await copyTo(source, 'replaced-copy.jpg');
        await settle();
        expect(storedFor(copy.uuid)).toHaveLength(1);
    });

    it.each(['busy-copy.jpg', 'busy-copy.bin'])(
        'are read themselves while their source still is: %s',
        async (newName) => {
            const source = await write(
                `/photo_owner/Pictures/${newName}-source.jpg`,
                fixture('all-blocks.jpg'),
            );
            await settle();
            let release = () => {};
            setEmbedded.mockImplementationOnce(async () => {
                await new Promise<void>((resolve) => (release = resolve));
                return true;
            });
            server.clients.event.emit(
                'fs.write.file',
                { node: source, entry: source, target: source },
                {},
            );
            await new Promise((resolve) => setTimeout(resolve, 50));
            const copy = await copyTo(source, newName);
            await new Promise((resolve) => setTimeout(resolve, 50));
            await server.stores.fileMetadata.writeRows([
                {
                    entryId: copy.id,
                    entryUuid: copy.uuid,
                    revision: null,
                    custom: {},
                    embedded: { fields: { title: 'old' } },
                    contentKey: 'old',
                },
            ]);
            const settled = settle();
            await new Promise((resolve) => setTimeout(resolve, 100));
            release();
            await settled;
            expect(storedFor(copy.uuid)).toHaveLength(1);
        },
    );
});

describe('photos an events handler caused', () => {
    const photo = fixture('exif-only.jpg');
    const handlerActor = (handlerDepth: number) => ({
        ...makeActor({ user: owner as never }),
        handlerDepth,
    });
    const asHandler = <T>(handlerDepth: number, run: () => T): T =>
        runWithContext({ actor: handlerActor(handlerDepth) }, run);
    /** How deep in a handler chain each reading of the file was put. */
    const depthsOf = ({ uuid }: FSEntry) =>
        storedFor(uuid).map(([, , , handlerDepth]) => handlerDepth);
    const runTasks = async () => {
        await passTaskTime(server, { kind: FILE_METADATA_SCAN_TASK });
        await server.services.backgroundTasks.sweep(FILE_METADATA_SCAN_TASK);
    };

    it('are each as deep as their own write', async () => {
        // The first few hold up the rest, which start once those are done.
        let release = () => {};
        const held = new Promise<void>((resolve) => (release = resolve));
        setEmbedded.mockImplementation(async () => {
            await held;
            return true;
        });
        const depths = [3, 0, 1, 2, 0, 4, 1, 5];
        const entries: FSEntry[] = [];
        for (const [i, depth] of depths.entries()) {
            const path = `/photo_owner/Chain/${i}.jpg`;
            entries.push(await asHandler(depth, () => write(path, photo)));
        }
        release();
        await settle();
        expect(entries.map(depthsOf)).toEqual(depths.map((depth) => [depth]));
    });

    it('stay that deep when they are read later', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const down = vi
            .spyOn(server.stores.s3Object, 'getObjectStream')
            .mockRejectedValue(new Error('storage is down'));
        const entry = await asHandler(3, () =>
            write('/photo_owner/Chain/later.jpg', photo),
        );
        await settle();
        down.mockRestore();
        expect(depthsOf(entry)).toEqual([]);

        await runTasks();
        expect(depthsOf(entry)).toEqual([3]);
    });

    it('are as deep as the copy that made them', async () => {
        const source = await write('/photo_owner/Chain/source.jpg', photo);
        await settle();
        const folder =
            await server.stores.fsEntry.getEntryByPath('/photo_owner/Chain');
        const copy = await asHandler(2, () =>
            server.services.fs.copy(owner.id, {
                source,
                destinationParent: folder!,
                newName: 'copy.jpg',
            }),
        );
        await settle();
        expect(depthsOf(copy)).toEqual([2]);
    });

    it('are as deep as the scan that found them', async () => {
        const unnoticed = vi
            .spyOn(server.services.fileSearch, 'hasLibrary')
            .mockResolvedValue(false);
        const entry = await write('/photo_owner/Scanned/a.jpg', photo);
        await settle();
        unnoticed.mockRestore();

        const answer = vi.fn();
        await server.controllers.fileMetadata.scan(
            {
                actor: handlerActor(2),
                body: { path: '/photo_owner/Scanned' },
            } as never,
            { json: answer } as never,
        );
        expect(answer).toHaveBeenCalledWith({ queued: true });
        await runTasks();
        expect(depthsOf(entry)).toEqual([2]);
    });
});

describe('the scan task', () => {
    it('reads every photo below a folder, however deep, once', async () => {
        const names = ['a.jpg', 'deep/er/b.png', 'c.webp', 'd.tif'];
        const files = [
            'all-blocks.jpg',
            'xmp-elements.png',
            'xmp-exif.webp',
            'tagged.tif',
        ];
        const entries: FSEntry[] = [];
        for (const [i, name] of names.entries()) {
            entries.push(
                await write(`/photo_owner/Archive/${name}`, fixture(files[i]!)),
            );
        }
        await write('/photo_owner/Archive/readme.txt', Buffer.from('x'));
        await write(
            '/photo_owner/Archive 2/other.jpg',
            fixture('all-blocks.jpg'),
        );
        await settle();
        setEmbedded.mockClear();

        const root = await server.stores.fsEntry.getEntryByPath(
            '/photo_owner/Archive',
        );
        await run(root!.uuid);
        expect(
            setEmbedded.mock.calls.map(([entry]) => entry.uuid).sort(),
        ).toEqual(entries.map(({ uuid }) => uuid).sort());
    });

    it('reads a file again only once its contents changed', async () => {
        setEmbedded.mockRestore();
        const at = (name: string) => `/photo_owner/Read/${name}`;
        const text = Buffer.from('not a picture');
        const photo = await write(at('a.jpg'), fixture('all-blocks.jpg'));
        const plain = await write(at('b.jpg'), text);
        await write(at('c.jpg'), text);
        await settle();
        const reads = vi.spyOn(server.stores.s3Object, 'getObjectStream');
        const root =
            await server.stores.fsEntry.getEntryByPath('/photo_owner/Read');
        for (const { uuid } of [root!, photo, plain]) await run(uuid);
        const copy = await server.services.fs.copy(owner.id, {
            source: plain,
            destinationParent: root!,
            newName: 'd.jpg',
        });
        await settle();
        await run(copy.uuid);
        expect(reads).not.toHaveBeenCalled();

        const unnoticed = vi
            .spyOn(server.services.fileSearch, 'hasLibrary')
            .mockResolvedValue(false);
        await write(at('c.jpg'), fixture('all-blocks.jpg'), true);
        await settle();
        unnoticed.mockRestore();
        await run(root!.uuid);
        expect(reads).toHaveBeenCalledTimes(1);
        const changed = await server.stores.fsEntry.getEntryByPath(at('c.jpg'));
        const values = await server.services.fileMetadata.getValuesFor([
            changed!,
        ]);
        expect(values.get(changed!.uuid)!.title).toBeTruthy();
    });

    it('takes a single file as its root', async () => {
        const entry = await write(
            '/photo_owner/Pictures/single.jpg',
            fixture('all-blocks.jpg'),
        );
        await settle();
        setEmbedded.mockClear();
        await run(entry.uuid);
        expect(storedFor(entry.uuid)).toHaveLength(1);
    });

    it('ends quietly for a root that is gone, and skips a missing object', async () => {
        const entry = await write(
            '/photo_owner/Lost/lost.jpg',
            fixture('all-blocks.jpg'),
        );
        await settle();
        setEmbedded.mockClear();
        const { s3Object } = server.stores;
        await s3Object.deleteObjects(
            {
                bucket: s3Object.resolveBucket(entry.bucket),
                objectKeys: [entry.uuid],
            },
            s3Object.resolveRegion(entry.bucketRegion),
        );
        const root =
            await server.stores.fsEntry.getEntryByPath('/photo_owner/Lost');
        await run(root!.uuid);
        await run('00000000-0000-4000-8000-000000000000');
        expect(setEmbedded).not.toHaveBeenCalled();
        expect(
            await server.stores.fsEntry.getEntryByUuidFromPrimary(entry.uuid),
        ).toBeTruthy();
    });
});

describe('a scan that can not go on', () => {
    const taskOf = async (rootUid: string) => {
        const [row] = await server.clients.db.pread(
            'SELECT `state`, `attempts`, `next_attempt_at` FROM `background_tasks` WHERE `subject` = ?',
            [rootUid],
        );
        return (
            row && {
                ...JSON.parse(String(row.state)),
                attempts: Number(row.attempts),
                waitMs:
                    Number(row.next_attempt_at) - (await databaseNow(server)),
            }
        );
    };
    /** Runs what is due once `ms` went by, or as if every wait were over. */
    const runWaiting = async (ms?: number) => {
        await passTaskTime(server, { kind: FILE_METADATA_SCAN_TASK, ms });
        await server.services.backgroundTasks.sweep(FILE_METADATA_SCAN_TASK);
    };
    /** Photos in a folder of their own that nothing has read. */
    const unreadFolder = async (name: string, count: number) => {
        const unread = vi
            .spyOn(server.services.fileSearch, 'hasLibrary')
            .mockResolvedValue(false);
        const uuids: string[] = [];
        for (let i = 10; i < 10 + count; i++) {
            const path = `/photo_owner/${name}/${i}.jpg`;
            uuids.push((await write(path, fixture('exif-only.jpg'))).uuid);
        }
        await settle();
        unread.mockRestore();
        const folder = await server.stores.fsEntry.getEntryByPath(
            `/photo_owner/${name}`,
        );
        return { folder: folder!, uuids };
    };
    const readUuids = () =>
        setEmbedded.mock.calls.map(([entry]) => entry.uuid).sort();
    const reads = () => vi.spyOn(server.stores.s3Object, 'getObjectStream');

    beforeEach(() => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    it('waits for a server its owner is on the list of', async () => {
        const { config } = photos as unknown as { config: IConfig };
        const { folder, uuids } = await unreadFolder('Unlisted', 2);
        const read = reads();
        config.fileLibrary!.userIds = [bystander.id];
        try {
            const late = await write(
                '/photo_owner/Unlisted/99.jpg',
                fixture('all-blocks.jpg'),
            );
            uuids.push(late.uuid);
            await settle();
            await run(folder.uuid);
            const first = await taskOf(folder.uuid);
            expect(first).toMatchObject({ attempts: 0 });
            await runWaiting();
            const second = await taskOf(folder.uuid);
            expect(second).toMatchObject({ attempts: 0 });
            expect(second!.waitMs).toBeGreaterThan(1.5 * first!.waitMs);
            expect(read).not.toHaveBeenCalled();
        } finally {
            config.fileLibrary!.userIds = undefined;
        }
        await runWaiting();
        expect(readUuids()).toEqual(uuids.sort());
        expect(await taskOf(folder.uuid)).toBeUndefined();
    });

    it('ends for an account that stays off the list', async () => {
        const { config } = photos as unknown as { config: IConfig };
        const { folder } = await unreadFolder('Removed', 1);
        const dayMs = 24 * 60 * 60_000;
        config.fileLibrary!.userIds = [];
        try {
            await run(folder.uuid);
            await runWaiting(6 * dayMs);
            expect(await taskOf(folder.uuid)).toBeDefined();
            await runWaiting(dayMs);
            expect(await taskOf(folder.uuid)).toBeUndefined();
        } finally {
            config.fileLibrary!.userIds = undefined;
        }
        expect(setEmbedded).not.toHaveBeenCalled();
    });

    it('waits for storage to come back', async () => {
        const { folder, uuids } = await unreadFolder('Outage', 30);
        const read = reads().mockRejectedValue(new Error('storage is down'));
        await run(folder.uuid);
        expect(await taskOf(folder.uuid)).toMatchObject({ attempts: 0 });
        for (let i = 0; i < 4; i++) await runWaiting();
        expect((await taskOf(folder.uuid))!.waitMs).toBeGreaterThan(
            15 * 60_000,
        );
        expect(await taskOf(uuids[0]!)).toMatchObject({ attempts: 0 });

        read.mockRestore();
        await runWaiting();
        expect([...new Set(readUuids())]).toEqual(uuids.sort());
        expect(await taskOf(folder.uuid)).toBeUndefined();
        expect(await taskOf(uuids[0]!)).toBeUndefined();
    });

    it('waits as planned when queued again, until someone asks for a scan', async () => {
        const { folder, uuids } = await unreadFolder('Asked', 30);
        const read = reads().mockRejectedValue(new Error('storage is down'));
        await run(folder.uuid);
        for (let i = 0; i < 3; i++) await runWaiting();
        read.mockRestore();
        setEmbedded.mockClear();
        await run(folder.uuid);
        for (const uuid of uuids.slice(0, 10)) await run(uuid);
        expect(readUuids()).toEqual([]);

        await server.services.fileMetadata.queueScan(folder);
        await server.services.backgroundTasks.sweep(FILE_METADATA_SCAN_TASK);
        expect(readUuids()).toEqual(uuids.sort());
        await runWaiting();
    });

    /** A scan of 50 photos stopped after the 45th; `last` is the 40th's path. */
    const stoppedScan = async (name: string) => {
        const { folder, uuids } = await unreadFolder(name, 50);
        let count = 0;
        setEmbedded.mockImplementation(async () => {
            count += 1;
            if (count === 45) {
                // As when a run's time is up: it no longer holds the task.
                await server.clients.db.write(
                    'UPDATE `background_tasks` SET `lease_token` = NULL, `lease_until` = NULL, `next_attempt_at` = ? WHERE `subject` = ?',
                    [Date.now() + 60_000, folder.uuid],
                );
            }
            return true;
        });
        await run(folder.uuid);
        setEmbedded.mockClear();
        return { folder, uuids, last: `${folder.path}/49.jpg` };
    };

    it('goes on from where a stopped run got to', async () => {
        const { folder, uuids, last } = await stoppedScan('Slow');
        expect(await taskOf(folder.uuid)).toMatchObject({ after: last });
        await runWaiting();
        expect(readUuids()).toEqual(uuids.slice(40).sort());
        expect(await taskOf(folder.uuid)).toBeUndefined();
    });

    it('leaves out photos added since it began', async () => {
        const { folder, uuids } = await stoppedScan('Growing');
        const added = await write(
            `${folder.path}/99.jpg`,
            fixture('plain.jpg'),
        );
        await settle();
        expect(readUuids()).toEqual([added.uuid]);
        setEmbedded.mockClear();
        await server.clients.db.write(
            'UPDATE `fsentries` SET `created` = `created` + 60 WHERE `uuid` = ?',
            [added.uuid],
        );
        await runWaiting();
        expect(readUuids()).toEqual(uuids.slice(40).sort());
    });

    it('skips nothing when the photo it got to has a new name', async () => {
        const { folder, uuids, last } = await stoppedScan('Relabelled');
        await server.services.fs.move(owner.id, {
            source: (await server.stores.fsEntry.getEntryByPath(last))!,
            destinationParent: folder,
            newName: '99.jpg',
        });
        await runWaiting();
        expect(readUuids()).toEqual(expect.arrayContaining(uuids.slice(40)));
        expect(await taskOf(folder.uuid)).toBeUndefined();
    });
});

describe('with the switch off', () => {
    it('listens for nothing', async () => {
        const off = await setupTestServer();
        try {
            await createTestUser(off, { username: 'off_user', password: 'x' });
            const user = await off.stores.user.getByUsername('off_user');
            const read = vi.spyOn(off.stores.s3Object, 'getObjectStream');
            const lookup = vi.spyOn(off.services.fileSearch, 'hasLibrary');
            await off.services.fs.write(user!.id, {
                fileMetadata: {
                    path: '/off_user/Pictures/a.jpg',
                    size: fixture('all-blocks.jpg').byteLength,
                    contentType: 'image/jpeg',
                },
                fileContent: fixture('all-blocks.jpg'),
            } as never);
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(read).not.toHaveBeenCalled();
            expect(lookup).not.toHaveBeenCalled();
        } finally {
            await off.shutdown();
        }
    });
});
