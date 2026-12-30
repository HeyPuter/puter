import { setImmediate as nextTurn } from 'node:timers/promises';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { PuterServer } from '../src/backend/server.ts';
import { createTestUser, setupTestServer } from '../src/backend/testUtil.ts';
import type { IConfig } from '../src/backend/types.ts';
import './previews.ts';
import './thumbnails.ts';

let server: PuterServer;

beforeAll(async () => {
    server = await setupTestServer({
        fileLibrary: { versions: true },
        unlimitedMetering: true,
    } as IConfig);
});
afterAll(async () => {
    await server?.shutdown();
});
afterEach(() => {
    vi.useRealTimers();
});

it('with only versions on, a photo overwritten on the server gets a thumbnail', async () => {
    await createTestUser(server, { username: 'restorer', password: 'x' });
    const user = await server.stores.user.getByUsername('restorer');
    const write = async (background: string, overwrite: boolean) => {
        const photo = await sharp({
            create: { width: 1200, height: 800, channels: 3, background },
        })
            .jpeg()
            .toBuffer();
        const { fsEntry } = await server.services.fs.write(user!.id, {
            fileMetadata: {
                path: '/restorer/Pictures/restored.jpg',
                size: photo.byteLength,
                contentType: 'image/jpeg',
                overwrite,
            },
            fileContent: photo,
        } as never);
        return fsEntry;
    };
    const { uuid } = await write('#ff0000', false);

    vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
        shouldAdvanceTime: true,
    });
    await write('#0000ff', true);
    for (let i = 0; i < 20; i++) await nextTurn();
    await vi.advanceTimersByTimeAsync(5_000);
    const { fsEntry, s3Object } = server.stores;
    const entry = await vi.waitFor(async () => {
        const row = await fsEntry.getEntryByUuidFromPrimary(uuid);
        expect(row!.thumbnail).toMatch(/^s3:/);
        return row!;
    });

    // Previews themselves are still off, so none was stored on the way.
    const { body } = await s3Object.getObjectStream(
        {
            bucket: s3Object.resolveBucket(entry.bucket),
            objectKey: entry.thumbnail!.replace(/^s3:\/\/[^/]+\//, ''),
        },
        s3Object.resolveRegion(entry.bucketRegion),
    );
    const drawn = Buffer.concat(await body.toArray());
    expect((await sharp(drawn).metadata()).width).toBe(128);
    expect((await sharp(drawn).stats()).dominant.b).toBeGreaterThan(200);
    await expect(
        s3Object.getObjectStream(
            {
                bucket: s3Object.resolveBucket(entry.bucket),
                objectKey: `previews/${uuid}/1024.webp`,
            },
            s3Object.resolveRegion(entry.bucketRegion),
        ),
    ).rejects.toThrow();
});
