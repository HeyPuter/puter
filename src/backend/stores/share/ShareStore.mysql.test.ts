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

import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PuterServer } from '../../server.js';
import { setupTestServer } from '../../testUtil.js';
import type { UserRow } from '../user/UserStore.js';

const connection = {
    host: '127.0.0.1',
    port: Number(process.env.PUTER_TEST_MYSQL_PORT ?? 3307),
    user: 'root',
    password: 'puter',
};
const database = `share_store_${Date.now().toString(36)}`;
const migrationDir = fileURLToPath(
    new URL('../../clients/database/migrations/mysql', import.meta.url),
);

describe.skipIf(!process.env.PUTER_TEST_MYSQL_PORT)(
    'link shares (MySQL)',
    () => {
        let server: PuterServer;
        let conn: mysql.Connection;
        let owner: UserRow;
        let newOwner: UserRow;

        const makeUser = () =>
            server.stores.user.create({
                username: `ss-${uuidv4().slice(0, 8)}`,
                uuid: uuidv4(),
                password: null,
                email: null,
            });
        const makeEntry = async (): Promise<number> => {
            const uuid = uuidv4();
            const [result] = await conn.query<mysql.ResultSetHeader>(
                'INSERT INTO `fsentries` (`uuid`, `name`, `path`, `user_id`, `is_dir`, `modified`) VALUES (?, ?, ?, ?, 0, 1)',
                [uuid, uuid, `/${owner.username}/${uuid}`, owner.id],
            );
            return result.insertId;
        };
        const link = (fsentryId: number, issuerUserId: number, mode: string) =>
            server.stores.share.upsertAnyone({
                issuerUserId,
                fsentryId,
                mode,
            });

        beforeAll(async () => {
            const admin = await mysql.createConnection(connection);
            await admin.query(`CREATE DATABASE \`${database}\``);
            await admin.end();
            server = await setupTestServer({
                database: {
                    engine: 'mysql',
                    ...connection,
                    database,
                    migrationPaths: [migrationDir],
                },
                fileLibrary: { publicLinks: true },
            } as never);
            conn = await mysql.createConnection({ ...connection, database });
            [owner, newOwner] = [await makeUser(), await makeUser()];
        }, 240_000);

        afterAll(async () => {
            await conn?.end();
            await server?.shutdown();
            const admin = await mysql.createConnection(connection);
            await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
            await admin.end();
        });

        it('records and re-modes a link only while the issuer owns the node', async () => {
            const entry = await makeEntry();
            expect(await link(entry, newOwner.id, 'read')).toBeNull();
            const row = await link(entry, owner.id, 'read');
            expect(row).toMatchObject({
                mode: 'read',
                entry_owner_user_id: owner.id,
            });
            // The second is an update that changes nothing.
            for (const mode of ['write', 'write']) {
                expect(await link(entry, owner.id, mode)).toMatchObject({
                    uid: row!.uid,
                    mode: 'write',
                });
            }
        });

        it('keeps, replaces and clears the nonce of a link in one write', async () => {
            const entry = await makeEntry();
            const write = (
                noAccount: {
                    nonce: string;
                    expiresAt?: number | null;
                    replace: boolean;
                } | null,
            ) =>
                server.stores.share.upsertAnyone({
                    issuerUserId: owner.id,
                    fsentryId: entry,
                    mode: 'read',
                    noAccount,
                });
            const expiresAt = Date.now() + 60_000;
            const ask = { nonce: 'one', expiresAt, replace: false };
            const made = await write(ask);
            expect(made).toMatchObject({
                link_nonce: 'one',
                expires_at: expiresAt,
            });
            expect(await write({ nonce: 'two', replace: false })).toMatchObject(
                { link_nonce: 'one', expires_at: expiresAt },
            );
            expect(
                await write({ ...ask, nonce: 'two', expiresAt: null }),
            ).toMatchObject({ link_nonce: 'one', expires_at: null });
            expect(
                await write({ ...ask, nonce: 'three', replace: true }),
            ).toMatchObject({ link_nonce: 'three' });
            expect(
                await server.stores.share.getNoAccountLink(made!.uid),
            ).toMatchObject({ link_nonce: 'three' });

            // An ended link starts over once, whether or not an expiry is given.
            const ended = Date.now() - 1;
            await write({ ...ask, expiresAt: ended });
            expect(
                await write({ nonce: 'four', replace: false }),
            ).toMatchObject({ link_nonce: 'four', expires_at: null });
            await write({ ...ask, expiresAt: ended });
            await write({ ...ask, nonce: 'five' });
            expect(await write({ nonce: 'six', replace: false })).toMatchObject(
                { link_nonce: 'five', expires_at: expiresAt },
            );

            expect(await write(null)).toMatchObject({
                uid: made!.uid,
                link_nonce: null,
                expires_at: null,
            });
            expect(
                await server.stores.share.getNoAccountLink(made!.uid),
            ).toBeNull();
            // Every listing's query, which only MySQL parses as MySQL does.
            await server.stores.share.listOutbound(owner.id);
            await server.stores.share.listOutboundApps(owner.id);
            expect(
                await server.stores.share.countOutbound(owner.id),
            ).toBeGreaterThan(0);
            expect(await server.stores.share.countOutboundApps(owner.id)).toBe(
                1,
            );
        });

        it('lets an app change, sweep and delete only links it made', async () => {
            const store = server.stores.share;
            const entry = await makeEntry();
            const write = (
                issuerAppUid: string | null,
                nonce: string | null,
                expiresAt?: number | null,
            ) =>
                store.upsertAnyone({
                    issuerUserId: owner.id,
                    fsentryId: entry,
                    mode: 'read',
                    issuerAppUid,
                    linkFolder: `folder-${nonce}`,
                    noAccount: nonce
                        ? { nonce, expiresAt, replace: true }
                        : null,
                });
            const expiresAt = Date.now() + 60_000;
            const made = await write('app-one', 'one');
            expect(made).toMatchObject({
                link_nonce: 'one',
                expires_at: null,
                data: { issuedByApp: 'app-one', linkFolder: 'folder-one' },
            });
            // The second writes what is there already.
            for (let i = 0; i < 2; i++) {
                expect(await write('app-one', 'two', expiresAt)).toMatchObject({
                    uid: made!.uid,
                    link_nonce: 'two',
                    expires_at: expiresAt,
                    data: { issuedByApp: 'app-one', linkFolder: 'folder-two' },
                });
            }
            for (const nonce of ['three', null]) {
                expect(await write('app-two', nonce)).toMatchObject({
                    uid: made!.uid,
                    link_nonce: 'two',
                    expires_at: expiresAt,
                    data: { issuedByApp: 'app-one', linkFolder: 'folder-two' },
                });
            }
            expect(await store.getSharedFsentryIds([entry], owner.id)).toEqual(
                new Map([
                    [
                        entry,
                        {
                            fsentry_id: entry,
                            direct: false,
                            data: { issuedByApp: 'app-one' },
                        },
                    ],
                ]),
            );

            const swept = async (appUid: string) => {
                const rows: { uid: string; fsentry_id: number }[] = [];
                for await (const page of store.linksIssuedByApp(
                    owner.id,
                    appUid,
                )) {
                    rows.push(...page);
                }
                return rows;
            };
            const madeUnder = (appUid: string, folder: string) =>
                store.hasLinkMadeUnder(owner.id, appUid, folder);
            expect(await madeUnder('app-one', 'folder-two')).toBe(true);
            expect(await madeUnder('app-one', 'folder-one')).toBe(false);
            expect(await madeUnder('app-two', 'folder-two')).toBe(false);

            const rows = await swept('app-one');
            expect(rows.map((row) => row.uid)).toEqual([made!.uid]);
            expect(await swept('app-two')).toEqual([]);
            expect(
                await store.deleteAnyone(entry, undefined, {
                    appUid: 'app-two',
                }),
            ).toBe(false);
            expect(
                await store.deleteAnyone(entry, undefined, {
                    endedBy: Date.now(),
                }),
            ).toBe(false);

            expect(await write(null, 'four')).toMatchObject({
                uid: made!.uid,
                link_nonce: 'four',
                data: {},
            });
            await store.deleteLinks(rows, 'app-one');
            expect(await write('app-one', 'five')).toMatchObject({
                uid: made!.uid,
                link_nonce: 'four',
                data: {},
            });
            expect(
                await store.deleteAnyone(entry, undefined, { appUid: null }),
            ).toBe(true);

            const again = await write('app-one', null);
            await store.deleteLinks([again as never], 'app-one');
            expect(await store.getAnyone(entry, { primary: true })).toBeNull();
        });

        it('waits for a change of owner underway, then refuses', async () => {
            const entry = await makeEntry();
            await conn.beginTransaction();
            await conn.query(
                'UPDATE `fsentries` SET `user_id` = ? WHERE `id` = ?',
                [newOwner.id, entry],
            );
            let settled = false;
            const linking = (async () => {
                const row = await link(entry, owner.id, 'read');
                settled = true;
                return row;
            })();
            await new Promise((resolve) => setTimeout(resolve, 200));
            expect(settled).toBe(false);
            await conn.commit();

            expect(await linking).toBeNull();
            const [rows] = await conn.query(
                'SELECT `id` FROM `share` WHERE `fsentry_id` = ?',
                [entry],
            );
            expect(rows).toEqual([]);
        });
    },
);
