import { setImmediate as nextTurn } from 'node:timers/promises';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { PuterServer } from '../src/backend/server.ts';
import type { FSEntry } from '../src/backend/stores/fs/FSEntry.ts';
import { createTestUser, setupTestServer } from '../src/backend/testUtil.ts';
import type { IConfig } from '../src/backend/types.ts';
import './previews.ts';
import type { PreviewService } from './previews.ts';
import './thumbnails.ts';

/** How long a file is left for its writer to send a thumbnail. */
const SETTLE_MS = 5_000;

let server: PuterServer;
let previews: PreviewService;
let librarianId: number;

beforeAll(async () => {
    server = await setupTestServer({
        fileLibrary: { metadata: true },
    } as IConfig);
    previews = server.services.previews as PreviewService;
    for (const username of ['librarian', 'visitor']) {
        await createTestUser(server, { username, password: 'x' });
    }
    librarianId = (await server.stores.user.getByUsername('librarian'))!.id;
    await server.services.fileSearch.ensureLibrary(librarianId);
    // Time still passes, but can be moved on.
    vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
        shouldAdvanceTime: true,
    });
});
afterAll(async () => {
    vi.useRealTimers();
    await server?.shutdown();
});
afterEach(() => {
    vi.restoreAllMocks();
});

const write = async (username: string, name: string): Promise<FSEntry> => {
    const user = await server.stores.user.getByUsername(username);
    const photo = await sharp({
        create: { width: 600, height: 400, channels: 3, background: '#336699' },
    })
        .jpeg()
        .toBuffer();
    const { fsEntry } = await server.services.fs.write(user!.id, {
        fileMetadata: {
            path: `/${username}/Pictures/${name}`,
            size: photo.byteLength,
            contentType: 'image/jpeg',
        },
        fileContent: photo,
    } as never);
    return fsEntry;
};
const turns = async (count = 20) => {
    for (let i = 0; i < count; i++) await nextTurn();
};
/** Let events land, then everything they queued come due. */
const settle = async () => {
    await turns();
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    await turns();
};
const thumbnailOf = async ({ uuid }: FSEntry) =>
    (await server.stores.fsEntry.getEntryByUuidFromPrimary(uuid))!.thumbnail;
const hasThumbnail = (entry: FSEntry) =>
    vi.waitFor(async () => expect(await thumbnailOf(entry)).toMatch(/^s3:/));

const overwritten = (entry: FSEntry) =>
    server.clients.event.emit(
        'fs.write.file',
        { node: entry, entry, target: entry },
        {},
    );
/** Photos of the librarian's that only the events know of. */
const photos = (count: number, from = 0): FSEntry[] =>
    Array.from({ length: count }, (_, i) => ({
        userId: librarianId,
        name: 'photo.jpg',
        path: '/librarian/Pictures/photo.jpg',
        size: 1000,
        uuid: `00000000-0000-4000-8000-${String(from + i).padStart(12, '0')}`,
    })) as FSEntry[];
/** Each redraw waits until `release`; every row reads as without a thumbnail. */
const holdRedraws = () => {
    vi.spyOn(
        server.stores.fsEntry,
        'getEntriesByUuidsFromPrimary',
    ).mockImplementation(async (uuids) =>
        uuids.map((uuid) => ({ uuid, thumbnail: null }) as FSEntry),
    );
    const drawn: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(previews, 'redrawThumbnail').mockImplementation(async (uuid) => {
        drawn.push(uuid);
        await held;
    });
    return { drawn, release: () => release() };
};

it('draws one for new photos of a library that came without', async () => {
    const entry = await write('librarian', 'fresh.jpg');
    const theirs = await write('visitor', 'fresh.jpg');
    await settle();
    await hasThumbnail(entry);
    expect(await thumbnailOf(theirs)).toBeNull();
});

it('holds at most a thousand files, with the one being drawn', async () => {
    const { drawn, release } = holdRedraws();
    for (let round = 0; round < 3; round++) {
        photos(1000, round * 1000).forEach(overwritten);
        await settle();
    }
    release();
    await turns(4000);
    await settle();
    expect(drawn).toHaveLength(1000);
});

it('draws a file once however often it is written meanwhile', async () => {
    const { drawn, release } = holdRedraws();
    const [first, busy] = photos(2, 9000) as [FSEntry, FSEntry];
    overwritten(first);
    await settle();
    await vi.waitFor(() => expect(drawn).toEqual([first.uuid]));
    for (let i = 0; i < 4; i++) {
        overwritten(busy);
        await settle();
    }
    release();
    await settle();
    await vi.waitFor(() => expect(drawn).toContain(busy.uuid));
    await settle();
    expect(drawn).toEqual([first.uuid, busy.uuid]);
});

it('draws a file again if it is written while being drawn', async () => {
    const { drawn, release } = holdRedraws();
    const [file] = photos(1, 9500) as [FSEntry];
    overwritten(file);
    await settle();
    await vi.waitFor(() => expect(drawn).toEqual([file.uuid]));
    overwritten(file);
    overwritten(file);
    await turns();
    release();
    await settle();
    await vi.waitFor(() => expect(drawn).toEqual([file.uuid, file.uuid]));
});
