/**
 * Copyright (C) 2024-present Puter Technologies Inc.
 *
 * This file is part of Puter.
 *
 * Puter is free software: you can redistribute it and/or modify it under the
 * terms of the GNU Affero General Public License as published by the Free
 * Software Foundation, either version 3 of the License, or (at your option) any
 * later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
 * FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License for more
 * details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see
 * [https://www.gnu.org/licenses/](https://www.gnu.org/licenses/).
 */

import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import clusterKeySlot from 'cluster-key-slot';
import { lagReadReplica, setupTestServer } from '../../testUtil.ts';
import { decodeCursor } from '../../util/pagination.ts';
import { ShareStore } from './ShareStore.js';

describe('ShareStore', () => {
    let server;
    let store;
    let issuer;
    let otherIssuer;

    const makeUser = async () => {
        const username = `share-${Math.random().toString(36).slice(2, 10)}`;
        return server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
        });
    };

    beforeAll(async () => {
        server = await setupTestServer();
        store = server.stores.share;
        issuer = await makeUser();
        otherIssuer = await makeUser();
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    // -- create -------------------------------------------------------

    it('creates a share with a generated uid and returns the stored row', async () => {
        const created = await store.create({
            issuerUserId: issuer.id,
            recipientEmail: 'invitee@test.local',
            data: { permissions: ['fs:/foo:read'] },
        });

        expect(created.uid).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
        );
        expect(created.issuer_user_id).toBe(issuer.id);
        expect(created.recipient_email).toBe('invitee@test.local');
        expect(created.data).toEqual({ permissions: ['fs:/foo:read'] });
        expect(created.created_at).toBeDefined();
    });

    it('gives each share a distinct uid', async () => {
        const a = await store.create({
            issuerUserId: issuer.id,
            recipientEmail: 'dup@test.local',
            data: {},
        });
        const b = await store.create({
            issuerUserId: issuer.id,
            recipientEmail: 'dup@test.local',
            data: {},
        });
        expect(a.uid).not.toBe(b.uid);
    });

    it('stores a pre-serialized JSON string as-is and parses it back on read', async () => {
        const created = await store.create({
            issuerUserId: issuer.id,
            recipientEmail: 'raw@test.local',
            data: JSON.stringify({ a: 1 }),
        });
        expect(created.data).toEqual({ a: 1 });
    });

    it('defaults missing data to an empty object', async () => {
        const created = await store.create({
            issuerUserId: issuer.id,
            recipientEmail: 'nodata@test.local',
        });
        expect(created.data).toEqual({});
    });

    it('leaves a non-JSON string payload as a string rather than throwing', async () => {
        const created = await store.create({
            issuerUserId: issuer.id,
            recipientEmail: 'plain@test.local',
            data: 'not-json',
        });
        expect(created.data).toBe('not-json');
    });

    it('rejects a create with no issuer or no recipient', async () => {
        await expect(
            store.create({ recipientEmail: 'x@test.local' }),
        ).rejects.toThrow('issuerUserId and recipientEmail are required');
        await expect(store.create({ issuerUserId: issuer.id })).rejects.toThrow(
            'issuerUserId and recipientEmail are required',
        );
        await expect(
            store.create({ issuerUserId: issuer.id, recipientEmail: '' }),
        ).rejects.toThrow('issuerUserId and recipientEmail are required');
    });

    // -- reads --------------------------------------------------------

    it('returns null for an unknown uid instead of throwing', async () => {
        expect(await store.getByUid('no-such-share')).toBeNull();
    });

    // -- deletes ------------------------------------------------------

    it('deletes a single share by uid and reports whether a row was removed', async () => {
        const created = await store.create({
            issuerUserId: issuer.id,
            recipientEmail: 'del@test.local',
            data: {},
        });

        expect(await store.deleteByUid(created.uid)).toBe(true);
        expect(await store.getByUid(created.uid)).toBeNull();
        // Second delete finds nothing.
        expect(await store.deleteByUid(created.uid)).toBe(false);
    });

    // -- active shares (the index) -------------------------------------

    describe('active shares', () => {
        let holder;

        const makeEntry = async (owner) => {
            const uuid = uuidv4();
            await server.clients.db.write(
                'INSERT INTO `fsentries` (`uuid`, `name`, `path`, `user_id`, `is_dir`, `modified`) VALUES (?, ?, ?, ?, FALSE, ?)',
                [
                    uuid,
                    `f-${uuid.slice(0, 8)}`,
                    `/x/${uuid}`,
                    owner.id,
                    Math.floor(Date.now() / 1000),
                ],
            );
            const rows = await server.clients.db.read(
                'SELECT `id` FROM `fsentries` WHERE `uuid` = ?',
                [uuid],
            );
            return { id: Number(rows[0].id), uuid };
        };

        beforeAll(async () => {
            holder = await makeUser();
        });

        it('says an owner with nothing shared has no shares', async () => {
            const owner = await makeUser();
            await makeEntry(owner);
            // An invite row that names no node is not a share of an entry.
            await store.create({
                issuerUserId: owner.id,
                recipientEmail: `${owner.username}-invite@test.local`,
            });
            await expect(store.ownerHasShares(owner.id)).resolves.toBe(false);
        });

        it('answers with one indexed read', async () => {
            const owner = await makeUser();
            const entry = await makeEntry(owner);
            await store.upsertActive({
                issuerUserId: owner.id,
                holderUserId: holder.id,
                fsentryId: entry.id,
                mode: 'read',
            });

            const read = vi.spyOn(server.clients.db, 'read');
            const pread = vi.spyOn(server.clients.db, 'pread');
            try {
                await expect(store.ownerHasShares(owner.id)).resolves.toBe(
                    true,
                );
                const sql = [...read.mock.calls, ...pread.mock.calls].map(
                    ([query]) => String(query),
                );
                expect(sql).toHaveLength(1);
                expect(sql.some((q) => q.includes('JOIN `fsentries`'))).toBe(
                    false,
                );
            } finally {
                read.mockRestore();
                pread.mockRestore();
            }
        });

        it('finds a subtree share even when the descendant has no path yet', async () => {
            const now = Math.floor(Date.now() / 1000);
            const dirUuid = uuidv4();
            await server.clients.db.write(
                'INSERT INTO `fsentries` (`uuid`, `name`, `path`, `user_id`, `is_dir`, `modified`) VALUES (?, ?, ?, ?, 1, ?)',
                [
                    dirUuid,
                    `d-${dirUuid.slice(0, 8)}`,
                    `/x/${dirUuid}`,
                    issuer.id,
                    now,
                ],
            );
            const dirRows = await server.clients.db.read(
                'SELECT `id` FROM `fsentries` WHERE `uuid` = ?',
                [dirUuid],
            );
            const dirId = Number(dirRows[0].id);

            const childUuid = uuidv4();
            await server.clients.db.write(
                'INSERT INTO `fsentries` (`uuid`, `name`, `path`, `user_id`, `is_dir`, `modified`, `parent_id`, `parent_uid`) VALUES (?, ?, NULL, ?, 0, ?, ?, ?)',
                [
                    childUuid,
                    `f-${childUuid.slice(0, 8)}`,
                    issuer.id,
                    now,
                    dirId,
                    dirUuid,
                ],
            );
            const childRows = await server.clients.db.read(
                'SELECT `id` FROM `fsentries` WHERE `uuid` = ?',
                [childUuid],
            );
            const childId = Number(childRows[0].id);

            await store.upsertActive({
                issuerUserId: issuer.id,
                holderUserId: holder.id,
                fsentryId: childId,
                mode: 'read',
            });

            const rows = await store.listByFsentrySubtree(dirId);
            expect(rows.some((r) => Number(r.fsentry_id) === childId)).toBe(
                true,
            );
        });

        it('records an active share and lists it for the holder', async () => {
            const entry = await makeEntry(issuer);
            const created = await store.upsertActive({
                issuerUserId: issuer.id,
                holderUserId: holder.id,
                fsentryId: entry.id,
                mode: 'read',
            });

            expect(created.holder_user_id).toBe(holder.id);
            expect(created.fsentry_id).toBe(entry.id);
            expect(created.mode).toBe('read');
            expect(created.applied_at).toBeTruthy();

            const page = await store.listByHolder(holder.id);
            expect(page.items.map((r) => r.uid)).toContain(created.uid);
        });

        it('sends only lookups naming the withdrawn node to the primary', async () => {
            const withdrawn = await makeEntry(issuer);
            const other = await makeEntry(issuer);
            for (const entry of [withdrawn, other]) {
                await store.upsertAnyone({
                    issuerUserId: issuer.id,
                    fsentryId: entry.id,
                    mode: 'read',
                });
            }
            await store.deleteAnyone(withdrawn.id, withdrawn.uuid);

            const pread = vi.spyOn(server.clients.db, 'pread');
            try {
                await store.getAnyone(other.id);
                await store.listAnyoneOnFsentries([other.id]);
                await store.listAnyoneReaching([other.uuid]);
                expect(pread).not.toHaveBeenCalled();

                // Every lookup the withdrawn row could appear in, by id or by
                // uuid, alone or among ancestors.
                await store.getAnyone(withdrawn.id);
                await store.listAnyoneOnFsentries([other.id, withdrawn.id]);
                expect(
                    await store.listAnyoneReaching([
                        other.uuid,
                        withdrawn.uuid,
                    ]),
                ).toHaveLength(1);
                expect(pread).toHaveBeenCalledTimes(3);
            } finally {
                pread.mockRestore();
            }

            const ttl = await server.clients.redis.ttl(
                ShareStore.revokedLinkKey('uuid', withdrawn.uuid),
            );
            expect(ttl).toBeGreaterThan(25);
        });

        it('records and re-modes a link only while the issuer owns the node', async () => {
            const entry = await makeEntry(issuer);
            const link = (issuerUserId, mode) =>
                store.upsertAnyone({ issuerUserId, fsentryId: entry.id, mode });
            expect(await link(holder.id, 'read')).toBeNull();
            expect(await store.getAnyone(entry.id)).toBeNull();

            const row = await link(issuer.id, 'read');
            expect(row).toMatchObject({
                mode: 'read',
                issuer_user_id: issuer.id,
                entry_owner_user_id: issuer.id,
            });
            expect(await link(holder.id, 'write')).toBeNull();
            expect(await link(issuer.id, 'write')).toMatchObject({
                uid: row.uid,
                mode: 'write',
            });
            // The same mode again changes nothing, and is still a success.
            expect(await link(issuer.id, 'write')).toMatchObject({
                uid: row.uid,
            });
        });

        describe('links that need no account', () => {
            const noAccount = (nonce, over = {}) => ({
                nonce,
                expiresAt: null,
                replace: false,
                ...over,
            });
            const link = (entry, over = {}) =>
                store.upsertAnyone({
                    issuerUserId: issuer.id,
                    fsentryId: entry.id,
                    mode: 'read',
                    ...over,
                });

            it('keeps a nonce until it is replaced, and clears it with the kind', async () => {
                const entry = await makeEntry(issuer);
                const expiresAt = Date.now() + 60_000;
                const made = await link(entry, {
                    noAccount: noAccount('one', { expiresAt }),
                });
                expect(made).toMatchObject({
                    link_nonce: 'one',
                    expires_at: expiresAt,
                });
                expect(
                    await link(entry, { noAccount: noAccount('two') }),
                ).toMatchObject({
                    uid: made.uid,
                    link_nonce: 'one',
                    expires_at: null,
                });
                expect(
                    await link(entry, {
                        noAccount: noAccount('three', { replace: true }),
                    }),
                ).toMatchObject({ uid: made.uid, link_nonce: 'three' });
                await link(entry, {
                    noAccount: noAccount('four', { expiresAt }),
                });
                expect(await link(entry)).toMatchObject({
                    uid: made.uid,
                    link_nonce: null,
                    expires_at: null,
                });
            });

            it('keeps the expiry there when the write names none', async () => {
                const entry = await makeEntry(issuer);
                const expiresAt = Date.now() + 60_000;
                const ask = { nonce: 'one', replace: false };
                expect(await link(entry, { noAccount: ask })).toMatchObject({
                    expires_at: null,
                });
                await link(entry, { noAccount: { ...ask, expiresAt } });
                for (const replace of [false, true]) {
                    expect(
                        await link(entry, { noAccount: { ...ask, replace } }),
                    ).toMatchObject({ expires_at: expiresAt });
                }
            });

            it('starts an ended link over once, whoever writes next', async () => {
                const entry = await makeEntry(issuer);
                const over = { expiresAt: Date.now() - 1 };
                await link(entry, { noAccount: noAccount('one', over) });
                const ask = { nonce: 'two', replace: false };
                expect(await link(entry, { noAccount: ask })).toMatchObject({
                    link_nonce: 'two',
                    expires_at: null,
                });
                await link(entry, { noAccount: noAccount('two', over) });
                const expiresAt = Date.now() + 60_000;
                await link(entry, {
                    noAccount: { ...ask, nonce: 'three', expiresAt },
                });
                expect(
                    await link(entry, { noAccount: { ...ask, nonce: 'four' } }),
                ).toMatchObject({ link_nonce: 'three', expires_at: expiresAt });
            });

            it('is read by its uid, with the item, and by nothing the ACL asks', async () => {
                const entry = await makeEntry(issuer);
                const { uid } = await link(entry);
                expect(await store.getNoAccountLink(uid)).toBeNull();
                expect(
                    await store.listAnyoneReaching([entry.uuid]),
                ).toHaveLength(1);

                await link(entry, { noAccount: noAccount('one') });
                expect(await store.getNoAccountLink(uid)).toMatchObject({
                    uid,
                    link_nonce: 'one',
                    entry_uuid: entry.uuid,
                    issuer_user_id: issuer.id,
                });
                expect(await store.listAnyoneReaching([entry.uuid])).toEqual(
                    [],
                );
            });

            it('takes signed-in access away at once, whatever a replica still holds', async ({
                skip,
            }) => {
                // A frozen replica is a copy of the SQLite file.
                skip(
                    process.env.PUTER_TEST_DB_ENGINE?.toLowerCase() ===
                        'postgres',
                );
                const entry = await makeEntry(issuer);
                const prior = await link(entry);
                const replica = await lagReadReplica(server, /share/u, {
                    mode: 'frozen',
                });
                try {
                    await link(entry, { noAccount: noAccount('one'), prior });
                    expect(
                        await store.listAnyoneReaching([entry.uuid]),
                    ).toEqual([]);
                } finally {
                    replica.catchUp();
                }
            });

            it('tells peers when a change ends or re-times a link, and only then', async () => {
                const entry = await makeEntry(issuer);
                const told = vi.fn();
                const { event } = server.clients;
                event.on('outer.share.linksRevoked', told);
                try {
                    let prior = await link(entry, {
                        noAccount: noAccount('one'),
                        prior: null,
                    });
                    prior = await link(entry, {
                        noAccount: noAccount('two'),
                        prior,
                    });
                    expect(told).not.toHaveBeenCalled();
                    for (const change of [
                        { expiresAt: Date.now() + 60_000 },
                        { replace: true },
                        null,
                    ]) {
                        told.mockClear();
                        prior = await link(entry, {
                            noAccount: change && noAccount('three', change),
                            prior,
                        });
                        expect(told).toHaveBeenCalledTimes(1);
                        expect(told.mock.calls[0][1]).toEqual({
                            fsentryIds: [entry.id],
                            uuids: [entry.uuid],
                        });
                    }
                } finally {
                    event.off('outer.share.linksRevoked', told);
                }
            });

            it('drops only the kind asked for', async () => {
                const entry = await makeEntry(issuer);
                const drop = (requireAccount) =>
                    store.deleteAnyone(entry.id, entry.uuid, {
                        requireAccount,
                    });
                await link(entry);
                expect(await drop(false)).toBe(false);
                expect(await drop(true)).toBe(true);
                await link(entry, { noAccount: noAccount('one') });
                expect(await drop(true)).toBe(false);
                expect(await drop(false)).toBe(true);
            });
        });

        it('marks the uuid too when the caller passes only the row id', async () => {
            const entry = await makeEntry(issuer);
            await store.upsertAnyone({
                issuerUserId: issuer.id,
                fsentryId: entry.id,
                mode: 'read',
            });
            await store.deleteAnyone(entry.id);
            expect(
                await server.clients.redis.get(
                    ShareStore.revokedLinkKey('uuid', entry.uuid),
                ),
            ).toBe('1');
        });

        it('keeps every revoke marker in one cluster slot', () => {
            const keys = [
                ShareStore.revokedLinkKey('id', 1),
                ShareStore.revokedLinkKey('id', 987654),
                ShareStore.revokedLinkKey('uuid', uuidv4()),
                ShareStore.revokedLinkKey('uuid', uuidv4()),
            ];
            expect(new Set(keys.map((key) => clusterKeySlot(key))).size).toBe(
                1,
            );
        });

        it('does not read back a link removed with its node from a lagging replica', async () => {
            const entry = await makeEntry(issuer);
            const stale = await store.upsertAnyone({
                issuerUserId: issuer.id,
                fsentryId: entry.id,
                mode: 'read',
            });
            await store.deleteByFsentryIds([entry.id]);

            // The replica still has the link the primary just deleted.
            const db = server.clients.db;
            const primaryRead = db.read.bind(db);
            const pread = vi.spyOn(db, 'pread').mockImplementation(primaryRead);
            const read = vi
                .spyOn(db, 'read')
                .mockImplementation(async (q, p) =>
                    /FROM `share`/u.test(q)
                        ? [
                              {
                                  ...stale,
                                  data: '{}',
                                  entry_uuid: entry.uuid,
                                  owner_user_id: issuer.id,
                              },
                          ]
                        : primaryRead(q, p),
                );
            try {
                expect(await store.getAnyone(entry.id)).toBeNull();
                expect(await store.listAnyoneOnFsentries([entry.id])).toEqual(
                    [],
                );
                expect(await store.listAnyoneReaching([entry.uuid])).toEqual(
                    [],
                );
            } finally {
                read.mockRestore();
                pread.mockRestore();
            }
        });

        it('tells peer regions when a link is removed', async () => {
            const entry = await makeEntry(issuer);
            await store.upsertAnyone({
                issuerUserId: issuer.id,
                fsentryId: entry.id,
                mode: 'read',
            });
            const emit = vi.spyOn(server.clients.event, 'emit');
            try {
                await store.deleteByFsentryIds([entry.id]);
                expect(emit).toHaveBeenCalledWith(
                    'outer.share.linksRevoked',
                    { fsentryIds: [entry.id], uuids: [entry.uuid] },
                    {},
                );
            } finally {
                emit.mockRestore();
            }
        });

        it('applies a link removal broadcast by a peer region', async () => {
            const fsentryId = 900000 + Math.floor(Math.random() * 99999);
            const uuid = uuidv4();
            server.clients.event.emit(
                'outer.share.linksRevoked',
                { fsentryIds: [fsentryId], uuids: [uuid] },
                { from_outside: true },
            );
            await vi.waitFor(async () => {
                expect(
                    await server.clients.redis.get(
                        ShareStore.revokedLinkKey('uuid', uuid),
                    ),
                ).toBe('1');
            });
            expect(
                await server.clients.redis.ttl(
                    ShareStore.revokedLinkKey('id', fsentryId),
                ),
            ).toBeGreaterThan(25);
        });

        it('still tells peer regions when the local marker cannot be set', async () => {
            const entry = await makeEntry(issuer);
            await store.upsertAnyone({
                issuerUserId: issuer.id,
                fsentryId: entry.id,
                mode: 'read',
            });
            const pipeline = vi
                .spyOn(server.clients.redis, 'pipeline')
                .mockImplementation(() => {
                    throw new Error('redis unavailable');
                });
            const emit = vi.spyOn(server.clients.event, 'emit');
            try {
                await store.deleteByFsentryIds([entry.id], [entry.uuid]);
                expect(emit).toHaveBeenCalledWith(
                    'outer.share.linksRevoked',
                    { fsentryIds: [entry.id], uuids: [entry.uuid] },
                    {},
                );
            } finally {
                emit.mockRestore();
                pipeline.mockRestore();
            }
        });

        it('neither marks nor tells peers when nothing was removed', async () => {
            const entry = await makeEntry(issuer);
            const emit = vi.spyOn(server.clients.event, 'emit');
            try {
                expect(await store.deleteByFsentryIds([entry.id])).toBe(0);
                expect(emit).not.toHaveBeenCalledWith(
                    'outer.share.linksRevoked',
                    expect.anything(),
                    expect.anything(),
                );
            } finally {
                emit.mockRestore();
            }
            expect(
                await server.clients.redis.get(
                    ShareStore.revokedLinkKey('uuid', entry.uuid),
                ),
            ).toBeNull();
        });

        it("ignores its own region's event and malformed payloads", async () => {
            const local = uuidv4();
            const sentinel = uuidv4();
            const bogus = 900000 + Math.floor(Math.random() * 99999);
            const emit = (data, meta) =>
                server.clients.event.emit(
                    'outer.share.linksRevoked',
                    data,
                    meta,
                );
            emit({ fsentryIds: [], uuids: [local] }, {});
            for (const data of [
                null,
                { fsentryIds: 'x', uuids: 'y' },
                {
                    fsentryIds: [String(bogus), bogus + 0.5, null],
                    uuids: [bogus, '', null],
                },
            ]) {
                emit(data, { from_outside: true });
            }
            // Handled in order, so once this lands the ones above have too.
            emit({ fsentryIds: [], uuids: [sentinel] }, { from_outside: true });
            await vi.waitFor(async () => {
                expect(
                    await server.clients.redis.get(
                        ShareStore.revokedLinkKey('uuid', sentinel),
                    ),
                ).toBe('1');
            });

            for (const key of [
                ShareStore.revokedLinkKey('uuid', local),
                ShareStore.revokedLinkKey('uuid', String(bogus)),
                ShareStore.revokedLinkKey('id', bogus),
                ShareStore.revokedLinkKey('id', bogus + 0.5),
            ]) {
                expect(await server.clients.redis.get(key)).toBeNull();
            }
        });

        it('reads a link past the replica once one has been withdrawn', async () => {
            const entry = await makeEntry(issuer);
            await store.upsertAnyone({
                issuerUserId: issuer.id,
                fsentryId: entry.id,
                mode: 'read',
            });

            const read = vi.spyOn(server.clients.db, 'read');
            const pread = vi.spyOn(server.clients.db, 'pread');
            try {
                // Nothing withdrawn: the ordinary read serves it.
                await store.getAnyone(entry.id);
                expect(read).toHaveBeenCalled();
                expect(pread).not.toHaveBeenCalled();

                read.mockClear();
                pread.mockClear();
                await store.deleteAnyone(entry.id);
                // Withdrawn just now, so the row is read where it is gone.
                expect(await store.getAnyone(entry.id)).toBeNull();
                expect(pread).toHaveBeenCalled();
            } finally {
                read.mockRestore();
                pread.mockRestore();
            }
        });

        describe('links an app made', () => {
            const NONCE = { nonce: 'n1', replace: true };
            const link = (entry, issuerAppUid, more = {}) =>
                store.upsertAnyone({
                    issuerUserId: issuer.id,
                    fsentryId: entry.id,
                    mode: 'read',
                    issuerAppUid,
                    ...more,
                });
            const appOf = async (entry) =>
                (await store.getAnyone(entry.id))?.data?.issuedByApp ?? null;

            it('lets the app that made one change it, and no other app', async () => {
                const entry = await makeEntry(issuer);
                const made = await link(entry, 'app-one', {
                    noAccount: NONCE,
                    linkFolder: 'folder-one',
                });
                expect(await appOf(entry)).toBe('app-one');

                const expiresAt = Date.now() + 60_000;
                expect(
                    await link(entry, 'app-one', {
                        noAccount: { nonce: 'n2', replace: true, expiresAt },
                        linkFolder: 'folder-two',
                    }),
                ).toMatchObject({
                    uid: made.uid,
                    link_nonce: 'n2',
                    expires_at: expiresAt,
                });

                // What comes back is the link as it stands.
                expect(
                    await link(entry, 'app-two', {
                        mode: 'write',
                        noAccount: { nonce: 'n3', replace: true },
                        linkFolder: 'folder-three',
                    }),
                ).toMatchObject({
                    uid: made.uid,
                    mode: 'read',
                    link_nonce: 'n2',
                    expires_at: expiresAt,
                    data: { issuedByApp: 'app-one', linkFolder: 'folder-two' },
                });
                expect(await link(entry, 'app-two')).toMatchObject({
                    link_nonce: 'n2',
                });
            });

            it("makes it the user's when the user shares again, and leaves theirs alone", async () => {
                const entry = await makeEntry(issuer);
                const made = await link(entry, 'app-one', { noAccount: NONCE });
                expect(
                    await link(entry, null, {
                        noAccount: { nonce: 'n2', replace: false },
                    }),
                ).toMatchObject({ uid: made.uid, link_nonce: 'n1', data: {} });

                expect(
                    await link(entry, 'app-one', {
                        noAccount: { nonce: 'n3', replace: true },
                    }),
                ).toMatchObject({ uid: made.uid, link_nonce: 'n1', data: {} });
                expect(await appOf(entry)).toBeNull();
            });

            it('reads an app written under the older key, or none from text that is not JSON', async () => {
                const entry = await makeEntry(issuer);
                await link(entry, 'app-one');
                const setData = (data) =>
                    server.clients.db.write(
                        'UPDATE `share` SET `data` = ? WHERE `fsentry_id` = ?',
                        [data, entry.id],
                    );
                await setData(JSON.stringify({ issuerAppUid: 'app-old' }));
                expect(await store.listAnyoneReaching([entry.uuid])).toEqual([
                    expect.objectContaining({ appUid: 'app-old' }),
                ]);
                expect(
                    await link(entry, 'app-old', { mode: 'write' }),
                ).toMatchObject({ mode: 'write' });
                if (server.clients.db.engineName === 'sqlite') {
                    await setData('not json');
                    expect(await link(entry, 'app-old')).toMatchObject({
                        mode: 'write',
                    });
                }
            });

            it('deletes only one of that app, or one that has expired', async () => {
                const entry = await makeEntry(issuer);
                const now = Date.now();
                await link(entry, 'app-one', {
                    noAccount: { ...NONCE, expiresAt: now + 60_000 },
                });
                const remove = (opts) =>
                    store.deleteAnyone(entry.id, entry.uuid, opts);
                expect(await remove({ appUid: 'app-two' })).toBe(false);
                expect(await remove({ endedBy: now })).toBe(false);
                expect(await remove({ endedBy: now + 60_000 })).toBe(true);

                await link(entry, 'app-one');
                // Without an expiry, it never ends.
                expect(await remove({ endedBy: now + 1e12 })).toBe(false);
                expect(await remove({ appUid: 'app-one' })).toBe(true);

                await link(entry, null);
                expect(await remove({ appUid: 'app-one' })).toBe(false);
                expect(await remove({})).toBe(true);
            });

            it("sweeps an app's links for one user, except one that became the user's", async () => {
                const app = `app-${uuidv4()}`;
                const entries = [];
                for (let i = 0; i < 3; i++)
                    entries.push(await makeEntry(issuer));
                const [first, second, theirs] = entries;
                await link(first, app);
                await link(second, app, { noAccount: NONCE });
                await link(theirs, 'app-other');
                const elsewhere = await makeEntry(otherIssuer);
                await store.upsertAnyone({
                    issuerUserId: otherIssuer.id,
                    fsentryId: elsewhere.id,
                    mode: 'read',
                    issuerAppUid: app,
                });

                const rows = [];
                for await (const page of store.linksIssuedByApp(
                    issuer.id,
                    app,
                )) {
                    rows.push(...page);
                }
                expect(rows.map((row) => row.fsentry_id)).toEqual([
                    first.id,
                    second.id,
                ]);

                await link(second, null);
                await store.deleteLinks(rows, app);
                expect(await store.getAnyone(first.id)).toBeNull();
                expect(await store.getAnyone(second.id)).toMatchObject({
                    link_nonce: null,
                });
                expect(await store.getAnyone(theirs.id)).not.toBeNull();
                expect(await store.getAnyone(elsewhere.id)).not.toBeNull();
                await store.deleteLinks([], app);
            });

            it('tells whether an app has a link made under a folder', async () => {
                const app = `app-${uuidv4()}`;
                const entry = await makeEntry(issuer);
                const has = (appUid, folder, userId = issuer.id) =>
                    store.hasLinkMadeUnder(userId, appUid, folder);
                await link(entry, app, { linkFolder: 'folder-one' });
                expect(await has(app, 'folder-one')).toBe(true);
                expect(await has(app, 'folder-two')).toBe(false);
                expect(await has('app-other', 'folder-one')).toBe(false);
                expect(await has(app, 'folder-one', otherIssuer.id)).toBe(
                    false,
                );

                await link(entry, null);
                expect(await has(app, 'folder-one')).toBe(false);
            });

            it('names the app of an item shared by nothing but its link', async () => {
                const entry = await makeEntry(issuer);
                await link(entry, 'app-one');
                expect(await store.getSharedFsentryIds([entry.id])).toEqual(
                    new Map([
                        [
                            entry.id,
                            {
                                fsentry_id: entry.id,
                                direct: false,
                                data: { issuedByApp: 'app-one' },
                            },
                        ],
                    ]),
                );
            });
        });

        it('moves an existing share to a new mode instead of duplicating it', async () => {
            const entry = await makeEntry(issuer);
            const first = await store.upsertActive({
                issuerUserId: issuer.id,
                holderUserId: holder.id,
                fsentryId: entry.id,
                mode: 'read',
            });
            const second = await store.upsertActive({
                issuerUserId: issuer.id,
                holderUserId: holder.id,
                fsentryId: entry.id,
                mode: 'write',
            });

            expect(second.uid).toBe(first.uid);
            expect(second.mode).toBe('write');
            expect(await store.listByFsentry(entry.id)).toHaveLength(1);
        });

        it('keeps a separate row per issuer on the same node', async () => {
            const entry = await makeEntry(issuer);
            await store.upsertActive({
                issuerUserId: issuer.id,
                holderUserId: holder.id,
                fsentryId: entry.id,
                mode: 'read',
            });
            await store.upsertActive({
                issuerUserId: otherIssuer.id,
                holderUserId: holder.id,
                fsentryId: entry.id,
                mode: 'write',
            });

            const rows = await store.listByFsentry(entry.id);
            expect(rows).toHaveLength(2);
            expect(rows.map((r) => r.issuer_user_id).sort()).toEqual(
                [issuer.id, otherIssuer.id].sort(),
            );
        });

        it('deletes one issuer share, or every issuer share for the holder', async () => {
            const entry = await makeEntry(issuer);
            await store.upsertActive({
                issuerUserId: issuer.id,
                holderUserId: holder.id,
                fsentryId: entry.id,
                mode: 'read',
            });
            await store.upsertActive({
                issuerUserId: otherIssuer.id,
                holderUserId: holder.id,
                fsentryId: entry.id,
                mode: 'read',
            });

            expect(
                await store.deleteActive({
                    holderUserId: holder.id,
                    fsentryId: entry.id,
                    issuerUserId: issuer.id,
                }),
            ).toBe(true);
            expect(await store.listByFsentry(entry.id)).toHaveLength(1);

            expect(
                await store.deleteActive({
                    holderUserId: holder.id,
                    fsentryId: entry.id,
                }),
            ).toBe(true);
            expect(await store.listByFsentry(entry.id)).toEqual([]);
        });

        it('retires the share when the file is deleted', async () => {
            const entry = await makeEntry(issuer);
            const created = await store.upsertActive({
                issuerUserId: issuer.id,
                holderUserId: holder.id,
                fsentryId: entry.id,
                mode: 'read',
            });

            await server.clients.db.write(
                'DELETE FROM `fsentries` WHERE `id` = ?',
                [entry.id],
            );

            // The cascade is what stops a deleted file lingering in the
            // recipient's listing forever.
            expect(await store.getByUid(created.uid)).toBeNull();
        });

        // -- the listing flag ------------------------------------------

        const directlyShared = (id) =>
            new Map([[id, { fsentry_id: id, direct: true, data: {} }]]);

        it('reports which entries carry a share, and forgets one that is revoked', async () => {
            const shared = await makeEntry(issuer);
            const untouched = await makeEntry(issuer);
            await store.upsertActive({
                issuerUserId: issuer.id,
                holderUserId: holder.id,
                fsentryId: shared.id,
                mode: 'read',
            });

            expect(
                await store.getSharedFsentryIds([shared.id, untouched.id]),
            ).toEqual(directlyShared(shared.id));

            await store.deleteActive({
                holderUserId: holder.id,
                fsentryId: shared.id,
            });

            expect(
                await store.getSharedFsentryIds([shared.id, untouched.id]),
            ).toEqual(new Map());
        });

        it('counts a node whose only share is an unclaimed invite', async () => {
            const entry = await makeEntry(issuer);
            await store.upsertPending({
                issuerUserId: issuer.id,
                recipientEmail: 'not-yet@test.local',
                fsentryId: entry.id,
                mode: 'read',
            });

            expect(await store.getSharedFsentryIds([entry.id])).toEqual(
                directlyShared(entry.id),
            );
        });

        it('tells a node whose only share is a link from one that also has a holder', async () => {
            const linkOnly = await makeEntry(issuer);
            const both = await makeEntry(issuer);
            for (const entry of [linkOnly, both]) {
                await store.upsertAnyone({
                    issuerUserId: issuer.id,
                    fsentryId: entry.id,
                    mode: 'read',
                });
            }
            await store.upsertActive({
                issuerUserId: issuer.id,
                holderUserId: holder.id,
                fsentryId: both.id,
                mode: 'read',
            });

            expect(
                await store.getSharedFsentryIds([linkOnly.id, both.id]),
            ).toEqual(
                new Map([
                    [
                        linkOnly.id,
                        { fsentry_id: linkOnly.id, direct: false, data: {} },
                    ],
                    ...directlyShared(both.id),
                ]),
            );
        });

        it('lists invites for an address, not for its accent variants', async () => {
            const local = `inv-${uuidv4().slice(0, 8)}`;
            const stored = `${local}@exámple.org`;
            const { row: invite } = await store.upsertPending({
                issuerUserId: issuer.id,
                recipientEmail: stored,
                fsentryId: (await makeEntry(issuer)).id,
                mode: 'read',
            });

            // MySQL's collation matches either typed form to the stored one;
            // sqlite compares bytes, so fold the bound value the same way.
            const db = server.clients.db;
            const realRead = db.read.bind(db);
            const listFolded = async (typed) => {
                const read = vi
                    .spyOn(db, 'read')
                    .mockImplementation((q, p = []) =>
                        realRead(
                            q,
                            p.map((v) => (v === typed ? stored : v)),
                        ),
                    );
                try {
                    return await store.listPendingByEmail(typed);
                } finally {
                    read.mockRestore();
                }
            };

            expect(await listFolded(`${local}@example.org`)).toEqual([]);
            expect(
                (await listFolded(`${local.toUpperCase()}@EXÁMPLE.ORG`)).map(
                    (r) => r.uid,
                ),
            ).toEqual([invite.uid]);
        });

        it('keeps an invite to an accent variant apart from the first', async () => {
            const local = `inv-${uuidv4().slice(0, 8)}`;
            const stored = `${local}@exámple.org`;
            const typed = `${local}@example.org`;
            const fsentryId = (await makeEntry(issuer)).id;
            const { row: first } = await store.upsertPending({
                issuerUserId: issuer.id,
                recipientEmail: stored,
                fsentryId,
                mode: 'read',
            });

            // MySQL's collation matches the variant to the stored row; sqlite
            // compares bytes, so fold the bound value the same way.
            const db = server.clients.db;
            const realRead = db.read.bind(db);
            const pread = vi
                .spyOn(db, 'pread')
                .mockImplementation((q, p = []) =>
                    realRead(
                        q,
                        p.map((v) => (v === typed ? stored : v)),
                    ),
                );
            let second;
            try {
                second = await store.upsertPending({
                    issuerUserId: issuer.id,
                    recipientEmail: typed,
                    fsentryId,
                    mode: 'write',
                });
            } finally {
                pread.mockRestore();
            }

            expect(second.created).toBe(true);
            expect(second.row.uid).not.toBe(first.uid);
            expect((await store.getByUid(first.uid)).mode).toBe('read');
        });

        it('reaches ids past the first chunk', async () => {
            const entry = await makeEntry(issuer);
            await store.upsertActive({
                issuerUserId: issuer.id,
                holderUserId: holder.id,
                fsentryId: entry.id,
                mode: 'read',
            });

            // Ids no entry can have, so the only hit sits past the first chunk.
            const padding = Array.from(
                { length: 1200 },
                (_, i) => 10_000_000 + i,
            );

            expect(
                await store.getSharedFsentryIds([...padding, entry.id]),
            ).toEqual(directlyShared(entry.id));
        });

        it('answers an empty request without a query', async () => {
            const read = vi.spyOn(store.clients.db, 'read');
            try {
                expect(await store.getSharedFsentryIds([])).toEqual(new Map());
                expect(read).not.toHaveBeenCalled();
            } finally {
                read.mockRestore();
            }
        });

        it('paginates by keyset and stops without a trailing cursor', async () => {
            const pageHolder = await makeUser();
            const uids = [];
            for (let i = 0; i < 5; i++) {
                const entry = await makeEntry(issuer);
                const row = await store.upsertActive({
                    issuerUserId: issuer.id,
                    holderUserId: pageHolder.id,
                    fsentryId: entry.id,
                    mode: 'read',
                });
                uids.push(row.uid);
            }

            const seen = [];
            let cursor;
            for (let guard = 0; guard < 10; guard++) {
                const page = await store.listByHolder(pageHolder.id, {
                    limit: 2,
                    cursor,
                });
                seen.push(...page.items.map((r) => r.uid));
                cursor = page.cursor;
                if (!cursor) break;
                // Sealed: it reads as nothing but a cursor.
                expect(() => decodeCursor(cursor)).toThrow();
            }

            expect(seen).toEqual(uids);
            expect(cursor).toBeUndefined();
            expect(await store.countByHolder(pageHolder.id)).toBe(5);
        });

        it("leaves a member's own items out of their team's rows, page and count", async () => {
            const member = await makeUser();
            const mate = await makeUser();
            const groupUid = uuidv4();
            await server.clients.db.write(
                'INSERT INTO `group` (`uid`, `owner_user_id`, `kind`, ' +
                    '`name`, `extra`, `metadata`) VALUES (?, ?, ?, ?, ?, ?)',
                [groupUid, member.id, 'team', 'Own items', '{}', '{}'],
            );
            const [{ id: groupId }] = await server.clients.db.read(
                'SELECT `id` FROM `group` WHERE `uid` = ?',
                [groupUid],
            );
            const groupRow = async (issuerUserId, entry) =>
                store.upsertActiveGroup({
                    issuerUserId,
                    holderGroupId: Number(groupId),
                    fsentryId: entry.id,
                    mode: 'read',
                });

            // Issued by the member.
            await groupRow(member.id, await makeEntry(member));
            // A teammate's share of the member's item.
            await groupRow(mate.id, await makeEntry(member));
            const theirs = await groupRow(mate.id, await makeEntry(mate));
            const direct = await store.upsertActive({
                issuerUserId: mate.id,
                holderUserId: member.id,
                fsentryId: (await makeEntry(mate)).id,
                mode: 'read',
            });

            const opts = { groupIds: [Number(groupId)] };
            const page = await store.listByHolder(member.id, opts);
            expect(page.items.map((r) => r.uid).sort()).toEqual(
                [theirs.uid, direct.uid].sort(),
            );
            expect(await store.countByHolder(member.id, opts)).toBe(2);

            // The teammate gets the member's items, and not their own.
            const matePage = await store.listByHolder(mate.id, opts);
            expect(matePage.items).toHaveLength(1);
            expect(await store.countByHolder(mate.id, opts)).toBe(1);
        });

        it('lists a team row whose entry owner was never recorded', async () => {
            const member = await makeUser();
            const mate = await makeUser();
            const groupUid = uuidv4();
            await server.clients.db.write(
                'INSERT INTO `group` (`uid`, `owner_user_id`, `kind`, ' +
                    '`name`, `extra`, `metadata`) VALUES (?, ?, ?, ?, ?, ?)',
                [groupUid, member.id, 'team', 'No owner', '{}', '{}'],
            );
            const [{ id: groupId }] = await server.clients.db.read(
                'SELECT `id` FROM `group` WHERE `uid` = ?',
                [groupUid],
            );
            const row = await store.upsertActiveGroup({
                issuerUserId: mate.id,
                holderGroupId: Number(groupId),
                fsentryId: (await makeEntry(mate)).id,
                mode: 'read',
            });
            await server.clients.db.write(
                'UPDATE `share` SET `entry_owner_user_id` = NULL WHERE `uid` = ?',
                [row.uid],
            );

            const opts = { groupIds: [Number(groupId)] };
            const page = await store.listByHolder(member.id, opts);
            expect(page.items.map((r) => r.uid)).toEqual([row.uid]);
            expect(await store.countByHolder(member.id, opts)).toBe(1);
        });

        it('lists what a user issued alongside what was issued on their node', async () => {
            const owner = await makeUser();
            const delegate = await makeUser();
            const recipient = await makeUser();
            const ownNode = await makeEntry(owner);
            const foreignNode = await makeEntry(otherIssuer);

            const mine = await store.upsertActive({
                issuerUserId: owner.id,
                holderUserId: recipient.id,
                fsentryId: ownNode.id,
                mode: 'read',
            });
            const delegated = await store.upsertActive({
                issuerUserId: delegate.id,
                holderUserId: recipient.id,
                fsentryId: ownNode.id,
                mode: 'read',
            });
            const asDelegate = await store.upsertActive({
                issuerUserId: owner.id,
                holderUserId: recipient.id,
                fsentryId: foreignNode.id,
                mode: 'read',
            });
            // Neither issued by the owner nor on anything they own.
            await store.upsertActive({
                issuerUserId: delegate.id,
                holderUserId: recipient.id,
                fsentryId: foreignNode.id,
                mode: 'read',
            });
            // A legacy invite row names no node, so it is not a share of one.
            await store.create({
                issuerUserId: owner.id,
                recipientEmail: 'legacy@test.local',
            });

            const page = await store.listOutbound(owner.id);
            expect(page.items.map((r) => r.uid).sort()).toEqual(
                [mine.uid, delegated.uid, asDelegate.uid].sort(),
            );
            expect(await store.countOutbound(owner.id)).toBe(3);
        });

        it('pages the outbound listing in id order across both halves', async () => {
            const owner = await makeUser();
            const delegate = await makeUser();
            const recipient = await makeUser();
            const uids = [];
            for (let i = 0; i < 4; i++) {
                const entry = await makeEntry(owner);
                const row = await store.upsertActive({
                    issuerUserId: i % 2 === 0 ? owner.id : delegate.id,
                    holderUserId: recipient.id,
                    fsentryId: entry.id,
                    mode: 'read',
                });
                uids.push(row.uid);
            }

            const seen = [];
            let cursor;
            for (let guard = 0; guard < 10; guard++) {
                const page = await store.listOutbound(owner.id, {
                    limit: 1,
                    cursor,
                });
                seen.push(...page.items.map((r) => r.uid));
                cursor = page.cursor;
                if (!cursor) break;
                expect(() => decodeCursor(cursor)).toThrow();
            }

            expect(seen).toEqual(uids);
            expect(cursor).toBeUndefined();
        });

        it('narrows the outbound listing to one app, or to no app at all', async () => {
            const owner = await makeUser();
            const recipient = await makeUser();
            const first = uuidv4();
            const second = uuidv4();

            const rows = {};
            for (const [label, appUid] of [
                ['first', first],
                ['second', second],
                ['manual', null],
            ]) {
                const entry = await makeEntry(owner);
                rows[label] = await store.upsertActive({
                    issuerUserId: owner.id,
                    holderUserId: recipient.id,
                    fsentryId: entry.id,
                    mode: 'read',
                    issuerAppUid: appUid,
                });
            }

            const uids = async (appUid) =>
                (await store.listOutbound(owner.id, { appUid })).items
                    .map((r) => r.uid)
                    .sort();

            expect(await uids(first)).toEqual([rows.first.uid]);
            expect(await store.countOutbound(owner.id, { appUid: first })).toBe(
                1,
            );
            expect(await uids(null)).toEqual([rows.manual.uid]);
            expect(await store.countOutbound(owner.id, { appUid: null })).toBe(
                1,
            );
            expect(await uids(uuidv4())).toEqual([]);
            expect(await uids(undefined)).toEqual(
                [rows.first.uid, rows.second.uid, rows.manual.uid].sort(),
            );
        });

        it('groups the outbound listing by the app that issued each row', async () => {
            const owner = await makeUser();
            const delegate = await makeUser();
            const recipient = await makeUser();
            const appUid = uuidv4();

            // Two through the app (one of them issued by a delegate on the
            // owner's node), one the owner made themselves.
            for (const issuerUserId of [owner.id, delegate.id]) {
                const entry = await makeEntry(owner);
                await store.upsertActive({
                    issuerUserId,
                    holderUserId: recipient.id,
                    fsentryId: entry.id,
                    mode: 'read',
                    issuerAppUid: appUid,
                });
            }
            const manual = await makeEntry(owner);
            await store.upsertActive({
                issuerUserId: owner.id,
                holderUserId: recipient.id,
                fsentryId: manual.id,
                mode: 'read',
            });

            const page = await store.listOutboundApps(owner.id);
            expect(page.items).toEqual([
                { appUid: null, count: 1 },
                { appUid, count: 2 },
            ]);
            expect(await store.countOutboundApps(owner.id)).toBe(2);
        });

        it('pages the grouped view and stops once the apps run out', async () => {
            const owner = await makeUser();
            const recipient = await makeUser();
            const appUids = [uuidv4(), uuidv4(), uuidv4()].sort();
            for (const appUid of appUids) {
                const entry = await makeEntry(owner);
                await store.upsertActive({
                    issuerUserId: owner.id,
                    holderUserId: recipient.id,
                    fsentryId: entry.id,
                    mode: 'read',
                    issuerAppUid: appUid,
                });
            }

            const seen = [];
            let cursor;
            for (let guard = 0; guard < 10; guard++) {
                const page = await store.listOutboundApps(owner.id, {
                    limit: 1,
                    cursor,
                });
                seen.push(...page.items.map((r) => r.appUid));
                cursor = page.cursor;
                if (!cursor) break;
            }

            expect(seen).toEqual(appUids);
            expect(cursor).toBeUndefined();
        });

        it('returns the no-app group on the first page and resumes past it', async () => {
            const owner = await makeUser();
            const recipient = await makeUser();
            const appUid = uuidv4();

            const manual = await makeEntry(owner);
            await store.upsertActive({
                issuerUserId: owner.id,
                holderUserId: recipient.id,
                fsentryId: manual.id,
                mode: 'read',
            });
            const viaApp = await makeEntry(owner);
            await store.upsertActive({
                issuerUserId: owner.id,
                holderUserId: recipient.id,
                fsentryId: viaApp.id,
                mode: 'read',
                issuerAppUid: appUid,
            });

            // No cursor at all — the empty-string group sorts first, and a
            // first page has nothing to seek past.
            const first = await store.listOutboundApps(owner.id, { limit: 1 });
            expect(first.items).toEqual([{ appUid: null, count: 1 }]);
            expect(first.cursor).toBeDefined();

            const second = await store.listOutboundApps(owner.id, {
                limit: 1,
                cursor: first.cursor,
            });
            expect(second.items).toEqual([{ appUid, count: 1 }]);
            expect(second.cursor).toBeUndefined();
        });

        it('records an invite app under the key an active share uses', async () => {
            const owner = await makeUser();
            const entry = await makeEntry(owner);
            const appUid = uuidv4();

            const { row } = await store.upsertPending({
                issuerUserId: owner.id,
                recipientEmail: `invite-${uuidv4()}@test.local`,
                fsentryId: entry.id,
                mode: 'read',
                issuerAppUid: appUid,
            });

            expect(row.data.issuedByApp).toBe(appUid);
            expect(
                (await store.listOutbound(owner.id, { appUid })).items.map(
                    (r) => r.uid,
                ),
            ).toEqual([row.uid]);
        });

        it('never returns another holder rows', async () => {
            const stranger = await makeUser();
            const entry = await makeEntry(issuer);
            await store.upsertActive({
                issuerUserId: issuer.id,
                holderUserId: holder.id,
                fsentryId: entry.id,
                mode: 'read',
            });

            const page = await store.listByHolder(stranger.id);
            expect(page.items).toEqual([]);
        });

        it('claims a pending invite without dropping the row', async () => {
            const entry = await makeEntry(issuer);
            const { row: pending } = await store.upsertPending({
                issuerUserId: issuer.id,
                recipientEmail: `pending-${uuidv4()}@test.local`,
                fsentryId: entry.id,
                mode: 'write',
            });

            const applied = await store.applyPending({
                uid: pending.uid,
                holderUserId: holder.id,
                mode: 'read',
            });

            expect(applied.holder_user_id).toBe(holder.id);
            expect(applied.mode).toBe('read');
            expect(applied.applied_at).toBeTruthy();
            // The entry and its owner are the ones the invite was written with.
            expect(Number(applied.fsentry_id)).toBe(entry.id);
            expect(Number(applied.entry_owner_user_id)).toBe(issuer.id);
            // Second claim finds nothing left to claim.
            expect(
                await store.applyPending({
                    uid: pending.uid,
                    holderUserId: holder.id,
                }),
            ).toBeNull();
        });

        it('excludes pending invites from a holder listing', async () => {
            const freshHolder = await makeUser();
            await store.create({
                issuerUserId: issuer.id,
                recipientEmail: `unclaimed-${uuidv4()}@test.local`,
                data: {},
            });

            const page = await store.listByHolder(freshHolder.id);
            expect(page.items).toEqual([]);
        });

        it('rejects an incomplete active share', async () => {
            await expect(
                store.upsertActive({
                    issuerUserId: issuer.id,
                    holderUserId: holder.id,
                    mode: 'read',
                }),
            ).rejects.toThrow('are required');
        });

        it('refuses a cursor that decodes but names no id', async () => {
            const foreign = Buffer.from(
                JSON.stringify({ appUid: 'not-a-share-cursor' }),
            ).toString('base64');
            await expect(
                store.listByHolder(holder.id, { cursor: foreign }),
            ).rejects.toThrow('invalid share cursor');
            await expect(
                store.listOutbound(issuer.id, {
                    cursor: Buffer.from(JSON.stringify({ id: 'abc' })).toString(
                        'base64',
                    ),
                }),
            ).rejects.toThrow('invalid share cursor');
        });

        it('re-inviting refreshes the invite data, not just the mode', async () => {
            const entry = await makeEntry(issuer);
            const email = `refresh-${uuidv4()}@test.local`;
            const first = await store.upsertPending({
                issuerUserId: issuer.id,
                recipientEmail: email,
                fsentryId: entry.id,
                mode: 'read',
                issuerAppUid: 'app-first',
            });
            expect(first.row.data.issuedByApp).toBe('app-first');

            // Re-invited by hand: the row now records the latest issuance.
            const second = await store.upsertPending({
                issuerUserId: issuer.id,
                recipientEmail: email,
                fsentryId: entry.id,
                mode: 'write',
            });
            expect(second.created).toBe(false);
            expect(second.row.uid).toBe(first.row.uid);
            expect(second.row.mode).toBe('write');
            expect(second.row.data.issuedByApp).toBeUndefined();
        });

        it('re-inviting finds a moment-old invite a replica has not seen', async () => {
            const entry = await makeEntry(issuer);
            const email = `lag-${uuidv4()}@test.local`;
            const first = await store.upsertPending({
                issuerUserId: issuer.id,
                recipientEmail: email,
                fsentryId: entry.id,
                mode: 'read',
            });

            const db = server.clients.db;
            const realRead = db.read.bind(db);
            // SQLite's `pread` goes through `read`; keep it on the real one.
            const preadSpy = vi.spyOn(db, 'pread').mockImplementation(realRead);
            const readSpy = vi
                .spyOn(db, 'read')
                .mockImplementation(async (sql, params) =>
                    sql.includes('FROM `share`') ? [] : realRead(sql, params),
                );
            let second;
            try {
                second = await store.upsertPending({
                    issuerUserId: issuer.id,
                    recipientEmail: email,
                    fsentryId: entry.id,
                    mode: 'write',
                });
            } finally {
                readSpy.mockRestore();
                preadSpy.mockRestore();
            }
            expect(second.created).toBe(false);
            expect(second.row.uid).toBe(first.row.uid);
            expect(
                (await store.listPendingOnFsentry(entry.id)).filter(
                    (row) => row.recipient_email === email,
                ),
            ).toHaveLength(1);
        });

        it('filters and groups a legacy-keyed app row like a current one', async () => {
            const entry = await makeEntry(issuer);
            const legacyHolder = await makeUser();
            const created = await store.upsertActive({
                issuerUserId: issuer.id,
                holderUserId: legacyHolder.id,
                fsentryId: entry.id,
                mode: 'read',
            });
            // A row written before the keys were unified on `issuedByApp`.
            await server.clients.db.write(
                'UPDATE `share` SET `data` = ? WHERE `uid` = ?',
                [JSON.stringify({ issuerAppUid: 'app-legacy' }), created.uid],
            );

            const scoped = await store.listOutbound(issuer.id, {
                appUid: 'app-legacy',
            });
            expect(scoped.items.map((r) => r.uid)).toEqual([created.uid]);
            expect(
                await store.countOutbound(issuer.id, { appUid: 'app-legacy' }),
            ).toBe(1);

            const grouped = await store.listOutboundApps(issuer.id, {
                limit: 200,
            });
            expect(
                grouped.items.find((g) => g.appUid === 'app-legacy')?.count,
            ).toBe(1);
        });

        it('refuses an apps cursor that decodes but names no appUid', async () => {
            await expect(
                store.listOutboundApps(issuer.id, {
                    cursor: Buffer.from(JSON.stringify({ id: 4 })).toString(
                        'base64',
                    ),
                }),
            ).rejects.toThrow('invalid share app cursor');
        });

        it('drops only one issuer unclaimed invites under a subtree', async () => {
            const entry = await makeEntry(issuer);
            const mine = await store.upsertPending({
                issuerUserId: issuer.id,
                recipientEmail: `sub-${uuidv4()}@test.local`,
                fsentryId: entry.id,
                mode: 'read',
            });
            const theirs = await store.upsertPending({
                issuerUserId: otherIssuer.id,
                recipientEmail: `sub-${uuidv4()}@test.local`,
                fsentryId: entry.id,
                mode: 'read',
            });

            expect(
                await store.deletePendingByIssuerSubtree(issuer.id, entry.id),
            ).toBe(1);
            expect(await store.getByUid(mine.row.uid)).toBeNull();
            expect(await store.getByUid(theirs.row.uid)).not.toBeNull();
        });

        describe('behind a lagging replica', () => {
            const rawRow = async (uid) =>
                (
                    await server.clients.db.read(
                        'SELECT * FROM `share` WHERE `uid` = ?',
                        [uid],
                    )
                )[0];

            /**
             * Replica reads of `share` see only `staleRows`. sqlite's pread
             * delegates to read, so the primary is pinned to the real one.
             */
            const lagShares = (staleRows = []) => {
                const db = server.clients.db;
                const realRead = db.read.bind(db);
                const pread = vi
                    .spyOn(db, 'pread')
                    .mockImplementation(realRead);
                const read = vi
                    .spyOn(db, 'read')
                    .mockImplementation(async (q, p) =>
                        /FROM `share`/u.test(q)
                            ? staleRows.map((r) => ({ ...r }))
                            : realRead(q, p),
                    );
                return () => {
                    read.mockRestore();
                    pread.mockRestore();
                };
            };

            it('lists a share the replica lacks in a subtree when asked to read the primary', async () => {
                const entry = await makeEntry(issuer);
                const link = await store.upsertAnyone({
                    issuerUserId: issuer.id,
                    fsentryId: entry.id,
                    mode: 'read',
                });
                const restore = lagShares([]);
                try {
                    expect(
                        await store.listAllByFsentrySubtree(entry.id),
                    ).toEqual([]);
                    const rows = await store.listAllByFsentrySubtree(entry.id, {
                        primary: true,
                    });
                    expect(rows.map((row) => row.uid)).toEqual([link.uid]);
                } finally {
                    restore();
                }
            });

            it('returns the rows it inserts before the replica has them', async () => {
                const entry = await makeEntry(issuer);
                // A group row written directly: the share only needs its id,
                // and teams ships separately.
                const groupUid = uuidv4();
                await server.clients.db.write(
                    'INSERT INTO `group` (`uid`, `owner_user_id`, `kind`, ' +
                        '`name`, `extra`, `metadata`) VALUES (?, ?, ?, ?, ?, ?)',
                    [
                        groupUid,
                        issuer.id,
                        'team',
                        'Lagging replica',
                        '{}',
                        '{}',
                    ],
                );
                const [team] = await server.clients.db.read(
                    'SELECT id FROM `group` WHERE uid = ?',
                    [groupUid],
                );

                const restore = lagShares();
                try {
                    const invite = await store.create({
                        issuerUserId: issuer.id,
                        recipientEmail: `lag-${uuidv4()}@test.local`,
                        data: {},
                    });
                    expect(invite?.issuer_user_id).toBe(issuer.id);

                    const pending = await store.upsertPending({
                        issuerUserId: issuer.id,
                        recipientEmail: `lag-${uuidv4()}@test.local`,
                        fsentryId: entry.id,
                        mode: 'read',
                    });
                    expect(pending.created).toBe(true);
                    expect(pending.row?.mode).toBe('read');

                    const active = await store.upsertActive({
                        issuerUserId: issuer.id,
                        holderUserId: holder.id,
                        fsentryId: entry.id,
                        mode: 'read',
                    });
                    expect(active?.holder_user_id).toBe(holder.id);

                    const group = await store.upsertActiveGroup({
                        issuerUserId: issuer.id,
                        holderGroupId: team.id,
                        fsentryId: entry.id,
                        mode: 'read',
                    });
                    expect(group?.holder_group_id).toBe(team.id);

                    const link = await store.upsertAnyone({
                        issuerUserId: issuer.id,
                        fsentryId: entry.id,
                        mode: 'read',
                    });
                    expect(link?.mode).toBe('read');
                } finally {
                    restore();
                }
            });

            it('returns the row as written, not the replica copy from before', async () => {
                const entry = await makeEntry(issuer);
                const email = `lag-${uuidv4()}@test.local`;
                const { row: invite } = await store.upsertPending({
                    issuerUserId: issuer.id,
                    recipientEmail: email,
                    fsentryId: entry.id,
                    mode: 'read',
                });
                const active = await store.upsertActive({
                    issuerUserId: issuer.id,
                    holderUserId: holder.id,
                    fsentryId: entry.id,
                    mode: 'read',
                });
                const claimable = await store.create({
                    issuerUserId: issuer.id,
                    recipientEmail: `lag-${uuidv4()}@test.local`,
                    data: {},
                });

                let restore = lagShares([await rawRow(invite.uid)]);
                try {
                    const remoded = await store.upsertPending({
                        issuerUserId: issuer.id,
                        recipientEmail: email,
                        fsentryId: entry.id,
                        mode: 'write',
                    });
                    expect(remoded.created).toBe(false);
                    expect(remoded.row.mode).toBe('write');
                } finally {
                    restore();
                }

                restore = lagShares([await rawRow(active.uid)]);
                try {
                    const upgraded = await store.upsertActive({
                        issuerUserId: issuer.id,
                        holderUserId: holder.id,
                        fsentryId: entry.id,
                        mode: 'write',
                    });
                    expect(upgraded.mode).toBe('write');
                } finally {
                    restore();
                }

                restore = lagShares([await rawRow(claimable.uid)]);
                try {
                    const applied = await store.applyPending({
                        uid: claimable.uid,
                        holderUserId: holder.id,
                        mode: 'read',
                    });
                    expect(applied.holder_user_id).toBe(holder.id);
                } finally {
                    restore();
                }
            });
        });

        describe('without reading the row back', () => {
            /** `fn`'s result, and the reads of `share` it made after writing. */
            const readsAfterWrite = async (fn) => {
                const db = server.clients.db;
                const real = {
                    read: db.read.bind(db),
                    pread: db.pread.bind(db),
                    write: db.write.bind(db),
                };
                const reads = [];
                let wrote = false;
                const spies = ['read', 'pread', 'write'].map((method) =>
                    vi.spyOn(db, method).mockImplementation(async (q, p) => {
                        if (method === 'write') wrote = true;
                        else if (wrote && /FROM `share`/u.test(q))
                            reads.push(q);
                        return real[method](q, p);
                    }),
                );
                try {
                    return { result: await fn(), reads };
                } finally {
                    for (const spy of spies) spy.mockRestore();
                }
            };

            it('create returns the row the table holds', async () => {
                const { result: created, reads } = await readsAfterWrite(() =>
                    store.create({
                        issuerUserId: issuer.id,
                        recipientEmail: `built-${uuidv4()}@test.local`,
                        data: { note: 'built' },
                    }),
                );
                expect(reads).toEqual([]);
                expect(created).toEqual(
                    await store.getByUid(created.uid, { primary: true }),
                );
            });

            it('upsertPending returns a re-invite as the table holds it', async () => {
                const entry = await makeEntry(issuer);
                const email = `built-${uuidv4()}@test.local`;
                await store.upsertPending({
                    issuerUserId: issuer.id,
                    recipientEmail: email,
                    displayEmail: `Built.${email}`,
                    fsentryId: entry.id,
                    mode: 'read',
                });

                const { result, reads } = await readsAfterWrite(() =>
                    store.upsertPending({
                        issuerUserId: issuer.id,
                        recipientEmail: email,
                        fsentryId: entry.id,
                        mode: 'write',
                    }),
                );
                expect(result.created).toBe(false);
                expect(reads).toEqual([]);
                expect(result.row).toMatchObject({ mode: 'write', data: {} });
                expect(result.row).toEqual(
                    await store.getByUid(result.row.uid, { primary: true }),
                );
            });

            it('upsertPending invites anew when the invite a replica still shows is gone', async () => {
                const entry = await makeEntry(issuer);
                const email = `built-${uuidv4()}@test.local`;
                const { row: invite } = await store.upsertPending({
                    issuerUserId: issuer.id,
                    recipientEmail: email,
                    fsentryId: entry.id,
                    mode: 'read',
                });
                const [stale] = await server.clients.db.read(
                    'SELECT * FROM `share` WHERE `uid` = ?',
                    [invite.uid],
                );
                await store.deleteByUid(invite.uid);

                const db = server.clients.db;
                const realRead = db.read.bind(db);
                const pread = vi
                    .spyOn(db, 'pread')
                    .mockImplementation(realRead);
                const read = vi
                    .spyOn(db, 'read')
                    .mockImplementation(async (q, p) =>
                        /FROM `share`/u.test(q)
                            ? [{ ...stale }]
                            : realRead(q, p),
                    );
                let result;
                try {
                    result = await store.upsertPending({
                        issuerUserId: issuer.id,
                        recipientEmail: email,
                        fsentryId: entry.id,
                        mode: 'write',
                    });
                } finally {
                    read.mockRestore();
                    pread.mockRestore();
                }
                expect(result.created).toBe(true);
                expect(result.row.uid).not.toBe(invite.uid);
                expect(result.row.mode).toBe('write');
            });
        });
    });

    // -- required fields ------------------------------------------------

    it.each([
        ['upsertPending', { issuerUserId: 1, fsentryId: 1, mode: 'read' }],
        ['upsertActiveGroup', { issuerUserId: 1, fsentryId: 1, mode: 'read' }],
        ['upsertAnyone', { issuerUserId: 1, fsentryId: 1 }],
        ['applyPending', { uid: 'share-uid' }],
    ])('%s refuses a write missing a required field', async (method, input) => {
        const before = await server.clients.db.read(
            'SELECT COUNT(*) AS n FROM `share`',
        );
        await expect(store[method](input)).rejects.toThrow(
            new RegExp(`^${method}: .* required$`),
        );
        const after = await server.clients.db.read(
            'SELECT COUNT(*) AS n FROM `share`',
        );
        expect(Number(after[0].n)).toBe(Number(before[0].n));
    });
});

describe('ShareStore lookups by a value that is not a string', () => {
    let lookupServer;

    beforeAll(async () => {
        lookupServer = await setupTestServer();
    });

    afterAll(async () => {
        await lookupServer?.shutdown();
    });

    it('match no row', async () => {
        const stores = lookupServer.stores;
        for (const value of [0, 1, true, ['x'], { uid: 'x' }]) {
            for (const row of [await stores.share.getByUid(value)])
                expect(row).toBeNull();
        }
    });
});
