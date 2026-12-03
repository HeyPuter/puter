/**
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

import type { Request, Response } from 'express';
import { Readable } from 'node:stream';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../../core/actor.js';
import { runWithContext } from '../../core/context.js';
import { PuterServer } from '../../server.js';
import { setupTestServer } from '../../testUtil.js';
import { signFile } from '../../util/fileSigning.js';
import { generateDefaultFsentries } from '../../util/userProvisioning.js';
import type { LegacyFSController } from './LegacyFSController.js';
import { FS_SIGNED_WRITE_MAX_FIELD_SIZE } from './limits.js';

// The real per-file cap is too large to send in a test.
const MAX_FILE_SIZE = 1024;
vi.mock('./limits.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./limits.js')>()),
    FS_SIGNED_WRITE_MAX_FILE_SIZE: 1024,
    FS_SIGNED_WRITE_MAX_BODY_SIZE: 2 * 1024 * 1024 + 1024,
}));

let server: PuterServer;
let controller: LegacyFSController;

beforeAll(async () => {
    server = await setupTestServer();
    controller = server.controllers.legacyFs as unknown as LegacyFSController;
    const config = (
        controller as unknown as {
            config: { api_base_url?: string; url_signature_secret?: string };
        }
    ).config;
    config.api_base_url ??= 'http://api.test.local';
    config.url_signature_secret ??= 'test-signing-secret';
});

afterAll(async () => {
    await server?.shutdown();
});

const makeUser = async (): Promise<{ actor: Actor; username: string }> => {
    const username = `lfw-${Math.random().toString(36).slice(2, 10)}`;
    const created = await server.stores.user.create({
        username,
        uuid: uuidv4(),
        password: null,
        email: `${username}@test.local`,
        free_storage: 100 * 1024 * 1024,
        requires_email_confirmation: false,
    });
    await generateDefaultFsentries(
        server.clients.db,
        server.stores.user,
        created,
    );
    const user = (await server.stores.user.getById(created.id))!;
    return {
        username: user.username,
        actor: {
            user: {
                id: user.id,
                uuid: user.uuid,
                username: user.username,
                email: user.email ?? null,
                email_confirmed: true,
            } as Actor['user'],
        },
    };
};

const signedQuery = async (path: string) => {
    const config = (
        controller as unknown as {
            config: { api_base_url: string; url_signature_secret: string };
        }
    ).config;
    const entry = (await server.stores.fsEntry.getEntryByPath(path))!;
    const url = new URL(
        signFile(entry as never, {
            secret: config.url_signature_secret,
            apiBaseUrl: config.api_base_url,
        }).write_url!,
    );
    return {
        uid: url.searchParams.get('uid')!,
        expires: url.searchParams.get('expires')!,
        signature: url.searchParams.get('signature')!,
        operation: 'write',
    };
};

const uploadReq = (
    actor: Actor,
    query: Record<string, string>,
    size: number,
    body: Record<string, unknown> = {},
    { field, epilogue }: { field?: string; epilogue?: Buffer } = {},
): Request => {
    const boundary = '----legacyFsSizeBoundary';
    const req = Readable.from([
        Buffer.from(
            `--${boundary}\r\n` +
                'Content-Disposition: form-data; name="file"; filename="f.bin"\r\n' +
                'Content-Type: application/octet-stream\r\n\r\n',
        ),
        Buffer.alloc(size, 'y'),
        Buffer.from(
            (field === undefined
                ? ''
                : `\r\n--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\n${field}`) +
                `\r\n--${boundary}--\r\n`,
        ),
        ...(epilogue ? [epilogue] : []),
    ]) as unknown as Request;
    Object.assign(req, {
        headers: {
            'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        query,
        body,
        actor,
    });
    return req;
};

const makeRes = () => {
    const captured: { body: unknown } = { body: undefined };
    const res = {
        json: (value: unknown) => {
            captured.body = value;
            return res;
        },
        status: () => res,
    };
    return { res: res as unknown as Response, captured };
};

const write = (actor: Actor, req: Request, res: Response) =>
    runWithContext({ actor }, () => controller.writeFile(req, res));

describe('LegacyFSController.writeFile (file size cap)', () => {
    it('stores a file of exactly the cap', async () => {
        const { actor, username } = await makeUser();
        const path = `/${username}/Documents/at-cap.bin`;
        await server.services.fs.write(actor.user!.id!, {
            fileMetadata: { path, size: 1, overwrite: true },
            fileContent: 'x',
        } as never);
        const { res } = makeRes();
        await write(
            actor,
            uploadReq(actor, await signedQuery(path), MAX_FILE_SIZE),
            res,
        );
        const stored = (await server.stores.fsEntry.getEntryByPath(path))!;
        expect(stored.size).toBe(MAX_FILE_SIZE);
    });

    it('refuses a file over the cap and keeps the existing content', async () => {
        const { actor, username } = await makeUser();
        const path = `/${username}/Documents/over-cap.bin`;
        await server.services.fs.write(actor.user!.id!, {
            fileMetadata: { path, size: 1, overwrite: true },
            fileContent: 'x',
        } as never);
        await expect(
            write(
                actor,
                uploadReq(actor, await signedQuery(path), MAX_FILE_SIZE + 1),
                makeRes().res,
            ),
        ).rejects.toMatchObject({
            statusCode: 413,
            message: `File exceeds ${MAX_FILE_SIZE} bytes`,
        });
        const stored = (await server.stores.fsEntry.getEntryByPath(path))!;
        expect(stored.size).toBe(1);
    });

    it('refuses a file over the cap without creating it', async () => {
        const { actor, username } = await makeUser();
        const dir = `/${username}/Documents`;
        await expect(
            write(
                actor,
                uploadReq(
                    actor,
                    await signedQuery(dir),
                    MAX_FILE_SIZE * 64,
                    { name: 'too-big.bin' },
                ),
                makeRes().res,
            ),
        ).rejects.toMatchObject({ statusCode: 413 });
        expect(
            await server.stores.fsEntry.getEntryByPath(`${dir}/too-big.bin`),
        ).toBeNull();
    });

    it('accepts a field at the byte limit and refuses one byte more', async () => {
        const { actor, username } = await makeUser();
        const dir = `/${username}/Documents`;
        const query = await signedQuery(dir);
        const field = 'a'.repeat(FS_SIGNED_WRITE_MAX_FIELD_SIZE);
        await write(
            actor,
            uploadReq(
                actor,
                query,
                1,
                { name: 'at-field-limit.bin' },
                { field },
            ),
            makeRes().res,
        );
        expect(
            (
                await server.stores.fsEntry.getEntryByPath(
                    `${dir}/at-field-limit.bin`,
                )
            )?.size,
        ).toBe(1);

        await expect(
            write(
                actor,
                uploadReq(
                    actor,
                    query,
                    1,
                    { name: 'over-field-limit.bin' },
                    {
                        field: field + 'a',
                    },
                ),
                makeRes().res,
            ),
        ).rejects.toMatchObject({ statusCode: 413 });
        expect(
            await server.stores.fsEntry.getEntryByPath(
                `${dir}/over-field-limit.bin`,
            ),
        ).toBeNull();
    });

    it('counts bytes after the closing boundary toward the body cap', async () => {
        const { actor, username } = await makeUser();
        const dir = `/${username}/Documents`;
        await expect(
            write(
                actor,
                uploadReq(
                    actor,
                    await signedQuery(dir),
                    1,
                    { name: 'oversize-body.bin' },
                    {
                        epilogue: Buffer.alloc(3 * 1024 * 1024),
                    },
                ),
                makeRes().res,
            ),
        ).rejects.toMatchObject({ statusCode: 413 });
        expect(
            await server.stores.fsEntry.getEntryByPath(
                `${dir}/oversize-body.bin`,
            ),
        ).toBeNull();
    });
});
