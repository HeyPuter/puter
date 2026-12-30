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

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PuterServer } from '../../server.js';
import { uploadLinkDefaults } from '../../services/share/uploadLink.js';
import { describeUploadLinkStore } from '../../testFixtures/uploadLinkStore.js';
import { setupTestServer } from '../../testUtil.js';

describe('links that take files', () => {
    let server: PuterServer;
    beforeAll(async () => {
        server = await setupTestServer({
            fileLibrary: { publicLinks: true, uploadLinks: true },
        } as never);
    });
    afterAll(async () => {
        await server?.shutdown();
    });

    describeUploadLinkStore(() => server);

    it('are left out of listings while they are off, and only they', async () => {
        const { share } = server.stores;
        const owner = (await server.stores.user.create({
            username: 'upload-links-off',
            uuid: crypto.randomUUID(),
            password: null,
            email: null,
        })) as { id: number };
        await server.clients.db.write(
            "INSERT INTO `fsentries` (`uuid`, `name`, `path`, `user_id`, `is_dir`, `modified`) VALUES ('ul-off', 'd', '/upload-links-off/d', ?, ?, 1)",
            [owner.id, true],
        );
        const [{ id }] = (await server.clients.db.read(
            "SELECT `id` FROM `fsentries` WHERE `uuid` = 'ul-off'",
        )) as [{ id: number }];
        const upload = await share.saveUploadLink({
            issuerUserId: owner.id,
            fsentryId: id,
            nonce: 'one',
            rotate: false,
            changes: {},
            defaults: uploadLinkDefaults(),
        });
        const viewing = await share.upsertAnyone({
            issuerUserId: owner.id,
            fsentryId: id,
            mode: 'read',
            noAccount: { nonce: 'two', replace: false },
        });
        const config = share.config as { fileLibrary?: unknown };
        const listed = async (fileLibrary: unknown) => {
            const before = config.fileLibrary;
            config.fileLibrary = fileLibrary;
            try {
                const { items } = await share.listOutbound(owner.id);
                expect(await share.countOutbound(owner.id)).toBe(items.length);
                expect(
                    (await share.getSharedFsentryIds([id], owner.id)).size,
                ).toBe(items.length ? 1 : 0);
                return items.map((row: { uid: string }) => row.uid);
            } finally {
                config.fileLibrary = before;
            }
        };
        expect(await listed({ uploadLinks: true })).toEqual([upload!.uid]);
        expect(await listed({ publicLinks: true })).toEqual([viewing!.uid]);
        expect(await listed({})).toEqual([]);
        expect(await listed({ publicLinks: true, uploadLinks: true })).toEqual([
            upload!.uid,
            viewing!.uid,
        ]);
    });
});
