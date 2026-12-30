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
import { randomUUID } from 'node:crypto';
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest';
import { makeActor, type Actor } from '../../core/actor.js';
import { runWithContext } from '../../core/context.js';
import type { PuterServer } from '../../server.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import { VersionedS3 } from '../../stores/fs/versionedS3TestUtil.js';
import { lagReadReplica, setupTestServer } from '../../testUtil.js';
import type { IConfig } from '../../types.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';
import { RECORD_RETRY_MS } from './FileVersionService.js';
import { REASSIGN_VERSIONS_TASK } from './FSService.js';
import { passTaskTime } from '../backgroundTasks/backgroundTasksTestUtil.js';
import {
    PLAN_CHANGE_GRACE_MS,
    PLAN_CHANGE_RETRIES_MS,
    TRIM_TASK,
} from './VersionHistoryService.js';

interface TestUser {
    id: number;
    uuid: string;
    home: string;
    actor: Actor;
}

describe('VersionHistoryService', () => {
    let server: PuterServer;
    let bucket: VersionedS3;
    /** Accounts on a paid plan, by uuid. Everyone else is on the free one. */
    const paying = new Set<string>();
    /** Set for a plan lookup that fails. */
    let lookupFails = false;
    /** Set for a paid plan that this server doesn't have. */
    let planIsMissing = false;

    beforeAll(async () => {
        server = await setupTestServer({
            is_storage_limited: true,
            fileLibrary: { versions: true },
        } as IConfig);
        const { metering } = server.services;
        metering.registerPolicy({
            id: 'paid-test',
            monthUsageAllowance: 1_000_000_000,
            monthlyStorageAllowance: 1_000_000_000,
        });
        metering.registerSubscriptionResolver(({ user }) => {
            if (lookupFails) throw new Error('plans unreachable');
            if (!paying.has(user.uuid)) return null;
            return planIsMissing ? 'paid-unknown' : 'paid-test';
        });
    });
    afterAll(async () => {
        await server?.shutdown();
    });
    beforeEach(() => {
        bucket = new VersionedS3().install(server);
    });
    afterEach(() => {
        bucket.uninstall();
        lookupFails = false;
        planIsMissing = false;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    // -- Helpers ----------------------------------------------------------

    const makeUser = async ({
        paid = false,
        storage = 100_000,
    } = {}): Promise<TestUser> => {
        const username = `vhs${randomUUID().slice(0, 8)}`;
        const created = await server.stores.user.create({
            username,
            uuid: randomUUID(),
            password: null,
            email: `${username}@test.local`,
            free_storage: storage,
            requires_email_confirmation: false,
        });
        await generateDefaultFsentries(
            server.clients.db,
            server.stores.user,
            created,
        );
        const user = (await server.stores.user.getById(created.id))!;
        if (paid) paying.add(user.uuid);
        return {
            id: user.id,
            uuid: user.uuid,
            home: `/${username}`,
            actor: makeActor({ user }),
        };
    };

    const write = async (
        user: TestUser,
        content: string,
        name = 'a.txt',
    ): Promise<FSEntry> => {
        const { fsEntry } = await runWithContext({ actor: user.actor }, () =>
            server.services.fs.write(user.id, {
                fileMetadata: {
                    path: `${user.home}/Documents/${name}`,
                    size: content.length,
                    contentType: 'text/plain',
                    overwrite: true,
                },
                fileContent: content,
            }),
        );
        return fsEntry;
    };
    const writeAll = async (
        user: TestUser,
        contents: string[],
        name?: string,
    ) => {
        let entry!: FSEntry;
        for (const content of contents)
            entry = await write(user, content, name);
        return entry;
    };

    /** What the bucket holds of the file, newest first. */
    const stored = ({ uuid }: FSEntry) =>
        bucket.versionsOf(uuid).map(({ body }) => body?.toString());
    /** The clean-up isn't waited for by the write. */
    const expectStored = (entry: FSEntry, contents: string[]) =>
        vi.waitFor(() => expect(stored(entry)).toEqual(contents));

    const listed = async (entry: FSEntry) => {
        const { items } = await server.services.fileVersion.list(entry);
        const contents = await Promise.all(
            items.map(async ({ id }) => {
                const { body } = await server.services.fileVersion.read(
                    entry,
                    id,
                );
                return Buffer.concat(await body.toArray()).toString();
            }),
        );
        return contents;
    };
    const usageOf = async ({ id }: TestUser) => {
        const { curr, versions } =
            await server.stores.fsEntry.getUserStorageAllowance(id, {
                consistentRead: true,
            });
        return { used: curr, versions };
    };
    const history = () => server.services.versionHistory;
    /** Tasks don't start by themselves on a test server. */
    const sweep = () => server.services.backgroundTasks.sweep(TRIM_TASK);
    const sweepWhenDue = async () => {
        await passTaskTime(server, { kind: TRIM_TASK });
        await sweep();
    };
    const moveTo = async (from: TestUser, to: TestUser, source: FSEntry) => {
        const destinationParent = (await server.stores.fsEntry.getEntryByPath(
            `${to.home}/Documents`,
        ))!;
        await runWithContext({ actor: from.actor }, () =>
            server.services.fs.move(from.id, { source, destinationParent }),
        );
    };
    const planChanged = async (user: TestUser, paid: boolean) => {
        if (paid) paying.add(user.uuid);
        else paying.delete(user.uuid);
        server.services.metering.invalidateActorSubscription(user.uuid);
        await vi.waitFor(async () => {
            const row = await server.stores.user.getById(user.id);
            expect(row!.metadata?.versionsKeptUntil).toBeGreaterThan(
                Date.now(),
            );
        });
    };

    // -- Tests ------------------------------------------------------------

    describe('what a plan keeps', () => {
        it('is nothing on a free plan, and what is replaced is deleted', async () => {
            const user = await makeUser();
            expect(await history().getSettings(user.id)).toEqual({
                keep: 0,
                maxKeep: 2,
            });
            const entry = await writeAll(user, ['one', 'two', 'three']);
            await expectStored(entry, ['three']);
            expect(await usageOf(user)).toEqual({ used: 5, versions: 0 });
            await expect(listed(entry)).rejects.toMatchObject({
                legacyCode: 'versions_unavailable',
            });
        });

        it('is up to two on a free plan that turns it on', async () => {
            const user = await makeUser();
            expect(await history().setKept(user.id, 2)).toEqual({
                keep: 2,
                maxKeep: 2,
            });
            for (const keep of [3, 1000]) {
                await expect(
                    history().setKept(user.id, keep),
                ).rejects.toMatchObject({
                    statusCode: 402,
                    legacyCode: 'subscription_required',
                });
            }
            const entry = await writeAll(user, ['1', '22', '333', '4444']);
            await expectStored(entry, ['4444', '333', '22']);
            expect(await listed(entry)).toEqual(['4444', '333', '22']);
            await vi.waitFor(async () =>
                expect(await usageOf(user)).toEqual({ used: 9, versions: 5 }),
            );
        });

        it('is two on a paid plan, or up to a thousand', async () => {
            const user = await makeUser({ paid: true });
            expect(await history().getSettings(user.id)).toEqual({
                keep: 2,
                maxKeep: 1000,
            });
            const entry = await writeAll(user, ['1', '2', '3', '4']);
            await expectStored(entry, ['4', '3', '2']);

            expect(await history().setKept(user.id, 1000)).toEqual({
                keep: 1000,
                maxKeep: 1000,
            });
            await writeAll(user, ['5', '6', '7']);
            expect(await listed(entry)).toEqual(['7', '6', '5', '4', '3', '2']);
        });

        it('takes a whole number only', async () => {
            const user = await makeUser({ paid: true });
            for (const keep of [-1, 1.5, 1001, NaN]) {
                await expect(
                    history().setKept(user.id, keep),
                ).rejects.toMatchObject({ statusCode: 400 });
            }
        });
    });

    describe('older versions', () => {
        it('go from every file when the number goes down', async () => {
            const user = await makeUser({ paid: true });
            await history().setKept(user.id, 1000);
            const names = ['a.txt', 'b.txt', 'c.txt'];
            const files = await Promise.all(
                names.map((name) => writeAll(user, ['1', '2', '3', '4'], name)),
            );
            await history().setKept(user.id, 1);
            await sweep();
            for (const file of files) await expectStored(file, ['4', '3']);
            await vi.waitFor(async () =>
                expect(await usageOf(user)).toEqual({ used: 6, versions: 3 }),
            );

            await history().setKept(user.id, 0);
            await sweep();
            for (const file of files) await expectStored(file, ['4']);
            await vi.waitFor(async () =>
                expect(await usageOf(user)).toEqual({ used: 3, versions: 0 }),
            );
        });

        it('are deleted a page at a time, and all of them', async () => {
            const user = await makeUser({ paid: true });
            await history().setKept(user.id, 1000);
            const entry = await writeAll(
                user,
                Array.from({ length: 14 }, (_, i) => `${i}`),
            );
            bucket.maxKeys = 2;
            await history().setKept(user.id, 1);
            await sweep();
            await expectStored(entry, ['13', '12']);
        });

        it('of before the account kept any go with the next write', async () => {
            const user = await makeUser({ paid: true });
            await history().setKept(user.id, 1000);
            const entry = await writeAll(user, ['1', '2', '3', '4', '5']);
            await server.clients.db.write(
                'DELETE FROM `file_versions` WHERE `fsentry_id` = ?',
                [entry.id],
            );
            await server.stores.user.updateMetadata(user.id, {
                versionsKept: 1,
            });
            expect(await listed(entry)).toEqual(['5']);
            await write(user, '6');
            await expectStored(entry, ['6', '5']);
        });

        it('are listed as far as they are kept, page by page', async () => {
            const user = await makeUser({ paid: true });
            await history().setKept(user.id, 1000);
            const entry = await writeAll(user, ['1', '2', '3', '4', '5']);
            await server.stores.user.updateMetadata(user.id, {
                versionsKept: 2,
            });
            const { list } = server.services.fileVersion;
            const page = list.bind(server.services.fileVersion, entry);
            const first = await page({ limit: 2 });
            expect(first.items).toHaveLength(2);
            const second = await page({ limit: 2, cursor: first.cursor });
            expect(second.items).toHaveLength(1);
            expect(second.cursor).toBeUndefined();
            expect((await page({ limit: 3 })).cursor).toBeUndefined();
        });

        it('are deleted later when that fails at first', async () => {
            const user = await makeUser();
            vi.useFakeTimers({ toFake: ['setTimeout'] });
            const warn = vi.spyOn(console, 'warn').mockReturnValue();
            const { s3Object } = server.stores;
            vi.spyOn(s3Object, 'deleteVersions').mockImplementationOnce(
                async (_bucket, versions) => versions,
            );
            const entry = await writeAll(user, ['1', '2']);
            await vi.waitFor(() =>
                expect(warn).toHaveBeenCalledWith(
                    '[fs] earlier versions not deleted',
                    expect.anything(),
                ),
            );
            expect(stored(entry)).toEqual(['2', '1']);
            await vi.advanceTimersByTimeAsync(RECORD_RETRY_MS);
            await expectStored(entry, ['2']);
        });

        it('are left alone the second time if more are kept by then', async () => {
            const user = await makeUser({ paid: true });
            vi.useFakeTimers({ toFake: ['setTimeout'] });
            const warn = vi.spyOn(console, 'warn').mockReturnValue();
            vi.spyOn(
                server.stores.s3Object,
                'deleteVersions',
            ).mockImplementationOnce(async (_bucket, versions) => versions);
            const entry = await writeAll(user, ['1', '2', '3', '4']);
            await vi.waitFor(() =>
                expect(warn).toHaveBeenCalledWith(
                    '[fs] earlier versions not deleted',
                    expect.anything(),
                ),
            );
            await history().setKept(user.id, 1000);
            await vi.advanceTimersByTimeAsync(RECORD_RETRY_MS);
            expect(stored(entry)).toEqual(['4', '3', '2', '1']);
        });

        it('are not deleted for a former owner’s number once the file has moved', async () => {
            const from = await makeUser({ paid: true });
            const to = await makeUser({ paid: true });
            await history().setKept(to.id, 1000);
            const destinationParent =
                (await server.stores.fsEntry.getEntryByPath(
                    `${to.home}/Documents`,
                ))!;
            await writeAll(from, ['1', '2', '3']);
            vi.useFakeTimers({ toFake: ['setTimeout'] });
            vi.spyOn(console, 'warn').mockReturnValue();
            vi.spyOn(
                server.stores.s3Object,
                'listObjectVersions',
            ).mockRejectedValueOnce(new Error('down'));
            const source = await write(from, '4');
            await runWithContext({ actor: from.actor }, () =>
                server.services.fs.move(from.id, { source, destinationParent }),
            );
            const record = vi.spyOn(server.stores.fileVersion, 'record');
            await vi.advanceTimersByTimeAsync(RECORD_RETRY_MS);
            await vi.waitFor(() => expect(record).toHaveBeenCalled());
            await record.mock.results[0]!.value;
            await new Promise(setImmediate);
            expect(stored(source)).toEqual(['4', '3', '2', '1']);
        });

        it('are not deleted for a file that moves while the clean-up gets to it', async () => {
            const from = await makeUser({ paid: true });
            const to = await makeUser({ paid: true });
            await history().setKept(to.id, 1000);
            const entry = await writeAll(from, ['1', '2', '3']);
            await history().setKept(from.id, 0);
            const { s3Object } = server.stores;
            const list = s3Object.listObjectVersions.bind(s3Object);
            let hasMoved = false;
            vi.spyOn(s3Object, 'listObjectVersions').mockImplementation(
                async (...args) => {
                    const found = await list(...args);
                    if (
                        JSON.stringify(args).includes(entry.uuid) &&
                        !hasMoved
                    ) {
                        hasMoved = true;
                        await moveTo(from, to, entry);
                    }
                    return found;
                },
            );
            await sweep();
            expect(hasMoved).toBe(true);
            expect(stored(entry)).toEqual(['3', '2', '1']);
        });

        it('are deleted by an id that no write can take over', async () => {
            const user = await makeUser({ paid: true });
            bucket.versioning = undefined;
            await write(user, '1');
            bucket.versioning = 'Enabled';
            const entry = await writeAll(user, ['2', '3']);
            expect(bucket.versionsOf(entry.uuid).at(-1)!.id).toBe('null');

            bucket.versioning = 'Suspended';
            await server.services.fileVersion.trim(entry, 0);
            expect(stored(entry)).toEqual(['3', '1']);
            expect(await usageOf(user)).toEqual({ used: 2, versions: 1 });

            bucket.versioning = 'Enabled';
            await server.services.fileVersion.trim(entry, 0);
            expect(stored(entry)).toEqual(['3']);
        });

        it('stop counting when that could not be noted at first', async () => {
            const user = await makeUser({ paid: true });
            const entry = await writeAll(user, ['1', '22', '333']);
            vi.useFakeTimers({ toFake: ['setTimeout'] });
            const warn = vi.spyOn(console, 'warn').mockReturnValue();
            const { fileVersion } = server.stores;
            const forget = vi
                .spyOn(fileVersion, 'forgetAllBut')
                .mockRejectedValue(new Error('down'));
            await write(user, '4444');
            await vi.waitFor(() =>
                expect(warn).toHaveBeenCalledWith(
                    '[fs] earlier versions not deleted',
                    expect.anything(),
                ),
            );
            expect(stored(entry)).toEqual(['4444', '333', '22']);
            forget.mockRestore();
            const queued = vi.spyOn(history(), 'trimLater');
            await vi.advanceTimersByTimeAsync(RECORD_RETRY_MS);
            await vi.waitFor(() => expect(queued).toHaveBeenCalled());
            await queued.mock.results[0]!.value;
            // As after the wait it is queued with.
            await server.clients.db.write(
                'UPDATE `file_versions` SET `created_at` = `created_at` - 300000 WHERE `fsentry_id` = ?',
                [entry.id],
            );
            await sweepWhenDue();
            expect(await usageOf(user)).toEqual({ used: 9, versions: 5 });
        });

        it('are deleted for the other files when one can’t be read', async () => {
            const user = await makeUser({ paid: true });
            vi.spyOn(console, 'warn').mockReturnValue();
            const bad = await writeAll(user, ['1', '2'], 'bad.txt');
            const good = await writeAll(user, ['1', '2'], 'good.txt');
            await server.stores.user.updateMetadata(user.id, {
                versionsKept: 0,
            });
            const { s3Object } = server.stores;
            const list = s3Object.listObjectVersions.bind(s3Object);
            vi.spyOn(s3Object, 'listObjectVersions').mockImplementation(
                async (input, region) => {
                    if (input.objectKey === bad.uuid) throw new Error('down');
                    return list(input, region);
                },
            );
            await server.services.fileVersion.noteWritten(
                [bad, good].map((entry) => ({
                    entry,
                    versionId: bucket.versionsOf(entry.uuid)[0]!.id,
                    replaces: true,
                })),
            );
            await expectStored(good, ['2']);
            expect(stored(bad)).toEqual(['2', '1']);
        });

        it('still count towards the storage while they could not be deleted', async () => {
            const user = await makeUser({ paid: true });
            await history().setKept(user.id, 1000);
            const entry = await writeAll(user, ['1', '22', '333']);
            vi.spyOn(console, 'warn').mockReturnValue();
            vi.spyOn(
                server.stores.s3Object,
                'deleteVersions',
            ).mockResolvedValue([
                {
                    objectKey: entry.uuid,
                    versionId: bucket.versionsOf(entry.uuid)[1]!.id,
                },
            ]);
            await expect(
                server.services.fileVersion.trim(entry, 0),
            ).rejects.toThrow();
            expect(await usageOf(user)).toEqual({ used: 5, versions: 2 });
        });

        it('that are recorded but gone are forgotten', async () => {
            const user = await makeUser({ paid: true });
            const entry = await writeAll(user, ['1', '2', '3']);
            const longAgo = Date.now() - 3_600_000;
            await server.clients.db.write(
                'INSERT INTO `file_versions` (`fsentry_id`, `version_id`, `owner_id`, `size`, `is_earlier`, `created_at`) VALUES (?, ?, ?, ?, 1, ?)',
                [entry.id, 'ghost', user.id, 50, longAgo],
            );
            expect(await usageOf(user)).toEqual({ used: 53, versions: 52 });
            await write(user, '4');
            await vi.waitFor(async () =>
                expect(await usageOf(user)).toEqual({ used: 3, versions: 2 }),
            );
        });

        it('leave a file alone that was deleted meanwhile', async () => {
            const user = await makeUser({ paid: true });
            const entry = await writeAll(user, ['1', '2', '3']);
            await server.stores.s3Object.deleteObject(
                server.stores.s3Object.resolveBucket(entry.bucket),
                entry.uuid,
                server.stores.s3Object.resolveRegion(entry.bucketRegion),
            );
            const { s3Object } = server.stores;
            const list = s3Object.listObjectVersions.bind(s3Object);
            // With more versions than are read at a time.
            const listing = vi
                .spyOn(s3Object, 'listObjectVersions')
                .mockImplementation(async (input, region) => ({
                    ...(await list(input, region)),
                    next: 'more',
                }));
            await server.services.fileVersion.trim(entry, 0);
            expect(listing.mock.calls.length).toBeLessThan(10);
            expect(stored(entry)).toEqual([undefined, '3', '2', '1']);
        });
    });

    describe('the storage they take up', () => {
        const of = (size: number) => 'x'.repeat(size);

        it('leaves room for a write that replaces the oldest', async () => {
            const user = await makeUser({ paid: true, storage: 1000 });
            const entry = await writeAll(user, [of(300), of(301), of(302)]);
            // 903 of 1000 are used, and the first 300 go for this one.
            await write(user, of(303));
            await expectStored(entry, [of(303), of(302), of(301)]);
            await expect(write(user, of(500))).rejects.toMatchObject({
                legacyCode: 'storage_limit_reached',
            });
        });

        it('takes the first content of a file for the oldest', async () => {
            const user = await makeUser({ paid: true });
            // The ids are random, so one file could be right by chance.
            const names = Array.from({ length: 8 }, (_, i) => `${i}.txt`);
            const ids: number[] = [];
            for (const name of names) {
                const contents = [of(10), of(800), of(100)];
                ids.push((await writeAll(user, contents, name)).id);
            }
            const surplus = await server.stores.fileVersion.getSurplusBytes(
                ids,
                2,
            );
            expect([...surplus.values()]).toEqual(ids.map(() => 10));
        });

        it('takes it for the oldest even if it is recorded last', async () => {
            const user = await makeUser({ paid: true });
            vi.useFakeTimers({ toFake: ['setTimeout'] });
            const warn = vi.spyOn(console, 'warn').mockReturnValue();
            await write(user, of(10));
            vi.spyOn(
                server.stores.s3Object,
                'listObjectVersions',
            ).mockRejectedValueOnce(new Error('down'));
            await write(user, of(800));
            expect(warn).toHaveBeenCalledWith(
                '[fs] replaced version not read',
                expect.anything(),
            );
            await vi.advanceTimersByTimeAsync(RECORD_RETRY_MS);
            const entry = await write(user, of(100));
            const surplusOf = () =>
                server.stores.fileVersion.getSurplusBytes([entry.id], 2);
            await vi.waitFor(async () =>
                expect(await surplusOf()).toEqual(new Map([[entry.id, 10]])),
            );
        });

        it('leaves room to restore one', async () => {
            const user = await makeUser({ paid: true, storage: 1000 });
            const entry = await writeAll(user, [of(300), of(301), of(302)]);
            const { items } = await server.services.fileVersion.list(entry);
            await runWithContext({ actor: user.actor }, () =>
                server.services.fileVersion.restore(
                    user.id,
                    entry,
                    items.at(-1)!.id,
                ),
            );
            await expectStored(entry, [of(300), of(302), of(301)]);
        });

        it('is what the file had where none are kept', async () => {
            const user = await makeUser({ storage: 1000 });
            const entry = await writeAll(user, [of(900), of(950)]);
            await expectStored(entry, [of(950)]);
        });

        it('goes by the number of the account they moved to', async () => {
            const from = await makeUser({ paid: true });
            const to = await makeUser();
            await history().setKept(to.id, 1);
            await sweep();
            const entry = await writeAll(from, ['1', '22', '333']);
            const destinationParent =
                (await server.stores.fsEntry.getEntryByPath(
                    `${to.home}/Documents`,
                ))!;
            await runWithContext({ actor: from.actor }, () =>
                server.services.fs.move(from.id, {
                    source: entry,
                    destinationParent,
                }),
            );
            // A replica can still have them as the former owner's.
            const lag = await lagReadReplica(server, /file_versions/);
            await sweep();
            lag.catchUp();
            await sweepWhenDue();
            await expectStored(entry, ['333', '22']);
            await vi.waitFor(async () =>
                expect(await usageOf(to)).toEqual({ used: 5, versions: 2 }),
            );
        });

        it('goes by it too when they are counted for the account later', async () => {
            const from = await makeUser({ paid: true });
            const to = await makeUser();
            const entry = await writeAll(from, ['1', '22', '333']);
            const destinationParent =
                (await server.stores.fsEntry.getEntryByPath(
                    `${to.home}/Documents`,
                ))!;
            vi.spyOn(console, 'warn').mockReturnValue();
            vi.spyOn(
                server.stores.fsEntry,
                'reassignEarlierBytes',
            ).mockRejectedValueOnce(new Error('down'));
            await runWithContext({ actor: from.actor }, () =>
                server.services.fs.move(from.id, {
                    source: entry,
                    destinationParent,
                }),
            );
            await server.services.backgroundTasks.sweep(REASSIGN_VERSIONS_TASK);
            await sweepWhenDue();
            await expectStored(entry, ['333']);
        });
    });

    describe('when the plan changes', () => {
        it('keeps everything for a while, then what the new plan does', async () => {
            const user = await makeUser({ paid: true });
            await history().setKept(user.id, 1000);
            const entry = await writeAll(user, ['1', '2', '3', '4', '5']);
            await planChanged(user, false);
            const settings = await history().getSettings(user.id);
            expect(settings).toMatchObject({ keep: 2, maxKeep: 2 });
            expect(settings.keptUntil! * 1000).toBeGreaterThan(
                Date.now() + PLAN_CHANGE_GRACE_MS - 60_000,
            );
            await write(user, '6');
            await sweep();
            expect(await listed(entry)).toHaveLength(6);

            vi.useFakeTimers({
                toFake: ['Date'],
                now: Date.now() + PLAN_CHANGE_GRACE_MS + 1_000,
            });
            expect(await listed(entry)).toEqual(['6', '5', '4']);
            await history().trimLater(user.id);
            await sweep();
            await expectStored(entry, ['6', '5', '4']);
            expect(await history().getSettings(user.id)).toEqual({
                keep: 2,
                maxKeep: 2,
            });
        });

        it('lets the account choose to have them deleted before', async () => {
            const user = await makeUser({ paid: true });
            const entry = await writeAll(user, ['1', '2', '3']);
            await planChanged(user, false);
            await history().setKept(user.id, 0);
            await sweep();
            await expectStored(entry, ['3']);
        });

        it('goes back to what was chosen on a paid plan again', async () => {
            const user = await makeUser({ paid: true });
            await history().setKept(user.id, 4);
            const entry = await writeAll(user, ['1', '2', '3', '4', '5']);
            await planChanged(user, false);
            await planChanged(user, true);
            expect(await history().getSettings(user.id)).toEqual({
                keep: 4,
                maxKeep: 1000,
            });
            await write(user, '6');
            await expectStored(entry, ['6', '5', '4', '3', '2']);
        });

        it('deletes nothing for a plan that could not be looked up', async () => {
            const user = await makeUser({ paid: true });
            await writeAll(user, ['1', '2']);
            lookupFails = true;
            server.services.metering.subscriptionCache.clear();
            vi.spyOn(console, 'warn').mockReturnValue();
            vi.spyOn(console, 'error').mockReturnValue();
            const entry = await writeAll(user, ['3', '4', '5']);
            await history().trimLater(user.id);
            await sweep();
            expect(stored(entry)).toEqual(['5', '4', '3', '2', '1']);
        });

        it('deletes nothing for a plan that isn’t registered', async () => {
            const user = await makeUser({ paid: true });
            await writeAll(user, ['1', '2']);
            planIsMissing = true;
            server.services.metering.subscriptionCache.clear();
            const entry = await writeAll(user, ['3', '4', '5']);
            await history().trimLater(user.id);
            await sweep();
            expect(stored(entry)).toEqual(['5', '4', '3', '2', '1']);
        });

        it('cleans up what a free account kept while its plan was unknown', async () => {
            const user = await makeUser();
            await write(user, '1');
            lookupFails = true;
            server.services.metering.subscriptionCache.clear();
            vi.spyOn(console, 'warn').mockReturnValue();
            vi.spyOn(console, 'error').mockReturnValue();
            const queued = vi.spyOn(history(), 'trimLater');
            const entry = await writeAll(user, ['22', '333']);
            expect(stored(entry)).toEqual(['333', '22', '1']);
            await vi.waitFor(() => expect(queued).toHaveBeenCalledOnce());
            await queued.mock.results[0]!.value;

            lookupFails = false;
            server.services.metering.subscriptionCache.clear();
            await sweepWhenDue();
            expect(stored(entry)).toEqual(['333']);
        });

        it('keeps everything even if that can’t be noted at first', async () => {
            const user = await makeUser({ paid: true });
            const entry = await writeAll(user, ['1', '2', '3']);
            vi.useFakeTimers({ toFake: ['setTimeout'] });
            const asked = vi
                .spyOn(server.stores.fileVersion, 'hasEarlier')
                .mockRejectedValueOnce(new Error('down'))
                .mockRejectedValueOnce(new Error('down'));
            paying.delete(user.uuid);
            server.services.metering.invalidateActorSubscription(user.uuid);
            await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
            // Nor until then.
            await write(user, '4');
            expect(stored(entry)).toEqual(['4', '3', '2', '1']);
            expect(
                (await history().getSettings(user.id)).keptUntil,
            ).toBeUndefined();
            for (const [attempt, wait] of PLAN_CHANGE_RETRIES_MS.slice(
                0,
                2,
            ).entries()) {
                await vi.waitFor(() =>
                    expect(asked).toHaveBeenCalledTimes(attempt + 1),
                );
                await vi.advanceTimersByTimeAsync(wait);
            }
            await vi.waitFor(async () =>
                expect(
                    (await history().getSettings(user.id)).keptUntil,
                ).toBeDefined(),
            );
        });

        it('does nothing for an account without earlier versions', async () => {
            const user = await makeUser();
            await write(user, '1');
            const update = vi.spyOn(server.stores.user, 'updateMetadata');
            const asked = vi.spyOn(server.stores.fileVersion, 'hasEarlier');
            server.services.metering.invalidateActorSubscription(user.uuid);
            await vi.waitFor(() => expect(asked).toHaveBeenCalled());
            await asked.mock.results[0]!.value;
            expect(update).not.toHaveBeenCalled();
        });
    });
});
