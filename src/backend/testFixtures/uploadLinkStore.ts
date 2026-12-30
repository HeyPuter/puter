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

import { v4 as uuidv4 } from 'uuid';
import { expect, it } from 'vitest';
import type { PuterServer } from '../server.js';
import type { UploadLinkSettings } from '../services/share/uploadLink.js';

/**
 * What `ShareStore` keeps about links that take files, on whichever engine the
 * server given runs on. Needs `fileLibrary.uploadLinks`.
 */
export const describeUploadLinkStore = (serverOf: () => PuterServer): void => {
    const HOUR = 3_600_000;
    const store = () => serverOf().stores.share;
    const uploads = () => serverOf().stores.linkUpload;

    const makeUser = async () => {
        const user = await serverOf().stores.user.create({
            username: `ul-${uuidv4().slice(0, 8)}`,
            uuid: uuidv4(),
            password: null,
            email: null,
        });
        return user as { id: number; username: string };
    };
    const makeFolder = async (owner: { id: number; username: string }) => {
        const uuid = uuidv4();
        const { db } = serverOf().clients;
        await db.write(
            'INSERT INTO `fsentries` (`uuid`, `name`, `path`, `user_id`, `is_dir`, `modified`) VALUES (?, ?, ?, ?, ?, 1)',
            [
                uuid,
                uuid,
                `/${owner.username}/${uuid}`,
                owner.id,
                db.booleanValue(true),
            ],
        );
        const [row] = await db.pread(
            'SELECT `id` FROM `fsentries` WHERE `uuid` = ?',
            [uuid],
        );
        return { id: Number(row!.id), uuid };
    };
    const save = (
        ownerId: number,
        fsentryId: number,
        changes: Partial<UploadLinkSettings> = {},
        rotate = false,
    ) =>
        store().saveUploadLink({
            issuerUserId: ownerId,
            fsentryId,
            nonce: uuidv4(),
            rotate,
            changes,
            defaults: {
                expiresAt: Date.now() + HOUR,
                title: 'Photos',
                maxFileSize: 100,
                maxFiles: 2,
                maxTotalSize: 150,
            },
        });
    const uploadsOf = async (fsentryId: number) =>
        (await store().getUploadLinkOn(fsentryId))?.upload;
    const make = async (changes: Partial<UploadLinkSettings> = {}) => {
        const owner = await makeUser();
        const folder = await makeFolder(owner);
        const link = (await save(owner.id, folder.id, changes))!;
        const shareId = Number(link.id);
        const place = async (
            size: number,
            over: Record<string, number> = {},
        ) => {
            const uploadId = uuidv4();
            const placed = await uploads().place({
                uploadId,
                shareId,
                size,
                deadline: Date.now() + HOUR,
                maxOpen: 100,
                ...over,
            });
            return placed ? uploadId : null;
        };
        const claim = async (
            uploadId: string,
            size: number,
            nonce = link.link_nonce as string,
        ) => {
            const claimed = { shareId, size, claim: uuidv4() };
            const done = await uploads().claim({ uploadId, nonce, ...claimed });
            return done ? claimed : null;
        };
        /** Has one more file, started while there was room for anything. */
        const count = async (size: number, nonce?: string) => {
            const uploadId = uuidv4();
            await serverOf().clients.db.write(
                'INSERT INTO `share_pending_uploads` (`upload_id`, `share_id`, `size`, `deadline`) VALUES (?, ?, ?, ?)',
                [uploadId, shareId, size, Date.now() + HOUR],
            );
            const claimed = await claim(uploadId, size, nonce);
            return claimed && { uploadId, claimed };
        };
        return { owner, folder, link, shareId, place, claim, count };
    };

    it('keeps the address and the counts when the limits change', async () => {
        const { owner, folder, link, count } = await make();
        expect(link).toMatchObject({
            mode: 'upload',
            issuer_user_id: owner.id,
            upload: {
                title: 'Photos',
                maxFileSize: 100,
                maxFiles: 2,
                maxTotalSize: 150,
                files: 0,
                bytes: 0,
            },
        });
        expect(await count(60)).toBeTruthy();
        const changed = await save(owner.id, folder.id, {
            title: null,
            maxFiles: 5,
        });
        expect(changed).toMatchObject({
            uid: link.uid,
            link_nonce: link.link_nonce,
            upload: { title: null, maxFiles: 5, files: 1, bytes: 60 },
        });
        expect(await store().getUploadLink(link.uid)).toMatchObject({
            entry_uuid: folder.uuid,
            upload: { files: 1, bytes: 60 },
        });
    });

    it('gives a new address on request, and the old one counts no more', async () => {
        const { owner, folder, link, shareId, place, claim, count } =
            await make();
        // One being finished, one whose time is up, and one that is open.
        await count(10);
        await place(10, { deadline: Date.now() - 1 });
        const open = (await place(10))!;
        expect(await uploads().openIds(shareId)).toEqual([open]);
        const rotated = await save(owner.id, folder.id, {}, true);
        expect(await claim(open, 10)).toBeNull();
        expect(await uploads().openIds(shareId)).toEqual([open]);
        expect(rotated!.uid).toBe(link.uid);
        expect(rotated!.link_nonce).not.toBe(link.link_nonce);
        expect(await count(10)).toBeNull();
        expect(await count(10, rotated!.link_nonce)).toBeTruthy();
        expect(await uploadsOf(folder.id)).toMatchObject({
            files: 2,
            bytes: 20,
        });
    });

    it('replaces a link that has ended by a new one', async () => {
        const { owner, folder, link, count } = await make();
        await count(10);
        await save(owner.id, folder.id, { expiresAt: Date.now() - 1 });
        expect(await count(10)).toBeNull();
        expect(await store().countUploadLinks(owner.id)).toBe(0);
        const renewed = await save(owner.id, folder.id);
        expect(renewed!.uid).not.toBe(link.uid);
        expect(renewed!.upload).toMatchObject({ files: 0, bytes: 0 });
        expect(await store().getUploadLink(link.uid)).toBeNull();
        expect(await store().countUploadLinks(owner.id)).toBe(1);
    });

    it('makes none for a folder of someone else', async () => {
        const { owner, folder, link } = await make();
        const other = await makeUser();
        expect(
            await save(other.id, folder.id, { title: 'Mine' }, true),
        ).toBeNull();
        expect(await store().getUploadLinkOn(folder.id)).toMatchObject({
            uid: link.uid,
            link_nonce: link.link_nonce,
            issuer_user_id: owner.id,
            upload: { title: 'Photos' },
        });
        expect(await save(other.id, (await makeFolder(owner)).id)).toBeNull();
    });

    it('counts within every limit, and takes back what failed', async () => {
        const { folder, count } = await make();
        expect(await count(101)).toBeNull();
        expect(await count(100)).toBeTruthy();
        expect(await count(51)).toBeNull();
        const { uploadId, claimed } = (await count(50))!;
        expect(await count(0)).toBeNull();
        const back = (id: string, upload: typeof claimed) =>
            uploads().giveBack(id, upload);
        // Whoever claimed it, and once.
        await back(uploadId, { ...claimed, claim: uuidv4() });
        expect(await uploadsOf(folder.id)).toMatchObject({ files: 2 });
        await Promise.all([back(uploadId, claimed), back(uploadId, claimed)]);
        expect(await uploads().get(uploadId)).toBeNull();
        expect(await uploadsOf(folder.id)).toMatchObject({
            files: 1,
            bytes: 100,
        });
        expect(await count(50)).toBeTruthy();
    });

    it('holds places for open uploads, within every limit', async () => {
        const { shareId, place, claim } = await make({ maxFiles: 3 });
        const first = (await place(100))!;
        expect(await place(51)).toBeNull();
        expect(await place(50, { maxOpen: 1 })).toBeNull();
        expect(await place(50)).toBeTruthy();
        expect(await uploads().held(shareId)).toEqual({ files: 2, bytes: 150 });
        // Counted now, no longer held.
        expect(await claim(first, 100)).toBeTruthy();
        expect(await uploads().held(shareId)).toEqual({ files: 1, bytes: 50 });
        expect(await place(1)).toBeNull();
        expect(await place(0)).toBeTruthy();
        expect(await place(0)).toBeNull();
    });

    it('holds no place past the deadline, nor lets it be claimed', async () => {
        const { shareId, place, claim } = await make({ maxFiles: 1 });
        const late = (await place(100, { deadline: Date.now() - 1 }))!;
        expect(await uploads().held(shareId)).toEqual({ files: 0, bytes: 0 });
        expect(await place(100)).toBeTruthy();
        expect(await claim(late, 100)).toBeNull();
    });

    it('lets one request claim an upload, and drops only open ones', async () => {
        const { folder, place, claim } = await make();
        const uploadId = (await place(10))!;
        const claims = await Promise.all(
            Array.from({ length: 5 }, () => claim(uploadId, 10)),
        );
        const [won, ...more] = claims.filter((claimed) => claimed !== null);
        expect(more).toEqual([]);
        expect(await uploads().get(uploadId)).toEqual(won);
        expect(await uploadsOf(folder.id)).toMatchObject({
            files: 1,
            bytes: 10,
        });
        expect(await uploads().drop(uploadId)).toBe(false);
        await uploads().settle(uploadId);
        expect(await claim(uploadId, 10)).toBeNull();
        expect(await uploadsOf(folder.id)).toMatchObject({ files: 1 });

        const given = (await place(10))!;
        expect(await uploads().drop(given)).toBe(true);
        expect(await claim(given, 10)).toBeNull();
    });

    it("keeps uploads of a link that is gone, away from the next one's", async () => {
        const { owner, folder, place, claim, count } = await make();
        const open = (await place(10))!;
        const { uploadId, claimed } = (await count(10))!;
        await save(owner.id, folder.id, { expiresAt: Date.now() - 1 });
        await save(owner.id, folder.id);
        expect(await claim(open, 10)).toBeNull();
        expect(await place(10)).toBeNull();
        expect(await uploads().get(uploadId)).toEqual({
            ...claimed,
            shareId: null,
        });
        await uploads().giveBack(uploadId, claimed);
        expect(await uploads().get(uploadId)).toBeNull();
        expect(await uploadsOf(folder.id)).toMatchObject({
            files: 0,
            bytes: 0,
        });
    });

    it('gives the last place to one of several at once', async () => {
        const { folder, count } = await make({ maxFiles: 3 });
        const counted = await Promise.all(
            Array.from({ length: 10 }, () => count(10)),
        );
        expect(counted.filter(Boolean)).toHaveLength(3);
        expect(await uploadsOf(folder.id)).toMatchObject({
            files: 3,
            bytes: 30,
        });
    });

    it('keeps what other changes made at the same time', async () => {
        const { owner, folder, link } = await make();
        const expiresAt = Date.now() + 2 * HOUR;
        await Promise.all([
            save(owner.id, folder.id, { title: 'New' }),
            save(owner.id, folder.id, { maxFiles: 9 }),
            save(owner.id, folder.id, { expiresAt }),
            save(owner.id, folder.id),
        ]);
        expect(await store().getUploadLinkOn(folder.id)).toMatchObject({
            uid: link.uid,
            expires_at: expiresAt,
            upload: {
                title: 'New',
                maxFileSize: 100,
                maxFiles: 9,
                maxTotalSize: 150,
            },
        });
    });

    it('settles on one link when several are made at once', async () => {
        const owner = await makeUser();
        const folder = await makeFolder(owner);
        const made = await Promise.all(
            Array.from({ length: 5 }, () => save(owner.id, folder.id)),
        );
        const row = await store().getUploadLinkOn(folder.id);
        for (const link of made) {
            expect(link).toMatchObject({
                uid: row!.uid,
                link_nonce: row!.link_nonce,
            });
        }
    });

    it('stands beside the link that shows the folder, each ended alone', async () => {
        const { owner, folder, link } = await make();
        const viewing = await store().upsertAnyone({
            issuerUserId: owner.id,
            fsentryId: folder.id,
            mode: 'read',
        });
        const listed = await store().listOutbound(owner.id);
        expect(
            listed.items.map(
                (row: { uid: string; upload?: { maxFiles: number } }) => [
                    row.uid,
                    row.upload?.maxFiles,
                ],
            ),
        ).toEqual([
            [link.uid, 2],
            [viewing!.uid, undefined],
        ]);
        expect(await store().countOutbound(owner.id)).toBe(2);
        expect(await store().getAnyone(folder.id)).toMatchObject({
            uid: viewing!.uid,
        });
        // What the ACL and a child's listing read has no trace of it.
        expect(await store().listAnyoneReaching([folder.uuid])).toHaveLength(1);
        expect(
            await store().listAnyoneOnFsentries([folder.id], owner.id),
        ).toHaveLength(1);

        expect(await store().deleteAnyone(folder.id, folder.uuid)).toBe(true);
        expect(await store().getUploadLinkOn(folder.id)).not.toBeNull();
        expect(await store().listAnyoneReaching([folder.uuid])).toEqual([]);
        expect(await store().deleteUploadLink(folder.id, folder.uuid)).toBe(
            true,
        );
        expect(await store().deleteUploadLink(folder.id)).toBe(false);
    });

    it('leaves no limits or counts behind when its row goes', async () => {
        const { folder, link } = await make();
        const left = () =>
            serverOf().clients.db.pread(
                'SELECT `share_id` FROM `share_uploads` WHERE `share_id` = ?',
                [link.id],
            );
        expect(await left()).toHaveLength(1);
        await store().deleteByFsentryIds([folder.id]);
        expect(await left()).toEqual([]);
        expect(await store().getUploadLink(link.uid)).toBeNull();
    });
};
