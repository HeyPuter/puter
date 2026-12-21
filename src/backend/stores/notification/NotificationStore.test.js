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
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { setupTestServer } from '../../testUtil.ts';

describe('NotificationStore', () => {
    let server;
    let store;
    let user;
    let other;

    const makeUser = async () => {
        const username = `notif-${Math.random().toString(36).slice(2, 10)}`;
        return server.stores.user.create({
            username,
            uuid: uuidv4(),
            password: null,
            email: `${username}@test.local`,
        });
    };

    beforeAll(async () => {
        server = await setupTestServer();
        store = server.stores.notification;
        user = await makeUser();
        other = await makeUser();
    });

    afterAll(async () => {
        await server?.shutdown();
    });

    // -- create + read -------------------------------------------------

    it('creates a notification and returns it with the value parsed back', async () => {
        const created = await store.create({
            userId: user.id,
            value: { type: 'friend-request', from: 'someone' },
        });

        expect(created.uid).toBeTruthy();
        expect(created.user_id).toBe(user.id);
        expect(created.value).toEqual({
            type: 'friend-request',
            from: 'someone',
        });
        expect(created.acknowledged).toBeNull();
    });

    it('accepts a pre-serialized value and defaults a missing one to {}', async () => {
        const serialized = await store.create({
            userId: user.id,
            value: JSON.stringify({ a: 1 }),
        });
        expect(serialized.value).toEqual({ a: 1 });

        const empty = await store.create({ userId: user.id });
        expect(empty.value).toEqual({});
    });

    it('keeps a non-JSON string value as a string', async () => {
        const created = await store.create({
            userId: user.id,
            value: 'plain text',
        });
        expect(created.value).toBe('plain text');
    });

    it('returns the row the table holds without reading it back', async () => {
        const db = server.clients.db;
        const read = vi.spyOn(db, 'read');
        const pread = vi.spyOn(db, 'pread');
        let created;
        let reads;
        try {
            created = await store.create({
                userId: user.id,
                value: { title: 'built' },
                type: 'app.custom',
                audience: 'app',
                appUid: `app-${uuidv4()}`,
            });
        } finally {
            reads = [...read.mock.calls, ...pread.mock.calls].filter(([q]) =>
                /FROM `notification`/u.test(q),
            );
            read.mockRestore();
            pread.mockRestore();
        }

        expect(reads).toEqual([]);
        expect(created).toEqual(
            await store.getByUid(created.uid, { primary: true }),
        );
    });

    it('builds the row a replacement leaves as the table holds it', async () => {
        const created = await store.create({
            userId: user.id,
            value: { title: 'before' },
            type: 'app.message',
            audience: 'app-user',
            appUid: `app-${uuidv4()}`,
            group: 'g',
        });
        const replacedAt = Date.now();
        await store.updateValue(
            created.uid,
            user.id,
            { title: 'after' },
            { onlyUnseen: true, replacedAt },
        );

        expect(
            store.replacedRow(created, { title: 'after' }, replacedAt),
        ).toEqual(await store.getByUid(created.uid, { primary: true }));
    });

    it('rejects a create with no user', async () => {
        await expect(store.create({ value: {} })).rejects.toThrow(
            'userId is required',
        );
    });

    // -- scope tuple ---------------------------------------------------

    it('persists the scope tuple it was given', async () => {
        const appUid = `app-${uuidv4()}`;
        const created = await store.create({
            userId: user.id,
            value: { title: 'Deploy failed' },
            type: 'app.worker.deployFailed',
            audience: 'developer',
            appUid,
        });

        expect(created.type).toBe('app.worker.deployFailed');
        expect(created.audience).toBe('developer');
        expect(created.app_uid).toBe(appUid);

        const reread = await store.getByUid(created.uid, { userId: user.id });
        expect(reread.app_uid).toBe(appUid);
    });

    it('defaults a caller that names no scope to an unattributed account row', async () => {
        const created = await store.create({
            userId: user.id,
            value: { title: 'Legacy' },
        });
        expect(created.type).toBe('');
        expect(created.audience).toBe('account');
        expect(created.app_uid).toBeNull();
    });

    it('carries the scope tuple through listing', async () => {
        const u = await makeUser();
        const appUid = `app-${uuidv4()}`;
        await store.create({
            userId: u.id,
            value: {},
            type: 'share.received',
            audience: 'account',
        });
        await store.create({
            userId: u.id,
            value: {},
            type: 'app.events.ended',
            audience: 'app-user',
            appUid,
        });

        const byType = Object.fromEntries(
            (await store.listByUserId(u.id)).map((r) => [
                r.type,
                { audience: r.audience, appUid: r.app_uid },
            ]),
        );
        expect(byType['share.received']).toEqual({
            audience: 'account',
            appUid: null,
        });
        expect(byType['app.events.ended']).toEqual({
            audience: 'app-user',
            appUid,
        });
    });

    it('returns null for an unknown uid', async () => {
        expect(await store.getByUid('no-such-notification')).toBeNull();
    });

    it('will not hand one user another user notification when scoped', async () => {
        const mine = await store.create({ userId: user.id, value: { x: 1 } });

        // Unscoped lookup finds it (internal callers)...
        expect((await store.getByUid(mine.uid))?.uid).toBe(mine.uid);
        // ...but a user-scoped lookup by the wrong user does not.
        expect(await store.getByUid(mine.uid, { userId: other.id })).toBeNull();
        expect((await store.getByUid(mine.uid, { userId: user.id }))?.uid).toBe(
            mine.uid,
        );
    });

    // -- listing -------------------------------------------------------

    it('lists only the requesting user notifications', async () => {
        const listUser = await makeUser();
        const a = await store.create({ userId: listUser.id, value: { i: 1 } });
        await store.create({ userId: other.id, value: { i: 2 } });

        const rows = await store.listByUserId(listUser.id);
        expect(rows.map((r) => r.uid)).toEqual([a.uid]);
    });

    it('lists newest first, ties by id, whatever the size of a value', async () => {
        const u = await makeUser();
        const setCreatedAt = (row, at) =>
            server.clients.db.write(
                'UPDATE `notification` SET `created_at` = ? WHERE `uid` = ?',
                [at, row.uid],
            );
        const newest = await store.create({ userId: u.id, value: { n: 1 } });
        const large = await store.create({
            userId: u.id,
            value: { blob: 'x'.repeat(600_000) },
        });
        const tied = await store.create({ userId: u.id, value: { n: 3 } });
        const oldest = await store.create({ userId: u.id, value: { n: 4 } });
        await Promise.all([
            setCreatedAt(newest, '2025-09-01 09:00:00'),
            setCreatedAt(large, '2025-08-31 06:00:00'),
            setCreatedAt(tied, '2025-08-31 06:00:00'),
            setCreatedAt(oldest, '2025-08-30 06:00:00'),
        ]);

        const rows = await store.listByUserId(u.id);
        expect(rows.map((r) => r.uid)).toEqual([
            newest.uid,
            tied.uid,
            large.uid,
            oldest.uid,
        ]);
        expect(rows[2].value.blob).toHaveLength(600_000);
        expect(
            (await store.listByUserId(u.id, { limit: 2 })).map((r) => r.uid),
        ).toEqual([newest.uid, tied.uid]);
    });

    it('filters by acknowledged / unacknowledged / unseen', async () => {
        const u = await makeUser();
        const acked = await store.create({ userId: u.id, value: { n: 'a' } });
        const shown = await store.create({ userId: u.id, value: { n: 's' } });
        const fresh = await store.create({ userId: u.id, value: { n: 'f' } });

        await store.markAcknowledged(acked.uid, u.id);
        await store.markShown(shown.uid, u.id);

        const uids = (rows) => rows.map((r) => r.uid).sort();

        expect(uids(await store.listByUserId(u.id))).toEqual(
            [acked.uid, shown.uid, fresh.uid].sort(),
        );
        expect(
            uids(await store.listByUserId(u.id, { onlyUnacknowledged: true })),
        ).toEqual([shown.uid, fresh.uid].sort());
        expect(
            uids(await store.listByUserId(u.id, { filter: 'unacknowledged' })),
        ).toEqual([shown.uid, fresh.uid].sort());
        expect(
            uids(await store.listByUserId(u.id, { filter: 'unseen' })),
        ).toEqual([fresh.uid]);
        expect(
            uids(await store.listByUserId(u.id, { filter: 'acknowledged' })),
        ).toEqual([acked.uid]);
    });

    it('narrows a listing to one audience/app slice', async () => {
        const u = await makeUser();
        const appUid = `app-${uuidv4()}`;
        const account = await store.create({ userId: u.id, value: {} });
        const mine = await store.create({
            userId: u.id,
            value: {},
            audience: 'app-user',
            appUid,
        });
        const unattributed = await store.create({
            userId: u.id,
            value: {},
            audience: 'app-user',
        });

        const uids = (rows) => rows.map((r) => r.uid).sort();

        expect(
            uids(
                await store.listByUserId(u.id, {
                    scope: { audiences: ['app-user'], appUid },
                }),
            ),
        ).toEqual([mine.uid]);
        // `null` asks for the rows naming no app, not for any app.
        expect(
            uids(
                await store.listByUserId(u.id, {
                    scope: { audiences: ['app-user'], appUid: null },
                }),
            ),
        ).toEqual([unattributed.uid]);
        expect(
            uids(
                await store.listByUserId(u.id, {
                    scope: {
                        audiences: ['app-user', 'developer'],
                        appUid: null,
                    },
                    filter: 'unseen',
                }),
            ),
        ).toEqual([unattributed.uid]);
        expect(
            uids(
                await store.listByUserId(u.id, {
                    scope: { audiences: ['account'], appUid: null },
                }),
            ),
        ).toEqual([account.uid]);
        expect(
            await store.listByUserId(u.id, {
                scope: { audiences: [], appUid: null },
            }),
        ).toEqual([]);
        // `undefined` is "any app" — a session's own generic slice, which
        // spans both the named app and the unattributed row.
        expect(
            uids(
                await store.listByUserId(u.id, {
                    scope: { audiences: ['app-user'], appUid: undefined },
                }),
            ),
        ).toEqual([mine.uid, unattributed.uid].sort());
    });

    it('ignores an unrecognised filter and returns everything', async () => {
        const u = await makeUser();
        await store.create({ userId: u.id, value: {} });
        expect(
            await store.listByUserId(u.id, { filter: 'nonsense' }),
        ).toHaveLength(1);
    });

    it('honours the limit and coerces junk limits back to the default', async () => {
        const u = await makeUser();
        for (let i = 0; i < 3; i++) {
            await store.create({ userId: u.id, value: { i } });
        }

        expect(await store.listByUserId(u.id, { limit: 2 })).toHaveLength(2);
        expect(await store.listByUserId(u.id, { limit: 0 })).toHaveLength(0);
        expect(await store.listByUserId(u.id, { limit: -5 })).toHaveLength(0);
        expect(await store.listByUserId(u.id, { limit: 2.9 })).toHaveLength(2);
        expect(await store.listByUserId(u.id, { limit: 'lots' })).toHaveLength(
            3,
        );
    });

    // -- scoped replay pages --------------------------------------------

    it('scopes a replay page to one app, to no app, or to any app', async () => {
        const u = await makeUser();
        const appUid = `app-${uuidv4()}`;
        const mine = await store.create({
            userId: u.id,
            value: {},
            audience: 'developer',
            appUid,
        });
        const unattributed = await store.create({
            userId: u.id,
            value: {},
            audience: 'developer',
        });

        const uids = (rows) => rows.map((r) => r.uid).sort();

        expect(
            uids(
                await store.listScoped(u.id, { audience: 'developer', appUid }),
            ),
        ).toEqual([mine.uid]);
        // `null` is the rows naming no app, not "any app".
        expect(
            uids(
                await store.listScoped(u.id, {
                    audience: 'developer',
                    appUid: null,
                }),
            ),
        ).toEqual([unattributed.uid]);
        // `undefined` is a session's own generic slice: every app at once.
        expect(
            uids(
                await store.listScoped(u.id, {
                    audience: 'developer',
                    appUid: undefined,
                }),
            ),
        ).toEqual([mine.uid, unattributed.uid].sort());
    });

    it('reads a slice`s replacements up to an id, in replacement order', async () => {
        const u = await makeUser();
        const appUid = `app-${uuidv4()}`;
        const write = (inApp = appUid) =>
            store.create({
                userId: u.id,
                value: {},
                audience: 'app-user',
                appUid: inApp,
            });
        const replace = (row, replacedAt) =>
            store.updateValue(row.uid, u.id, {}, { replacedAt });

        const a = await write();
        const b = await write();
        const c = await write();
        const otherApp = await write(`app-${uuidv4()}`);
        const never = await write();
        const past = await write();
        await replace(a, 2_000);
        await replace(b, 1_000);
        await replace(c, 2_000);
        await replace(otherApp, 1_500);
        await replace(past, 500);
        const read = (after) =>
            store.listReplacedScoped(u.id, {
                audience: 'app-user',
                appUid,
                upTo: Number(never.id),
                after,
                limit: 10,
            });

        const all = await read({ replacedAt: 0, id: 0 });
        expect(all.map((r) => r.uid)).toEqual([b.uid, a.uid, c.uid]);
        // Same millisecond: the row id carries the order on.
        const rest = await read({ replacedAt: 2_000, id: Number(a.id) });
        expect(rest.map((r) => r.uid)).toEqual([c.uid]);
    });

    it('finds the newest id of a slice, or null for an empty one', async () => {
        const u = await makeUser();
        const appUid = `app-${uuidv4()}`;
        const write = (audience, inApp) =>
            store.create({ userId: u.id, value: {}, audience, appUid: inApp });
        const latest = (audience, inApp) =>
            store.latestScopedId(u.id, { audience, appUid: inApp });

        expect(await latest('app-user', appUid)).toBeNull();

        await write('app-user', appUid);
        const newest = await write('app-user', appUid);
        await write('app-user', `app-${uuidv4()}`);
        const unattributed = await write('developer', null);
        const developer = await write('developer', appUid);
        await store.create({
            userId: other.id,
            value: {},
            audience: 'app-user',
            appUid,
        });

        expect(await latest('app-user', appUid)).toBe(Number(newest.id));
        expect(await latest('developer', null)).toBe(Number(unattributed.id));
        expect(await latest('developer', undefined)).toBe(Number(developer.id));
        expect(await latest('account', undefined)).toBeNull();
    });

    it('finds the latest replacement of a slice, or null when none', async () => {
        const u = await makeUser();
        const appUid = `app-${uuidv4()}`;
        const write = (inApp = appUid) =>
            store.create({
                userId: u.id,
                value: {},
                audience: 'app-user',
                appUid: inApp,
            });
        const latest = () =>
            store.latestScopedReplacement(u.id, {
                audience: 'app-user',
                appUid,
            });

        const a = await write();
        const b = await write();
        const otherApp = await write(`app-${uuidv4()}`);
        expect(await latest()).toBeNull();

        await store.updateValue(a.uid, u.id, {}, { replacedAt: 2_000 });
        await store.updateValue(b.uid, u.id, {}, { replacedAt: 2_000 });
        await store.updateValue(otherApp.uid, u.id, {}, { replacedAt: 9_000 });
        expect(await latest()).toEqual({ replacedAt: 2_000, id: Number(b.id) });
    });

    // -- mutations -----------------------------------------------------

    it('acknowledges only once and only for the owning user', async () => {
        const u = await makeUser();
        const n = await store.create({ userId: u.id, value: {} });

        expect(await store.markAcknowledged(n.uid, other.id)).toBe(false);
        expect(await store.markAcknowledged(n.uid, u.id)).toBe(true);
        // Already acknowledged — no second state change.
        expect(await store.markAcknowledged(n.uid, u.id)).toBe(false);

        const row = await store.getByUid(n.uid, { userId: u.id });
        expect(typeof row.acknowledged).toBe('number');
    });

    it('marks shown only once and only for the owning user', async () => {
        const u = await makeUser();
        const n = await store.create({ userId: u.id, value: {} });

        expect(await store.markShown(n.uid, other.id)).toBe(false);
        expect(await store.markShown(n.uid, u.id)).toBe(true);
        expect(await store.markShown(n.uid, u.id)).toBe(false);

        // Shown is not dismissed — the row stays unacknowledged.
        const row = await store.getByUid(n.uid, { userId: u.id });
        expect(row.acknowledged).toBeNull();
    });

    // -- groups --------------------------------------------------------

    it('finds the newest row an app wrote under a group while it is unseen', async () => {
        const u = await makeUser();
        const appUid = `app-${uuidv4()}`;
        const write = (group, extra = {}) =>
            store.create({
                userId: u.id,
                value: { title: group ?? 'none' },
                type: 'app.message',
                audience: 'app-user',
                appUid,
                group,
                ...extra,
            });

        const older = await write('chat-1');
        const newer = await write('chat-1');
        await write('Chat-1');
        await write(null);
        await write('chat-2');
        await write('chat-1', { appUid: `app-${uuidv4()}` });
        await write('chat-1', { userId: other.id });

        const found = await store.getUnseenByGroup(u.id, appUid, 'chat-1');
        expect(found.uid).toBe(newer.uid);
        expect(found.group_key).toMatch(/^[0-9a-f]{64}$/u);

        // The older unseen row is not picked up once the newest was shown.
        await store.markShown(newer.uid, u.id);
        expect(await store.getUnseenByGroup(u.id, appUid, 'chat-1')).toBeNull();
        expect((await store.getByUid(older.uid)).shown).toBeNull();

        const newest = await write('chat-1');
        expect((await store.getUnseenByGroup(u.id, appUid, 'chat-1')).uid).toBe(
            newest.uid,
        );
        await store.markAcknowledged(newest.uid, u.id);
        expect(await store.getUnseenByGroup(u.id, appUid, 'chat-1')).toBeNull();
        expect(await store.getUnseenByGroup(u.id, appUid, 'none')).toBeNull();
    });

    it('returns a grouped row as the table holds it', async () => {
        const created = await store.create({
            userId: user.id,
            value: { title: 'grouped' },
            type: 'app.message',
            audience: 'app-user',
            appUid: `app-${uuidv4()}`,
            group: 'g',
        });
        expect(created).toEqual(
            await store.getByUid(created.uid, { primary: true }),
        );
    });

    it('rewrites only an unseen row when asked to, and dates a replacement', async () => {
        const u = await makeUser();
        const n = await store.create({ userId: u.id, value: { v: 1 } });
        const old = '2020-01-01 00:00:00';
        await server.clients.db.write(
            'UPDATE `notification` SET `created_at` = ? WHERE `uid` = ?',
            [old, n.uid],
        );
        const createdAt = async () =>
            new Date(
                (await store.getByUid(n.uid, { userId: u.id })).created_at,
            ).getTime();
        const before = await createdAt();

        expect(await store.updateValue(n.uid, u.id, { v: 2 })).toBe(true);
        expect(await createdAt()).toBe(before);

        const replacedAt = Date.now();
        expect(
            await store.updateValue(
                n.uid,
                u.id,
                { v: 3 },
                { onlyUnseen: true, replacedAt },
            ),
        ).toBe(true);
        const row = await store.getByUid(n.uid, { userId: u.id });
        expect(row.value).toEqual({ v: 3 });
        expect(Number(row.replaced_at)).toBe(replacedAt);
        expect(await createdAt()).toBeGreaterThan(before);

        await store.markShown(n.uid, u.id);
        expect(
            await store.updateValue(
                n.uid,
                u.id,
                { v: 4 },
                { onlyUnseen: true },
            ),
        ).toBe(false);
        // Without the flag a shown row is still open, as a share's fold needs.
        expect(await store.updateValue(n.uid, u.id, { v: 5 })).toBe(true);
    });

    // -- retention -----------------------------------------------------

    /**
     * Age a row by rewriting `created_at`. The format is what every engine
     * writes for a timestamp column, so the comparison the sweep makes is the
     * one production makes.
     */
    const backdate = async (uid, days) => {
        const when = new Date(Date.now() - days * 86_400_000)
            .toISOString()
            .replace('T', ' ')
            .slice(0, 19);
        await server.clients.db.write(
            'UPDATE `notification` SET `created_at` = ? WHERE `uid` = ?',
            [when, uid],
        );
    };

    /** Clear anything an earlier test aged, so counts below are exact. */
    const drain = async () => {
        while ((await store.deleteCreatedBefore(14, 500)) > 0);
    };

    it('deletes rows past the window and leaves the ones inside it', async () => {
        await drain();
        const u = await makeUser();
        const old = await store.create({ userId: u.id, value: { n: 'old' } });
        const alsoOld = await store.create({ userId: u.id, value: { n: '2' } });
        const recent = await store.create({
            userId: u.id,
            value: { n: 'new' },
        });
        await backdate(old.uid, 20);
        await backdate(alsoOld.uid, 15);
        await backdate(recent.uid, 13);

        expect(await store.deleteCreatedBefore(14, 500)).toBe(2);
        expect(await store.getByUid(old.uid)).toBeNull();
        expect(await store.getByUid(alsoOld.uid)).toBeNull();
        expect((await store.getByUid(recent.uid))?.uid).toBe(recent.uid);
    });

    it('takes acknowledged rows and unacknowledged ones alike', async () => {
        await drain();
        const u = await makeUser();
        const acked = await store.create({ userId: u.id, value: {} });
        const never = await store.create({ userId: u.id, value: {} });
        await store.markAcknowledged(acked.uid, u.id);
        await backdate(acked.uid, 20);
        await backdate(never.uid, 20);

        expect(await store.deleteCreatedBefore(14, 500)).toBe(2);
        expect(await store.listByUserId(u.id)).toEqual([]);
    });

    it('stops at the batch size so the caller can keep going', async () => {
        await drain();
        const u = await makeUser();
        for (let i = 0; i < 5; i++) {
            const row = await store.create({ userId: u.id, value: { i } });
            await backdate(row.uid, 20);
        }

        expect(await store.deleteCreatedBefore(14, 2)).toBe(2);
        expect(await store.deleteCreatedBefore(14, 2)).toBe(2);
        expect(await store.deleteCreatedBefore(14, 2)).toBe(1);
        expect(await store.deleteCreatedBefore(14, 2)).toBe(0);
    });

    it('deletes nothing for a window or batch that is not a positive count', async () => {
        await drain();
        const u = await makeUser();
        const n = await store.create({ userId: u.id, value: {} });
        await backdate(n.uid, 40);

        for (const [days, limit] of [
            [0, 500],
            [-1, 500],
            ['forever', 500],
            [14, 0],
            [14, -5],
        ]) {
            expect(await store.deleteCreatedBefore(days, limit)).toBe(0);
        }
        expect((await store.getByUid(n.uid))?.uid).toBe(n.uid);
    });

    it('will not delete another user notification', async () => {
        const u = await makeUser();
        const n = await store.create({ userId: u.id, value: {} });

        expect(await store.deleteByUid(n.uid, other.id)).toBe(false);
        expect(await store.getByUid(n.uid)).not.toBeNull();

        expect(await store.deleteByUid(n.uid, u.id)).toBe(true);
        expect(await store.getByUid(n.uid)).toBeNull();
    });
});

describe('NotificationStore lookups by a value that is not a string', () => {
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
            for (const row of [
                await stores.notification.getByUid(value),
                await stores.notification.getBySendKey(value),
            ])
                expect(row).toBeNull();
        }
    });
});
