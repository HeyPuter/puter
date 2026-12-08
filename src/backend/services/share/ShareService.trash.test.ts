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

import { dirname as pathDirname } from 'node:path/posix';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../../core/actor.js';
import { runWithContext } from '../../core/context.js';
import { PuterServer } from '../../server.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import {
    createTestUser,
    lagReadReplica,
    setupTestServer,
} from '../../testUtil.js';

describe('ShareService: deleting a shared item', () => {
    let server: PuterServer;

    beforeAll(async () => {
        server = await setupTestServer();
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    const makeUser = async () => {
        const username = `sh${Math.random().toString(36).slice(2, 9)}`;
        await createTestUser(server, { username, password: 'pw-test-1234' });
        const user = await server.stores.user.getByUsername(username);
        if (!user) throw new Error('test user missing');
        const email = `${username}@test.local`;
        await server.stores.user.update(user.id, {
            email,
            clean_email: email,
            email_confirmed: true,
        });
        const fresh = await server.stores.user.getById(user.id, {
            force: true,
        });
        const actor: Actor = {
            user: fresh as Actor['user'],
            effectiveApp: null,
        };
        return { user: fresh!, actor, email };
    };

    /** A real fsentry under the user's home, so ancestor chains resolve. */
    const makeFile = async (owner: { id: number; username: string }) => {
        const home = await server.stores.fsEntry.getRootEntryForUser(owner.id);
        if (!home) throw new Error('home directory missing');
        const uuid = uuidv4();
        const name = `f-${uuid.slice(0, 8)}.txt`;
        const path = `/${owner.username}/${name}`;
        await server.clients.db.write(
            'INSERT INTO `fsentries` (`uuid`, `name`, `path`, `user_id`, `is_dir`, `modified`, `parent_id`, `parent_uid`) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [
                uuid,
                name,
                path,
                owner.id,
                server.clients.db.booleanValue(false),
                Math.floor(Date.now() / 1000),
                home.id,
                home.uuid,
            ],
        );
        const entry = await server.stores.fsEntry.getEntryByPath(path);
        if (!entry) throw new Error('fsentry not created');
        return entry;
    };

    /**
     * A directory and a file inside it, so the file inherits the folder's
     * shares.
     */
    const makeDirWithFile = async (owner: { id: number; username: string }) => {
        const home = await server.stores.fsEntry.getRootEntryForUser(owner.id);
        if (!home) throw new Error('home directory missing');
        const dirUuid = uuidv4();
        const dirName = `d-${dirUuid.slice(0, 8)}`;
        const dirPath = `/${owner.username}/${dirName}`;
        const fileUuid = uuidv4();
        const fileName = `f-${fileUuid.slice(0, 8)}.txt`;
        const now = Math.floor(Date.now() / 1000);

        await server.clients.db.write(
            'INSERT INTO `fsentries` (`uuid`, `name`, `path`, `user_id`, `is_dir`, `modified`, `parent_id`, `parent_uid`) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [
                dirUuid,
                dirName,
                dirPath,
                owner.id,
                server.clients.db.booleanValue(true),
                now,
                home.id,
                home.uuid,
            ],
        );
        const dirRow = await server.stores.fsEntry.getEntryByPath(dirPath);
        await server.clients.db.write(
            'INSERT INTO `fsentries` (`uuid`, `name`, `path`, `user_id`, `is_dir`, `modified`, `parent_id`, `parent_uid`) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [
                fileUuid,
                fileName,
                `${dirPath}/${fileName}`,
                owner.id,
                server.clients.db.booleanValue(false),
                now,
                dirRow!.id,
                dirUuid,
            ],
        );

        const dir = await server.stores.fsEntry.getEntryByPath(dirPath);
        const file = await server.stores.fsEntry.getEntryByPath(
            `${dirPath}/${fileName}`,
        );
        if (!dir || !file) throw new Error('fsentries not created');
        return { dir, file };
    };

    const check = (actor: Actor, path: string, mode: 'read' | 'write') =>
        server.services.acl.check(
            actor,
            {
                path,
                resolveAncestors: () =>
                    server.services.fs.getAncestorChain(path),
            },
            mode,
        );
    const canRead = (actor: Actor, path: string) => check(actor, path, 'read');
    const canWrite = (actor: Actor, path: string) =>
        check(actor, path, 'write');

    const share = (actor: Actor, input: Record<string, unknown>) =>
        runWithContext({ actor }, () =>
            server.services.share.share(actor, input as never),
        );

    const dirAt = async (path: string) => {
        const entry = await server.stores.fsEntry.getEntryByPath(path, {
            skipCache: true,
        });
        if (!entry) throw new Error(`missing directory: ${path}`);
        return entry;
    };

    /** The move a GUI delete performs: into the owner's own Trash. */
    const move = (
        owner: { user: { id: number }; actor: Actor },
        source: FSEntry,
        destinationParent: FSEntry,
    ) =>
        runWithContext({ actor: owner.actor }, () =>
            server.services.fs.move(owner.user.id, {
                source,
                destinationParent,
            }),
        );

    it('withdraws every share on a folder the owner deletes', async () => {
        const owner = await makeUser();
        const recipient = await makeUser();
        const second = await makeUser();
        const { dir, file } = await makeDirWithFile(owner.user);

        await share(owner.actor, {
            uid: dir.uuid,
            recipient: { username: recipient.user.username },
            mode: 'write',
        });
        await share(owner.actor, {
            uid: file.uuid,
            recipient: { username: second.user.username },
            mode: 'read',
        });
        expect(await canWrite(recipient.actor, file.path)).toBe(true);
        expect(await canRead(second.actor, file.path)).toBe(true);

        const trash = await dirAt(`/${owner.user.username}/Trash`);
        const moved = await move(owner, dir, trash);

        expect(await canRead(recipient.actor, moved.path)).toBe(false);
        expect(
            await canWrite(recipient.actor, `${moved.path}/${file.name}`),
        ).toBe(false);
        expect(await canRead(second.actor, `${moved.path}/${file.name}`)).toBe(
            false,
        );
        expect(
            await server.services.share.listSharesOf(owner.actor, {
                uid: dir.uuid,
            }),
        ).toEqual([]);
        expect(await server.stores.share.listByFsentry(dir.id)).toEqual([]);
        expect(await server.stores.share.listByFsentry(file.id)).toEqual([]);
    });

    it('drops a link share and an unclaimed invite inside it', async () => {
        const owner = await makeUser();
        const { dir, file } = await makeDirWithFile(owner.user);
        const email = `pending-${Math.random().toString(36).slice(2, 9)}@test.local`;

        await server.stores.share.upsertAnyone({
            issuerUserId: owner.user.id,
            fsentryId: dir.id,
            mode: 'read',
        });
        await share(owner.actor, {
            uid: file.uuid,
            recipient: { email },
            mode: 'read',
        });
        expect(await server.stores.share.getAnyone(dir.id)).not.toBeNull();
        expect(
            await server.stores.share.listPendingOnFsentry(file.id),
        ).toHaveLength(1);

        const trash = await dirAt(`/${owner.user.username}/Trash`);
        await move(owner, dir, trash);

        expect(await server.stores.share.getAnyone(dir.id)).toBeNull();
        expect(await server.stores.share.listPendingOnFsentry(file.id)).toEqual(
            [],
        );
    });

    it('reads no grants or shares from the primary for an owner with nothing shared', async () => {
        const owner = await makeUser();
        const { dir } = await makeDirWithFile(owner.user);
        const trash = await dirAt(`/${owner.user.username}/Trash`);

        const pread = vi.spyOn(server.clients.db, 'pread');
        try {
            await move(owner, dir, trash);
            const retireReads = pread.mock.calls
                .map(([sql]) => String(sql))
                .filter((sql) =>
                    /`user_to_user_permissions`|`user_to_group_permissions`|FROM `share`/u.test(
                        sql,
                    ),
                );
            expect(retireReads).toEqual([]);
        } finally {
            pread.mockRestore();
        }
    });

    it('withdraws a share made just now that the replica has not seen', async () => {
        const owner = await makeUser();
        const recipient = await makeUser();
        const { dir, file } = await makeDirWithFile(owner.user);
        await share(owner.actor, {
            uid: dir.uuid,
            recipient: { username: recipient.user.username },
            mode: 'read',
        });
        expect(await canRead(recipient.actor, file.path)).toBe(true);
        const trash = await dirAt(`/${owner.user.username}/Trash`);

        // The replica has neither the grant nor the share row yet.
        const db = server.clients.db;
        const primaryRead = db.read.bind(db);
        const pread = vi.spyOn(db, 'pread').mockImplementation(primaryRead);
        const read = vi
            .spyOn(db, 'read')
            .mockImplementation(async (sql, params) =>
                /`user_to_user_permissions`|FROM `share`/u.test(String(sql))
                    ? []
                    : primaryRead(sql, params),
            );
        let moved;
        try {
            moved = await move(owner, dir, trash);
        } finally {
            read.mockRestore();
            pread.mockRestore();
        }

        expect(
            await canRead(recipient.actor, `${moved.path}/${file.name}`),
        ).toBe(false);
        expect(
            await server.stores.share.listAllByFsentrySubtree(dir.id),
        ).toEqual([]);
    });

    it('withdraws a share another node made that the replica has not seen', async () => {
        const owner = await makeUser();
        const recipient = await makeUser();
        const file = await makeFile(owner.user);
        // As another node writes a share: the grant and its row, but no mark
        // on this node that the owner shared just now.
        await runWithContext({ actor: owner.actor }, () =>
            server.services.permission.grantUserUserPermission(
                owner.actor,
                recipient.user.username,
                `fs:${file.uuid}:read`,
            ),
        );
        await server.stores.share.upsertActive({
            issuerUserId: owner.user.id,
            holderUserId: recipient.user.id,
            fsentryId: file.id,
            mode: 'read',
        });
        const trash = await dirAt(`/${owner.user.username}/Trash`);

        const replica = await lagReadReplica(
            server,
            /FROM `user_to_user_permissions`/u,
        );
        let moved;
        try {
            moved = await move(owner, file, trash);
        } finally {
            replica.catchUp();
        }

        expect(await canRead(recipient.actor, moved.path)).toBe(false);
        expect(
            await server.clients.db.pread(
                'SELECT `permission` FROM `user_to_user_permissions` WHERE `holder_user_id` = ?',
                [recipient.user.id],
            ),
        ).toEqual([]);
        expect(await server.stores.share.listByFsentry(file.id)).toEqual([]);
    });

    /**
     * Shares `file` as another node does: the grant and its row, but no mark on
     * this node that the owner shared just now.
     */
    const shareFromAnotherNode = async (
        owner: { user: { id: number }; actor: Actor },
        recipient: { user: { id: number; username: string } },
        file: FSEntry,
    ) => {
        await runWithContext({ actor: owner.actor }, () =>
            server.services.permission.grantUserUserPermission(
                owner.actor,
                recipient.user.username,
                `fs:${file.uuid}:read`,
            ),
        );
        await server.stores.share.upsertActive({
            issuerUserId: owner.user.id,
            holderUserId: recipient.user.id,
            fsentryId: file.id,
            mode: 'read',
        });
    };

    it('withdraws both shares when the replica has seen only one of them', async () => {
        const owner = await makeUser();
        const seen = await makeUser();
        const unseen = await makeUser();
        const file = await makeFile(owner.user);
        await shareFromAnotherNode(owner, seen, file);
        const trash = await dirAt(`/${owner.user.username}/Trash`);

        const replica = await lagReadReplica(
            server,
            /FROM `user_to_user_permissions`/u,
            { mode: 'frozen' },
        );
        let moved;
        try {
            await shareFromAnotherNode(owner, unseen, file);
            moved = await move(owner, file, trash);
        } finally {
            replica.catchUp();
        }

        for (const recipient of [seen, unseen]) {
            expect(await canRead(recipient.actor, moved.path)).toBe(false);
        }
        expect(
            await server.clients.db.pread(
                'SELECT `permission` FROM `user_to_user_permissions` WHERE `holder_user_id` IN (?, ?)',
                [seen.user.id, unseen.user.id],
            ),
        ).toEqual([]);

        const home = await dirAt(`/${owner.user.username}`);
        const restored = await move(owner, moved, home);
        for (const recipient of [seen, unseen]) {
            expect(await canRead(recipient.actor, restored.path)).toBe(false);
        }
    });

    it('removes both grant rows on a permanent delete when the replica has seen only one of them', async () => {
        const owner = await makeUser();
        const seen = await makeUser();
        const unseen = await makeUser();
        const file = await makeFile(owner.user);
        await shareFromAnotherNode(owner, seen, file);

        const replica = await lagReadReplica(
            server,
            /FROM `user_to_user_permissions`/u,
            { mode: 'frozen' },
        );
        try {
            await shareFromAnotherNode(owner, unseen, file);
            await server.clients.event.emitAndWait(
                'fs.remove.node',
                { node: file },
                {},
            );
        } finally {
            replica.catchUp();
        }

        expect(
            await server.clients.db.pread(
                'SELECT `permission` FROM `user_to_user_permissions` WHERE `permission` LIKE ?',
                [`fs:${file.uuid}:%`],
            ),
        ).toEqual([]);
    });

    it("does not honour a lagging replica's copy of a link the delete removed", async () => {
        const owner = await makeUser();
        const stranger = await makeUser();
        const { dir, file } = await makeDirWithFile(owner.user);
        // The owner's plan covers link sharing.
        const plan = vi
            .spyOn(server.services.metering, 'getActorSubscription')
            .mockResolvedValue({ id: 'business' } as never);
        await server.stores.share.upsertAnyone({
            issuerUserId: owner.user.id,
            fsentryId: dir.id,
            mode: 'read',
        });
        expect(await canRead(stranger.actor, file.path)).toBe(true);

        const trash = await dirAt(`/${owner.user.username}/Trash`);
        const moved = await move(owner, dir, trash);

        // The replica still has the link row the primary just deleted.
        const db = server.clients.db;
        const primaryRead = db.read.bind(db);
        const pread = vi.spyOn(db, 'pread').mockImplementation(primaryRead);
        const read = vi
            .spyOn(db, 'read')
            .mockImplementation(async (sql, params) =>
                String(sql).includes('`share`.`anyone` = 1')
                    ? [
                          {
                              mode: 'read',
                              entry_uuid: dir.uuid,
                              owner_user_id: owner.user.id,
                          },
                      ]
                    : primaryRead(sql, params),
            );
        try {
            expect(
                await canRead(stranger.actor, `${moved.path}/${file.name}`),
            ).toBe(false);
        } finally {
            read.mockRestore();
            pread.mockRestore();
            plan.mockRestore();
        }
    });

    it("drops a team member's cached access when the replica lacks them", async () => {
        const owner = await makeUser();
        const member = await makeUser();
        const file = await makeFile(owner.user);
        const groupUid = uuidv4();
        await server.clients.db.write(
            'INSERT INTO `group` (`uid`, `owner_user_id`, `kind`, `name`, ' +
                '`extra`, `metadata`) VALUES (?, ?, ?, ?, ?, ?)',
            [groupUid, owner.user.id, 'team', 'Team', '{}', '{}'],
        );
        const [group] = (await server.clients.db.read(
            'SELECT id FROM `group` WHERE uid = ?',
            [groupUid],
        )) as { id: number }[];
        await server.clients.db.write(
            'INSERT INTO `jct_user_group` (`user_id`, `group_id`) VALUES (?, ?)',
            [member.user.id, group.id],
        );
        await server.stores.permission.upsertUserGroupPerm(
            Number(group.id),
            owner.user.id,
            `fs:${file.uuid}:read`,
            {},
        );

        // The replica has not seen the member join yet.
        const db = server.clients.db;
        const primaryRead = db.read.bind(db);
        const pread = vi.spyOn(db, 'pread').mockImplementation(primaryRead);
        const read = vi
            .spyOn(db, 'read')
            .mockImplementation(async (sql, params) =>
                String(sql).includes('jct_user_group')
                    ? []
                    : primaryRead(sql, params),
            );
        const bump = vi.spyOn(server.stores.permission, 'bumpCacheGenerations');
        try {
            await server.services.share.onEntryDeleted(file.uuid);
            expect(bump.mock.calls.flat(2)).toContain(
                `user:${member.user.uuid}`,
            );
        } finally {
            bump.mockRestore();
            read.mockRestore();
            pread.mockRestore();
        }
    });

    it("does not answer whether a name is already in the owner's Trash", async () => {
        const owner = await makeUser();
        const recipient = await makeUser();
        const trash = await dirAt(`/${owner.user.username}/Trash`);
        const { dir, file } = await makeDirWithFile(owner.user);

        // Write on the folder is what lets the recipient trash what is in it.
        await share(owner.actor, {
            uid: dir.uuid,
            recipient: { username: recipient.user.username },
            mode: 'write',
        });

        // Already in the owner's Trash under that name, and unlistable.
        await server.clients.db.write(
            'INSERT INTO `fsentries` (`uuid`, `name`, `path`, `user_id`, `is_dir`, `modified`, `parent_id`, `parent_uid`) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [
                uuidv4(),
                file.name,
                `${trash.path}/${file.name}`,
                owner.user.id,
                0,
                Math.floor(Date.now() / 1000),
                trash.id,
                trash.uuid,
            ],
        );

        const moved = await runWithContext({ actor: recipient.actor }, () =>
            server.services.fs.move(recipient.user.id, {
                source: file,
                destinationParent: trash,
            }),
        );
        expect(moved.path.startsWith(`${trash.path}/`)).toBe(true);

        // A move with no collision must look the same, or the name answers.
        const { file: second } = await makeDirWithFile(owner.user);
        await share(owner.actor, {
            uid: (await dirAt(pathDirname(second.path))).uuid,
            recipient: { username: recipient.user.username },
            mode: 'write',
        });
        const clean = await runWithContext({ actor: recipient.actor }, () =>
            server.services.fs.move(recipient.user.id, {
                source: second,
                destinationParent: trash,
            }),
        );
        const shape = (n: string, orig: string) =>
            n
                .replace(orig.replace(/\.txt$/u, ''), '<stem>')
                .replace(/\([0-9a-f]{8}\)/u, '(<uid>)');
        expect(shape(moved.name, file.name)).toBe(
            shape(clean.name, second.name),
        );
    });

    it('does not hand access back when the item leaves Trash', async () => {
        const owner = await makeUser();
        const recipient = await makeUser();
        const { dir, file } = await makeDirWithFile(owner.user);

        await share(owner.actor, {
            uid: dir.uuid,
            recipient: { username: recipient.user.username },
            mode: 'write',
        });

        const trash = await dirAt(`/${owner.user.username}/Trash`);
        const trashed = await move(owner, dir, trash);
        const home = await dirAt(`/${owner.user.username}`);
        const restored = await move(owner, trashed, home);

        expect(await canRead(recipient.actor, restored.path)).toBe(false);
        expect(
            await canWrite(recipient.actor, `${restored.path}/${file.name}`),
        ).toBe(false);
        expect(
            await server.services.share.listSharesOf(owner.actor, {
                uid: dir.uuid,
            }),
        ).toEqual([]);
    });

    it('leaves the shares alone on an ordinary move', async () => {
        const owner = await makeUser();
        const recipient = await makeUser();
        const { dir, file } = await makeDirWithFile(owner.user);

        await share(owner.actor, {
            uid: dir.uuid,
            recipient: { username: recipient.user.username },
            mode: 'write',
        });

        const documents = await dirAt(`/${owner.user.username}/Documents`);
        const moved = await move(owner, dir, documents);

        expect(await canWrite(recipient.actor, moved.path)).toBe(true);
        expect(
            await canWrite(recipient.actor, `${moved.path}/${file.name}`),
        ).toBe(true);
        expect(await server.stores.share.listByFsentry(dir.id)).toHaveLength(1);
    });
});
